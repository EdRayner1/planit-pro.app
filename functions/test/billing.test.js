// Runs the payment logic against a pretend Stripe and database: no network, no real keys.
const { test } = require('node:test');
const assert = require('node:assert');
const Stripe = require('stripe');
const b = require('../billing');

const price = (id, nickname, interval) => ({ id, nickname, unit_amount: 2999, recurring: { interval, interval_count: 1 } });
const PRICES = [price('p1', 'standard monthly', 'month'), price('p2', 'standard yearly', 'year'), price('p3', 'founding monthly', 'month'), price('p4', 'founding yearly', 'year')];
const sub = (status, p = PRICES[2], extra = {}) => ({ status, items: { data: [{ price: p, current_period_end: 2000000000 }] }, ...extra });

function setup({ prices = PRICES, subs = [], open = [] } = {}) {
  const store = {}, calls = { created: 0, expired: [], sessions: [], portal: [] };
  const doc = path => ({ path, get: async () => ({ data: () => store[path] }), set: async (v, o) => { store[path] = o && o.merge ? { ...store[path], ...v } : v; } });
  const db = {
    collection: c => ({ doc: id => doc(c + '/' + id) }),
    runTransaction: fn => fn({ get: r => r.get(), set: (r, v) => { store[r.path] = v; } }),
  };
  const state = { subs, uid: 'ed' };
  const stripe = {
    prices: { list: async () => ({ data: prices }) },
    customers: { create: async () => { calls.created++; return { id: 'cus_1' }; }, retrieve: async () => ({ id: 'cus_1', metadata: { uid: state.uid } }) },
    subscriptions: { list: async () => ({ data: state.subs }) },
    checkout: { sessions: { list: async () => ({ data: open }), expire: async id => calls.expired.push(id), create: async o => { calls.sessions.push(o); return { url: 'https://checkout.test' }; } } },
    billingPortal: { sessions: { create: async o => { calls.portal.push(o); return { url: 'https://portal.test' }; } } },
  };
  return { ctx: { stripe, db, mode: 'test' }, store, calls, state };
}
const buy = (s, interval = 'month') => b.createCheckout(s.ctx, { uid: 'ed', email: 'a@example.test', interval });
const event = (type, livemode = false) => ({ type, livemode, data: { object: { customer: 'cus_1' } } });

test('founding prices are used while they are active', async () => {
  const s = setup(); await buy(s); await buy(s, 'year');
  assert.deepEqual(s.calls.sessions.map(x => x.line_items[0].price), ['p3', 'p4']);
});
test('standard prices take over once founding is archived', async () => {
  const s = setup({ prices: PRICES.slice(0, 2) }); await buy(s); await buy(s, 'year');
  assert.deepEqual(s.calls.sessions.map(x => x.line_items[0].price), ['p1', 'p2']);
});
test('a price with the wrong billing period is never used', async () => {
  await assert.rejects(buy(setup({ prices: [price('bad', 'standard monthly', 'year')] })), { code: 'failed-precondition' });
});
test('first subscription gets a 7 day trial, a returning one does not', async () => {
  const s = setup(); await buy(s);
  assert.equal(s.calls.sessions[0].subscription_data.trial_period_days, 7);
  const r = setup({ subs: [sub('canceled')] }); await buy(r);
  assert.equal(r.calls.sessions[0].subscription_data.trial_period_days, undefined);
  const f = setup({ subs: [sub('incomplete_expired')] }); await buy(f);
  assert.equal(f.calls.sessions[0].subscription_data.trial_period_days, 7);
});
test('someone already subscribed cannot buy twice', async () => {
  for (const st of ['active', 'trialing', 'past_due', 'unpaid', 'paused']) await assert.rejects(buy(setup({ subs: [sub(st)] })), { code: 'already-exists' });
});
test('unfinished checkouts are closed first, and one customer is kept', async () => {
  const s = setup({ open: [{ id: 'cs_old' }] }); await buy(s); await buy(s);
  assert.equal(s.calls.created, 1); assert.equal(s.calls.expired[0], 'cs_old');
});
test('odd billing periods are refused', async () => { await assert.rejects(buy(setup(), 'week'), { code: 'invalid-argument' }); });
test('manage subscription needs a customer', async () => {
  const s = setup();
  await assert.rejects(b.createPortal(s.ctx, { uid: 'ed' }), { code: 'not-found' });
  await buy(s); assert.equal((await b.createPortal(s.ctx, { uid: 'ed' })).url, 'https://portal.test');
  assert.equal(s.calls.portal[0].customer, 'cus_1');
});
test('Cancel Plus opens the cancel page for the running subscription and comes back', async () => {
  const s = setup(); await buy(s);
  s.state.subs = [sub('canceled', PRICES[2], { id: 'old' }), sub('trialing', PRICES[2], { id: 'now' })];
  await b.createPortal(s.ctx, { uid: 'ed', cancel: true });
  const f = s.calls.portal[0].flow_data;
  assert.equal(f.type, 'subscription_cancel'); assert.equal(f.subscription_cancel.subscription, 'now');
  assert.equal(f.after_completion.redirect.return_url, 'https://planit-pro.app/?plus=ended#signin');
  await b.createPortal(s.ctx, { uid: 'ed' }); assert.equal(s.calls.portal[1].flow_data, undefined);
  s.state.subs = [sub('active', PRICES[2], { id: 'now', cancel_at_period_end: true })];
  await assert.rejects(b.createPortal(s.ctx, { uid: 'ed', cancel: true }), { code: 'failed-precondition' });
});
test('Plus switches on, survives a failed card, and switches off', async () => {
  const s = setup(); const go = async st => { s.state.subs = [sub(st)]; await b.handleEvent(s.ctx, event('customer.subscription.updated')); return s.store['plans/ed'].plus; };
  assert.equal(await go('trialing'), true); assert.equal(await go('active'), true); assert.equal(await go('past_due'), true);
  assert.equal(await go('unpaid'), false); assert.equal(await go('canceled'), false); assert.equal(await go('incomplete'), false);
});
test('plan details are saved, and cancelling keeps Plus until the end date', async () => {
  const p = b.planFrom([sub('canceled'), sub('active', PRICES[3], { cancel_at_period_end: true })], 'test');
  assert.deepEqual(p, { plus: true, mode: 'test', status: 'active', interval: 'year', amount: 2999, founding: true, until: 2000000000000, ending: true });
});
test('unrelated, unknown and wrong-mode messages change nothing', async () => {
  const s = setup({ subs: [sub('active')] });
  await b.handleEvent(s.ctx, event('invoice.paid')); await b.handleEvent(s.ctx, event('customer.subscription.created', true));
  s.state.uid = undefined; await b.handleEvent(s.ctx, event('customer.subscription.created'));
  assert.deepEqual(s.store, {});
});
test('test and live keys are told apart', () => {
  assert.deepEqual(['sk_live_x', 'rk_live_x', 'sk_test_x', 'rk_test_x'].map(b.modeOf), ['live', 'live', 'test', 'test']);
});

// The real web address handler, with real Stripe signature checking
test('the webhook rejects unsigned and tampered messages', async () => {
  process.env.STRIPE_KEY = 'rk_test_pretend'; process.env.STRIPE_WEBHOOK_SECRET = 'whsec_pretend';
  process.env.GCLOUD_PROJECT = 'demo-planit';
  const { stripeWebhook, createCheckout } = require('../index');
  const send = (body, sig, method = 'POST') => new Promise(done => {
    const res = { code: 200, status(c) { this.code = c; return this; }, send() { done(this.code); }, json() { done(this.code); }, on() {}, setHeader() {}, getHeader() {} };
    stripeWebhook({ method, rawBody: Buffer.from(body), headers: { 'stripe-signature': sig }, header() {} }, res);
  });
  const body = JSON.stringify({ id: 'evt_1', object: 'event', type: 'invoice.paid', livemode: false, data: { object: {} } });
  const sig = new Stripe('sk_test_x').webhooks.generateTestHeaderString({ payload: body, secret: 'whsec_pretend' });
  assert.equal(await send(body, sig), 200);
  assert.equal(await send(body.replace('paid', 'fake'), sig), 400);
  assert.equal(await send(body, undefined), 400);
  assert.equal(await send(body, sig, 'GET'), 405);
  await assert.rejects(createCheckout.run({ data: { interval: 'month' } }), { code: 'unauthenticated' });
});
