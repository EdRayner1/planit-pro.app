// Planit Pro Plus: the payment logic, kept apart from Firebase so it can be tested on its own.
// customers/{uid} : Stripe customer ids (server only)
// plans/{uid}     : whether the person has Plus (they can read it, only the server writes it)
const TRIAL_DAYS = 7;
const SITE = 'https://planit-pro.app/';
// past_due keeps Plus on while Stripe retries a failed card
const PLUS = ['active', 'trialing', 'past_due'];
const OPEN = [...PLUS, 'unpaid', 'paused'];

class BillingError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const modeOf = key => /^(sk|rk)_live_/.test(key) ? 'live' : 'test';
const priceName = p => (p.nickname || '').trim().toLowerCase();

// Prices are matched by their Stripe description. Archiving the founding prices ends that offer.
async function findPrice(stripe, interval) {
  const word = interval === 'year' ? 'yearly' : 'monthly';
  const { data } = await stripe.prices.list({ active: true, type: 'recurring', currency: 'gbp', limit: 100 });
  const get = kind => data.find(p => priceName(p) === kind + ' ' + word && p.recurring.interval === interval && p.recurring.interval_count === 1);
  const price = get('founding') || get('standard');
  if (!price) throw new BillingError('failed-precondition', 'That plan isn’t available right now.');
  return price;
}

async function getCustomer({ stripe, db, mode }, uid, email) {
  const ref = db.collection('customers').doc(uid);
  const saved = (await ref.get()).data();
  if (saved && saved[mode]) return saved[mode];
  const c = await stripe.customers.create(
    { ...(email ? { email } : {}), metadata: { uid } },
    { idempotencyKey: 'planit-customer-' + mode + '-' + uid });
  await ref.set({ [mode]: c.id }, { merge: true });
  return c.id;
}

async function createCheckout(ctx, { uid, email, interval }) {
  if (interval !== 'month' && interval !== 'year') throw new BillingError('invalid-argument', 'Choose monthly or yearly.');
  const { stripe } = ctx;
  const price = await findPrice(stripe, interval);
  const customer = await getCustomer(ctx, uid, email);
  // "incomplete" is a first payment that never went through: it doesn't block another try or use up the trial
  const subs = (await stripe.subscriptions.list({ customer, status: 'all', limit: 100 })).data.filter(s => !s.status.startsWith('incomplete'));
  if (subs.some(s => OPEN.includes(s.status)))
    throw new BillingError('already-exists', 'You already have a Plus subscription. Use Manage subscription in your account.');
  // Close earlier unfinished checkouts, so two tabs can't lead to two subscriptions
  const open = (await stripe.checkout.sessions.list({ customer, status: 'open', limit: 100 })).data;
  for (const s of open) await stripe.checkout.sessions.expire(s.id);
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    client_reference_id: uid,
    line_items: [{ price: price.id, quantity: 1 }],
    billing_address_collection: 'required',
    customer_update: { address: 'auto', name: 'auto' },
    // One free trial per person
    subscription_data: { metadata: { uid }, ...(subs.length ? {} : { trial_period_days: TRIAL_DAYS }) },
    success_url: SITE + '?plus=done#pricing',
    cancel_url: SITE + '?plus=cancelled#pricing',
  });
  return { url: session.url };
}

// cancel: true opens Stripe's cancel page directly and comes back here afterwards. Otherwise it opens the full "manage" page.
async function createPortal({ stripe, db, mode }, { uid, cancel }) {
  const saved = (await db.collection('customers').doc(uid).get()).data();
  if (!saved || !saved[mode]) throw new BillingError('not-found', 'You don’t have a subscription yet.');
  const customer = saved[mode];
  let flow = {};
  if (cancel) {
    const subs = (await stripe.subscriptions.list({ customer, status: 'all', limit: 100 })).data;
    const s = subs.find(x => PLUS.includes(x.status) && !x.cancel_at_period_end && !x.cancel_at);
    if (!s) throw new BillingError('failed-precondition', 'Your subscription is already cancelled.');
    flow = { flow_data: {
      type: 'subscription_cancel',
      subscription_cancel: { subscription: s.id },
      after_completion: { type: 'redirect', redirect: { return_url: SITE + '?plus=ended#signin' } },
    } };
  }
  const session = await stripe.billingPortal.sessions.create({ customer, return_url: SITE + '#signin', ...flow });
  return { url: session.url };
}

function planFrom(subs, mode) {
  const best = PLUS.map(st => subs.find(s => s.status === st)).find(Boolean) || null;
  if (!best) return { plus: false, mode, status: subs.length ? subs[0].status : 'none', interval: null, amount: null, founding: false, until: null, ending: false };
  const item = best.items.data[0];
  return {
    plus: true, mode, status: best.status,
    interval: item.price.recurring.interval,
    amount: item.price.unit_amount || null,
    founding: priceName(item.price).startsWith('founding'),
    until: item.current_period_end * 1000,
    ending: !!(best.cancel_at_period_end || best.cancel_at),
  };
}

// Reads the current state from Stripe rather than trusting the message, so late or repeated messages do no harm.
// The transaction makes two messages for one person take turns.
async function syncPlan({ stripe, db, mode }, customer) {
  const c = await stripe.customers.retrieve(customer);
  const uid = c && !c.deleted && c.metadata && c.metadata.uid;
  if (!uid) return null;
  const ref = db.collection('plans').doc(uid);
  return db.runTransaction(async tx => {
    await tx.get(ref);
    const subs = (await stripe.subscriptions.list({ customer, status: 'all', limit: 100 })).data;
    const plan = { ...planFrom(subs, mode), updated: Date.now() };
    tx.set(ref, plan);
    return plan;
  });
}

async function handleEvent(ctx, event) {
  if (event.livemode !== (ctx.mode === 'live')) return null;
  if (!event.type.startsWith('customer.subscription.')) return null;
  const c = event.data.object.customer;
  return syncPlan(ctx, typeof c === 'string' ? c : c.id);
}

module.exports = { BillingError, TRIAL_DAYS, modeOf, createCheckout, createPortal, handleEvent, planFrom };
