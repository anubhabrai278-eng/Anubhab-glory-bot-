// Google login + eSewa payments (admin approves, 20 credits added).
// ENV: ADMIN_EMAILS (comma list), JWT_SECRET, FIREBASE_DB_URL,
//      FIREBASE_SERVICE_ACCOUNT (service-account JSON as one line), TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID (optional alerts)
const express = require('express'), crypto = require('crypto'), path = require('path');
const fbAdmin = require('firebase-admin'), jwt = require('jsonwebtoken'), cookieParser = require('cookie-parser');

const PRICE = 150, CREDITS = 20;
const ADMINS = (process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
let db = null;
try {
  const missing = ['FIREBASE_SERVICE_ACCOUNT', 'FIREBASE_DB_URL', 'JWT_SECRET'].filter(k => !process.env[k]);
  if (missing.length) throw new Error('missing env vars: ' + missing.join(', '));
  if (!fbAdmin.apps.length) fbAdmin.initializeApp({
    credential: fbAdmin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    databaseURL: process.env.FIREBASE_DB_URL });
  db = fbAdmin.database();
} catch (e) { console.error('[payments] DISABLED -', e.message); }

// ONE place to connect your existing credit storage:
async function grantCredits(uid, n) { await db.ref(`users/${uid}/credits`).transaction(c => (c || 0) + n); }

const fail = (s, e, c = 400) => s.status(c).json({ ok: false, error: e });
const isAdm = u => ADMINS.includes((u.email || '').toLowerCase());
const ping = t => process.env.TELEGRAM_BOT_TOKEN && fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: t }) }).catch(() => {});

async function auth(q, s, next) {
  try {
    const { sub } = jwt.verify(q.cookies.sid || '', process.env.JWT_SECRET);
    const snap = await db.ref(`users/${sub}`).get();
    if (!snap.exists()) throw 0;
    q.user = { sub, ...snap.val() }; next();
  } catch { fail(s, 'Sign in with Google first', 401); }
}
const adminOnly = (q, s, next) => isAdm(q.user) ? next() : fail(s, 'Admin only', 403);

function mount(app) {
  if (!db) { app.use(['/api/pay', '/api/admin/pay', '/api/auth/google'], (q, s) => fail(s, 'Payments are not set up on the server yet.', 503)); return; }
  const r = express.Router(), json = express.json({ limit: '20kb' }), big = express.json({ limit: '700kb' });
  r.use(cookieParser());

  r.get('/assets/esewa-qr.jpg', (q, s) => s.sendFile(path.join(__dirname, 'esewa-qr.jpg')));
  r.get('/api/pay/config', (q, s) => s.json({ ok: true, price: PRICE, credits: CREDITS }));

  r.post('/api/auth/google', json, async (q, s) => {
    try {
      const p = await fbAdmin.auth().verifyIdToken(String(q.body.credential || ''));   // Firebase Google sign-in token
      if (!p.email) throw 0;
      const ref = db.ref(`users/${p.uid}`), snap = await ref.get();
      const base = { name: p.name || '', email: p.email, picture: p.picture || '', last_login: Date.now() };
      if (snap.exists()) await ref.update(base); else await ref.set({ ...base, credits: 0, created: Date.now() });
      s.cookie('sid', jwt.sign({ sub: p.uid }, process.env.JWT_SECRET, { expiresIn: '30d' }),
        { httpOnly: true, secure: true, sameSite: 'none', maxAge: 30 * 864e5 });
      s.json({ ok: true });
    } catch { fail(s, 'Google sign-in failed. Try again.', 401); }
  });

  // Same shape the dashboard/admin already read. Password users (no Google cookie) fall through to your old handler.
  r.get('/api/auth/me', (q, s, next) => q.cookies.sid ? auth(q, s, () =>
    s.json({ ok: true, username: q.user.name || q.user.email, email: q.user.email, credits: q.user.credits || 0, is_admin: isAdm(q.user) })) : next());
  r.post('/api/auth/logout', (q, s, next) => q.cookies.sid ? (s.clearCookie('sid'), s.json({ ok: true })) : next());

  r.post('/api/pay/submit', auth, big, async (q, s) => {
    const b = q.body || {}, u = q.user;
    const txn = String(b.txn || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(b.shot || '');
    const sender = String(b.name || '').trim().slice(0, 60), phone = String(b.phone || '').replace(/\D/g, '');
    if (txn.length < 6 || txn.length > 30) return fail(s, 'Enter the eSewa transaction ID (6 to 30 letters or numbers).');
    if (!sender || !/^9\d{9}$/.test(phone)) return fail(s, 'Enter the sender name and a 10-digit eSewa number.');
    if (!m || m[1].length > 600000) return fail(s, 'Upload the payment screenshot.');
    let pending = 0;
    (await db.ref('payments').orderByChild('uid').equalTo(u.sub).get()).forEach(c => { if (c.val().status === 'pending') pending++; });
    if (pending >= 3) return fail(s, 'You have 3 payments waiting. Wait for approval first.');
    const hash = 'h_' + crypto.createHash('sha256').update(m[1]).digest('hex').slice(0, 40);
    if (!(await db.ref(`pay_index/${txn}`).transaction(v => v ? undefined : u.sub)).committed) return fail(s, 'This transaction ID was already submitted.');
    if (!(await db.ref(`pay_index/${hash}`).transaction(v => v ? undefined : u.sub)).committed) {
      await db.ref(`pay_index/${txn}`).remove(); return fail(s, 'This screenshot was already submitted.');
    }
    const ref = db.ref('payments').push();
    await ref.set({ uid: u.sub, name: u.name, email: u.email, picture: u.picture, txn, sender, phone,
      amount: PRICE, credits: CREDITS, status: 'pending', created: Date.now() });
    await db.ref(`payment_shots/${ref.key}`).set(m[1]);
    ping(`New eSewa payment\nGoogle: ${u.name} (${u.email})\nSender: ${sender} ${phone}\nTxn: ${txn}\nRs ${PRICE} for ${CREDITS} credits`);
    s.json({ ok: true, id: ref.key });
  });

  r.get('/api/pay/mine', auth, async (q, s) => {
    const out = [];
    (await db.ref('payments').orderByChild('uid').equalTo(q.user.sub).get()).forEach(c => {
      const v = c.val(); out.push({ id: c.key, txn: v.txn, status: v.status, created: v.created, reason: v.reason || '' }); });
    s.json({ ok: true, payments: out.sort((a, b) => b.created - a.created).slice(0, 10) });
  });

  r.get('/api/admin/pay/list', auth, adminOnly, async (q, s) => {
    const st = q.query.status || 'pending', out = [];
    (await db.ref('payments').get()).forEach(c => { if (st === 'all' || c.val().status === st) out.push({ id: c.key, ...c.val() }); });
    s.json({ ok: true, payments: out.sort((a, b) => b.created - a.created).slice(0, 200) });
  });
  r.get('/api/admin/pay/:id/shot', auth, adminOnly, async (q, s) => {
    const v = (await db.ref(`payment_shots/${q.params.id}`).get()).val();
    v ? s.type('jpeg').send(Buffer.from(v, 'base64')) : s.sendStatus(404);
  });
  r.post('/api/admin/pay/:id/:act(approve|reject)', auth, adminOnly, json, async (q, s) => {
    const ref = db.ref(`payments/${q.params.id}`), ok = q.params.act === 'approve';
    const t = await ref.transaction(p => p && p.status === 'pending' ? { ...p, status: ok ? 'approved' : 'rejected',
      reason: ok ? '' : String(q.body.reason || 'Payment not found').slice(0, 100), by: q.user.email, decided: Date.now() } : undefined);
    if (!t.committed) return fail(s, 'Already handled, or payment not found.');
    if (ok) {
      const p = t.snapshot.val();
      try { await grantCredits(p.uid, p.credits); }
      catch (e) { await ref.update({ status: 'pending' }); return fail(s, 'Could not add credits. Try again.', 500); }
    }
    s.json({ ok: true });
  });

  app.use(r);
}
module.exports = mount; mount.auth = auth; mount.grantCredits = grantCredits;
