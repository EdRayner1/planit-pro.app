// Runs the meal logic against a pretend AI and database: no network, no cost.
const { test } = require('node:test');
const assert = require('node:assert');
const m = require('../meals');

const WEEK = { lists: {}, days: Array(7).fill({ slots: [{ time: '18:00', name: 'Dinner' }], events: [] }) };
const meal = (day, dinner, items = ['onions'], why = '') => ({ day, dinner, why, ingredients: items.map(item => ({ item, amount: 2, unit: '' })) });
const reply = (meals, skipped = []) => ({ meals, skipped, note: '' });
function setup(replies, plan = { plus: true, mode: 'live', status: 'active' }) {
  const store = { 'plans/u': plan }, calls = [];
  const db = { collection: c => ({ doc: id => ({ path: c + '/' + id, get: async () => ({ data: () => store[c + '/' + id] }) }) }),
    runTransaction: fn => fn({ get: r => r.get(), set: (r, v) => { store[r.path] = v; } }) };
  const ai = { messages: { create: async o => { const r = replies[calls.length]; calls.push(o); if (r instanceof Error) throw r; return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(r) }], usage: { input_tokens: 1, output_tokens: 1 } }; } } };
  return { ctx: { ai, db, testers: [] }, store, calls };
}
const ask = (over = {}) => ({ uid: 'u', data: { days: [0, 1], people: 2, style: 'No preference', avoid: '', extra: '', others: [], week: WEEK, ...over } });
const bad = (avoid, items, style = '') => !!m.hasAvoided({ dinner: 'Dish', ingredients: items.map(item => ({ item })) }, m.avoidWords(avoid, style));

test('a plan comes back with amounts written out, and counts once', async () => {
  const s = setup([{ meals: [{ day: 0, dinner: 'Chilli', why: 'Quick', ingredients: [{ item: 'beef mince', amount: 500, unit: 'g' }, { item: 'kidney beans, drained', amount: 2, unit: 'tin' }, { item: 'onion', amount: 1, unit: '' }] }], skipped: [{ day: 1, why: 'Out' }], note: '' }]);
  const r = await m.planMeals(s.ctx, ask());
  assert.equal(r.meals[0].ing, '500 g beef mince, 2 tins kidney beans drained, 1 onion');
  assert.deepEqual(r.skipped, [{ day: 1, why: 'Out' }]); assert.equal(r.left, 59); assert.equal(r.test, undefined);
});
test('amounts read naturally', async () => {
  const items = [['onion', 2, ''], ['tomato', 3, ''], ['egg', 1, ''], ['pak choi', 2, ''], ['potatoes', 1200, 'g'], ['vegetable stock', 1000, 'ml'], ['tinned tuna', 2, 'tin'], ['parsley', 0, ''], ['halloumi', 225, 'pack'], ['onions', 1, ''], ['tbsp dried oregano', 1, 'tsp'], ['asparagus', 1, '']];
  const r = await m.planMeals(setup([{ meals: [{ day: 0, dinner: 'X', why: 'Quick.', ingredients: items.map(([item, amount, unit]) => ({ item, amount, unit })) }], skipped: [], note: '' }]).ctx, ask());
  assert.equal(r.meals[0].ing, '2 onions, 3 tomatoes, 1 egg, 2 pak choi, 1.2 kg potatoes, 1 l vegetable stock, 2 tins tuna, parsley, 225 g halloumi, 1 onion, 1 tsp dried oregano, 1 asparagus'); assert.equal(r.meals[0].why, 'Quick');
});
test('avoided foods are caught, including common groups and plurals', () => {
  for (const [a, i] of [['nuts', 'cashews'], ['I am allergic to shellfish', 'king prawns'], ['dairy', 'cheddar cheese'], ['no mushrooms', 'chestnut mushroom'], ['mushroom and olives', 'black olives'],
    ['gluten', 'dried spaghetti'], ['gluten', 'soy sauce'], ['egg', 'mayonnaise'], ['fish', 'anchovies'], ['blue cheese', 'blue cheese'], ['tomatoes', 'tomato purée'], ['sesame', 'tahini'], ['pork', 'smoked bacon'], ['nut-free', 'peanut butter'], ['crème fraîche', 'creme fraiche'], ['Coeliac', 'flour tortillas'], ['any nuts, please', 'basil pesto'], ['shellfish', 'Thai green curry paste'], ['gluten', 'pork sausages'], ['gluten', 'egg noodles'], ['celery', 'vegetable stock'], ['gluten', 'corn tortillas and flour tortillas'], ['fish', 'fish pie mix']])
    assert.ok(bad(a, [i]), a + ' should catch ' + i);
  assert.ok(bad('', ['chicken stock'], 'Vegetarian')); assert.ok(bad('', ['eggs'], 'Vegan')); assert.ok(!bad('', ['eggs'], 'Vegetarian'));
});
test('foods that only sound alike are allowed', () => {
  for (const [a, i] of [['dairy', 'coconut milk'], ['dairy', 'butter beans'], ['dairy', 'butternut squash'], ['nuts', 'coconut milk'], ['nuts', 'nutmeg'], ['gluten', 'gluten-free pasta'], ['egg', 'eggplant'], ['dairy', 'dairy-free cheese'], ['gluten', 'rice noodles'], ['gluten', 'corn tortillas'], ['gluten', 'gram flour'], ['gluten', "shepherd's pie"], ['shellfish', 'tikka curry paste'], ['', 'anything']])
    assert.ok(!bad(a, [i]), a + ' should allow ' + i);
  assert.ok(!bad('', ['vegetarian sausages'], 'Vegetarian')); assert.ok(bad('nuts', ['gluten-free almond flour']));
});
test('a meal with an avoided food is replaced, never shown', async () => {
  const s = setup([reply([meal(0, 'Prawn curry', ['king prawns']), meal(1, 'Chilli')]), reply([meal(0, 'Dal', ['red lentils'])])]);
  const r = await m.planMeals(s.ctx, ask({ avoid: 'shellfish' }));
  assert.deepEqual(r.meals.map(x => x.dinner), ['Dal', 'Chilli']); assert.equal(s.calls.length, 2); assert.equal(s.store['usage/u'].n, 1);
});
test('if the replacement is no better, or fails, the day is left empty', async () => {
  for (const second of [reply([meal(0, 'Prawn linguine', ['prawns'])]), new Error('down')]) {
    const r = await m.planMeals(setup([reply([meal(0, 'Prawn curry', ['king prawns']), meal(1, 'Chilli')]), second]).ctx, ask({ avoid: 'shellfish' }));
    assert.deepEqual(r.meals.map(x => x.dinner), ['Chilli']); assert.equal(r.skipped[0].day, 0);
  }
});
test('a forgotten day is asked for again', async () => {
  const s = setup([reply([meal(0, 'Chilli')]), reply([meal(1, 'Dal')])]), r = await m.planMeals(s.ctx, ask());
  assert.deepEqual(r.meals.map(x => x.dinner), ['Chilli', 'Dal']); assert.deepEqual(JSON.parse(s.calls[1].messages[0].content).plan_days, [{ day: 1, name: 'Tuesday' }]); assert.equal(r.left, 59);
});
test('one answer to a one-day swap counts even with the wrong day number', async () => {
  const s = setup([reply([meal(2, 'Dal')])]), r = await m.planMeals(s.ctx, ask({ days: [1] }));
  assert.deepEqual(r.meals.map(x => [x.day, x.dinner]), [[1, 'Dal']]); assert.equal(s.calls.length, 1);
});
test('a dish name is judged by what is in it', () => {
  const h = (dinner, items) => !!m.hasAvoided({ dinner, ingredients: items.map(item => ({ item })) }, m.avoidWords('gluten', ''));
  assert.ok(!h('Prawn noodle stir-fry', ['rice noodles'])); assert.ok(h('Prawn noodle stir-fry', ['prawns'])); assert.ok(h('Noodle stir-fry', ['rice noodles', 'soy sauce'])); assert.ok(h('Noodle stir-fry', ['egg noodles', 'gluten-free soy sauce']));
});
test('leftovers of a refused dinner go too', async () => {
  const r = await m.planMeals(setup([reply([meal(0, 'Prawn curry', ['prawns']), meal(1, 'Leftover curry', [])]), reply([meal(0, 'Dal', ['lentils'])])]).ctx, ask({ avoid: 'shellfish' }));
  assert.deepEqual(r.meals.map(x => x.dinner), ['Dal']); assert.equal(r.skipped[0].day, 1);
});
test('only the days asked for come back, once each', async () => {
  const r = await m.planMeals(setup([reply([meal(0, 'A'), meal(0, 'B'), meal(5, 'C'), meal(1, 'D')])]).ctx, ask());
  assert.deepEqual(r.meals.map(x => x.dinner), ['A', 'D']);
});
test('no days, or no Plus, stops before the AI', async () => {
  const a = setup([]); await assert.rejects(m.planMeals(a.ctx, ask({ days: [9, 'x'] })), { code: 'invalid-argument' });
  const b = setup([], { plus: false }); await assert.rejects(m.planMeals(b.ctx, ask()), { code: 'permission-denied' });
  assert.equal(a.calls.length + b.calls.length, 0);
});
test('a failure or an empty plan is given back', async () => {
  const a = setup([new Error('down')]); await assert.rejects(m.planMeals(a.ctx, ask())); assert.equal(a.store['usage/u'].n, 0);
  const b = setup([reply([], [{ day: 0, why: 'Away' }, { day: 1, why: 'Away' }])]); assert.equal((await m.planMeals(b.ctx, ask())).left, 60);
});
