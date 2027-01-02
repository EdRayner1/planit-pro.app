// Notifications: turning them on or off for a device, and sending a test. Kept apart from Firebase so it can be tested on its own.
// Messages go straight to the phone or browser maker's own push service (Apple, Google, Mozilla or Microsoft).
// devices/{id}   : a device's push address and which account it belongs to (server only)
// config/webpush : this server's key pair, made the first time it's needed (server only). Changing it signs every device out
const { createHash } = require('crypto');
const { BillingError } = require('./billing');

const MAX_DEVICES = 10, TESTS_A_DAY = 10;
// Only real push services, so the server can't be made to call any other address
const HOSTS = [/^[a-z0-9-]+\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9.-]+\.notify\.windows\.com$/];
const idOf = address => createHash('sha256').update(address).digest('base64url');
const bad = () => new BillingError('invalid-argument', 'Reload the page and try again.');

function address(v) {
  if (typeof v !== 'string' || v.length > 1500) throw bad();
  let u; try { u = new URL(v); } catch (e) { throw bad(); }
  if (u.protocol !== 'https:' || u.port || u.username || !HOSTS.some(h => h.test(u.hostname))) throw bad();
  return v;
}
const part = v => { if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{16,120}=*$/.test(v)) throw bad(); return v; };
const cleanSub = s => ({ endpoint: address(s && s.endpoint), keys: { p256dh: part(s.keys && s.keys.p256dh), auth: part(s.keys && s.keys.auth) } });

// If two people arrive at once, only the first pair made is kept
async function keys({ db, push }) {
  const ref = db.collection('config').doc('webpush'), have = (await ref.get()).data();
  if (have) return have;
  const made = push.generateVAPIDKeys();
  return db.runTransaction(async tx => { const d = (await tx.get(ref)).data(); if (d) return d; tx.set(ref, made); return made; });
}

async function turnOn(db, uid, data, now) {
  const sub = cleanSub(data.sub), id = idOf(sub.endpoint), all = db.collection('devices');
  const mine = (await all.where('uid', '==', uid).get()).docs.filter(d => d.id !== id);
  // Keep the newest few, and drop any without an address. Writing a device again moves it to whoever is signed in on it now
  const ok = mine.filter(d => d.data().sub).sort((a, b) => b.data().at - a.data().at).slice(0, MAX_DEVICES - 1);
  await Promise.all(mine.filter(d => !ok.includes(d)).map(d => d.ref.delete()));
  await all.doc(id).set({ uid, at: now, sub }, { merge: true });
  return { on: true };
}

async function turnOff(db, uid, data) {
  const ref = db.collection('devices').doc(idOf(address(data.address))), d = (await ref.get()).data();
  if (d && d.uid === uid) await ref.delete();
  return { on: false };
}

// sw.js turns this into the notification people see
async function send(ctx, sub, { title, body, go = 'week', tag = 'planit' }) {
  const k = await keys(ctx);
  await ctx.push.sendNotification(sub, JSON.stringify({ data: { title, body, go, tag } }), {
    TTL: 3600, urgency: 'high', timeout: 10000,
    vapidDetails: { subject: 'https://planit-pro.app', publicKey: k.publicKey, privateKey: k.privateKey },
  });
}

async function sendTest(ctx, uid, data, now) {
  const { db, log = () => {} } = ctx, ref = db.collection('devices').doc(idOf(address(data.address))), day = new Date(now).toISOString().slice(0, 10);
  const sub = await db.runTransaction(async tx => {
    const d = (await tx.get(ref)).data();
    if (!d || d.uid !== uid || !d.sub) throw new BillingError('not-found', 'Turn notifications on for this device first.');
    const n = d.day === day ? d.n : 0;
    if (n >= TESTS_A_DAY) throw new BillingError('resource-exhausted', 'That’s enough tests for today. Try again tomorrow.');
    tx.set(ref, { ...d, day, n: n + 1 });
    return d.sub;
  });
  try {
    await send(ctx, sub, { title: 'It works!', body: 'Notifications are on for this device.', go: 'notify', tag: 'test' });
  } catch (e) {
    // The push service's own reason, without saying whose device it was
    const why = (e.statusCode || e.code || e.name) + ' ' + String(e.body || '').slice(0, 200);
    log('Test notification failed', { service: new URL(sub.endpoint).hostname, why });
    // 404 and 410 mean the phone or browser has closed this address for good
    if (e.statusCode === 404 || e.statusCode === 410) { await ref.delete(); throw new BillingError('not-found', 'This device has stopped accepting notifications. Turn them on again. (' + e.statusCode + ')'); }
    throw new BillingError('unavailable', 'Your device’s notification service refused the message. (' + (e.statusCode || 'no answer') + ')');
  }
  return { sent: true };
}

async function notify(ctx, { uid, data, now = Date.now() }) {
  const d = data || {};
  if (d.action === 'key') return { key: (await keys(ctx)).publicKey };
  if (d.action === 'on') return turnOn(ctx.db, uid, d, now);
  if (d.action === 'off') return turnOff(ctx.db, uid, d);
  if (d.action === 'test') return sendTest(ctx, uid, d, now);
  throw bad();
}

module.exports = { notify, send, idOf, MAX_DEVICES, TESTS_A_DAY };
