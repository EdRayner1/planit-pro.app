// Planit Pro's server code: Stripe checkout, "Manage subscription", listening for Stripe, planning weeks, meals and workouts with AI, and notifications.
// The Stripe and Claude keys live in Firebase's secret store. Never put them in this file.
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const Stripe = require('stripe');
const { Anthropic } = require('@anthropic-ai/sdk');
const billing = require('./billing');
const planner = require('./planner');
const meals = require('./meals');
const workouts = require('./workouts');
const notify = require('./notify');

initializeApp();
const STRIPE_KEY = defineSecret('STRIPE_KEY');
const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');
const ANTHROPIC_KEY = defineSecret('ANTHROPIC_KEY');
const base = { region: 'europe-west2', maxInstances: 5 };
const cors = ['https://planit-pro.app', 'https://www.planit-pro.app'];

const context = () => {
  const key = STRIPE_KEY.value().trim();
  return { stripe: new Stripe(key), db: getFirestore(), mode: billing.modeOf(key) };
};

const forUser = fn => onCall({ ...base, cors, secrets: [STRIPE_KEY] }, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  try {
    return await fn(context(), { uid: req.auth.uid, email: req.auth.token.email, interval: req.data && req.data.interval, cancel: !!req.data && req.data.cancel === true });
  } catch (e) {
    if (e instanceof billing.BillingError) throw new HttpsError(e.code, e.message);
    logger.error('Payment request failed', { type: e.type, code: e.code, reason: e.message });
    throw new HttpsError('internal', 'Something went wrong. Please try again in a minute.');
  }
});

exports.createCheckout = forUser(billing.createCheckout);
exports.createPortal = forUser(billing.createPortal);

// TESTERS (in functions/.env, not in GitHub) lists the accounts that may use AI on a test subscription
const withAI = (fn, wait) => onCall({ ...base, cors, secrets: [ANTHROPIC_KEY], timeoutSeconds: 120 }, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  try {
    const ai = new Anthropic({ apiKey: ANTHROPIC_KEY.value().trim(), timeout: wait, maxRetries: 1 });
    const testers = (process.env.TESTERS || '').split(',').map(x => x.trim()).filter(Boolean);
    return await fn({ ai, db: getFirestore(), testers }, { uid: req.auth.uid, data: req.data });
  } catch (e) {
    if (e instanceof billing.BillingError) throw new HttpsError(e.code, e.message);
    // Never log what the person wrote
    logger.error('Planning failed', { type: e.name, status: e.status, reason: e.status ? String(e.message).slice(0, 300) : e.name });
    throw new HttpsError('internal', 'Couldn’t plan that just now. Please try again in a minute.');
  }
});
exports.planWeek = withAI(planner.planWeek, 25000);
exports.planMeals = withAI(meals.planMeals, 45000);
exports.planWorkout = withAI(workouts.planWorkout, 30000);

exports.notify = onCall({ ...base, cors }, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  try {
    return await notify.notify({ db: getFirestore(), messaging: getMessaging(), log: logger.warn }, { uid: req.auth.uid, data: req.data });
  } catch (e) {
    if (e instanceof billing.BillingError) throw new HttpsError(e.code, e.message);
    logger.error('Notification request failed', { code: e.code, reason: String(e.message).slice(0, 300) });
    throw new HttpsError('internal', 'Something went wrong. Please try again in a minute.');
  }
});

exports.stripeWebhook = onRequest({ ...base, secrets: [STRIPE_KEY, STRIPE_WEBHOOK_SECRET] }, async (req, res) => {
  if (req.method !== 'POST') { res.status(405).send('POST only'); return; }
  const ctx = context();
  let event;
  // Only messages signed by Stripe get past this point
  try {
    event = ctx.stripe.webhooks.constructEvent(req.rawBody, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET.value().trim());
  } catch (e) { res.status(400).send('Bad signature'); return; }
  try {
    await billing.handleEvent(ctx, event);
    res.json({ received: true });
  } catch (e) {
    // A 500 makes Stripe send the message again later
    logger.error('Webhook failed', { event: event.id, type: event.type, reason: e.message });
    res.status(500).send('Try again');
  }
});
