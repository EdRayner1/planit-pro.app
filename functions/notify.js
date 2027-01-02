// Notifications: turning them on or off for a device, and sending a test. Kept apart from Firebase so it can be tested on its own.
// devices/{id} : which account a device belongs to (server only). The id is Firebase's own name for that device.
const { BillingError } = require('./billing');

const MAX_DEVICES = 10, TESTS_A_DAY = 10;
const ID = /^[A-Za-z0-9_-]{20,40}$/;
const GONE = ['messaging/installation-id-not-registered', 'messaging/registration-token-not-registered'];

// The app's service worker (sw.js) turns this into the notification people see
const message = (id, { title, body, go = 'week', tag = 'planit', ttl = 3600 }) =>
  ({ fid: id, data: { title, body, go, tag }, webpush: { headers: { TTL: String(ttl), Urgency: 'high' } } });

async function turnOn(db, uid, id, now) {
  const all = db.collection('devices'), mine = (await all.where('uid', '==', uid).get()).docs.filter(d => d.id !== id);
  // Keep the newest few. Writing the device again moves it to whoever is signed in on it now
  const old = mine.sort((a, b) => b.data().at - a.data().at).slice(MAX_DEVICES - 1);
  await Promise.all(old.map(d => d.ref.delete()));
  await all.doc(id).set({ uid, at: now }, { merge: true });
  return { on: true };
}

async function turnOff(db, uid, id) {
  const ref = db.collection('devices').doc(id), d = (await ref.get()).data();
  if (d && d.uid === uid) await ref.delete();
  return { on: false };
}

async function sendTest({ db, messaging, log = () => {} }, uid, id, now) {
  const ref = db.collection('devices').doc(id), day = new Date(now).toISOString().slice(0, 10);
  await db.runTransaction(async tx => {
    const d = (await tx.get(ref)).data();
    if (!d || d.uid !== uid) throw new BillingError('not-found', 'Turn notifications on for this device first.');
    const n = d.day === day ? d.n : 0;
    if (n >= TESTS_A_DAY) throw new BillingError('resource-exhausted', 'That’s enough tests for today. Try again tomorrow.');
    tx.set(ref, { ...d, day, n: n + 1 });
  });
  try {
    await messaging.send(message(id, { title: 'It works!', body: 'Notifications are on for this device.', go: 'notify', tag: 'test' }));
  } catch (e) {
    // Google's exact reason, without saying whose device it was
    log('Test notification failed', { code: e.code, reason: String(e.message).slice(0, 300), answer: JSON.stringify((e.httpResponse && e.httpResponse.data) || '').slice(0, 800) });
    if (!GONE.includes(e.code)) throw e;
    // The person removed the app or blocked notifications, so this device can't be reached any more
    await ref.delete();
    throw new BillingError('not-found', 'This device has stopped accepting notifications. Turn them on again.');
  }
  return { sent: true };
}

async function notify(ctx, { uid, data, now = Date.now() }) {
  const { action, id } = data || {};
  if (typeof id !== 'string' || !ID.test(id)) throw new BillingError('invalid-argument', 'Reload the page and try again.');
  if (action === 'on') return turnOn(ctx.db, uid, id, now);
  if (action === 'off') return turnOff(ctx.db, uid, id);
  if (action === 'test') return sendTest(ctx, uid, id, now);
  throw new BillingError('invalid-argument', 'Reload the page and try again.');
}

module.exports = { notify, message, MAX_DEVICES, TESTS_A_DAY };
