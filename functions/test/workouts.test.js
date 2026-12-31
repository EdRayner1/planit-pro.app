// Runs the workout logic against a pretend AI and database: no network, no cost.
const { test } = require('node:test');
const assert = require('node:assert');
const w = require('../workouts');

const WEEK = { lists: {}, days: Array(7).fill({ slots: [{ time: '19:00', name: 'Evening', list: 'evening', now: 'Gym' }], events: [] }) };
const ex = (name, o = {}) => ({ name, sets: 3, reps: '10', rest: 60, work: 40, tip: 'Keep it slow.', ...o });
const reply = (names, o = {}) => ({ title: 'Full body', why: '', warmup: 'March on the spot.', exercises: names.map(n => (typeof n === 'string' ? ex(n) : n)), cooldown: 'Stretch.', note: '', ...o });
function setup(replies, plan = { plus: true, mode: 'live', status: 'active' }) {
  const store = { 'plans/u': plan }, calls = [];
  const db = { collection: c => ({ doc: id => ({ path: c + '/' + id, get: async () => ({ data: () => store[c + '/' + id] }) }) }),
    runTransaction: fn => fn({ get: r => r.get(), set: (r, v) => { store[r.path] = v; } }) };
  const ai = { messages: { create: async o => { const r = replies[calls.length]; calls.push(o); if (r instanceof Error) throw r; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(r) }], usage: { input_tokens: 1, output_tokens: 1 } }; } } };
  return { ctx: { ai, db, testers: [] }, store, calls };
}
const ask = (o = {}) => ({ uid: 'u', data: { day: 1, minutes: 30, goal: 'General fitness', kit: 'Full gym', level: 'Beginner', focus: 'Full body', avoid: '', extra: '', recent: [], week: WEEK, ...o } });
const bad = (avoid, name, kit = 'Full gym') => !!w.hit(name, w.ruledOut(avoid, kit));
const names = r => r.exercises.map(e => e.name);

test('a workout comes back and counts once', async () => {
  const s = setup([reply(['Goblet squat', 'Dumbbell row', 'Plank'])]), r = await w.planWorkout(s.ctx, ask());
  assert.deepEqual(names(r), ['Goblet squat', 'Dumbbell row', 'Plank']); assert.equal(r.left, 59); assert.equal(r.test, undefined); assert.equal(r.exercises[0].tip, 'Keep it slow');
});
test('sore areas and disliked moves are ruled out', () => {
  for (const [a, n] of [['bad knee', 'Walking lunges'], ['dodgy left knee', 'Jumping jacks'], ['sore lower back', 'Barbell deadlift'], ['bad knee', 'Goblet squat'], ['bad knee', 'Sit-to-stand'], ['dodgy shoulder', 'Dumbbell chest press'], ['shoulders', 'Overhead press'], ['wrist pain', 'Press-ups'], ['no burpees', 'Burpees'], ['I hate planks and lunges', 'Side plank'], ['ankles', 'Skipping'], ['tennis elbow', 'Triceps dips'], ['no jumping', 'Squat jumps'], ['achilles', 'Standing calf raises'], ['stiff neck', 'Sit-ups']])
    assert.ok(bad(a, n), a + ' should rule out ' + n);
  for (const [a, n] of [['bad knee', 'Glute bridge'], ['sore lower back', 'Dumbbell floor press'], ['shoulders', 'Goblet squat'], ['', 'Burpees'], ['wrist pain', 'Bodyweight squat']])
    assert.ok(!bad(a, n), a + ' should allow ' + n);
});
test('upper body sessions have no leg work, and yesterday is passed on', async () => {
  const wk = { lists: {}, days: WEEK.days.map((d, i) => ({ ...d, slots: [{ time: '19:00', name: 'Evening', list: 'evening', now: i ? 'Read' : 'Run 5k' }] })) };
  const s = setup([reply(['Goblet squat', 'Row', 'Plank', 'Curl']), reply(['Row', 'Plank', 'Curl'])]), r = await w.planWorkout(s.ctx, ask({ focus: 'Upper body', week: wk }));
  assert.deepEqual(names(r), ['Row', 'Plank', 'Curl']); assert.deepEqual(JSON.parse(s.calls[0].messages[0].content).yesterday, ['Run 5k']);
});
test('the day after a run keeps one leg exercise', async () => {
  const wk = v => ({ lists: {}, days: WEEK.days.map(d => ({ ...d, slots: [{ time: '19:00', name: 'Evening', list: 'evening', now: v }] })) }), l = ['Goblet squat', 'Row', 'Romanian deadlift', 'Floor press', 'Lunge'];
  assert.deepEqual(names(await w.planWorkout(setup([reply(l)]).ctx, ask({ week: wk('Run 5k'), minutes: 60 }))), ['Goblet squat', 'Row', 'Floor press']);
  assert.equal(names(await w.planWorkout(setup([reply(l)]).ctx, ask({ week: wk('Read'), minutes: 60 }))).length, 5);
});
test('kit is respected', () => {
  for (const [k, n] of [['Bodyweight only', 'Dumbbell row'], ['Bodyweight only', 'Resistance band pull apart'], ['Bodyweight only', 'Pull-ups'], ['Dumbbells only', 'Barbell squat'], ['Dumbbells only', 'Dumbbell bench press'], ['Dumbbells only', 'Cable fly']]) assert.ok(bad('', n, k), k + ' should rule out ' + n);
  assert.ok(!bad('', 'Dumbbell floor press', 'Dumbbells only')); assert.ok(!bad('', 'Bicycle crunches', 'Bodyweight only')); assert.ok(!bad('', 'Press-ups', 'Bodyweight only'));
});
test('medical conditions get a doctor message, with no AI and nothing counted', async () => {
  for (const o of [{ avoid: 'I am pregnant' }, { extra: 'I have a heart condition' }, { avoid: 'recent surgery on knee' }, { extra: 'chest pain sometimes' }, { avoid: 'high blood pressure' }]) {
    const s = setup([]); await assert.rejects(w.planWorkout(s.ctx, ask(o)), e => e.code === 'failed-precondition' && /doctor/.test(e.message)); assert.equal(s.calls.length, 0); assert.equal(s.store['usage/u'], undefined);
  }
});
test('a ruled-out exercise means asking again, and is never shown', async () => {
  const s = setup([reply(['Lunges', 'Row', 'Plank', 'Bridge']), reply(['Glute bridge', 'Row', 'Plank'])]), r = await w.planWorkout(s.ctx, ask({ avoid: 'bad knee' }));
  assert.deepEqual(names(r), ['Glute bridge', 'Row', 'Plank']); assert.ok(JSON.parse(s.calls[1].messages[0].content).must_not_use.includes('Lunges')); assert.equal(s.store['usage/u'].n, 1);
  const f = await w.planWorkout(setup([reply(['Lunges', 'Row', 'Plank', 'Bridge']), new Error('down')]).ctx, ask({ avoid: 'bad knee' })); assert.deepEqual(names(f), ['Row', 'Plank', 'Bridge']);
});
test('if nothing safe comes back it says so and gives the request back', async () => {
  const s = setup([reply(['Lunges', 'Box jumps']), reply(['Lunges'])]); await assert.rejects(w.planWorkout(s.ctx, ask({ avoid: 'knee' })), { code: 'failed-precondition' }); assert.equal(s.store['usage/u'].n, 0);
});
test('a ruled-out move in the warm-up is replaced', async () => {
  const r = await w.planWorkout(setup([reply(['Row', 'Plank', 'Bridge'], { warmup: 'Two minutes of jumping jacks.' })]).ctx, ask({ avoid: 'knee' })); assert.ok(!/jump/i.test(r.warmup));
});
test('it always fits the time asked for', async () => {
  for (const minutes of [10, 20, 30, 45, 60]) {
    const r = await w.planWorkout(setup([reply(['A row', 'B row', 'C row', 'D row', 'E row', 'F row', 'G row'].map(n => ex(n, { sets: 5, rest: 120, work: 60 })))]).ctx, ask({ minutes }));
    assert.ok(r.minutes <= minutes * 1.1 + 1, minutes + ' got ' + r.minutes); assert.ok(r.exercises.length >= 3);
  }
});
test('swap gives one new exercise that is not already there', async () => {
  const s = setup([reply(['Plank']), reply(['Dead bug'])]), r = await w.planWorkout(s.ctx, ask({ swap: 'Sit-ups', current: ['Sit-ups', 'Plank'], no: ['Crunches'] }));
  assert.equal(r.exercise.name, 'Dead bug'); assert.equal(r.left, 59);
});
test('odd numbers and choices are tidied, and Plus is required', async () => {
  const s = setup([reply([ex('Row', { sets: 99, rest: -5, reps: '' }), 'Plank', 'Plank', 'Bridge'])]), r = await w.planWorkout(s.ctx, ask({ minutes: 999, kit: 'Tank' }));
  assert.equal(names(r).length, 3); assert.ok(r.exercises[0].sets <= 6); assert.equal(JSON.parse(s.calls[0].messages[0].content).minutes, 30);
  const n = setup([], { plus: false }); await assert.rejects(w.planWorkout(n.ctx, ask()), { code: 'permission-denied' }); assert.equal(n.calls.length, 0);
});
