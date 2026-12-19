// 0.16.6, from the independent sound review: Stop always wins over a late microphone permission;
// "already received" is said only for a key that was saved; Receive opens only the way the person chose.
// No sound, no microphone: the browser's audio objects are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startDevice, ui, state, pair } from './helpers.mjs';
import { AudioEngine } from '../../lab/js/audio.js';
import { pairWithComputer, sealForComputer } from '../web/phone-crypto.js';
import { toHex } from '../web/beacon.js';

const fakeStream = () => { const s = { live: true }; s.getAudioTracks = () => []; s.getTracks = () => [{ stop() { s.live = false; } }]; return s; };
function fakeEngine() {
  const asked = [];
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise((resolve, reject) => asked.push({ resolve, reject })) } } });
  globalThis.AudioWorkletNode = class { port = {}; disconnect() {} };
  const engine = new AudioEngine();
  engine.ensureContext = async () => ({ createMediaStreamSource: () => ({ connect() {}, disconnect() {} }), createAnalyser: () => ({}), sampleRate: 48000 });
  return { engine, asked, tick: () => new Promise(r => setImmediate(r)) };
}

test('microphone: a permission answered after Stop never leaves it on', async () => {
  const { engine, asked, tick } = fakeEngine();
  const start = engine.startReceiver(); const refused = assert.rejects(start, { name: 'ReceiverStopped' });
  await tick();
  engine.stopReceiver();
  const late = fakeStream(); asked[0].resolve(late);
  await refused;
  assert.equal(late.live, false, 'the late stream is stopped at once');
  assert.equal(engine.stream, null);
});

test('microphone: Stop while the audio is still starting never asks for the microphone', async () => {
  const { engine, asked, tick } = fakeEngine();
  let ready; const ctx = await engine.ensureContext();
  engine.ensureContext = () => new Promise(r => { ready = () => r(ctx); });
  const refused = assert.rejects(engine.startReceiver(), { name: 'ReceiverStopped' });
  engine.stopReceiver(); ready();
  await refused; await tick();
  assert.equal(asked.length, 0);
});

test('microphone: two starts leave one live stream; a denied or failed start leaves none, and it can start again', async () => {
  const { engine, asked, tick } = fakeEngine();
  const first = assert.rejects(engine.startReceiver(), { name: 'ReceiverStopped' });
  await tick(); // the first one is already asking for permission
  const second = engine.startReceiver();
  await tick();
  const a = fakeStream(), b = fakeStream();
  asked[1].resolve(b); await second;
  asked[0].resolve(a); await first;
  assert.deepEqual([a.live, b.live, engine.stream === b], [false, true, true]);
  engine.stopReceiver(); assert.equal(b.live, false);

  const denied = assert.rejects(engine.startReceiver(), /denied/); await tick();
  asked[2].reject(new Error('denied')); await denied;
  assert.equal(engine.stream, null);

  const Node = globalThis.AudioWorkletNode;
  globalThis.AudioWorkletNode = class { constructor() { throw new Error('no worklet'); } };
  const broken = fakeStream(), failed = assert.rejects(engine.startReceiver(), /no worklet/); await tick();
  asked[3].resolve(broken); await failed;
  assert.equal(broken.live, false, 'a start that fails half way turns the microphone off');
  globalThis.AudioWorkletNode = Node;

  const again = engine.startReceiver(); await tick();
  const c = fakeStream(); asked[4].resolve(c); await again;
  assert.ok(c.live && engine.stream === c);
  engine.stopReceiver();
});

const open = (d, via, id) => ui(d, 'POST', '/ui/secret/receive', { on: true, via, ...(id ? { id } : {}) });
const heard = (d, hex) => ui(d, 'POST', '/ui/secret/heard', { hex });
const names = async d => (await state(d)).secrets.map(s => s.name).sort();

test('a refused key is never reported as already received: the same sound works once the reason is gone', async () => {
  const A = await startDevice('snd-a'), B = await startDevice('snd-b');
  try {
    await pair(A, B); await open(B, 'sound');
    const seal = async (name, value) => (await ui(A, 'POST', '/ui/secret/seal', { to: 'snd-b', name, value })).body.hex;

    // Too many in a minute.
    const limited = await seal('LIMITED', 'v1');
    const allow = B.peerSecretLimiter.allow; B.peerSecretLimiter.allow = () => false;
    assert.equal((await heard(B, limited)).status, 429);
    B.peerSecretLimiter.allow = allow;
    assert.deepEqual(await names(B), []);
    assert.equal((await heard(B, limited)).body.duplicate, false);

    // The list can't be saved (a full disk): nothing is claimed, and the value isn't left in the key store.
    const unsaved = await seal('UNSAVED', 'v2');
    const save = B.store.saveSecrets; B.store.saveSecrets = () => { throw new Error('disk full'); };
    assert.notEqual((await heard(B, unsaved)).status, 200);
    B.store.saveSecrets = save;
    assert.equal((await heard(B, unsaved)).body.duplicate, false);

    // The key store refuses (locked).
    const locked = await seal('LOCKED', 'v3');
    const wrap = B.wrapValue; B.wrapValue = () => { throw new Error('key store locked'); };
    assert.notEqual((await heard(B, locked)).status, 200);
    B.wrapValue = wrap;
    assert.equal((await heard(B, locked)).body.duplicate, false);

    // Saved, but a crash came before the id was remembered: recognised, not stored twice.
    const crashed = await seal('CRASHED', 'v4');
    const remember = B.store.rememberOnce; B.store.rememberOnce = () => { throw new Error('crash'); };
    assert.notEqual((await heard(B, crashed)).status, 200);
    B.store.rememberOnce = remember;
    assert.equal((await heard(B, crashed)).body.duplicate, true);
    assert.deepEqual(await names(B), ['CRASHED', 'LIMITED', 'LOCKED', 'UNSAVED']);

    // Once saved, a replay is still refused, even after the person deletes the key.
    const item = (await state(B)).secrets.find(s => s.name === 'LIMITED');
    await ui(B, 'POST', '/ui/secrets/delete', { id: item.id });
    assert.equal((await heard(B, limited)).body.duplicate, true);
    assert.ok(!(await names(B)).includes('LIMITED'));
  } finally { await A.stop(); await B.stop(); }
});

test('replacing a key: if the new one can\'t be saved, the old one still works', async () => {
  const A = await startDevice('rep-a');
  try {
    await ui(A, 'POST', '/ui/secrets/add', { name: 'MINE', value: 'old-value' });
    const save = A.store.saveSecrets; A.store.saveSecrets = () => { throw new Error('disk full'); };
    assert.notEqual((await ui(A, 'POST', '/ui/secrets/add', { name: 'MINE', value: 'new-value' })).status, 200);
    A.store.saveSecrets = save;
    const item = (await state(A)).secrets.find(s => s.name === 'MINE');
    assert.equal((await ui(A, 'POST', '/ui/secrets/reveal', { id: item.id })).body.value, 'old-value');
  } finally { await A.stop(); }
});

test('phone: a key that could not be saved doesn\'t use up its sound', { timeout: 60_000 }, async () => {
  const A = await startDevice('phone-c');
  try {
    const link = (await ui(A, 'POST', '/ui/phone/start', {})).body.phonePairing.link;
    const phone = await pairWithComputer(link, 'Test phone');
    await ui(A, 'POST', '/ui/phone/heard', { hex: toHex(phone.hello) });
    await ui(A, 'POST', '/ui/phone/confirm', { allow: true });
    const hex = toHex((await sealForComputer(phone.computer, 'PHONE_KEY', 'fake-phone-value')).frame);
    await open(A, 'network');
    assert.equal((await heard(A, hex)).status, 409, 'Receive over the network doesn\'t accept sound');
    await open(A, 'sound');
    const save = A.store.saveSecrets; A.store.saveSecrets = () => { throw new Error('disk full'); };
    assert.notEqual((await heard(A, hex)).status, 200);
    A.store.saveSecrets = save;
    assert.equal((await heard(A, hex)).status, 200, 'the same sound works on the next round');
    const again = await heard(A, hex);
    assert.equal(again.status, 409); assert.match(again.body.error, /already received/);
    assert.deepEqual(await names(A), ['PHONE_KEY']);
  } finally { await A.stop(); }
});

test('Receive opens only the way the person chose, and closing one page\'s Receive leaves a newer one open', async () => {
  const A = await startDevice('way-a'), B = await startDevice('way-b');
  try {
    await pair(A, B);
    const wifi = async name => (await ui(A, 'POST', '/ui/secret/wifi', { to: 'way-b', name, value: 'v' })).body;
    await open(B, 'sound');
    assert.equal((await wifi('BY_NET')).offered, true, 'by sound: a key over the network still waits for Accept');
    await open(B, 'network');
    assert.equal((await wifi('NET_OK')).offered, false);
    const hex = (await ui(A, 'POST', '/ui/secret/seal', { to: 'way-b', name: 'SND', value: 'v' })).body.hex;
    assert.equal((await heard(B, hex)).status, 409, 'over the network: a sound is refused');

    await open(B, 'network', 'aaaa'); await open(B, 'network', 'bbbb');
    await ui(B, 'POST', '/ui/secret/receive', { on: false, id: 'aaaa' });
    assert.equal((await wifi('STILL_OPEN')).offered, false);
    await ui(B, 'POST', '/ui/secret/receive', { on: false, id: 'bbbb' });
    assert.equal((await wifi('CLOSED')).offered, true);
  } finally { await A.stop(); await B.stop(); }
});
