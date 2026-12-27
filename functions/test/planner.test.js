// Runs the planning logic against a pretend AI and database: no network, no cost.
const { test } = require('node:test');
const assert = require('node:assert');
const p = require('../planner');

const day = (past, now = 'Gym', done) => ({ past, slots: [{ time: '08:30', name: 'Work' }, { time: '19:00', name: 'Evening', list: 'evening', now, done }], events: [] });
const WEEK = () => ({ lists: { evening: ['Gym', 'Read', 'Free evening'] }, days: [day(true), day(false), day(false, 'Read', true), day(false), day(false), day(false), day(false)], secret: 'mood: sad' });
const ask = (over = {}) => ({ uid: 'u', data: { sentence: 'Busy Tuesday', week: WEEK(), ...over } });

function setup({ plan = { plus: true, mode: 'live', status: 'active' }, reply = { changes: [{ day: 1, slot: 1, to: 'free evening' }], events: [], note: '' }, stop = 'end_turn', testers = [], usage } = {}) {
  const store = { 'plans/u': plan, ...(usage ? { 'usage/u': usage } : {}) }, calls = [];
  const db = {
    collection: c => ({ doc: id => ({ path: c + '/' + id, get: async () => ({ data: () => store[c + '/' + id] }) }) }),
    runTransaction: fn => fn({ get: r => r.get(), set: (r, v) => { store[r.path] = v; } }),
  };
  const ai = { messages: { create: async o => { calls.push(o); if (reply instanceof Error) throw reply; return { stop_reason: stop, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 2 } }; } } };
  return { ctx: { ai, db, testers }, store, calls };
}
const month = () => new Date().toISOString().slice(0, 7);

test('a suggestion comes back with the list spelling and counts once', async () => {
  const s = setup(), r = await p.planWeek(s.ctx, ask());
  assert.deepEqual(r.changes, [{ day: 1, slot: 1, to: 'Free evening' }]);
  assert.equal(r.left, 59); assert.equal(s.store['usage/u'].n, 1); assert.equal(r.test, undefined);
});
test('fixed, past, finished, unknown and repeated slots are never changed', () => {
  const w = p.cleanWeek(WEEK()), c = (d, s, to = 'Read') => ({ day: d, slot: s, to });
  const r = p.checkReply({ changes: [c(1, 0), c(0, 1), c(2, 1, 'Gym'), c(9, 1), c(3, 7), c(4, 1, 'Gym'), c(5, 1), c(5, 1, 'Swim'), c(6, 1, ' ')], events: [], note: '' }, w);
  assert.deepEqual(r.changes, [c(5, 1)]);
});
test('events need a day that has not passed, a name and a real time', () => {
  const wk = WEEK(); wk.days[4].events = [{ time: '19:00', name: 'Dinner with Mum' }];
  const e = (d, time, name) => ({ day: d, time, name });
  const r = p.checkReply({ changes: [], events: [e(0, '09:00', 'Dentist'), e(4, '19:00', 'dinner with mum'), e(5, '25:00', 'Party'), e(6, '', ''), e(6, '09:30', 'Dentist'), e(6, '09:30', 'Dentist')] }, p.cleanWeek(wk));
  assert.deepEqual(r.events, [e(5, '', 'Party'), e(6, '09:30', 'Dentist')]);
});
test('only the week and the sentence are sent to the AI', async () => {
  const s = setup(); await p.planWeek(s.ctx, ask());
  const sent = JSON.stringify(s.calls[0]);
  assert.ok(!sent.includes('sad') && !sent.includes('"u"')); assert.ok(sent.includes('Busy Tuesday'));
});
test('people without Plus are refused, and the AI is not called', async () => {
  for (const plan of [undefined, { plus: false, mode: 'live' }, { plus: true, mode: 'test', status: 'active' }]) {
    const s = setup({ plan }); if (!plan) delete s.store['plans/u'];
    await assert.rejects(p.planWeek(s.ctx, ask()), { code: 'permission-denied' }); assert.equal(s.calls.length, 0);
  }
});
test('a test subscription works only for a named tester', async () => {
  const s = setup({ plan: { plus: true, mode: 'test', status: 'trialing' }, testers: ['u'] });
  assert.equal((await p.planWeek(s.ctx, ask({ size: 'medium' }))).test.size, 'medium');
});
test('members cannot choose the dearer AI', async () => {
  const s = setup(); await p.planWeek(s.ctx, ask({ size: 'medium' })); assert.equal(s.calls[0].model, 'claude-haiku-5-5');
});
test('60 a month, 15 in a trial, starting again in a new period', async () => {
  await assert.rejects(p.planWeek(setup({ usage: { period: month(), n: 60, tries: 60 } }).ctx, ask()), { code: 'resource-exhausted' });
  assert.equal((await p.planWeek(setup({ usage: { period: '2020-01', n: 60, tries: 60 } }).ctx, ask())).left, 59);
  const trial = { plus: true, mode: 'live', status: 'trialing' };
  await assert.rejects(p.planWeek(setup({ plan: trial, usage: { period: 'trial', n: 15, tries: 15 } }).ctx, ask()), { code: 'resource-exhausted' });
  assert.equal((await p.planWeek(setup({ usage: { period: 'trial', n: 15, tries: 15 } }).ctx, ask())).left, 59);
});
test('failed and empty answers are given back, but not without end', async () => {
  for (const o of [{ reply: new Error('down') }, { stop: 'refusal' }, { stop: 'max_tokens' }]) { const s = setup(o); await assert.rejects(p.planWeek(s.ctx, ask())); assert.deepEqual([s.store['usage/u'].n, s.store['usage/u'].tries], [0, 1]); }
  const s = setup({ reply: { changes: [], events: [], note: 'I can help plan your week.' } }), r = await p.planWeek(s.ctx, ask());
  assert.equal(r.left, 60); assert.equal(s.store['usage/u'].n, 0);
  await assert.rejects(p.planWeek(setup({ usage: { period: month(), n: 0, tries: 180 } }).ctx, ask()), { code: 'resource-exhausted' });
});
test('blank sentences and broken weeks are refused before anything is counted', async () => {
  for (const o of [{ sentence: ' ' }, { sentence: 5 }, { week: null }, { week: { days: [] } }]) { const s = setup(); await assert.rejects(p.planWeek(s.ctx, ask(o)), { code: 'invalid-argument' }); assert.equal(s.store['usage/u'], undefined); }
});
test('asking how many are left costs nothing', async () => {
  const s = setup({ usage: { period: month(), n: 10, tries: 12 } });
  assert.deepEqual(await p.planWeek(s.ctx, { uid: 'u', data: { peek: true } }), { left: 50, limit: 60 });
  assert.equal(s.calls.length, 0); assert.equal(s.store['usage/u'].n, 10);
  await assert.rejects(p.planWeek(setup({ plan: { plus: false } }).ctx, { uid: 'u', data: { peek: true } }), { code: 'permission-denied' });
});
test('today is passed on, and next week has none', () => {
  const w = WEEK(); w.days[1].today = true;
  assert.equal(p.cleanWeek(w).days[1].today, true); assert.equal(p.cleanWeek(WEEK()).days.some(d => d.today), false);
});
test('oversized input is trimmed', () => {
  const w = WEEK(); w.days[1].slots = Array(500).fill({ time: '10:00', name: 'x'.repeat(5000), list: 'evening', now: 'y'.repeat(5000) });
  assert.ok(JSON.stringify(p.cleanWeek(w)).length < 12000);
});
