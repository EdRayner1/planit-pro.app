// Runs the notification logic against a pretend database and sender: no network, nothing is sent.
const { test } = require('node:test');
const assert = require('node:assert');
const n = require('../notify');

const A = 'aaaaaaaaaaaaaaaaaaaaaa', B = 'bbbbbbbbbbbbbbbbbbbbbb', NOW = Date.UTC(2027, 0, 2, 9);
function setup(store = {}, fail) {
  const sent = [];
  const ref = id => ({ id, get: async () => ({ data: () => store[id] }), delete: async () => { delete store[id]; }, set: async (v, o) => { store[id] = o && o.merge ? { ...store[id], ...v } : v; } });
  const db = {
    collection: c => { assert.equal(c, 'devices'); return { doc: ref, where: (f, op, v) => ({ get: async () => ({ docs: Object.keys(store).filter(k => store[k][f] === v).map(k => ({ id: k, ref: ref(k), data: () => store[k] })) }) }) }; },
    runTransaction: fn => fn({ get: r => r.get(), set: (r, v) => { store[r.id] = v; } }),
  };
  return { ctx: { db, messaging: { send: async m => { if (fail) throw Object.assign(new Error('x'), { code: fail }); sent.push(m); } } }, store, sent };
}
const run = (s, uid, action, id = A, now = NOW) => n.notify(s.ctx, { uid, data: { action, id }, now });

test('turning on remembers the device, and a test goes to that device only', async () => {
  const s = setup({ [B]: { uid: 'u', at: 1 } });
  assert.deepEqual(await run(s, 'u', 'on'), { on: true }); assert.deepEqual(await run(s, 'u', 'test'), { sent: true });
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].fid, A);
  assert.ok(Object.values(s.sent[0].data).every(v => typeof v === 'string'));
});
test('a device belongs to whoever turned it on last', async () => {
  const s = setup(); await run(s, 'u', 'on'); await run(s, 'v', 'on');
  assert.equal(s.store[A].uid, 'v'); await assert.rejects(run(s, 'u', 'test'), { code: 'not-found' }); assert.equal(s.sent.length, 0);
});
test('nobody can turn off or test another person’s device', async () => {
  const s = setup({ [A]: { uid: 'v', at: 1 } });
  await run(s, 'u', 'off'); assert.ok(s.store[A]); await assert.rejects(run(s, 'u', 'test'), { code: 'not-found' });
});
test('turning off forgets the device', async () => {
  const s = setup(); await run(s, 'u', 'on'); await run(s, 'u', 'off'); assert.equal(s.store[A], undefined);
});
test('tests are limited each day, and turning on again does not reset the count', async () => {
  const s = setup(); await run(s, 'u', 'on');
  for (let i = 0; i < n.TESTS_A_DAY; i++) await run(s, 'u', 'test');
  await run(s, 'u', 'on'); await assert.rejects(run(s, 'u', 'test'), { code: 'resource-exhausted' });
  assert.deepEqual(await run(s, 'u', 'test', A, NOW + 864e5), { sent: true });
});
test('only the newest devices are kept', async () => {
  const st = {}; for (let i = 0; i < n.MAX_DEVICES; i++) st['device-number-00000000' + i] = { uid: 'u', at: i + 1 };
  const s = setup(st); await run(s, 'u', 'on');
  assert.equal(Object.keys(s.store).length, n.MAX_DEVICES); assert.equal(s.store['device-number-000000000'], undefined); assert.ok(s.store[A]);
});
test('a device that has gone is forgotten, but other failures keep it', async () => {
  const s = setup({ [A]: { uid: 'u', at: 1 } }, 'messaging/installation-id-not-registered'), logs = [];
  s.ctx.log = (m, d) => logs.push(d);
  await assert.rejects(run(s, 'u', 'test'), { code: 'not-found' }); assert.equal(s.store[A], undefined);
  assert.equal(logs[0].code, 'messaging/installation-id-not-registered'); assert.ok(!JSON.stringify(logs).includes(A));
  const k = setup({ [A]: { uid: 'u', at: 1 } }, 'messaging/internal-error');
  await assert.rejects(run(k, 'u', 'test'), { code: 'messaging/internal-error' }); assert.ok(k.store[A]);
});
test('bad requests are refused', async () => {
  const s = setup();
  for (const d of [undefined, {}, { action: 'on' }, { action: 'on', id: 'a/b' }, { action: 'on', id: {} }, { action: 'boo', id: A }]) await assert.rejects(n.notify(s.ctx, { uid: 'u', data: d }), { code: 'invalid-argument' });
});
