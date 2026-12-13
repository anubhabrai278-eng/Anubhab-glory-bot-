const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const app = express();
app.set('trust proxy', 1);
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));

const PORT = process.env.PORT || 3000;
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const FIREBASE_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyBB_Ixpsw3aTDiA6QyU7_7ra26XdLpyn14';
const USERS_FILE = path.join(__dirname, 'users.json');

// payments.js tanera rakheko (body parser bhanda agadi mount hunu parcha)
try { require('./payments')(app); } catch (e) { console.error('[payments]', e.message); }

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ---------- tiny user store ----------
function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return {}; }
}
function saveUsers(u) { fs.writeFileSync(USERS_FILE, JSON.stringify(u, null, 2)); }
function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) {
  const h = crypto.scryptSync(pw, salt, 32).toString('hex');
  return salt + ':' + h;
}
function checkPw(pw, stored) {
  const [salt, h] = String(stored || '').split(':');
  if (!salt || !h) return false;
  const t = crypto.scryptSync(pw, salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(t));
}

// ---------- signed cookie session ----------
function sign(v) { return crypto.createHmac('sha256', SECRET).update(v).digest('hex'); }
function setSession(res, data) {
  const v = Buffer.from(JSON.stringify(data)).toString('base64url');
  res.cookie('sid', v + '.' + sign(v), {
    httpOnly: true, sameSite: 'lax', secure: true, maxAge: 30 * 24 * 3600 * 1000,
  });
}
function getSession(req) {
  const m = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [v, s] = m[1].split('.');
  if (!v || !s || sign(v) !== s) return null;
  try { return JSON.parse(Buffer.from(v, 'base64url').toString()); } catch { return null; }
}

// ---------- Pages ----------
const page = (file) => (req, res) => res.sendFile(path.join(__dirname, file));
app.get('/', page('index.html'));
['login', 'admin', 'dashboard', 'index'].forEach((n) => {
  app.get('/' + n, page(n + '.html'));
  app.get('/' + n + '.html', page(n + '.html'));
});
app.get(['/health', '/healthz'], (req, res) => res.send('ok'));

// ---------- Assets: assets/ folder, nabhaye root bata ----------
const ASSET_OK = /^[\w.-]+\.(png|jpg|jpeg|webp|gif|svg|ico)$/i;
app.get('/assets/:f', (req, res) => {
  const f = req.params.f;
  if (!ASSET_OK.test(f)) return res.sendStatus(404);
  for (const p of [path.join(__dirname, 'assets', f), path.join(__dirname, f)]) {
    if (fs.existsSync(p)) return res.sendFile(p);
  }
  res.sendStatus(404);
});

// ---------- Auth API ----------
app.post('/api/auth/register', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!/^[A-Za-z0-9_.-]{3,24}$/.test(username))
    return res.json({ ok: false, error: 'Username 3-24 characters (letters, numbers, _ . -) hunuparcha.' });
  if (password.length < 6)
    return res.json({ ok: false, error: 'Password kamti ma 6 characters hunuparcha.' });
  const users = loadUsers();
  if (users[username.toLowerCase()])
    return res.json({ ok: false, error: 'Yo username pahile nai cha.' });
  users[username.toLowerCase()] = {
    username, pw: hashPw(password), credits: 0, created: Date.now(),
  };
  saveUsers(users);
  res.json({ ok: true });
});

app.post('/api/auth/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const u = loadUsers()[username.toLowerCase()];
  if (!u || !checkPw(password, u.pw))
    return res.json({ ok: false, error: 'Username wa password milena.' });
  setSession(res, { u: u.username });
  res.json({ ok: true });
});

app.post('/api/auth/google', async (req, res) => {
  try {
    const r = await fetch(
      'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_KEY,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: req.body.credential }) }
    );
    const d = await r.json();
    const info = d.users && d.users[0];
    if (!info || !info.email) return res.json({ ok: false, error: 'Google token milena.' });
    const name = info.email.split('@')[0].replace(/[^A-Za-z0-9_.-]/g, '');
    const users = loadUsers();
    if (!users[name.toLowerCase()])
      users[name.toLowerCase()] = { username: name, email: info.email, pw: '', credits: 0, created: Date.now() };
    saveUsers(users);
    setSession(res, { u: users[name.toLowerCase()].username });
    res.json({ ok: true });
  } catch (e) {
    console.error('[google]', e.message);
    res.json({ ok: false, error: 'Google sign-in failed.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('sid');
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const s = getSession(req);
  if (!s) return res.json({ ok: false });
  if (s.admin && !s.u)
    return res.json({ ok: true, username: '__admin__', credits: 0, is_admin: true, is_owner: false, role: 'ADMIN' });
  const u = loadUsers()[String(s.u || '').toLowerCase()];
  if (!u) return res.json({ ok: false });
  res.json({
    ok: true, username: u.username, credits: u.credits || 0,
    is_admin: !!s.admin, is_owner: false, role: s.admin ? 'ADMIN' : 'USER',
    generator_status: null,
  });
});

app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.json({ ok: false, error: 'ADMIN_PASSWORD set gareko chaina (Render > Environment).' });
  if (req.body.password !== ADMIN_PASSWORD) return res.json({ ok: false, error: 'Wrong password' });
  const s = getSession(req) || {};
  setSession(res, { ...s, admin: true });
  res.json({ ok: true, role: 'ADMIN', is_owner: false });
});

// ---------- Python auto install + run ----------
function installPythonDeps() {
  if (!fs.existsSync('requirements.txt')) return;
  console.log('Python packages install gardai...');
  const r = spawnSync('python3', ['-m', 'pip', 'install', '--break-system-packages', '-r', 'requirements.txt'], { stdio: 'inherit' });
  if (r.status !== 0)
    spawnSync('python3', ['-m', 'pip', 'install', '-r', 'requirements.txt'], { stdio: 'inherit' });
}
function startPython() {
  if (!fs.existsSync('main.py')) return;
  const py = spawn('python3', ['main.py'], { cwd: __dirname });
  py.stdout.on('data', (d) => console.log('[PY]', d.toString().trim()));
  py.stderr.on('data', (d) => console.error('[PY-ERR]', d.toString().trim()));
  py.on('error', (e) => console.error('[PY] start vayena:', e.message));
  py.on('close', (code) => {
    console.log('Python band bhayo, code:', code, '- 10s ma restart');
    setTimeout(startPython, 10000);
  });
}

app.listen(PORT, () => {
  console.log('Server chalyo port', PORT);
  installPythonDeps();
  startPython();
});
