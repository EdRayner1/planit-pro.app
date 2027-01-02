// Runs the notification logic against a pretend database and sender: no network, nothing is sent.
const { test } = require('node:test');
const assert = require('node:assert');
const n = require('../notify');

const A = 'https://web.push.apple.com/AAA', B = 'https://fcm.googleapis.com/fcm/send/BBB', NOW = Date.UTC(2027, 0, 2, 9), ID = n.idOf(A);
const sub = (endpoint = A) => ({ endpoint, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
const dev = (uid, address = A, at = 1) => ({ uid, at, sub: sub(address) });
function setup(devices = {}, fail) {
  const store = { config: {}, devices }, sent = [], logs = [];
  const ref = (c, id) => ({ c, id, get: async () => ({ data: () => store[c][id] }), delete: async () => { delete store[c][id]; }, set: async (v, o) => { store[c][id] = o && o.merge ? { ...store[c][id], ...v } : v; } });
  const db = {
    collection: c => ({ doc: id => ref(c, id), where: (f, op, v) => ({ get: async () => ({ docs: Object.keys(store[c]).filter(k => store[c][k][f] === v).map(k => ({ id: k, ref: ref(c, k), data: () => store[c][k] })) }) }) }),
    runTransaction: fn => fn({ get: r => r.get(), set: (r, v) => { store[r.c][r.id] = v; } }),
  };
  let made = 0;
  const push = { generateVAPIDKeys: () => ({ publicKey: 'pub' + ++made, privateKey: 'SECRET' }), sendNotification: async (s, body, o) => { if (fail) throw Object.assign(new Error('x'), fail); sent.push({ s, body, o }); } };
  return { ctx: { db, push, log: (m, d) => logs.push(d) }, store, sent, logs, d: store.devices };
}
const run = (s, uid, action, address = A, now = NOW) => n.notify(s.ctx, { uid, data: action === 'on' ? { action, sub: sub(address) } : { action, address }, now });

test('turning on remembers the device, and a test goes to that device only', async () => {
  const s = setup({ [n.idOf(B)]: dev('u', B) });
  await run(s, 'u', 'on'); assert.deepEqual(await run(s, 'u', 'test'), { sent: true });
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].s.endpoint, A);
  assert.equal(JSON.parse(s.sent[0].body).data.title, 'It works!'); assert.equal(s.sent[0].o.vapidDetails.publicKey, 'pub1');
});
test('the key pair is made once, and only the public half is ever given out', async () => {
  const s = setup(), r = await run(s, 'u', 'key');
  assert.deepEqual(r, { key: 'pub1' }); assert.deepEqual(await run(s, 'v', 'key'), { key: 'pub1' });
  await run(s, 'u', 'on'); await run(s, 'u', 'test'); assert.equal(s.sent[0].o.vapidDetails.publicKey, 'pub1');
});
test('a device belongs to whoever turned it on last', async () => {
  const s = setup(); await run(s, 'u', 'on'); await run(s, 'v', 'on');
  assert.equal(s.d[ID].uid, 'v'); await assert.rejects(run(s, 'u', 'test'), { code: 'not-found' }); assert.equal(s.sent.length, 0);
});
test('nobody can turn off or test another person’s device', async () => {
  const s = setup({ [ID]: dev('v') });
  await run(s, 'u', 'off'); assert.ok(s.d[ID]); await assert.rejects(run(s, 'u', 'test'), { code: 'not-found' });
});
test('turning off forgets the device', async () => {
  const s = setup(); await run(s, 'u', 'on'); await run(s, 'u', 'off'); assert.equal(s.d[ID], undefined);
});
test('tests are limited each day, and turning on again does not reset the count', async () => {
  const s = setup(); await run(s, 'u', 'on');
  for (let i = 0; i < n.TESTS_A_DAY; i++) await run(s, 'u', 'test');
  await run(s, 'u', 'on'); await assert.rejects(run(s, 'u', 'test'), { code: 'resource-exhausted' });
  assert.deepEqual(await run(s, 'u', 'test', A, NOW + 864e5), { sent: true });
});
test('only the newest devices are kept, and old ones without an address go', async () => {
  const st = { old: { uid: 'u', at: 99 }, other: { uid: 'v', at: 1 } }; for (let i = 0; i < n.MAX_DEVICES; i++) st['d' + i] = dev('u', A + i, i + 1);
  const s = setup(st); await run(s, 'u', 'on');
  assert.equal(Object.values(s.d).filter(x => x.uid === 'u').length, n.MAX_DEVICES); assert.equal(s.d.d0, undefined); assert.equal(s.d.old, undefined); assert.ok(s.d.other && s.d[ID]);
});
test('a closed address is forgotten, but other failures keep it, and the log names nobody', async () => {
  for (const code of [404, 410]) { const s = setup({ [ID]: dev('u') }, { statusCode: code, body: 'Unregistered' }); await assert.rejects(run(s, 'u', 'test'), { code: 'not-found' }); assert.equal(s.d[ID], undefined); assert.deepEqual(s.logs, [{ service: 'web.push.apple.com', why: code + ' Unregistered' }]); }
  for (const f of [{ statusCode: 403, body: 'BadJwtToken' }, { code: 'ETIMEDOUT' }]) { const s = setup({ [ID]: dev('u') }, f); await assert.rejects(run(s, 'u', 'test'), { code: 'unavailable' }); assert.ok(s.d[ID]); }
});
test('the server only ever calls real push services', async () => {
  const s = setup();
  for (const a of ['http://web.push.apple.com/x', 'https://example.com/x', 'https://push.apple.com.example.com/x', 'https://web.push.apple.com:8080/x', 'https://a@fcm.googleapis.com/x', 'https://127.0.0.1/x', 'nope', 5, undefined]) for (const x of ['on', 'test', 'off']) await assert.rejects(n.notify(s.ctx, { uid: 'u', data: { action: x, address: a, sub: { ...sub(), endpoint: a } } }), { code: 'invalid-argument' });
  for (const a of [A, B, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-ln2p.notify.windows.com/w/?token=x']) assert.deepEqual(await run(s, 'u', 'on', a), { on: true });
});
test('bad requests are refused', async () => {
  const s = setup();
  for (const d of [undefined, {}, { action: 'on' }, { action: 'on', sub: { endpoint: A } }, { action: 'on', sub: { endpoint: A, keys: { p256dh: 'x y', auth: {} } } }, { action: 'boo' }]) await assert.rejects(n.notify(s.ctx, { uid: 'u', data: d }), { code: 'invalid-argument' });
});
test('the real library makes keys and encrypts a message for a device', () => {
  const push = require('web-push'), c = require('crypto'), k = push.generateVAPIDKeys(), e = c.createECDH('prime256v1'); e.generateKeys();
  const r = push.generateRequestDetails({ endpoint: A, keys: { p256dh: e.getPublicKey('base64url'), auth: c.randomBytes(16).toString('base64url') } }, 'hello', { TTL: 60, urgency: 'high', timeout: 10000, vapidDetails: { subject: 'https://planit-pro.app', ...k } });
  assert.equal(r.endpoint, A); assert.ok(r.body.length > 20); assert.match(r.headers.Authorization, /^vapid t=/);
});
