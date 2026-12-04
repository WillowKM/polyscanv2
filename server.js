const express = require('express');
const fetch = (...args) => import('node-fetch').then(({default: f}) => f(...args));
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());

// ══════════════════════════════════════════════════════════════════════════
// LOGINS (Phase 1). Every page and API needs a signed-in user, except:
//   - the login page itself and /api/auth/* (sign in, first-time setup)
//   - requests that carry the real-account key (x-live-key), so the laptop
//     copier keeps working exactly as before
//   - public market data (GET /poly/*, GET /weather/*, /health)
// Roles: 'manager' sees and controls everything. 'user' only sees their own
// paper accounts and the terminal page.
// Users are saved to data/users.json on GitHub (passwords are scrypt hashes,
// never the password itself). Sessions are signed cookies (SESSION_SECRET).
// ══════════════════════════════════════════════════════════════════════════
const _authCrypto = require('crypto');
const AUTH_COOKIE = 'ny_sess';
const AUTH_PATH_USERS = process.env.GITHUB_DATA_PATH_USERS || 'data/users.json';
const AUTH_MIN_PASSWORD = 10;
const AUTH_MAX_FAILS = 5, AUTH_LOCK_MS = 15 * 60 * 1000;
let USERS_CACHE = null, USERS_SHA = null;
const AUTH_FAILS = new Map();     // username -> { fails, lockedUntil }   (memory only)
const AUTH_IP_FAILS = new Map();  // ip -> { count, since }               (memory only)

app.set('trust proxy', 1); // Render sits behind a proxy; needed for secure cookies + real IPs

function usersFile() { return path.join(process.env.DATA_DIR || __dirname, 'users.json'); }
async function usersGhGet() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${AUTH_PATH_USERS}`;
  const res = await fetch(url, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'PolyScan24-7' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET failed: HTTP ${res.status}`);
  const json = await res.json(); USERS_SHA = json.sha;
  return JSON.parse(Buffer.from(json.content, 'base64').toString('utf8'));
}
async function usersGhPut(data) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${AUTH_PATH_USERS}`;
  const body = { message: `Update users — ${new Date().toISOString()}`, content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'), ...(USERS_SHA ? { sha: USERS_SHA } : {}) };
  const res = await fetch(url, { method: 'PUT', headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'PolyScan24-7' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`GitHub PUT failed: HTTP ${res.status}`);
  const json = await res.json(); USERS_SHA = json.content?.sha || USERS_SHA;
}
// If GitHub can't be reached we do NOT pretend there are no users (that would
// re-open first-time setup); we fail and the request is retried later.
async function loadUsers() {
  if (USERS_CACHE) return USERS_CACHE;
  let data = null;
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) data = await usersGhGet();
  else { try { data = JSON.parse(fs.readFileSync(usersFile(), 'utf8')); } catch (e) { data = null; } }
  if (!data || !Array.isArray(data.users)) data = { version: 1, users: [] };
  USERS_CACHE = data;
  return data;
}
async function saveUsers(data) {
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) await usersGhPut(data); // must succeed, or the change is not kept
  USERS_CACHE = data;
  try { fs.writeFileSync(usersFile(), JSON.stringify(data, null, 2)); } catch (e) {}
}

// ── passwords ──
function hashPassword(pw) {
  const salt = _authCrypto.randomBytes(16);
  const hash = _authCrypto.scryptSync(String(pw), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${hash.toString('hex')}`;
}
function checkPassword(pw, stored) {
  try {
    const [kind, N, r, p, saltHex, hashHex] = String(stored).split('$');
    if (kind !== 'scrypt') return false;
    const want = Buffer.from(hashHex, 'hex');
    const got = _authCrypto.scryptSync(String(pw), Buffer.from(saltHex, 'hex'), want.length, { N: +N, r: +r, p: +p });
    return _authCrypto.timingSafeEqual(want, got);
  } catch (e) { return false; }
}
const DUMMY_HASH = hashPassword('not-a-real-password-' + Math.random()); // keeps "unknown user" as slow as "wrong password"
function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < AUTH_MIN_PASSWORD) return `Password must be at least ${AUTH_MIN_PASSWORD} characters`;
  if (pw.length > 200) return 'Password is too long';
  return null;
}
function cleanUsername(u) { return String(u || '').trim().toLowerCase(); }
function usernameProblem(u) { return /^[a-z0-9._-]{3,30}$/.test(u) ? null : 'Username: 3–30 letters, numbers, dots, dashes or underscores'; }
function publicUser(u) { return { id: u.id, name: u.name, username: u.username, role: u.role, mustChange: !!u.mustChange, disabled: !!u.disabled, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt || null }; }
function safeEqualStr(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && _authCrypto.timingSafeEqual(x, y); }

// ── sessions: signed cookie "uid.version.expiry.signature" ──
function sessionSecret() { const s = process.env.SESSION_SECRET; return s && s.length >= 16 ? s : null; }
function signSession(uid, ver, exp) {
  const body = `${uid}.${ver}.${exp}`;
  const sig = _authCrypto.createHmac('sha256', sessionSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) { const i = part.indexOf('='); if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim()); }
  return null;
}
function setSessionCookie(req, res, user, keep) {
  const ms = keep ? 30 * 24 * 3600e3 : 12 * 3600e3;
  const token = signSession(user.id, user.sessionVersion || 0, Date.now() + ms);
  const parts = [`${AUTH_COOKIE}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (req.secure) parts.push('Secure');
  if (keep) parts.push(`Max-Age=${Math.floor(ms / 1000)}`);
  res.setHeader('Set-Cookie', parts.join('; '));
}
function clearSessionCookie(req, res) {
  res.setHeader('Set-Cookie', `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${req.secure ? '; Secure' : ''}`);
}
async function sessionUser(req) {
  const secret = sessionSecret(); if (!secret) return null;
  const tok = readCookie(req, AUTH_COOKIE); if (!tok) return null;
  const parts = tok.split('.'); if (parts.length !== 4) return null;
  const [uid, ver, exp, sig] = parts;
  const want = _authCrypto.createHmac('sha256', secret).update(`${uid}.${ver}.${exp}`).digest('base64url');
  if (!safeEqualStr(sig, want) || !(+exp > Date.now())) return null;
  const users = await loadUsers();
  const u = users.users.find(x => x.id === uid);
  if (!u || u.disabled || String(u.sessionVersion || 0) !== ver) return null;
  return u;
}
function liveKeyOk(req) {
  const key = process.env.LIVE_ACCESS_KEY, got = req.get('x-live-key');
  return !!(key && got && safeEqualStr(got, key));
}

// ── the gate ──
const AUTH_OPEN = new Set(['/login.html', '/favicon.ico', '/health', '/api/auth/state', '/api/auth/login', '/api/auth/logout', '/api/auth/setup']);
// what a plain 'user' may reach (everything else is manager-only)
function userMayReach(req) {
  const p = req.path;
  if (p === '/' || p === '/terminal.html' || p === '/terminal.js') return true;
  if (p.startsWith('/api/auth/')) return true;
  if (p === '/api/bot/cities' || p === '/api/bot/scan-preview' || p.startsWith('/api/bot/accounts')) return true;
  if (p === '/poly/batch' || p === '/weather/batch' || p.startsWith('/poly/') || p.startsWith('/weather/')) return true;
  if (p === '/api/spread' || p === '/api/spread.csv') return true;
  return false;
}
function wantsPage(req) { return req.method === 'GET' && !/^\/(api|poly|weather|calc|markets|record)\b/.test(req.path) && (req.get('accept') || '').includes('text/html'); }
async function authGate(req, res, next) {
  try {
    // Block cross-site form posts: a browser always sends Origin on them.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.get('origin');
      if (origin) { let host = ''; try { host = new URL(origin).host; } catch (e) {} if (host !== req.get('host')) return res.status(403).json({ error: 'cross-site request blocked' }); }
    }
    if (AUTH_OPEN.has(req.path)) return next();
    if (req.method === 'GET' && (/^\/(poly|weather)\//.test(req.path))) return next(); // public market data, as before
    if (liveKeyOk(req)) { req.user = { id: 'live-key', role: 'manager', viaKey: true }; return next(); }
    // The laptop copier reads its source paper account without signing in.
    if (req.method === 'GET' && req.path.startsWith('/api/bot/accounts/') && !readCookie(req, AUTH_COOKIE)) {
      const live = await loadLive();
      const src = live && live.settings && live.settings.sourceAccountId;
      if (src && req.path === `/api/bot/accounts/${src}`) { req.user = { id: 'copier', role: 'manager', viaKey: true }; return next(); }
    }
    if (!sessionSecret()) return res.status(503).json({ error: 'SESSION_SECRET is not set on the server' });
    const u = await sessionUser(req);
    if (!u) {
      if (wantsPage(req)) return res.redirect('/login.html');
      return res.status(401).json({ error: 'not signed in' });
    }
    req.user = u;
    if (u.mustChange && !req.path.startsWith('/api/auth/')) {
      if (wantsPage(req)) return res.redirect('/login.html?change=1');
      return res.status(403).json({ error: 'must-change-password' });
    }
    if (u.role !== 'manager' && !userMayReach(req)) {
      if (wantsPage(req)) return res.redirect('/');
      return res.status(403).json({ error: 'managers only' });
    }
    next();
  } catch (e) {
    console.error('[Auth] gate failed:', e.message);
    res.status(503).json({ error: 'Sign-in is temporarily unavailable. Try again in a minute.' });
  }
}
app.use(authGate);

function requireManager(req, res, next) { if (req.user && req.user.role === 'manager' && !req.user.viaKey) return next(); res.status(403).json({ error: 'managers only' }); }

// ── paper-account ownership ──
// Old accounts with no owner belong to the (first) manager.
function botAccountOwner(acc, users) {
  if (acc.ownerId && users.users.some(u => u.id === acc.ownerId)) return acc.ownerId;
  const m = users.users.find(u => u.role === 'manager');
  return m ? m.id : null;
}
async function botUserCanSee(req, acc) {
  if (!req.user) return false;
  if (req.user.role === 'manager') return true;
  return botAccountOwner(acc, await loadUsers()) === req.user.id;
}
app.param('id', async (req, res, next, id) => {
  if (!req.path.startsWith('/api/bot/accounts/')) return next();
  try {
    const bot = await loadBot();
    const acc = bot.accounts[id];
    if (acc && !(await botUserCanSee(req, acc))) return res.status(404).json({ error: 'account not found' });
    next();
  } catch (e) { next(e); }
});

// ── auth routes ──
function clientIp(req) { return req.ip || 'unknown'; }
app.get('/api/auth/state', async (req, res) => {
  try {
    const users = await loadUsers();
    res.json({ needsSetup: users.users.length === 0, secretMissing: !sessionSecret(), liveKeySet: !!process.env.LIVE_ACCESS_KEY, minPassword: AUTH_MIN_PASSWORD });
  } catch (e) { res.status(503).json({ error: 'Could not reach storage. Try again in a minute.' }); }
});

app.post('/api/auth/setup', async (req, res) => {
  try {
    if (!sessionSecret()) return res.status(503).json({ error: 'SESSION_SECRET is not set on the server yet' });
    if (!process.env.LIVE_ACCESS_KEY) return res.status(503).json({ error: 'LIVE_ACCESS_KEY is not set on the server' });
    const users = await loadUsers();
    if (users.users.length) return res.status(409).json({ error: 'Setup is already done. Sign in instead.' });
    const b = req.body || {};
    if (!safeEqualStr(b.accessKey || '', process.env.LIVE_ACCESS_KEY)) return res.status(401).json({ error: 'That access key is not right' });
    const username = cleanUsername(b.username), name = String(b.name || '').trim().slice(0, 60);
    const problem = (!name && 'Enter your name') || usernameProblem(username) || passwordProblem(b.password);
    if (problem) return res.status(400).json({ error: problem });
    const u = { id: 'usr_' + _authCrypto.randomBytes(8).toString('hex'), name, username, role: 'manager', passHash: hashPassword(b.password), mustChange: false, disabled: false, sessionVersion: 0, createdAt: new Date().toISOString(), lastLoginAt: new Date().toISOString() };
    await saveUsers({ version: 1, users: [u] });
    setSessionCookie(req, res, u, true);
    res.json({ ok: true, user: publicUser(u) });
  } catch (e) { res.status(500).json({ error: 'Setup failed: ' + e.message }); }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    if (!sessionSecret()) return res.status(503).json({ error: 'SESSION_SECRET is not set on the server yet' });
    const ip = clientIp(req), now = Date.now();
    const ipf = AUTH_IP_FAILS.get(ip);
    if (ipf && now - ipf.since < AUTH_LOCK_MS && ipf.count >= 30) return res.status(429).json({ error: 'Too many wrong tries from this network. Wait 15 minutes.' });
    const username = cleanUsername((req.body || {}).username), pw = String((req.body || {}).password || '');
    const lock = AUTH_FAILS.get(username);
    if (lock && lock.lockedUntil > now) return res.status(429).json({ error: `Too many wrong tries. This account is locked for ${Math.ceil((lock.lockedUntil - now) / 60000)} more minute(s).` });
    const users = await loadUsers();
    const u = users.users.find(x => x.username === username);
    const ok = checkPassword(pw, u ? u.passHash : DUMMY_HASH) && !!u;
    if (!ok || u.disabled) {
      const f = AUTH_FAILS.get(username) || { fails: 0, lockedUntil: 0 };
      f.fails++; if (f.fails >= AUTH_MAX_FAILS) { f.lockedUntil = now + AUTH_LOCK_MS; f.fails = 0; }
      AUTH_FAILS.set(username, f);
      const g = ipf && now - ipf.since < AUTH_LOCK_MS ? ipf : { count: 0, since: now }; g.count++; AUTH_IP_FAILS.set(ip, g);
      return res.status(401).json({ error: u && u.disabled && ok ? 'This user is switched off. Ask your manager.' : 'Wrong username or password' });
    }
    AUTH_FAILS.delete(username);
    u.lastLoginAt = new Date().toISOString();
    saveUsers(users).catch(e => console.error('[Auth] could not save last sign-in:', e.message));
    setSessionCookie(req, res, u, !!(req.body || {}).keep);
    res.json({ ok: true, user: publicUser(u) });
  } catch (e) { res.status(503).json({ error: 'Sign-in is temporarily unavailable. Try again in a minute.' }); }
});

app.post('/api/auth/logout', (req, res) => { clearSessionCookie(req, res); res.json({ ok: true }); });

app.get('/api/auth/me', (req, res) => {
  if (!req.user || req.user.viaKey) return res.status(401).json({ error: 'not signed in' });
  res.json({ user: publicUser(req.user) });
});

app.post('/api/auth/password', async (req, res) => {
  try {
    if (!req.user || req.user.viaKey) return res.status(401).json({ error: 'not signed in' });
    const b = req.body || {};
    const users = await loadUsers();
    const u = users.users.find(x => x.id === req.user.id);
    if (!u || !checkPassword(b.current || '', u.passHash)) return res.status(401).json({ error: 'Your current password is not right' });
    const problem = passwordProblem(b.password); if (problem) return res.status(400).json({ error: problem });
    if (b.password === b.current) return res.status(400).json({ error: 'Pick a new password, not the same one' });
    u.passHash = hashPassword(b.password); u.mustChange = false; u.sessionVersion = (u.sessionVersion || 0) + 1; // signs out every other device
    await saveUsers(users);
    setSessionCookie(req, res, u, true);
    res.json({ ok: true, user: publicUser(u) });
  } catch (e) { res.status(500).json({ error: 'Not changed: ' + e.message }); }
});

// ── manager: users ──
app.get('/api/auth/users', requireManager, async (req, res) => {
  try {
    const users = await loadUsers(), bot = await loadBot();
    const count = {};
    for (const acc of Object.values(bot.accounts)) { const o = botAccountOwner(acc, users); count[o] = (count[o] || 0) + 1; }
    res.json({ users: users.users.map(u => ({ ...publicUser(u), accounts: count[u.id] || 0, you: u.id === req.user.id })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/auth/users', requireManager, async (req, res) => {
  try {
    const b = req.body || {}, users = await loadUsers();
    const username = cleanUsername(b.username), name = String(b.name || '').trim().slice(0, 60);
    const problem = (!name && 'Enter a name') || usernameProblem(username) || passwordProblem(b.password);
    if (problem) return res.status(400).json({ error: problem });
    if (users.users.some(u => u.username === username)) return res.status(409).json({ error: 'That username is taken' });
    const u = { id: 'usr_' + _authCrypto.randomBytes(8).toString('hex'), name, username, role: b.role === 'manager' ? 'manager' : 'user', passHash: hashPassword(b.password), mustChange: true, disabled: false, sessionVersion: 0, createdAt: new Date().toISOString(), lastLoginAt: null };
    users.users.push(u);
    await saveUsers(users);
    res.json({ ok: true, user: publicUser(u) });
  } catch (e) { res.status(500).json({ error: 'Not added: ' + e.message }); }
});
async function managerEditUser(req, res, fn) {
  try {
    const users = await loadUsers();
    const u = users.users.find(x => x.id === req.params.uid);
    if (!u) return res.status(404).json({ error: 'user not found' });
    if (u.id === req.user.id) return res.status(400).json({ error: "You can't do that to your own login here" });
    const err = await fn(u, users); if (err) return res.status(400).json({ error: err });
    await saveUsers(users);
    res.json({ ok: true, user: publicUser(u) });
  } catch (e) { res.status(500).json({ error: e.message }); }
}
const otherActiveManagers = (users, u) => users.users.filter(x => x.role === 'manager' && !x.disabled && x.id !== u.id).length;
app.post('/api/auth/users/:uid/reset', requireManager, (req, res) => managerEditUser(req, res, u => {
  const problem = passwordProblem((req.body || {}).password); if (problem) return problem;
  u.passHash = hashPassword(req.body.password); u.mustChange = true; u.sessionVersion = (u.sessionVersion || 0) + 1;
  AUTH_FAILS.delete(u.username);
}));
app.post('/api/auth/users/:uid/disable', requireManager, (req, res) => managerEditUser(req, res, (u, users) => {
  if (u.role === 'manager' && !otherActiveManagers(users, u)) return 'Keep at least one manager switched on';
  u.disabled = !!(req.body || {}).disabled; u.sessionVersion = (u.sessionVersion || 0) + 1;
}));
app.delete('/api/auth/users/:uid', requireManager, async (req, res) => {
  try {
    const users = await loadUsers();
    const u = users.users.find(x => x.id === req.params.uid);
    if (!u) return res.status(404).json({ error: 'user not found' });
    if (u.id === req.user.id) return res.status(400).json({ error: "You can't remove yourself" });
    if (u.role === 'manager' && !otherActiveManagers(users, u)) return res.status(400).json({ error: 'Keep at least one manager' });
    // Their paper accounts move to the manager who removed them, so no history is lost.
    const bot = await loadBot();
    let moved = 0;
    for (const acc of Object.values(bot.accounts)) if (botAccountOwner(acc, users) === u.id) { acc.ownerId = req.user.id; moved++; }
    if (moved) await saveBot(bot);
    users.users = users.users.filter(x => x.id !== u.id);
    await saveUsers(users);
    res.json({ ok: true, movedAccounts: moved });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// The Nyamcoder terminal (chart-first) is the homepage. The previous page
// stays at /calculator.html as a backup, and the old TV-rotation scanner at
// /index.html.
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'terminal.html'));
});
app.use(express.static(path.join(__dirname, 'public')));

const CACHE = {};
const POLY_CACHE = {};
const PREV_TEMPS = {};
const DAILY_HIGHS = {}; // tracks highest observed temp per station per day — resets on server restart
const CACHE_TTL     = 30 * 60 * 1000; // 30 min — was 10. Reduces Open-Meteo call volume; forecasts don't swing enough in 30 min to matter for the stability signal.
const POLY_CACHE_TTL = 3 * 60 * 1000; // refresh Polymarket odds every 3 min
const CLOB_CACHE = {};
const CLOB_CACHE_TTL = 60 * 1000; // orderbook moves faster than last-trade price — short TTL

// ── PERSISTENT STORAGE ───────────────────────────────────────────────────────
// Render's filesystem is EPHEMERAL by default — any file written to a plain
// relative path (like the old `./markets.json`) gets wiped on every restart,
// redeploy, or free-tier spin-down. That was the cause of the record/markets
// data loss.
//
// Fix: set DATA_DIR to a Render persistent disk mount path (e.g. /var/data)
// as an environment variable once you've attached a disk to this service.
// Until you attach a disk, this still defaults to the project folder so
// local dev keeps working unchanged — it just won't survive a Render restart
// until DATA_DIR points at real persistent storage.
const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch(e) { console.error('Could not create DATA_DIR:', e.message); }
}

const MARKETS_FILE     = path.join(DATA_DIR, 'markets.json');
const RECORD_FILE      = path.join(DATA_DIR, 'record.json');      // permanent trade W/L tally — never auto-cleaned, survives deploys/updates
const PREDICTIONS_FILE = path.join(DATA_DIR, 'predictions.json'); // PolyScan's own estimate accuracy — separate from trade record
const CALC_FILE         = path.join(DATA_DIR, 'calc.json');       // Calculator: settings + daily trade log for the target tracker
const BOT_FILE           = path.join(DATA_DIR, 'bot.json');        // Nyamcoder x MBE: paper-trading bot accounts, settings, and trade logs

console.log(`[storage] Using DATA_DIR = ${DATA_DIR}${process.env.DATA_DIR ? ' (persistent disk)' : ' (⚠️ EPHEMERAL — set DATA_DIR env var to a mounted disk path to persist across restarts)'}`);

const US_STATIONS = new Set(['KATL','KLGA','KSEA','KSFO','KMIA','KBKF','KHOU','KORD','CYYZ','KDFW','KDAL','KAUS','KLAX']);

// lat/lon added for Open-Meteo daily-high lookups — coordinates match
// each station's physical airport location so the high lines up with
// the same place the current-temp reading comes from
const STATION_META = {
  NZWN: { cc:'nz', city:'wellington',     lat:-41.3272, lon:174.8053  },
  RJTT: { cc:'jp', city:'tokyo',          lat:35.5494,  lon:139.7798  },
  RKSI: { cc:'kr', city:'incheon',        lat:37.4602,  lon:126.4407  },
  WSSS: { cc:'sg', city:'singapore',      lat:1.3644,   lon:103.9915  },
  WMKK: { cc:'my', city:'kuala-lumpur',   lat:2.7456,   lon:101.7099  },
  ZUUU: { cc:'cn', city:'chengdu',        lat:30.5785,  lon:103.9471  },
  ZBAA: { cc:'cn', city:'beijing',        lat:40.0801,  lon:116.5846  },
  ZSPD: { cc:'cn', city:'shanghai',       lat:31.1434,  lon:121.8052  },
  VILK: { cc:'in', city:'lucknow',        lat:26.7606,  lon:80.8893   },
  OPKC: { cc:'pk', city:'karachi',        lat:24.9008,  lon:67.1681   },
  OEJN: { cc:'sa', city:'jeddah',         lat:21.6796,  lon:39.1565   },
  LLBG: { cc:'il', city:'tel-aviv',       lat:32.0114,  lon:34.8867   },
  LTFM: { cc:'tr', city:'istanbul',       lat:41.2753,  lon:28.7519   },
  EPWA: { cc:'pl', city:'warsaw',         lat:52.1657,  lon:20.9671   },
  LFPB: { cc:'fr', city:'paris',          lat:48.9694,  lon:2.4414    },
  EGLC: { cc:'gb', city:'london',         lat:51.5053,  lon:0.0553    },
  LEMD: { cc:'es', city:'madrid',         lat:40.4983,  lon:-3.5676   },
  FACT: { cc:'za', city:'cape-town',      lat:-33.9648, lon:18.6017   },
  KATL: { cc:'us', city:'atlanta',        lat:33.6407,  lon:-84.4277  },
  KLGA: { cc:'us', city:'new-york',       lat:40.7769,  lon:-73.8740  },
  KSEA: { cc:'us', city:'seattle',        lat:47.4502,  lon:-122.3088 },
  KSFO: { cc:'us', city:'san-francisco',  lat:37.6213,  lon:-122.3790 },
  KMIA: { cc:'us', city:'miami',          lat:25.7959,  lon:-80.2870  },
  KBKF: { cc:'us', city:'denver',         lat:39.7149,  lon:-104.7563 },
  KHOU: { cc:'us', city:'houston',        lat:29.6454,  lon:-95.2789  },
  KORD: { cc:'us', city:'chicago',        lat:41.9742,  lon:-87.9073  },
  CYYZ: { cc:'ca', city:'toronto',        lat:43.6777,  lon:-79.6248  },
  VHHH: { cc:'hk', city:'hong-kong',      lat:22.3117,  lon:114.1717  }, // King's Park Met Station — the ACTUAL resolution reference since 1 July 1992 (confirmed via HKO's own station history + Polymarket's resolution text). NOT the airport (was wrongly using airport coords 22.308/113.9185 before) — key kept as 'VHHH' for continuity elsewhere in the codebase, but coordinates now correctly point at King's Park, Kowloon.
  KDFW: { cc:'us', city:'dallas',         lat:32.8998,  lon:-97.0403  },
  KDAL: { cc:'us', city:'dallas',         lat:32.8471,  lon:-96.8518  },
  RCTP: { cc:'tw', city:'taipei',         lat:25.0797,  lon:121.2342  },
  EDDM: { cc:'de', city:'munich',         lat:48.3538,  lon:11.7861   },
  EFHK: { cc:'fi', city:'helsinki',       lat:60.3172,  lon:24.9633   },
  SABE: { cc:'ar', city:'buenos-aires',   lat:-34.5592, lon:-58.4156  },
  ZGSZ: { cc:'cn', city:'shenzhen',       lat:22.6393,  lon:113.8107  },
  ZUCK: { cc:'cn', city:'chongqing',      lat:29.7192,  lon:106.6417  },
  LIML: { cc:'it', city:'milan',          lat:45.4451,  lon:9.2767    },
  LTAC: { cc:'tr', city:'ankara',         lat:40.1281,  lon:32.9951   },
  UUEE: { cc:'ru', city:'moscow',         lat:55.9726,  lon:37.4146   },
  RKPK: { cc:'kr', city:'busan',          lat:35.1795,  lon:128.9382  },
  KAUS: { cc:'us', city:'austin',         lat:30.1975,  lon:-97.6664  },
  KLAX: { cc:'us', city:'los-angeles',    lat:33.9425,  lon:-118.4081 },
  SBGR: { cc:'br', city:'sao-paulo',      lat:-23.4356, lon:-46.4731  },
  ZHHH: { cc:'cn', city:'wuhan',          lat:30.7838,  lon:114.2081  },
  WIII: { cc:'id', city:'jakarta',        lat:-6.1256,  lon:106.6559  },
  MMMX: { cc:'mx', city:'mexico-city',    lat:19.4363,  lon:-99.0721  },
  DNMM: { cc:'ng', city:'lagos',          lat:6.5774,   lon:3.3212    },
  EHAM: { cc:'nl', city:'amsterdam',      lat:52.3105,  lon:4.7683    },
  MPTO: { cc:'pa', city:'panama-city',    lat:9.0714,   lon:-79.3835  },
  ZGGG: { cc:'cn', city:'guangzhou',      lat:23.3924,  lon:113.2988  },
  RPLL: { cc:'ph', city:'manila',         lat:14.5086,  lon:121.0198  },
};

// ── Source reliability tiers (from the 50-city audit) ──────────────────────
// 'excellent' = official national agency, live obs + forecast, no third-party
//               model needed. 'good'/'weak'/'poor' = no reliable official
//               direct access; falls back to MET Norway/Open-Meteo models —
//               these get flagged in the UI so lower-confidence cities are
//               never presented as equal to verified ones.
const SOURCE_QUALITY = {
  // Excellent — official agency, fully wired (keyless, verified working)
  KATL:'excellent', KLGA:'excellent', KSEA:'excellent', KSFO:'excellent', KMIA:'excellent',
  KBKF:'excellent', KHOU:'excellent', KORD:'excellent', KDFW:'excellent', KAUS:'excellent', KLAX:'excellent',
  VHHH:'excellent', WSSS:'excellent',
  // Excellent — official agency exists, but needs an API key/registration
  // we haven't set up yet, so these still run on the model fallback for now
  RCTP:'excellent', EHAM:'excellent', EDDM:'excellent', EFHK:'excellent', EPWA:'excellent',
  // Good
  RKPK:'good', RKSI:'good', EGLC:'good', LEMD:'good', CYYZ:'good', SBGR:'good', WIII:'good',
  // Weak
  LLBG:'weak', LFPB:'weak', LIML:'weak', SABE:'weak', MMMX:'weak', NZWN:'weak', RJTT:'weak',
  // Poor — everything else (China stations, IN/PK/SA/TR/ZA/NG/RU/MY/PH/PA)
  ZSPD:'poor', ZBAA:'poor', ZUUU:'poor', ZGSZ:'poor', ZUCK:'poor', ZHHH:'poor', ZGGG:'poor',
  VILK:'poor', OPKC:'poor', OEJN:'poor', LTFM:'poor', LTAC:'poor', FACT:'poor', DNMM:'poor',
  UUEE:'poor', WMKK:'poor', RPLL:'poor', MPTO:'poor',
};
// Stations with a genuinely wired official-source fetch (not just "rated
// excellent on paper") — used to decide whether to call fetchOfficialForecast
const OFFICIAL_SOURCE_WIRED = new Set(['KATL','KLGA','KSEA','KSFO','KMIA','KBKF','KHOU','KORD','KDFW','KDAL','KAUS','KLAX','VHHH','WSSS','EDDM']);

// ── City name → URL slug mapping ───────────────────────────────────────────
// Matches exactly how Polymarket constructs their event slugs
const CITY_SLUGS = {
  'Wellington':    'wellington',
  'Tokyo':         'tokyo',
  'Seoul':         'seoul',
  'Shanghai':      'shanghai',
  'Singapore':     'singapore',
  'Kuala Lumpur':  'kuala-lumpur',
  'Chengdu':       'chengdu',
  'Beijing':       'beijing',
  'Lucknow':       'lucknow',
  'Karachi':       'karachi',
  'Jeddah':        'jeddah',
  'Tel Aviv':      'tel-aviv',
  'Istanbul':      'istanbul',
  'Warsaw':        'warsaw',
  'Paris':         'paris',
  'London':        'london',
  'Madrid':        'madrid',
  'Cape Town':     'cape-town',
  'Atlanta':       'atlanta',
  'New York':      'nyc',            // Polymarket names this market "nyc", not "new-york"
  'Miami':         'miami',
  'Toronto':       'toronto',
  'Chicago':       'chicago',
  'Houston':       'houston',
  'Denver':        'denver',
  'Seattle':       'seattle',
  'San Francisco': 'san-francisco',
  'Hong Kong':     'hong-kong',
  'Dallas':        'dallas',
  'Taipei':        'taipei',
  'Munich':        'munich',
  'Helsinki':      'helsinki',
  'Buenos Aires':  'buenos-aires',
  'Shenzhen':      'shenzhen',
  'Chongqing':     'chongqing',
  'Milan':         'milan',
  'Ankara':        'ankara',
  'Moscow':        'moscow',
  'Busan':         'busan',
  'Austin':        'austin',
  'Los Angeles':   'los-angeles',
  'Sao Paulo':     'sao-paulo',
  'Wuhan':         'wuhan',
  'Jakarta':       'jakarta',
  'Mexico City':   'mexico-city',
  'Lagos':         'lagos',
  'Amsterdam':     'amsterdam',
  'Panama City':   'panama-city',
  'Guangzhou':     'guangzhou',
  'Manila':        'manila',
};

// ── Date helpers ────────────────────────────────────────────────────────────
function todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

// Format: "june-19-2026"
function polyDateSlug(daysAhead = 0) {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const months = ['january','february','march','april','may','june',
                  'july','august','september','october','november','december'];
  return `${months[d.getMonth()]}-${d.getDate()}-${d.getFullYear()}`;
}

// Build the Polymarket event slug for a city, optionally N days ahead of today
// e.g. "highest-temperature-in-chicago-on-june-19-2026"
// market: 'high' (Highest temperature) or 'low' (Lowest temperature)
function buildEventSlug(cityName, daysAhead = 0, market = 'high') {
  const citySlug = CITY_SLUGS[cityName];
  if (!citySlug) return null;
  const kind = market === 'low' ? 'lowest' : 'highest';
  return `${kind}-temperature-in-${citySlug}-on-${polyDateSlug(daysAhead)}`;
}

// Build the specific market slug when a bet temperature is known
// e.g. "highest-temperature-in-london-on-june-18-2026-28c"
function buildMarketSlug(cityName, tempC) {
  const eventSlug = buildEventSlug(cityName);
  if (!eventSlug) return null;
  return `${eventSlug}-${tempC}c`;
}

// ── markets.json helpers ────────────────────────────────────────────────────
function loadMarkets() {
  try {
    const raw = fs.readFileSync(MARKETS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch(e) {
    return { bets: [] };
  }
}

function saveMarkets(data) {
  fs.writeFileSync(MARKETS_FILE, JSON.stringify(data, null, 2));
}

// Remove bets from previous days automatically
function cleanOldBets() {
  const today = todayString();
  const data = loadMarkets();
  const before = data.bets.length;
  data.bets = data.bets.filter(b => b.date === today);
  if (data.bets.length !== before) saveMarkets(data);
  return data;
}

// ── calc.json — Calculator: settings + daily trade log ─────────────────────
// Separate from markets.json (which is the TV scanner's single-bet-per-city
// tracker). The calculator supports multiple legs per city per day (needed
// for Strategy 3's barbell — several Yes + several No legs on one city), so
// each entry is its own trade row with its own id, not one row per city.
//
// "Trading day" = SAST calendar date (matches "first trade after 00:01").
// A trade belongs to today if its SAST date-string matches todaySAST().
function todaySAST() {
  const now = new Date();
  // SAST = UTC+2, no DST
  const sast = new Date(now.getTime() + 2 * 60 * 60 * 1000);
  return `${sast.getUTCFullYear()}-${String(sast.getUTCMonth()+1).padStart(2,'0')}-${String(sast.getUTCDate()).padStart(2,'0')}`;
}

// ── GitHub-backed persistence ────────────────────────────────────────────────
// Render's free tier wipes the local filesystem on every restart/redeploy.
// If GITHUB_TOKEN is set (a Personal Access Token with 'repo' scope), calc.json
// is read from and written to this repo via GitHub's Contents API instead —
// giving real persistence for free, using storage you already have. Falls
// back to local disk automatically if no token is configured, so nothing
// breaks before that env var is added.
//
// RE-ENABLED as of Sep 2026, paired with a Render Build Filter ignoring
// `data/**` (Settings → Build & Deploy → Build Filters → Ignored Paths).
// That filter is what actually solves the pipeline-minutes problem: the
// commits below still happen exactly as before (free, just an API call),
// but Render no longer turns each one into a build/deploy. Do NOT deploy
// this with the flag below `true` until that filter is confirmed saved in
// Render — otherwise the exact same minute-drain restarts immediately.
const GITHUB_PERSISTENCE_ENABLED = true;
const GITHUB_TOKEN     = process.env.GITHUB_TOKEN || null;
const GITHUB_REPO      = process.env.GITHUB_REPO || 'WillowKM/polyscanv2';
const GITHUB_DATA_PATH = process.env.GITHUB_DATA_PATH || 'data/calc.json';

let CALC_CACHE = null; // in-memory hot cache for this process's lifetime
let CALC_SHA   = null; // GitHub blob sha, required to update an existing file

async function githubGetFile() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH}`;
  const res = await fetch(url, {
    headers: {
      'Authorization': `token ${GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'PolyScan24-7',
    },
  });
  if (res.status === 404) return null; // file doesn't exist yet — first run
  if (!res.ok) throw new Error(`GitHub GET failed: HTTP ${res.status}`);
  const json = await res.json();
  CALC_SHA = json.sha;
  const content = Buffer.from(json.content, 'base64').toString('utf8');
  return JSON.parse(content);
}

async function githubPutFile(data) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH}`;
  const body = {
    message: `Update calc data — ${new Date().toISOString()}`,
    content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'),
    ...(CALC_SHA ? { sha: CALC_SHA } : {}),
  };
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': `token ${GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'PolyScan24-7',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`GitHub PUT failed: HTTP ${res.status} ${errText}`);
  }
  const json = await res.json();
  CALC_SHA = json.content?.sha || CALC_SHA;
}

async function loadCalc() {
  if (CALC_CACHE) return CALC_CACHE; // already loaded this process's lifetime

  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try {
      const data = await githubGetFile();
      if (data) {
        if (!Array.isArray(data.trades)) data.trades = [];
        if (!data.settings) data.settings = {};
        CALC_CACHE = data;
        return CALC_CACHE;
      }
      // No file yet on GitHub — fall through to defaults, will be created on first save
    } catch(e) {
      console.error('[GitHub storage] load failed, falling back to local disk:', e.message);
    }
  }

  // Local disk fallback (or first-ever run before any GitHub file exists)
  try {
    const raw = fs.readFileSync(CALC_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data.settings) data.settings = {};
    if (!Array.isArray(data.trades)) data.trades = [];
    CALC_CACHE = data;
  } catch(e) {
    CALC_CACHE = { settings: { portfolio: 0, exposureCap: 0, targetPct: 6 }, trades: [] };
  }
  return CALC_CACHE;
}

async function saveCalc(data) {
  CALC_CACHE = data;
  // Always write local disk too — fast, and a safety net for this process's lifetime
  try { fs.writeFileSync(CALC_FILE, JSON.stringify(data, null, 2)); } catch(e) {
    console.error('[Local storage] write failed:', e.message);
  }
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try {
      await githubPutFile(data);
    } catch(e) {
      console.error('[GitHub storage] save failed (data is still safe locally for now):', e.message);
    }
  }
}

// Profit math for a single leg. entryPriceCents is the price PAID per
// share (1-99). stake is the $ wagered on this leg.
//   shares bought   = stake / (entryPriceCents/100)
//   WIN payout      = shares * $1
//   CASHOUT payout  = shares * (cashoutPriceCents/100)
//   LOSS payout     = 0
function computeProfit(trade) {
  const shares = trade.stake / (trade.entryPriceCents / 100);
  if (trade.status === 'WIN')     return parseFloat((shares * 1 - trade.stake).toFixed(4));
  if (trade.status === 'LOSS')    return parseFloat((-trade.stake).toFixed(4));
  if (trade.status === 'CASHOUT') return parseFloat((shares * (trade.cashoutPriceCents/100) - trade.stake).toFixed(4));
  return 0; // still open
}

function todaysTrades(calc) {
  const today = todaySAST();
  return calc.trades.filter(t => t.sastDate === today);
}

function calcSummary(calc) {
  const today = todaysTrades(calc);
  const settled = today.filter(t => t.status !== 'open');
  const open     = today.filter(t => t.status === 'open');

  const profitToday   = settled.reduce((sum, t) => sum + computeProfit(t), 0);
  const exposureUsed  = open.reduce((sum, t) => sum + t.stake, 0);
  const portfolio     = calc.settings.portfolio    || 0;
  const exposureCap   = calc.settings.exposureCap  || 0;
  const targetPct     = calc.settings.targetPct    || 6;
  const targetDollars = parseFloat((portfolio * (targetPct/100)).toFixed(2));
  const sessionTarget = parseFloat((targetDollars / 3).toFixed(2));
  const sessionExposureCap = parseFloat((exposureCap / 3).toFixed(2));

  // Per-session breakdown. Session is chosen manually per trade (not by
  // clock time) — unassigned trades don't count toward any session's total.
  const sessions = {};
  ['asian', 'eu', 'us'].forEach(s => {
    const sTrades  = today.filter(t => t.session === s);
    const sSettled = sTrades.filter(t => t.status !== 'open');
    const sOpen    = sTrades.filter(t => t.status === 'open');
    const sProfit  = sSettled.reduce((sum, t) => sum + computeProfit(t), 0);
    const sExposureUsed = sOpen.reduce((sum, t) => sum + t.stake, 0);
    sessions[s] = {
      target:       sessionTarget,
      targetPctOfPortfolio: portfolio > 0 ? parseFloat(((sessionTarget/portfolio)*100).toFixed(2)) : 0,
      profit:       parseFloat(sProfit.toFixed(2)),
      remaining:    parseFloat(Math.max(0, sessionTarget - sProfit).toFixed(2)),
      pctOfTarget:  sessionTarget > 0 ? parseFloat(((sProfit/sessionTarget)*100).toFixed(1)) : 0,
      targetMet:    sProfit >= sessionTarget && sessionTarget > 0,
      tradesCount:  sTrades.length,
      tradesOpen:   sOpen.length,
      tradesSettled: sSettled.length,
      exposureCap:  sessionExposureCap,
      exposureUsed: parseFloat(sExposureUsed.toFixed(2)),
      exposureFree: parseFloat(Math.max(0, sessionExposureCap - sExposureUsed).toFixed(2)),
    };
  });

  return {
    sastDate:       today.length ? today[0].sastDate : todaySAST(),
    targetDollars,
    sessionTarget,
    profitToday:    parseFloat(profitToday.toFixed(2)),
    pctOfTarget:    targetDollars > 0 ? parseFloat(((profitToday/targetDollars)*100).toFixed(1)) : 0,
    targetMet:      profitToday >= targetDollars && targetDollars > 0,
    exposureUsed:   parseFloat(exposureUsed.toFixed(2)),
    exposureFree:   parseFloat((exposureCap - exposureUsed).toFixed(2)),
    exposureCap,
    portfolio,
    tradesOpenCount:    open.length,
    tradesSettledCount: settled.length,
    sessions,
  };
}

// ── record.json — permanent win/loss tally ─────────────────────────────────
// This file is NEVER auto-cleaned and is untouched by daily bet rollover or
// code updates. A bet is settled (and removed from the active list) the
// moment its live probability touches 0% or 100% — whichever comes first —
// since you're betting NO on the bracket:
//   probability → 0%   = market certain it WON'T happen = WIN
//   probability → 100% = market certain it WILL happen   = LOSS
function loadRecord() {
  try {
    const raw = fs.readFileSync(RECORD_FILE, 'utf8');
    return JSON.parse(raw);
  } catch(e) {
    return { settled: [], wins: 0, losses: 0 };
  }
}

function saveRecord(data) {
  fs.writeFileSync(RECORD_FILE, JSON.stringify(data, null, 2));
}

// Checks a live probability against a bet and settles it permanently if
// it has resolved. Returns the settlement entry if one occurred, else null.
function maybeSettleBet(bet, prob) {
  if (prob === null || prob === undefined) return null;
  if (prob > 0 && prob < 100) return null; // still live, nothing to do

  const outcome = prob <= 0 ? 'WIN' : 'LOSS';
  const record = loadRecord();

  // Guard against double-settling using bracketSlug (works for both US and non-US)
  const key = `${bet.city}|${bet.date}|${bet.bracketSlug || bet.tempC}`;
  const alreadySettled = record.settled.some(s => s.key === key);
  if (alreadySettled) return null;

  const entry = {
    key,
    city:        bet.city,
    bracketSlug: bet.bracketSlug || `${bet.tempC}c`,
    tempC:       bet.tempC,
    date:        bet.date,
    outcome,
    finalProb:   prob,
    marketUrl:   bet.marketUrl,
    settledAt:   new Date().toISOString(),
  };

  record.settled.unshift(entry); // newest first
  record.wins   = (record.wins   || 0) + (outcome === 'WIN'  ? 1 : 0);
  record.losses = (record.losses || 0) + (outcome === 'LOSS' ? 1 : 0);
  saveRecord(record);

  // Remove the now-settled bet from the active markets list
  const markets = loadMarkets();
  markets.bets = markets.bets.filter(
    b => !(b.city === bet.city && b.date === bet.date &&
           (b.bracketSlug || `${b.tempC}c`) === (bet.bracketSlug || `${bet.tempC}c`))
  );
  saveMarkets(markets);

  return entry;
}

// ── Polymarket Gamma API ────────────────────────────────────────────────────
// Fetches all outcome probabilities for a city's today event
async function fetchPolymarketEvent(cityName, market = 'high') {
  const cacheKey = market === 'low' ? `${cityName}::low` : cityName;
  if (POLY_CACHE[cacheKey] && (Date.now() - POLY_CACHE[cacheKey].ts) < POLY_CACHE_TTL) {
    return POLY_CACHE[cacheKey].data;
  }

  const eventSlug = buildEventSlug(cityName, 0, market);
  if (!eventSlug) return null;

  try {
    const url = `https://gamma-api.polymarket.com/events?slug=${eventSlug}`;
    const res = await fetch(url, {
      headers: { 'Accept': 'application/json' },
      timeout: 8000
    });
    if (!res.ok) return null;
    const json = await res.json();

    if (!json || !json.length) return null;
    const event = json[0];

    // Parse markets — each market is one temperature bracket
    const markets = event.markets || [];
    const outcomes = markets.map(m => {
      // outcomePrices is a JSON string like '["0.45","0.55"]'
      let yesProb = null;
      try {
        const prices = typeof m.outcomePrices === 'string'
          ? JSON.parse(m.outcomePrices)
          : m.outcomePrices;
        yesProb = prices && prices[0] ? Math.round(parseFloat(prices[0]) * 100) : null;
      } catch(e) {}

      return {
        bracket: m.groupItemTitle || m.question || '',
        slug:    m.slug || '',
        prob:    yesProb,
        volume:  m.volume ? parseFloat(m.volume).toFixed(0) : '0',
        clobTokenIds: parseClobTokenIds(m.clobTokenIds),
      };
    }).filter(o => o.prob !== null);

    const data = {
      eventSlug,
      title:    event.title || '',
      outcomes,
      volume:   event.volume ? parseFloat(event.volume).toFixed(0) : '0',
    };

    POLY_CACHE[cacheKey] = { data, ts: Date.now() };
    return data;
  } catch(e) {
    return null;
  }
}

// ── CLOB ORDERBOOK / SPREAD (Nyamcoder x MBE bot) ────────────────────────────
// gamma-api's outcomePrices is last-traded price only — not enough to judge
// whether a bracket is actually tradeable at that price. The CLOB book gives
// real bid/ask so the bot can skip brackets too thin to fill without slippage.
// clobTokenIds on a gamma market is a JSON string of two token ids: index 0
// is the YES/Up token, index 1 is NO — this matches Polymarket's documented
// convention, but hasn't been confirmed against a live response from this
// environment (no outbound network access to polymarket domains in the build
// sandbox). Defensive fallback below means a wrong assumption here degrades
// to "spread unknown" rather than breaking anything.
function parseClobTokenIds(raw) {
  if (!raw) return null;
  try {
    const ids = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(ids) && ids.length ? ids : null;
  } catch (e) { return null; }
}

async function fetchClobBook(tokenId) {
  if (!tokenId) return null;
  const cached = CLOB_CACHE[tokenId];
  if (cached && (Date.now() - cached.ts) < CLOB_CACHE_TTL) return cached.data;
  try {
    const res = await fetch(`https://clob.polymarket.com/book?token_id=${tokenId}`, {
      headers: { 'Accept': 'application/json' }, timeout: 8000,
    });
    if (!res.ok) return null;
    const json = await res.json();
    const bids = Array.isArray(json.bids) ? json.bids : [];
    const asks = Array.isArray(json.asks) ? json.asks : [];
    const bestBid = bids.length ? Math.max(...bids.map(b => parseFloat(b.price))) : null;
    const bestAsk = asks.length ? Math.min(...asks.map(a => parseFloat(a.price))) : null;
    const data = { bestBid, bestAsk, spreadCents: (bestBid !== null && bestAsk !== null) ? Math.round((bestAsk - bestBid) * 1000) / 10 : null };
    CLOB_CACHE[tokenId] = { data, ts: Date.now() };
    return data;
  } catch (e) { return null; }
}

// Returns spread in cents for a given outcome (bracket), or null if the
// CLOB book isn't reachable/available — callers should treat null as
// "unknown" and fall back to a volume-based liquidity check instead of
// blocking the trade outright on missing data.
async function getBracketSpreadCents(outcome) {
  const tokenId = outcome?.clobTokenIds?.[0];
  if (!tokenId) return null;
  const book = await fetchClobBook(tokenId);
  return book?.spreadCents ?? null;
}

// Find the probability for a specific temperature bracket.
// bet.bracketSlug is either "28c" (non-US) or "88-89f" (US).
// We match against the Polymarket market slug which ends the same way.
function findBracketProb(polyData, bet) {
  if (!polyData || !polyData.outcomes) return null;
  const targetSlug = (bet.bracketSlug || '').toLowerCase();
  const tempStr    = bet.tempC !== null && bet.tempC !== undefined ? String(bet.tempC) : null;

  for (const o of polyData.outcomes) {
    const slug    = (o.slug    || '').toLowerCase();
    const bracket = (o.bracket || '').toLowerCase();
    // Match by slug suffix — most reliable
    if (slug.endsWith(`-${targetSlug}`)) return o.prob;
    // Fallback: slug contains the whole bracket (e.g. "88-89f" in slug)
    if (targetSlug && slug.includes(targetSlug)) return o.prob;
    // Fallback for non-US: bracket text contains the °C number
    if (tempStr && bracket.includes(tempStr)) return o.prob;
  }
  return null;
}

// ── Weather scraping (unchanged from original) ──────────────────────────────
function toC(f) {
  if (f === null || isNaN(f)) return null;
  return parseFloat(((f - 32) * 5 / 9).toFixed(1));
}

const WU_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.5',
  'Accept-Encoding': 'identity',
  'Connection': 'keep-alive',
};

function parseCurrentTemp(html) {
  const patterns = [
    /class="wu-value wu-value-to"[^>]*>\s*([-\d.]+)\s*</,
    /"temperature"\s*:\s*\{\s*"imperial"\s*:\s*\{\s*"value"\s*:\s*([-\d.]+)/,
    /"temperature"\s*:\s*\{\s*"metric"\s*:\s*\{\s*"value"\s*:\s*([-\d.]+)/,
    /data-testid="TemperatureValue"[^>]*>([-\d.]+)</,
    /"temp"\s*:\s*([-\d.]+)/,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return parseFloat(m[1]);
  }
  return null;
}

function parseCond(html) {
  const patterns = [
    /"wxPhraseLong"\s*:\s*"([^"]+)"/,
    /"wxPhraseMedium"\s*:\s*"([^"]+)"/,
    /"wxPhraseShort"\s*:\s*"([^"]+)"/,
    /data-testid="wxPhrase"[^>]*>([^<]+)</,
    /"phrase"\s*:\s*"([^"]+)"/,
    /"conditionPhrase"\s*:\s*"([^"]+)"/,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m && m[1].trim() && m[1].trim() !== 'null') return m[1].trim();
  }
  return '';
}

function parseHumidity(html) {
  const m = html.match(/data-testid="HumiditySection"[^>]*>.*?(\d+)%/s) ||
            html.match(/"humidity"\s*:\s*(\d+)/);
  return m ? parseInt(m[1]) : null;
}

// WU's own forecasted high for today, straight off their forecast page — the
// literal number Polymarket's resolution source would show, not a third-party
// model's guess at it. Like the other parsers, prefer the embedded "imperial"
// JSON value (WU's underlying API is always Fahrenheit there regardless of
// display locale) so toC() below can be applied unconditionally, consistent
// with how observedHigh is handled.
function parseWUForecastHigh(html) {
  const patterns = [
    /"calendarDayTemperatureMax"\s*:\s*\[\s*([-\d.]+)/,
    /"temperatureMax"\s*:\s*\[\s*([-\d.]+)/,
    /"temperatureMax"\s*:\s*([-\d.]+)/,
    /data-testid="TemperatureValue"[^>]*>\s*([-\d.]+)\s*</, // first temp block on forecast page is usually today's high
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return parseFloat(m[1]);
  }
  return null;
}

function parseSunTimes(html) {
  try {
    const risePatterns = [
      /"sunriseTimeLocal"\s*:\s*"([^"]+)"/,
      /"sunrise"\s*:\s*"([^"]+)"/,
      /data-testid="SunriseValue"[^>]*>([^<]+)</,
    ];
    const setPatterns = [
      /"sunsetTimeLocal"\s*:\s*"([^"]+)"/,
      /"sunset"\s*:\s*"([^"]+)"/,
      /data-testid="SunsetValue"[^>]*>([^<]+)</,
    ];
    let riseRaw = null, setRaw = null;
    for (const p of risePatterns) { const m = html.match(p); if (m) { riseRaw = m[1]; break; } }
    for (const p of setPatterns)  { const m = html.match(p); if (m) { setRaw  = m[1]; break; } }
    if (!riseRaw && !setRaw) return { sunrise: null, sunset: null };
    function fmtTime(str) {
      if (!str) return null;
      if (/^\d{1,2}:\d{2}\s*[AP]M$/i.test(str.trim())) return str.trim();
      const d = new Date(str);
      if (!isNaN(d.getTime())) return d.toLocaleTimeString('en-US', { hour:'numeric', minute:'2-digit', hour12:true });
      const t = str.match(/(\d{1,2}):(\d{2})/);
      if (t) { const h=parseInt(t[1]); const m=t[2]; return `${h%12||12}:${m} ${h>=12?'PM':'AM'}`; }
      return null;
    }
    return { sunrise: fmtTime(riseRaw), sunset: fmtTime(setRaw) };
  } catch(e) { return { sunrise: null, sunset: null }; }
}

// ── HOURLY DATA (for the stability engine) ──────────────────────────────────
// WU's hourly page is rendered client-side by React ("Please enable
// JavaScript to continue" appears in the raw HTML) — there is no server-
// rendered hourly table to scrape, so a regex-based approach can't work here.
// Instead we use Open-Meteo's free, no-key hourly forecast API, keyed off
// the lat/lon already stored per station in STATION_META. All values come
// back in metric regardless of station — we convert to °F only at display
// time for US cities, same as the rest of the app.
function weatherCodeToCond(code) {
  if (code === 0) return 'Fair';
  if (code === 1 || code === 2 || code === 3) return 'Cloudy';
  if (code === 45 || code === 48) return 'Fog';
  if (code >= 51 && code <= 67) return 'Rain';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code === 80 || code === 81 || code === 82) return 'Rain';
  if (code === 85 || code === 86) return 'Snow';
  if (code === 95 || code === 96 || code === 99) return 'T-Storm';
  return '';
}

// MET Norway doesn't always populate dew_point_temperature depending on
// product/location — derive it as a fallback from temperature + relative
// humidity using the Magnus-Tetens approximation.
function computeDewPoint(tempC, rh) {
  if (tempC === null || tempC === undefined || rh === null || rh === undefined || rh <= 0) return null;
  const a = 17.27, b = 237.7;
  const alpha = Math.log(rh / 100) + (a * tempC) / (b + tempC);
  return parseFloat(((b * alpha) / (a - alpha)).toFixed(1));
}

// ── Open-Meteo circuit breaker ──────────────────────────────────────────────
// Open-Meteo's free tier is rate-limited PER IP, not per app. On shared
// hosting (Render/Vercel free tiers) that IP is shared across many unrelated
// apps, so the daily quota can be exhausted by traffic that has nothing to
// do with PolyScan. Once we see "Daily API request limit exceeded", further
// calls just waste the shared quota and slow down every page load for
// nothing — so we stop trying until the next UTC day and fail instantly.
let openMeteoBlockedUntil = 0;
function msUntilNextUTCMidnight() {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  return next.getTime() - now.getTime();
}

async function fetchHourly(station) {
  const meta = STATION_META[station];
  if (!meta) return { rows: [], error: 'No station metadata' };

  // MET Norway first — no daily quota, no shared-IP exhaustion risk.
  const metNoResult = await fetchHourlyMetNo(station, meta);
  if (metNoResult.rows.length) return metNoResult;

  console.error(`[MET Norway] ${station} failed (${metNoResult.error}) — falling back to Open-Meteo`);

  if (Date.now() < openMeteoBlockedUntil) {
    const mins = Math.ceil((openMeteoBlockedUntil - Date.now()) / 60000);
    return { rows: [], error: `MET Norway failed (${metNoResult.error}); Open-Meteo also unavailable (daily limit, retry in ~${mins}min)` };
  }

  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${meta.lat}&longitude=${meta.lon}` +
      `&hourly=temperature_2m,relative_humidity_2m,dew_point_2m,cloud_cover,precipitation_probability,wind_direction_10m,weather_code,surface_pressure` +
      `&timezone=auto&forecast_days=1`;
    const res = await fetch(url);
    if (!res.ok) {
      let reason = `HTTP ${res.status}`;
      try { const errJson = await res.json(); if (errJson.reason) reason = errJson.reason; } catch(e2) {}
      console.error(`[Open-Meteo] ${station} failed: ${reason}`);
      if (/daily.*limit/i.test(reason)) {
        openMeteoBlockedUntil = Date.now() + msUntilNextUTCMidnight();
        console.error(`[Open-Meteo] Daily limit hit — pausing all calls until ${new Date(openMeteoBlockedUntil).toISOString()}`);
      }
      return { rows: [], error: `MET Norway failed (${metNoResult.error}); Open-Meteo also failed (${reason})` };
    }
    const json = await res.json();
    const h = json.hourly;
    if (!h || !h.time) {
      return { rows: [], error: `MET Norway failed (${metNoResult.error}); Open-Meteo returned no data` };
    }

    const rows = h.time.map((t, i) => ({
      time:     t,
      tempC:    h.temperature_2m?.[i]        ?? null,
      dewC:     h.dew_point_2m?.[i]           ?? null,
      humidity: h.relative_humidity_2m?.[i]   ?? null,
      cloud:    h.cloud_cover?.[i]            ?? null,
      precip:   h.precipitation_probability?.[i] ?? null,
      cond:     weatherCodeToCond(h.weather_code?.[i]),
      windDeg:  h.wind_direction_10m?.[i]     ?? null,
      pressure: h.surface_pressure?.[i]       ?? null,
    }));
    return { rows, error: null, source: 'open-meteo' };
  } catch(e) {
    console.error(`[Open-Meteo] ${station} threw: ${e.message}`);
    return { rows: [], error: `MET Norway failed (${metNoResult.error}); Open-Meteo also failed (${e.message})` };
  }
}

// MET Norway (api.met.no) — free, no API key, no daily cap, used in production
// by weather apps worldwide. Requires a descriptive User-Agent (their policy,
// not a technical restriction). Gridded like Open-Meteo, not station-specific,
// but serves as a resilient fallback so stability/Pattern Day never fully
// cut off just because Open-Meteo's shared-IP quota is exhausted.
// ── OFFICIAL SOURCE FETCH ────────────────────────────────────────────────
// For the 'excellent' tier — the actual national agency's own forecast,
// not a gridded model. Only called for stations in OFFICIAL_SOURCE_WIRED.
const OFFICIAL_CACHE = {};
const OFFICIAL_CACHE_TTL = 30 * 60 * 1000;

async function fetchOfficialForecast(station) {
  if (OFFICIAL_CACHE[station] && (Date.now() - OFFICIAL_CACHE[station].ts) < OFFICIAL_CACHE_TTL) {
    return OFFICIAL_CACHE[station].data;
  }
  let result = { highF: null, highC: null, source: null, error: null };
  try {
    if (US_STATIONS.has(station)) {
      result = await fetchNWSForecast(station);
    } else if (station === 'VHHH') {
      result = await fetchHKOForecast();
    } else if (station === 'WSSS') {
      result = await fetchSGForecast();
    } else if (station === 'EDDM') {
      result = await fetchDWDForecast(station);
    }
  } catch(e) {
    result = { highF: null, highC: null, source: null, error: e.message };
  }
  OFFICIAL_CACHE[station] = { data: result, ts: Date.now() };
  return result;
}

async function fetchNWSForecast(station) {
  const meta = STATION_META[station];
  const headers = { 'User-Agent': 'PolyScan24-7/1.0 github.com/WillowKM/polyscanv2', 'Accept': 'application/geo+json' };
  const pointsRes = await fetch(`https://api.weather.gov/points/${meta.lat.toFixed(4)},${meta.lon.toFixed(4)}`, { headers });
  if (!pointsRes.ok) return { highF: null, highC: null, source: 'NWS', error: `points HTTP ${pointsRes.status}` };
  const pointsJson = await pointsRes.json();
  const forecastUrl = pointsJson?.properties?.forecast;
  if (!forecastUrl) return { highF: null, highC: null, source: 'NWS', error: 'no forecast URL in points response' };

  const fcRes = await fetch(forecastUrl, { headers });
  if (!fcRes.ok) return { highF: null, highC: null, source: 'NWS', error: `forecast HTTP ${fcRes.status}` };
  const fcJson = await fcRes.json();
  const periods = fcJson?.properties?.periods || [];
  // Find today's daytime period (isDaytime true, first one = today or tonight)
  const todayPeriod = periods.find(p => p.isDaytime) || periods[0];
  if (!todayPeriod) return { highF: null, highC: null, source: 'NWS', error: 'no periods in forecast' };
  const highF = todayPeriod.temperature;
  return { highF, highC: toC(highF), source: 'NWS', error: null, narrative: todayPeriod.shortForecast };
}

async function fetchHKOForecast() {
  const res = await fetch('https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=fnd&lang=en');
  if (!res.ok) return { highF: null, highC: null, source: 'HKO', error: `HTTP ${res.status}` };
  const json = await res.json();
  const today = json?.weatherForecast?.[0];
  if (!today) return { highF: null, highC: null, source: 'HKO', error: 'no forecast data' };
  const highC = parseFloat(today.forecastMaxtemp?.value);
  return { highF: isNaN(highC) ? null : parseFloat((highC*9/5+32).toFixed(1)), highC: isNaN(highC) ? null : highC, source: 'HKO', error: null, narrative: (today.forecastWeather || '') + ' [Note: HKO\'s public forecast is territory-wide, not King\'s Park-specific — the actual resolution station]' };
}

async function fetchSGForecast() {
  const res = await fetch('https://api.data.gov.sg/v1/environment/4-day-weather-forecast');
  if (!res.ok) return { highF: null, highC: null, source: 'NEA', error: `HTTP ${res.status}` };
  const json = await res.json();
  const forecasts = json?.items?.[0]?.forecasts;
  if (!forecasts || !forecasts.length) return { highF: null, highC: null, source: 'NEA', error: 'no forecast data' };

  // The API returns 4 entries (today + next 3 days) — match by actual date
  // (SGT) instead of assuming index 0 is today, which caused a real bug
  // (grabbed a later day's forecast, e.g. 33° when today was ~30°).
  const nowSGT = new Date(Date.now() + 8 * 60 * 60 * 1000); // UTC+8, no DST
  const todayStr = nowSGT.toISOString().slice(0, 10);
  const today = forecasts.find(f => f.date === todayStr) || forecasts[0];
  if (!today) return { highF: null, highC: null, source: 'NEA', error: `no entry matching ${todayStr}` };
  if (today.date !== todayStr) {
    return { highF: null, highC: null, source: 'NEA', error: `date mismatch — wanted ${todayStr}, only found ${today.date}` };
  }

  const highC = parseFloat(today.temperature?.high);
  return { highF: isNaN(highC) ? null : parseFloat((highC*9/5+32).toFixed(1)), highC: isNaN(highC) ? null : highC, source: 'NEA', error: null, narrative: today.forecast };
}

// DWD (Munich) via Bright Sky — a well-established free wrapper around DWD's
// raw MOSMIX forecast data (2M+ requests/day in production, no key needed).
// Genuinely keyless (confirmed: DWD's open-data server requires no auth).
async function fetchDWDForecast(station) {
  const meta = STATION_META[station];
  const todayStr = new Date().toISOString().slice(0, 10); // Europe/Berlin is close enough to UTC-day for this purpose
  const url = `https://api.brightsky.dev/weather?lat=${meta.lat}&lon=${meta.lon}&date=${todayStr}`;
  const res = await fetch(url);
  if (!res.ok) return { highF: null, highC: null, source: 'DWD', error: `HTTP ${res.status}` };
  const json = await res.json();
  const hours = json?.weather;
  if (!hours || !hours.length) return { highF: null, highC: null, source: 'DWD', error: 'no weather data for today' };
  const temps = hours.map(h => h.temperature).filter(t => t !== null && t !== undefined);
  if (!temps.length) return { highF: null, highC: null, source: 'DWD', error: 'no temperature values today' };
  const highC = Math.max(...temps);
  return { highF: parseFloat((highC*9/5+32).toFixed(1)), highC: parseFloat(highC.toFixed(1)), source: 'DWD', error: null, narrative: null };
}

async function fetchHourlyMetNo(station, meta, openMeteoError) {
  try {
    const url = `https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${meta.lat}&lon=${meta.lon}`;
    const res = await fetch(url, { headers: { 'User-Agent': 'PolyScan24-7/1.0 github.com/WillowKM/polyscanv2' } });
    if (!res.ok) {
      const reason = `MET Norway HTTP ${res.status}`;
      console.error(`[MET Norway] ${station} failed: ${reason}`);
      return { rows: [], error: openMeteoError ? `${openMeteoError}; fallback also failed (${reason})` : reason };
    }
    const json = await res.json();
    const series = json?.properties?.timeseries;
    if (!series || !series.length) {
      return { rows: [], error: 'MET Norway returned no timeseries data' };
    }
    // Only keep today's entries (compact endpoint returns several days)
    const todayStr = new Date().toISOString().slice(0, 10);
    const rows = series
      .filter(entry => entry.time.startsWith(todayStr))
      .map(entry => {
        const details = entry.data?.instant?.details || {};
        const next1h = entry.data?.next_1_hours?.summary?.symbol_code || '';
        const tempC = details.air_temperature ?? null;
        const humidity = details.relative_humidity ?? null;
        // /complete usually includes dew_point_temperature directly; fall back
        // to computing it from temp+humidity if this location doesn't have it.
        const dewC = details.dew_point_temperature ?? computeDewPoint(tempC, humidity);
        return {
          time:     entry.time,
          tempC:    tempC,
          dewC:     dewC,
          humidity: humidity,
          cloud:    details.cloud_area_fraction ?? null,
          precip:   entry.data?.next_1_hours?.details?.precipitation_amount ?? null,
          cond:     metNoSymbolToCond(next1h),
          windDeg:  details.wind_from_direction ?? null,
          pressure: details.air_pressure_at_sea_level ?? null,
        };
      });
    return { rows, error: null, source: 'met-norway' };
  } catch(e) {
    console.error(`[MET Norway] ${station} threw: ${e.message}`);
    return { rows: [], error: openMeteoError ? `${openMeteoError}; fallback also failed (${e.message})` : e.message };
  }
}

function metNoSymbolToCond(symbolCode) {
  if (!symbolCode) return null;
  if (/thunder/.test(symbolCode)) return 'T-Storm';
  if (/rain|sleet|showers/.test(symbolCode)) return 'Rain';
  if (/snow/.test(symbolCode)) return 'Snow';
  if (/fog/.test(symbolCode)) return 'Fog';
  if (/cloudy/.test(symbolCode)) return 'Cloudy';
  if (/fair|clearsky|partlycloudy/.test(symbolCode)) return 'Fair';
  return null;
}

// ── STABILITY ENGINE ─────────────────────────────────────────────────────────
// Five-signal check, built from the Beijing (volatile/overshoot) vs Incheon
// (stable) case comparison. Input rows are always metric (°C) from
// Open-Meteo. Returns a green/red badge plus a flag breakdown so we can see
// WHY a city is flagged, and a suggested estimate adjustment in °C to apply
// on top of the source forecast high.
function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a,b)=>a-b);
  const mid = Math.floor(s.length/2);
  return s.length % 2 ? s[mid] : parseFloat(((s[mid-1]+s[mid])/2).toFixed(1));
}

function computeStability(hourlyRows, fetchError, source) {
  const flags = {
    dewPointDrift:   false,
    cloudVolatility: false,
    stormRecency:    false,
    tempCurveShape:  false,
    windShift:       false,
    pressureSwing:   false,
  };
  const notes = [];

  const valid = hourlyRows.filter(r => r.dewC !== null || r.tempC !== null);
  if (!valid.length) {
    return {
      score: 'unknown', flags,
      notes: [fetchError ? `Open-Meteo fetch failed: ${fetchError}` : 'No hourly data available'],
      redCount: 0, estimateAdjustmentC: 0, forecastHighC: null, raw: null, patternDay: null,
    };
  }

  // 1. Dew point drift — max minus min across today's hours
  const dews = valid.map(r => r.dewC).filter(v => v !== null);
  let dewDrift = null;
  if (dews.length >= 2) {
    dewDrift = parseFloat((Math.max(...dews) - Math.min(...dews)).toFixed(1));
    if (dewDrift >= 2) {
      flags.dewPointDrift = true;
      notes.push(`Dew point swings ${dewDrift.toFixed(1)}°C across the day — air mass likely changing`);
    }
  }

  // 2. Cloud cover volatility — range crosses both a clear band and an overcast band
  const clouds = valid.map(r => r.cloud).filter(v => v !== null);
  let cloudRange = null;
  if (clouds.length >= 2) {
    const hasLow  = clouds.some(c => c <= 20);
    const hasHigh = clouds.some(c => c >= 70);
    cloudRange = Math.max(...clouds) - Math.min(...clouds);
    if (hasLow && hasHigh && cloudRange >= 50) {
      flags.cloudVolatility = true;
      notes.push('Cloud cover swings between clear and overcast');
    }
  }

  // 3. Storm recency — thunderstorm/heavy rain earlier in the day, clearing by now
  const stormHours = valid.filter(r => r.cond === 'T-Storm' || r.cond === 'Rain');
  const clearNow   = valid.filter(r => r.cond === 'Fair');
  if (stormHours.length && clearNow.length && valid.indexOf(stormHours[stormHours.length - 1]) < valid.length - 1) {
    flags.stormRecency = true;
    notes.push('Storm/rain earlier today, clearing to fair — overshoot risk');
  }

  // 4. Temp curve shape — still climbing steeply in the last few daytime hours, no plateau
  const daytime = valid.filter(r => {
    const hr = parseInt((r.time || '').split('T')[1]?.slice(0,2) || '-1', 10);
    return hr >= 10 && hr <= 16;
  });
  const temps = daytime.map(r => r.tempC).filter(v => v !== null);
  let tempSlope = null;
  if (temps.length >= 3) {
    tempSlope = parseFloat(((temps[temps.length - 1] - temps[0]) / (temps.length - 1)).toFixed(2));
    if (tempSlope >= 1) {
      flags.tempCurveShape = true;
      notes.push('Temp still climbing steadily through peak hours — may run above forecast');
    }
  }

  // 5. Wind shift — abrupt direction change across the day (>90°)
  const degs = valid.map(r => r.windDeg).filter(v => v !== null);
  let windShiftDeg = null;
  if (degs.length >= 2) {
    const a = degs[0], b = degs[degs.length - 1];
    let diff = Math.abs(a - b);
    diff = Math.min(diff, 360 - diff);
    windShiftDeg = parseFloat(diff.toFixed(0));
    if (diff >= 90) {
      flags.windShift = true;
      notes.push('Wind direction shifts sharply — air mass change likely');
    }
  }

  // 6. Pressure swing — flat/steady pressure all day is one of the clearest
  // "boring, predictable day" signals. Range >= 5 hPa across the day = unstable.
  const pressures = valid.map(r => r.pressure).filter(v => v !== null);
  let pressureRange = null, pressureTrend = 'flat';
  if (pressures.length >= 2) {
    pressureRange = parseFloat((Math.max(...pressures) - Math.min(...pressures)).toFixed(1));
    const delta = pressures[pressures.length-1] - pressures[0];
    pressureTrend = delta > 1 ? 'rising' : delta < -1 ? 'falling' : 'flat';
    if (pressureRange >= 5) {
      flags.pressureSwing = true;
      notes.push(`Pressure swings ${pressureRange.toFixed(1)}hPa across the day — less stable pattern`);
    }
  }

  const redCount = Object.values(flags).filter(Boolean).length;
  const score = redCount >= 2 ? 'red' : 'green';

  // Heuristic estimate bump — starting point only, to be tuned against
  // logged trade outcomes over time (Beijing-style overshoot went +2°C).
  let estimateAdjustmentC = 0;
  if (flags.stormRecency && flags.tempCurveShape) estimateAdjustmentC = 2;
  else if (redCount >= 2) estimateAdjustmentC = 1;

  // ── FORECAST HIGH ───────────────────────────────────────────────────────
  // The actual forecasted maximum temperature for the whole day, from the
  // hourly model — this is what should be compared against a Yes bracket's
  // temperature range, NOT the "observed high so far" (which only reflects
  // hours that have already happened).
  const allTemps = valid.map(r => r.tempC).filter(v => v !== null);
  const forecastHighC = allTemps.length ? parseFloat(Math.max(...allTemps).toFixed(1)) : null;

  // ── PATTERN DAY ─────────────────────────────────────────────────────────
  // Separate from the red/green risk score above. This answers a different
  // question: "is today's weather STORY simple and uniform (all cloudy, all
  // sunny) or a mixed bag (sun/rain/storm in one afternoon)?" A city can be
  // green on stability but still be a "mixed" weather story, and vice versa.
  const condCounts = {};
  valid.forEach(r => { if (r.cond) condCounts[r.cond] = (condCounts[r.cond] || 0) + 1; });
  const condEntries = Object.entries(condCounts).sort((a,b) => b[1]-a[1]);
  let patternDay = null;
  if (condEntries.length) {
    const [dominantCond, dominantCount] = condEntries[0];
    const pctDominant = parseFloat(((dominantCount / valid.length) * 100).toFixed(0));
    const CONDICONS = { Fair:'☀️', Cloudy:'☁️', Rain:'🌧️', 'T-Storm':'⛈️', Snow:'❄️', Fog:'🌫️' };
    patternDay = {
      dominantCond,
      pctDominant,
      isPatternDay: pctDominant >= 75,
      label: `${CONDICONS[dominantCond] || ''} ${dominantCond} ${pctDominant}% of the day`,
    };
  }

  return {
    score, flags, notes, redCount, estimateAdjustmentC, forecastHighC, source: source || 'open-meteo',
    patternDay,
    raw: {
      dew:      { min: dews.length ? Math.min(...dews) : null,          max: dews.length ? Math.max(...dews) : null,          median: median(dews),      driftC: dewDrift },
      cloud:    { min: clouds.length ? Math.min(...clouds) : null,      max: clouds.length ? Math.max(...clouds) : null,      median: median(clouds),    rangePct: cloudRange },
      humidity: { min: valid.length ? Math.min(...valid.map(r=>r.humidity).filter(v=>v!==null)) : null, max: valid.length ? Math.max(...valid.map(r=>r.humidity).filter(v=>v!==null)) : null, median: median(valid.map(r=>r.humidity).filter(v=>v!==null)) },
      wind:     { shiftDeg: windShiftDeg },
      tempSlope: tempSlope,
      pressure: { rangeHpa: pressureRange, trend: pressureTrend },
    },
  };
}

async function fetchStation(station) {
  const meta = STATION_META[station];
  const isUS = US_STATIONS.has(station);

  // Only two pages needed now:
  // 1. current-conditions → temp, cond, humidity, sunrise/sunset
  // 2. forecast → sunrise/sunset fallback
  // Hourly page was only ever used for high-temp scraping which we no longer do.
  const currentUrl  = `https://www.wunderground.com/weather/${station}`;
  const forecastUrl = `https://www.wunderground.com/forecast/${meta.cc}/${meta.city}/${station}`;

  const [currentRes, forecastRes] = await Promise.allSettled([
    fetch(currentUrl,  { headers: WU_HEADERS, timeout: 12000 }),
    fetch(forecastUrl, { headers: WU_HEADERS, timeout: 12000 }),
  ]);

  let temp = null, cond = '', humidity = null, sunrise = null, sunset = null, wuForecastHighRaw = null;

  if (currentRes.status === 'fulfilled' && currentRes.value.ok) {
    const html = await currentRes.value.text();
    temp     = parseCurrentTemp(html);
    cond     = parseCond(html);
    humidity = parseHumidity(html);
    const sun = parseSunTimes(html);
    sunrise = sun.sunrise; sunset = sun.sunset;
  }

  // Sunrise/sunset fallback + WU's own forecasted high from the forecast page
  if (forecastRes.status === 'fulfilled' && forecastRes.value.ok) {
    const html = await forecastRes.value.text();
    if (!sunrise || !sunset) {
      const sun = parseSunTimes(html);
      if (!sunrise) sunrise = sun.sunrise;
      if (!sunset)  sunset  = sun.sunset;
    }
    wuForecastHighRaw = parseWUForecastHigh(html);
  }

  // ── Trend ─────────────────────────────────────────────────────────────────
  const prevTemp = PREV_TEMPS[station] || null;
  let trend = 'up';
  if (prevTemp !== null && temp !== null) trend = temp >= prevTemp ? 'up' : 'down';
  if (temp !== null) PREV_TEMPS[station] = temp;

  // ── Observed daily high ───────────────────────────────────────────────────
  // Instead of forecasting or scraping, we simply track the highest current
  // temp we have seen today from our own polling. Resets when the server
  // restarts (Render restarts daily) or when the date changes.
  // temp here is raw from Wunderground — still in °F for US stations at
  // this point, converted to °C below in the return statement.
  const today = todayString();
  if (!DAILY_HIGHS[station] || DAILY_HIGHS[station].date !== today) {
    // New day or first reading — initialise with current temp
    if (temp !== null) DAILY_HIGHS[station] = { date: today, high: temp };
  } else if (temp !== null && temp > DAILY_HIGHS[station].high) {
    DAILY_HIGHS[station].high = temp;
  }
  const observedHigh = DAILY_HIGHS[station] ? DAILY_HIGHS[station].high : null;

  // ── Stability engine (Open-Meteo hourly, always metric) ─────────────────
  // Raw scraped WU values are always °F under the hood (toC() converts for
  // non-US display below) — so the stability engine, which needs °C to
  // compare against Open-Meteo, must always run the conversion here too.
  const { rows: hourlyRows, error: hourlyError, source: hourlySource } = await fetchHourly(station);
  const stability  = computeStability(hourlyRows, hourlyError, hourlySource);
  const sourceHighC = toC(observedHigh); // observed so far today — NOT a forecast
  const forecastHighC = stability.forecastHighC; // actual forecasted max for the whole day (already °C)
  const estimateHighC = forecastHighC !== null
    ? parseFloat((forecastHighC + stability.estimateAdjustmentC).toFixed(1))
    : null;
  // Mirror into the station's display unit for convenience
  const forecastHighDisplay = forecastHighC !== null
    ? (isUS ? parseFloat((forecastHighC * 9/5 + 32).toFixed(1)) : forecastHighC)
    : null;
  const estimateHighDisplay = estimateHighC !== null
    ? (isUS ? parseFloat((estimateHighC * 9/5 + 32).toFixed(1)) : estimateHighC)
    : null;
  // WU's own forecasted high is scraped already in the station's native
  // display unit (imperial JSON for US stations, same convention as
  // observedHigh above) — no conversion needed for display, but we also
  // compute its °C equivalent so it's directly comparable to forecastHighC.
  // WU's forecast page returns Fahrenheit for EVERY city, not just US ones
  // (their site defaults to imperial units regardless of location) — so this
  // always needs converting to °C for the disagreement comparison, and is
  // only shown in raw Fahrenheit for US stations in the display value.
  const wuForecastHighC = wuForecastHighRaw !== null ? toC(wuForecastHighRaw) : null;
  const wuForecastHighDisplay = wuForecastHighRaw !== null
    ? (isUS ? wuForecastHighRaw : wuForecastHighC)
    : null;
  // Two genuinely independent sources (WU's own forecaster vs the MET
  // Norway/Open-Meteo model) disagreeing by 1.5°C+ is itself a useful signal
  // — worth flagging rather than silently picking one.
  const sourceDisagreementC = (wuForecastHighC !== null && forecastHighC !== null)
    ? parseFloat(Math.abs(wuForecastHighC - forecastHighC).toFixed(1))
    : null;

  // ── OFFICIAL SOURCE (excellent tier only) ────────────────────────────────
  // The actual national agency's own forecast — not a gridded model. Where
  // this disagrees meaningfully with WU specifically, that's the signal
  // worth watching: most retail traders on Polymarket anchor to WU, so a
  // verified official source disagreeing with WU can mean the market is
  // mispriced against WU's number rather than the more accurate one.
  const sourceQuality = SOURCE_QUALITY[station] || 'poor';
  let official = { highF: null, highC: null, source: null, error: null };
  if (OFFICIAL_SOURCE_WIRED.has(station)) {
    official = await fetchOfficialForecast(station);
  }
  const officialHighDisplay = official.highC !== null
    ? (isUS ? official.highF : official.highC)
    : null;
  const officialVsWU_C = (official.highC !== null && wuForecastHighC !== null)
    ? parseFloat((official.highC - wuForecastHighC).toFixed(1)) // positive = official running warmer than WU
    : null;

  return {
    temp:      isUS ? temp         : toC(temp),
    high:      isUS ? observedHigh : toC(observedHigh),
    highSource: 'observed',
    cond, humidity, trend, sunrise, sunset,
    unit: isUS ? 'F' : 'C',
    stability: {
      score:      stability.score,       // 'green' | 'red' | 'unknown'
      redCount:   stability.redCount,
      flags:      stability.flags,
      notes:      stability.notes,
      raw:        stability.raw,         // dew/cloud/humidity/wind/pressure min-median-max, for every city not just red ones
      patternDay: stability.patternDay,  // dominant condition + % of day + isPatternDay flag
      sourceHighC:    sourceHighC,
      forecastHighC:  forecastHighC,
      estimateHighC:  estimateHighC,
      sourceHigh:     isUS ? observedHigh       : sourceHighC,     // observed so far, in station's display unit
      forecastHigh:   forecastHighDisplay,                          // forecasted max for the whole day (MET Norway/Open-Meteo model) — compare this against Yes bracket ranges
      estimateHigh:   estimateHighDisplay,                          // forecast high, adjusted by stability signals
      wuForecastHigh: wuForecastHighDisplay,                        // WU's OWN forecasted high, scraped directly — shown in the station's correct display unit
      sourceDisagreementC: sourceDisagreementC,                     // |WU forecast - model forecast|, in °C — flag when this is large
      sourceQuality:  sourceQuality,                                // 'excellent' | 'good' | 'weak' | 'poor' — from the 50-city audit
      officialHigh:      officialHighDisplay,                       // the actual national agency's own forecast (excellent tier only)
      officialSourceName: official.source,                          // 'NWS' | 'HKO' | 'NEA' | null
      officialNarrative:  official.narrative || null,
      officialError:      official.error,
      officialVsWU_C:     officialVsWU_C,                           // positive = official source running warmer than WU
    },
  };
}

// ── API ROUTES ──────────────────────────────────────────────────────────────

// Weather for a station
app.get('/weather/:station', async (req, res) => {
  const cacheKey = req.params.station.toUpperCase();
  if (CACHE[cacheKey] && (Date.now() - CACHE[cacheKey].ts) < CACHE_TTL) {
    return res.json({ ...CACHE[cacheKey].data, cached: true });
  }
  try {
    const data = await fetchStation(cacheKey);
    CACHE[cacheKey] = { data, ts: Date.now() };
    res.json({ ...data, station: cacheKey, cached: false });
  } catch(err) {
    if (CACHE[cacheKey]) return res.json({ ...CACHE[cacheKey].data, cached: true, stale: true });
    res.status(500).json({ error: err.message, station: cacheKey });
  }
});

// Get today's bets from markets.json
app.get('/markets', (req, res) => {
  const data = cleanOldBets();
  res.json(data);
});

// Add a bet for today
// Body: { city, tempC, bracketSlug, isUS }
// Non-US: bracketSlug = "28c",  tempC = 28
// US:     bracketSlug = "88-89f", tempC = null
app.post('/markets/bet', (req, res) => {
  const { city, tempC, bracketSlug, isUS } = req.body;
  if (!city || !bracketSlug) return res.status(400).json({ error: 'city and bracketSlug required' });

  const eventSlug  = buildEventSlug(city);
  if (!eventSlug) return res.status(400).json({ error: 'unknown city' });

  // Build the market slug using whatever bracket format was sent
  // Non-US: "highest-temperature-in-london-on-june-22-2026-28c"
  // US:     "highest-temperature-in-atlanta-on-june-22-2026-88-89f"
  const marketSlug = `${eventSlug}-${bracketSlug}`;

  const data = cleanOldBets();
  data.bets = data.bets.filter(b => b.city !== city);
  data.bets.push({
    city,
    tempC:       tempC !== null && tempC !== undefined ? parseInt(tempC) : null,
    bracketSlug, // e.g. "28c" or "88-89f"
    isUS:        !!isUS,
    date:        todayString(),
    eventSlug,
    marketSlug,
    eventUrl:  `https://polymarket.com/event/${eventSlug}`,
    marketUrl: `https://polymarket.com/event/${eventSlug}/${marketSlug}`,
    addedAt:   new Date().toISOString(),
  });
  saveMarkets(data);
  delete POLY_CACHE[city];
  res.json({ ok: true, bet: data.bets.find(b => b.city === city) });
});

// Remove a bet
app.delete('/markets/bet/:city', (req, res) => {
  const city = req.params.city;
  const data = loadMarkets();
  data.bets = data.bets.filter(b => b.city !== city);
  saveMarkets(data);
  res.json({ ok: true });
});

// Live Polymarket odds for a city (uses Gamma API)
app.get('/poly/:city', async (req, res) => {
  const city = decodeURIComponent(req.params.city);
  try {
    const data = await fetchPolymarketEvent(city);
    if (!data) return res.status(404).json({ error: 'no market found' });

    // If we have a stored bet for this city, also return the specific bracket prob
    const markets = loadMarkets();
    const bet = markets.bets.find(b => b.city === city);
    let betProb = null;
    let settled = null;
    if (bet) {
      betProb = findBracketProb(data, bet);
      settled = maybeSettleBet(bet, betProb);
    }

    res.json({ ...data, betProb, bet: bet || null, settled });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Batch poly odds for multiple cities (used by ticker)
app.post('/poly/batch', async (req, res) => {
  const { cities } = req.body; // array of city names
  if (!cities || !Array.isArray(cities)) return res.status(400).json({ error: 'cities array required' });

  const markets = loadMarkets();
  const results = await Promise.allSettled(
    cities.map(async city => {
      const polyData = await fetchPolymarketEvent(city);
      const bet      = markets.bets.find(b => b.city === city);
      let betProb    = null;
      let settled    = null;
      if (polyData && bet) {
        betProb = findBracketProb(polyData, bet);
        settled = maybeSettleBet(bet, betProb);
      }
      return { city, polyData, bet: bet || null, betProb, settled };
    })
  );

  const out = {};
  results.forEach(r => {
    if (r.status === 'fulfilled') out[r.value.city] = r.value;
  });
  res.json(out);
});

// Permanent win/loss record — never auto-cleaned, survives daily rollover and deploys
app.get('/record', (req, res) => {
  res.json(loadRecord());
});

// ── CALCULATOR ROUTES ────────────────────────────────────────────────────────

// Auto-resolve open trades once their bracket's live price hits an extreme.
// Polymarket brackets settle to ~99-100c (won) or ~0-1c (lost) as the day's
// actual high becomes certain — the API rounds to whole cents, so we treat
// >=99c as resolved-yes and <=1c as resolved-no. Matching is by exact
// bracket label, which is reliable for trades logged via the scanner chips
// (label comes straight from Polymarket's own data) but may miss free-typed
// manual entries if the label doesn't match exactly — those still settle
// fine manually via the Won/Lost buttons.
function autoSettleOpenTrades(calc) {
  let changed = false;
  const today = todaysTrades(calc);
  for (const trade of today) {
    if (trade.status !== 'open') continue;
    const cached = POLY_CACHE[trade.city];
    const outcomes = cached?.data?.outcomes;
    if (!outcomes) continue;
    const match = outcomes.find(o => o.bracket === trade.bracketLabel);
    if (!match || match.prob === null) continue;

    let resolvedOutcome = null;
    if (match.prob >= 99.1)      resolvedOutcome = trade.side === 'YES' ? 'WIN' : 'LOSS';
    else if (match.prob <= 0.9)  resolvedOutcome = trade.side === 'YES' ? 'LOSS' : 'WIN';
    if (!resolvedOutcome) continue;

    trade.status = resolvedOutcome;
    trade.settledAt = new Date().toISOString();
    trade.profit = computeProfit(trade);
    trade.autoResolved = true;
    changed = true;
  }
  return changed;
}

// Get settings + today's summary + today's trades
app.get('/calc/state', async (req, res) => {
  try {
    const calc = await loadCalc();
    if (autoSettleOpenTrades(calc)) await saveCalc(calc);
    res.json({
      settings: calc.settings,
      summary:  calcSummary(calc),
      trades:   todaysTrades(calc),
    });
  } catch(e) {
    console.error('[calc/state] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Update settings (portfolio, exposureCap, targetPct)
app.post('/calc/settings', async (req, res) => {
  try {
    const { portfolio, exposureCap, targetPct } = req.body;
    const calc = await loadCalc();
    if (portfolio    !== undefined) calc.settings.portfolio   = parseFloat(portfolio);
    if (exposureCap  !== undefined) calc.settings.exposureCap = parseFloat(exposureCap);
    if (targetPct    !== undefined) calc.settings.targetPct   = parseFloat(targetPct);
    await saveCalc(calc);
    res.json({ ok: true, settings: calc.settings, summary: calcSummary(calc) });
  } catch(e) {
    console.error('[calc/settings] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Log a new trade leg
// Body: { city, strategy ('1'|'2'|'3'), side ('YES'|'NO'), bracketLabel, stake, entryPriceCents, session ('asian'|'eu'|'us') }
app.post('/calc/trades', async (req, res) => {
  try {
    const { city, strategy, side, bracketLabel, stake, entryPriceCents, session } = req.body;
    if (!city || !strategy || !side || !stake || !entryPriceCents) {
      return res.status(400).json({ error: 'city, strategy, side, stake, entryPriceCents required' });
    }
    if (session && !['asian','eu','us'].includes(session)) {
      return res.status(400).json({ error: 'session must be asian, eu, or us' });
    }
    const calc = await loadCalc();
    const trade = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2,7)}`,
      city, strategy, side, bracketLabel: bracketLabel || '',
      stake: parseFloat(stake),
      entryPriceCents: parseFloat(entryPriceCents),
      session: session || null, // 'asian' | 'eu' | 'us' | null (unassigned)
      status: 'open', // open | WIN | LOSS | CASHOUT
      cashoutPriceCents: null,
      sastDate: todaySAST(),
      openedAt: new Date().toISOString(),
      settledAt: null,
    };
    calc.trades.unshift(trade);
    await saveCalc(calc);
    res.json({ ok: true, trade, summary: calcSummary(calc) });
  } catch(e) {
    console.error('[calc/trades POST] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Settle a trade: WIN, LOSS, or CASHOUT (needs cashoutPriceCents)
app.post('/calc/trades/:id/settle', async (req, res) => {
  try {
    const { outcome, cashoutPriceCents } = req.body;
    if (!['WIN','LOSS','CASHOUT'].includes(outcome)) return res.status(400).json({ error: 'outcome must be WIN, LOSS, or CASHOUT' });
    if (outcome === 'CASHOUT' && !cashoutPriceCents) return res.status(400).json({ error: 'cashoutPriceCents required for CASHOUT' });

    const calc = await loadCalc();
    const trade = calc.trades.find(t => t.id === req.params.id);
    if (!trade) return res.status(404).json({ error: 'trade not found' });

    trade.status = outcome;
    if (outcome === 'CASHOUT') trade.cashoutPriceCents = parseFloat(cashoutPriceCents);
    trade.settledAt = new Date().toISOString();
    trade.profit = computeProfit(trade);
    await saveCalc(calc);
    res.json({ ok: true, trade, summary: calcSummary(calc) });
  } catch(e) {
    console.error('[calc/trades settle] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Reassign a trade's session after the fact (in case it was logged unassigned or wrong)
app.post('/calc/trades/:id/session', async (req, res) => {
  try {
    const { session } = req.body;
    if (!['asian','eu','us'].includes(session)) return res.status(400).json({ error: 'session must be asian, eu, or us' });
    const calc = await loadCalc();
    const trade = calc.trades.find(t => t.id === req.params.id);
    if (!trade) return res.status(404).json({ error: 'trade not found' });
    trade.session = session;
    await saveCalc(calc);
    res.json({ ok: true, trade, summary: calcSummary(calc) });
  } catch(e) {
    console.error('[calc/trades session] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Delete a trade (mistakes / duplicate entry)
app.delete('/calc/trades/:id', async (req, res) => {
  try {
    const calc = await loadCalc();
    calc.trades = calc.trades.filter(t => t.id !== req.params.id);
    await saveCalc(calc);
    res.json({ ok: true, summary: calcSummary(calc) });
  } catch(e) {
    console.error('[calc/trades DELETE] error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Batch weather + stability for the opportunity scanner (reuses the same
// cache as /weather/:station — this just loops it for many stations at once
// instead of the front-end firing 26 separate requests).
app.post('/weather/batch', async (req, res) => {
  const { stations } = req.body;
  if (!stations || !Array.isArray(stations)) return res.status(400).json({ error: 'stations array required' });

  const results = await Promise.allSettled(stations.map(async raw => {
    const station = raw.toUpperCase();
    if (CACHE[station] && (Date.now() - CACHE[station].ts) < CACHE_TTL) {
      return { station, data: CACHE[station].data, cached: true };
    }
    const data = await fetchStation(station);
    CACHE[station] = { data, ts: Date.now() };
    return { station, data, cached: false };
  }));

  const out = {};
  results.forEach((r, i) => {
    const station = stations[i].toUpperCase();
    if (r.status === 'fulfilled') out[station] = r.value.data;
    else out[station] = { error: r.reason?.message || 'failed' };
  });
  res.json(out);
});


// ── STATIONEDGE V1 ──────────────────────────────────────────────────────────
// Separate page and API. This does not use Weather Underground and does not
// alter the calculator. Phase 1 reads exact station observations from the
// NOAA Aviation Weather Center, with HKO official open data for Hong Kong.
const STATIONEDGE_STATIONS = {
  HKO:  { city:'Hong Kong',     station:'Hong Kong Observatory', tz:'Asia/Hong_Kong', source:'hko' },
  NZWN: { city:'Wellington',    station:'Wellington Intl',       tz:'Pacific/Auckland', source:'metar' },
  RJTT: { city:'Tokyo',         station:'Haneda Airport',        tz:'Asia/Tokyo', source:'metar' },
  RKSI: { city:'Seoul',         station:'Incheon Intl',          tz:'Asia/Seoul', source:'metar' },
  RKPK: { city:'Busan',         station:'Gimhae Intl',           tz:'Asia/Seoul', source:'metar' },
  EGLC: { city:'London',        station:'London City Airport',   tz:'Europe/London', source:'metar' },
  EDDM: { city:'Munich',        station:'Munich Airport',        tz:'Europe/Berlin', source:'metar' },
  EHAM: { city:'Amsterdam',     station:'Schiphol Airport',      tz:'Europe/Amsterdam', source:'metar' },
  EFHK: { city:'Helsinki',      station:'Helsinki-Vantaa',       tz:'Europe/Helsinki', source:'metar' },
  KLGA: { city:'New York',      station:'LaGuardia Airport',     tz:'America/New_York', source:'metar' },
  KLAX: { city:'Los Angeles',   station:'Los Angeles Intl',      tz:'America/Los_Angeles', source:'metar' },
  KSFO: { city:'San Francisco', station:'San Francisco Intl',    tz:'America/Los_Angeles', source:'metar' },
  KSEA: { city:'Seattle',       station:'Seattle-Tacoma Intl',   tz:'America/Los_Angeles', source:'metar' },
  LLBG: { city:'Tel Aviv',      station:'Ben Gurion Airport',    tz:'Asia/Jerusalem', source:'metar' },
  LTFM: { city:'Istanbul',      station:'Istanbul Airport',      tz:'Europe/Istanbul', source:'metar' },
  KATL: { city:'Atlanta',       station:'Hartsfield-Jackson Intl', tz:'America/New_York', source:'metar' },
  KAUS: { city:'Austin',        station:'Austin-Bergstrom Intl', tz:'America/Chicago', source:'metar' },
  KORD: { city:'Chicago',       station:"O'Hare Intl",           tz:'America/Chicago', source:'metar' },
  KDAL: { city:'Dallas',        station:'Dallas Love Field',     tz:'America/Chicago', source:'metar' },
  KBKF: { city:'Denver',        station:'Buckley SFB',           tz:'America/Denver', source:'metar', lockWindow:[13,15] },
  KHOU: { city:'Houston',       station:'William P. Hobby Airport', tz:'America/Chicago', source:'metar', lockWindow:[13,15] },
  KMIA: { city:'Miami',         station:'Miami Intl',            tz:'America/New_York', source:'metar', lockWindow:[13,15] },
  WSSS: { city:'Singapore',     station:'Changi Airport',        tz:'Asia/Singapore', source:'metar' },
};
// ── STATIONEDGE SUPABASE RESEARCH RECORDER ────────────────────────────────
const SUPABASE_URL = process.env.SUPABASE_URL || null;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || null;

// Continuous forecast-trail snapshot — a NEW, separate table from the one
// above. seSaveForecastResearch only fires once/day inside the 11:00-13:00
// window on green setups (that's its whole job: a single clean research
// lock). This writes on EVERY sweep cycle, unconditionally, for every
// station regardless of stability/pattern/time — so we get a real
// timestamped trail of how the model's own forecast moved through the day,
// for charting alongside the observed temperature curve. Wrapped in its own
// try/catch and called separately from seSaveForecastResearch so a failure
// here can never affect the existing research lock or the engine itself.
async function seSaveForecastSnapshot(data) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !data?.highForecast) return false;
  const hf = data.highForecast;
  const row = {
    station_code: data.code,
    city: data.city,
    forecast_date: data.localDay,
    snapshot_at: new Date().toISOString(),
    predicted_low_c: hf.predictedLowC,
    predicted_high_c: hf.predictedHighC,
    barbell_one: hf.primaryOutcomesC?.[0] ?? null,
    barbell_two: hf.primaryOutcomesC?.[1] ?? null,
    confidence: hf.confidence ?? null,
  };
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/stationedge_snapshots`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SECRET_KEY,
        Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(row)
    });
    if (!response.ok) {
      console.error('[StationEdge Snapshot] Save failed:', await response.text());
      return false;
    }
    return true;
  } catch (e) {
    console.error('[StationEdge Snapshot] Supabase error:', e.message);
    return false;
  }
}

async function seSaveForecastResearch(data) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !data?.highForecast) return false;

  const meta = STATIONEDGE_STATIONS[data.code];
  if (!meta) return false;

  const localHour = seLocalHour(meta);

  // Pre-peak research signal window: 11:00–12:59 station local time.
  if (localHour < 11 || localHour >= 13) return false;

  // Record only green setups.
  if (data.stability < 70 || data.pattern < 70) return false;

  const hf = data.highForecast;
  const row = {
    station_code: data.code,
    city: data.city,
    forecast_date: data.localDay,
    local_signal_time: `${String(localHour).padStart(2, '0')}:00`,
    model_version: 'V2',
    forecast_low: hf.predictedLowC,
    forecast_high: hf.predictedHighC,
    barbell_one: hf.primaryOutcomesC?.[0] ?? null,
    barbell_two: hf.primaryOutcomesC?.[1] ?? null,
    confidence: hf.confidence,
    stability: data.stability,
    pattern_day: data.pattern,
    validation_score: hf.validation?.score ?? null,
    probability_ladder: hf.probabilityLadder ?? null,
    weather_snapshot: {
      driftC: hf.driftC,
      driftStatus: hf.driftStatus,
      heatingTrack: hf.heatingTrack,
      signalWindow: hf.signalWindow,
      officialForecastHighC: hf.officialForecastHighC,
      latest: data.latest,
      stabilityParts: data.stabilityParts,
      patternParts: data.patternParts
    }
  };

  try {
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/stationedge_forecasts?on_conflict=station_code,forecast_date,model_version`,
      {
        method: 'POST',
        headers: {
          apikey: SUPABASE_SECRET_KEY,
          Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=ignore-duplicates'
        },
        body: JSON.stringify(row)
      }
    );

    if (!response.ok) {
      console.error('[StationEdge Research] Save failed:', await response.text());
      return false;
    }

    console.log(`[StationEdge Research] Recorded ${data.city} ${data.code} — ${hf.primaryOutcomesC?.join('/')}°C`);
    return true;
  } catch (e) {
    console.error('[StationEdge Research] Supabase error:', e.message);
    return false;
  }
}

async function seResearchSweep() {
  console.log('[StationEdge Research] Automatic sweep started');
  const codes = Object.keys(STATIONEDGE_STATIONS);

  for (const code of codes) {
    try {
      // Clear only StationEdge cache so the research sweep evaluates fresh station data.
      delete STATIONEDGE_CACHE[code];
      const data = await seStation(code);
      await seSaveForecastResearch(data);
      // Additive only — never lets a snapshot failure touch the sweep above.
      try { await seSaveForecastSnapshot(data); }
      catch (e) { console.error(`[StationEdge Snapshot] ${code} failed:`, e.message); }
    } catch (e) {
      console.error(`[StationEdge Research] ${code} sweep failed:`, e.message);
    }
  }
}

const STATIONEDGE_CACHE = {};
const STATIONEDGE_TTL = 5 * 60 * 1000;

function seNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function seSpreadScore(values, good, bad) {
  const a = values.filter(v => Number.isFinite(v));
  if (a.length < 3) return 50;
  const spread = Math.max(...a) - Math.min(...a);
  if (spread <= good) return 100;
  if (spread >= bad) return 0;
  return Math.round(100 * (bad - spread) / (bad - good));
}
function seRegime(o) {
  const wx = String(o.weather || '').toUpperCase();
  const cloud = String(o.clouds || '').toUpperCase();
  if (/(TS|SH|RA|DZ)/.test(wx)) return 'RAIN';
  if (/(FG|BR)/.test(wx)) return 'FOG/MIST';
  if (/(OVC|BKN)/.test(cloud)) return 'CLOUDY';
  if (/SCT/.test(cloud)) return 'PARTLY CLOUDY';
  if (/(FEW|SKC|CLR)/.test(cloud)) return 'CLEAR';
  return 'UNKNOWN';
}
function seScores(obs, forecast='') {
  const recent = obs.slice(-12);
  const stabilityParts = {
    dewpoint: seSpreadScore(recent.slice(-8).map(o => o.dewpointC), 1, 6),
    humidity: seSpreadScore(recent.slice(-8).map(o => o.humidityPct), 8, 35),
    pressure: seSpreadScore(recent.slice(-8).map(o => o.pressureHpa), 2, 10),
    wind: seSpreadScore(recent.slice(-8).map(o => o.windSpeedKt), 5, 25),
  };
  const stability = Math.round(Object.values(stabilityParts).reduce((a,b)=>a+b,0)/4);
  const regimes = recent.map(seRegime).filter(x => x !== 'UNKNOWN');
  let changes = 0;
  for (let i=1;i<regimes.length;i++) if (regimes[i] !== regimes[i-1]) changes++;
  const markers = (String(forecast).match(/\b(TEMPO|BECMG|PROB\d*)\b/g) || []).length;
  const pattern = regimes.length ? Math.max(0, 100 - changes*12 - Math.min(markers,4)*7) : 50;
  const dominant = regimes.length
    ? [...new Set(regimes)].sort((a,b)=>regimes.filter(x=>x===b).length-regimes.filter(x=>x===a).length)[0]
    : 'UNKNOWN';
  return { stability, stabilityParts, pattern, patternParts:{ dominant, changes, markers } };
}
function seState(meta, obs) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {timeZone:meta.tz, hour:'2-digit', hour12:false}).format(new Date()));
  if (hour < 9) return 'TOO EARLY';
  if (hour < 11) return 'BUILDING';
  if (hour >= 17) return 'TOO LATE';
  const temps = obs.slice(-4).map(o=>o.temperatureC).filter(Number.isFinite);
  if (temps.length >= 3) {
    const delta = temps.at(-1) - temps[0];
    if (delta > 0.5) return 'TRADE WINDOW';
    if (delta <= -0.5) return 'PEAK RISK';
  }
  return 'PEAK APPROACH';
}
async function seFetchMetar(code) {
  const url = `https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(code)}&format=json&hours=24`;
  const r = await fetch(url, { headers:{'User-Agent':'PolyScan-StationEdge/1.0'} });
  if (!r.ok) throw new Error(`AWC METAR ${code}: HTTP ${r.status}`);
  const rows = await r.json();
  return rows.map(x => {
    const temp = seNum(x.temp), dew = seNum(x.dewp);
    let rh = null;
    if (temp !== null && dew !== null) {
      rh = Math.round(100 * Math.exp((17.625*dew)/(243.04+dew) - (17.625*temp)/(243.04+temp)));
    }
    return {
      observedAt: new Date((seNum(x.obsTime) || Date.now()/1000) * 1000).toISOString(),
      temperatureC: temp, dewpointC: dew, humidityPct: rh,
      pressureHpa: seNum(x.altim), windDirDeg: seNum(x.wdir), windSpeedKt: seNum(x.wspd),
      clouds: Array.isArray(x.clouds) ? x.clouds.map(c=>`${c.cover||''}${c.base||''}`).join(' ') : '',
      weather: x.wxString || '', raw: x.rawOb || '', source:'NOAA AWC METAR'
    };
  }).sort((a,b)=>new Date(a.observedAt)-new Date(b.observedAt));
}
async function seFetchTaf(code) {
  const r = await fetch(`https://aviationweather.gov/api/data/taf?ids=${encodeURIComponent(code)}&format=json`, { headers:{'User-Agent':'PolyScan-StationEdge/1.0'} });
  if (!r.ok) return '';
  const rows = await r.json();
  return rows?.[0]?.rawTAF || '';
}
function seDewpoint(temp, rh) {
  if (!Number.isFinite(temp) || !Number.isFinite(rh) || rh <= 0) return null;
  const a=17.625,b=243.04, alpha=Math.log(rh/100)+(a*temp)/(b+temp);
  return b*alpha/(a-alpha);
}
async function seFetchHko() {
  const base='https://data.weather.gov.hk/weatherAPI/opendata/weather.php';
  const r=await fetch(`${base}?dataType=rhrread&lang=en`);
  if (!r.ok) throw new Error(`HKO current: HTTP ${r.status}`);
  const x=await r.json();
  const find=(rows,name)=>seNum((rows||[]).find(v=>v.place===name)?.value);
  const temp=find(x.temperature?.data,'Hong Kong Observatory');
  const rh=find(x.humidity?.data,'Hong Kong Observatory');
  const obs=[{
    observedAt:x.updateTime || new Date().toISOString(), temperatureC:temp,
    dewpointC:seDewpoint(temp,rh), humidityPct:rh, pressureHpa:null,
    windDirDeg:null, windSpeedKt:null, clouds:'', weather:'', raw:JSON.stringify(x),
    source:'HKO Open Data'
  }];
  const fr=await fetch(`${base}?dataType=flw&lang=en`);
  const fx=fr.ok ? await fr.json() : {};
  const forecast=[fx.generalSituation,fx.forecastDesc,fx.outlook].filter(Boolean).join(' | ');
  return {obs, forecast};
}

function seLocalHour(meta) {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone:meta.tz, hour:'2-digit', hour12:false
  }).format(new Date()));
}
function seForecastTemps(forecast) {
  // TAF temperature groups such as TX30/1412Z. Do not treat unrelated TAF
  // numbers as temperatures.
  const vals = [];
  for (const m of String(forecast||'').matchAll(/\bTX(M?\d{2})\/\d{4}Z/g)) {
    vals.push(Number(m[1].replace('M','-')));
  }
  return vals.filter(Number.isFinite);
}
function seObsLocalHour(meta, observedAt) {
  return Number(new Intl.DateTimeFormat('en-GB',{timeZone:meta.tz,hour:'2-digit',hour12:false}).format(new Date(observedAt)));
}
// StationEdge's own code for Hong Kong is 'HKO'; the shared official-source
// routing elsewhere in this file (fetchOfficialForecast, STATION_META) keys
// it as 'VHHH' (the actual ICAO/resolution station code). This just maps
// between the two so StationEdge can reuse that existing infrastructure
// instead of re-implementing it.
function seOfficialLookupCode(code) { return code === 'HKO' ? 'VHHH' : code; }

// Resolves TODAY'S full daily high from a real forecast source — not the
// TAF's TX/TN group (US-format only, absent from most international TAFs,
// which was silently degrading this to a same-hour extrapolation for every
// non-US station) and not a third-party aggregator. Priority:
//   1. The national agency's own forecast (NWS/HKO/NEA/DWD) where wired.
//   2. MET Norway (api.met.no) — a national meteorological institute, not a
//      third-party site — used as the fallback for every other station,
//      taking the max of today's hourly temperatures it publishes.
// This is a forecast (a projection of where the day is headed), as opposed
// to "nowcasting" — very-short-range (0–2hr) extrapolation from current
// observations, which is what aviation TAF amendments and METAR trends are
// closer to. The old current+remaining-hours heuristic below is kept only
// as a same-hour nowcast floor, never as the primary daily-high signal.
const SE_OFFICIAL_HIGH_CACHE = {};
const SE_OFFICIAL_HIGH_TTL = 30 * 60 * 1000;
async function seOfficialDailyHighC(code) {
  const cached = SE_OFFICIAL_HIGH_CACHE[code];
  if (cached && (Date.now() - cached.ts) < SE_OFFICIAL_HIGH_TTL) return cached.data;
  const lookupCode = seOfficialLookupCode(code);
  const meta = STATION_META[lookupCode];
  let result = { highC: null, source: null };
  try {
    if (OFFICIAL_SOURCE_WIRED.has(lookupCode)) {
      const off = await fetchOfficialForecast(lookupCode);
      if (Number.isFinite(off.highC)) result = { highC: off.highC, source: `official:${off.source}` };
    }
    if (result.highC === null && meta) {
      const mn = await fetchHourlyMetNo(code, meta, null);
      const temps = (mn.rows || []).map(r => r.tempC).filter(Number.isFinite);
      if (temps.length) result = { highC: Math.max(...temps), source: 'official:met-norway' };
    }
  } catch (e) {
    console.error(`[StationEdge] Official forecast fetch failed for ${code}:`, e.message);
  }
  SE_OFFICIAL_HIGH_CACHE[code] = { data: result, ts: Date.now() };
  return result;
}

function seForecastCore(meta,obs,forecast,scores,hourOverride=null,officialHighC=null) {
  const temps=obs.map(o=>o.temperatureC).filter(Number.isFinite); if(!temps.length)return null;
  const current=temps.at(-1), observedMax=Math.max(...temps), recent=temps.slice(-4);
  const rise=recent.length>1?recent.at(-1)-recent[0]:0, hour=hourOverride??seLocalHour(meta);
  const latest=obs.at(-1)||{}, regime=seRegime(latest), tx=seForecastTemps(forecast), tafHigh=tx.length?Math.max(...tx):null;
  // Same-hour nowcast floor only — a short extrapolation of current
  // conditions, used to make sure the model never predicts a high BELOW
  // where the station already sits right now. This is not the day's
  // forecast; officialHighC (a real agency source) is.
  let remaining=hour<9?4:hour<11?3:hour<13?2:hour<15?1:0;
  if(rise>1.5)remaining+=1; if(rise<0)remaining-=.5;
  if(['CLOUDY','RAIN','FOG/MIST'].includes(regime))remaining-=.75;
  if(Number.isFinite(latest.humidityPct)&&latest.humidityPct>=80)remaining-=.5;
  if(Number.isFinite(latest.dewpointC)&&current-latest.dewpointC>=8)remaining+=.25;
  if(Number.isFinite(latest.windSpeedKt)&&latest.windSpeedKt>=20)remaining-=.25;
  remaining=Math.max(0,remaining);
  const nowcastFloor=Math.max(observedMax,current+remaining);
  let centre;
  if (officialHighC !== null) {
    // The real forecast leads; the nowcast floor only pulls it up if the
    // station has already observed something hotter than the forecast
    // expected (forecast running cold today).
    centre = Math.max(officialHighC, nowcastFloor*.15 + officialHighC*.85);
  } else if (tafHigh !== null) {
    centre = Math.max(observedMax, nowcastFloor*.35 + tafHigh*.65);
  } else {
    centre = nowcastFloor; // last resort — no real forecast source reachable
  }
  centre=Math.max(observedMax,centre);
  return{centre,current,observedMax,rise,hour,tafHigh,officialHighC,regime,latest};
}
function seProbabilityLadder(centre,scores,core) {
  // NOTE (2026-07): the old base>=80 tier set sigma=.85 (tightest band, most
  // confident). Forward-test data (159 resolved V3 trades) showed that exact
  // bucket — stability+pattern averaging 90+ — hitting only 40-54% of the
  // time, its WORST-performing range, while the model reported its HIGHEST
  // confidence there. Raw stability/pattern spread (how calm dewpoint/
  // humidity/pressure/wind have been recently) doesn't reliably predict
  // where the day's peak lands, so it shouldn't be allowed to narrow the
  // band below what's actually validated. Capped at 1.05 (the old "70-79"
  // tier) until stability is recalibrated against real hit-rate-per-bucket
  // data instead of its own internal spread score.
  const base=scores.stability*.45+scores.pattern*.45; let sigma=base>=70?1.05:1.35;
  if(['RAIN','FOG/MIST'].includes(core.regime))sigma+=.25; if(Math.abs(core.rise)>2)sigma+=.15;

  // NOTE (2026-07-22): "highest temperature of the day" is a ONE-SIDED
  // statistic — it can never resolve below what's already been observed
  // today (core.observedMax). The old symmetric bell curve ignored this,
  // so on a day still actively heating it handed real probability to
  // brackets AT the current reading (e.g. Istanbul sitting at 27C while
  // climbing toward a 28-29C forecast) purely because they were close to
  // centre — flagging a "buy yes" on a bracket the model's own forecast
  // and the live market had both already priced out. Fixed two ways:
  //   1. Skew sigma by direction: still-rising days get a tight downside
  //      (values at/below the current reading are unlikely to be final)
  //      and a looser upside; a day past its peak and cooling gets the
  //      mirror treatment (upside suppressed, since a fresh high is now
  //      unlikely) — this is also what should flag a No on a bracket like
  //      31C once the station is already past today's peak and falling.
  //   2. Hard-zero anything below observedMax — physically impossible.
  let sigmaDown = sigma, sigmaUp = sigma;
  if (core.rise > 0.5) { sigmaDown = sigma * 0.4; sigmaUp = sigma * 1.15; }
  else if (core.rise < -0.5) { sigmaDown = sigma * 1.15; sigmaUp = sigma * 0.4; }

  let ladder=[]; for(let t=Math.floor(centre)-3;t<=Math.ceil(centre)+3;t++){
    const s = t < centre ? sigmaDown : sigmaUp;
    ladder.push({temperatureC:t,weight:Math.exp(-.5*Math.pow((t-centre)/s,2))});
  }
  ladder = ladder.map(x => x.temperatureC < core.observedMax - 0.25 ? {...x, weight:0} : x);
  const total=ladder.reduce((a,x)=>a+x.weight,0);
  ladder=ladder.map(x=>({temperatureC:x.temperatureC,probability:total>0?Math.round(x.weight/total*100):0}));
  ladder.sort((a,b)=>b.probability-a.probability); ladder[0].probability+=100-ladder.reduce((a,x)=>a+x.probability,0); ladder.sort((a,b)=>a.temperatureC-b.temperatureC);
  let pair=null; for(let i=0;i<ladder.length-1;i++){const score=ladder[i].probability+ladder[i+1].probability;if(!pair||score>pair.score)pair={score,outcomes:[ladder[i].temperatureC,ladder[i+1].temperatureC]};}
  const primary=new Set(pair.outcomes);
  ladder=ladder.map(x=>({...x,classification:primary.has(x.temperatureC)?'YES BARBELL':x.probability<=5?'STRONG NO CANDIDATE':x.probability<=12?'NO CANDIDATE':'WATCH / EDGE RISK'}));
  return{ladder,primaryOutcomesC:pair.outcomes,pairProbability:pair.score};
}
function seValidation(meta,obs,core,scores){
  const x=core.latest,c=[],add=(name,ok,detail)=>c.push({name,ok,detail});
  add('Temperature track',core.rise>=-.5,core.rise>.5?'HEATING':core.rise<-.5?'WEAKENING':'STEADY');
  add('Dew point',Number.isFinite(x.dewpointC),Number.isFinite(x.dewpointC)?`${x.dewpointC.toFixed(1)}°C`:'NO DATA');
  add('Humidity',!Number.isFinite(x.humidityPct)||x.humidityPct<85,Number.isFinite(x.humidityPct)?`${x.humidityPct}%`:'NO DATA');
  add('Cloud regime',!['RAIN','FOG/MIST'].includes(core.regime),core.regime);
  add('Wind',!Number.isFinite(x.windSpeedKt)||x.windSpeedKt<25,Number.isFinite(x.windSpeedKt)?`${x.windSpeedKt} kt`:'NO DATA');
  add('Pattern day',scores.pattern>=70,`${scores.pattern}%`); add('Stability',scores.stability>=70,`${scores.stability}%`);
  const score=Math.round(c.reduce((a,x)=>a+(x.ok?1:0),0)/c.length*100);
  return{score,status:score>=70?'SUPPORTED':score>=50?'WEAKENING':'BREAKING',checks:c};
}
async function seHighForecast(code,meta,obs,forecast,scores){
  const official=await seOfficialDailyHighC(code);
  const core=seForecastCore(meta,obs,forecast,scores,null,official.highC); if(!core)return null;
  const p=seProbabilityLadder(core.centre,scores,core),validation=seValidation(meta,obs,core,scores);
  const signalObs=obs.filter(o=>seObsLocalHour(meta,o.observedAt)<=11), ss=seScores(signalObs,forecast);
  const sc=signalObs.length?seForecastCore(meta,signalObs,forecast,ss,11,official.highC):null, sp=sc?seProbabilityLadder(sc.centre,ss,sc):null;
  const initial=sp?.primaryOutcomesC||null,current=p.primaryOutcomesC,drift=initial?((current[0]+current[1])/2)-((initial[0]+initial[1])/2):0;
  const hour=core.hour,signalWindow=hour<9?'COLLECTING DATA':hour<11?'BUILDING FORECAST':hour<13?'PRIMARY SIGNAL WINDOW':hour<14?'LATE SIGNAL / DRIFT MONITOR':'NO NEW SIGNAL';
  let confidence=Math.round(scores.stability*.35+scores.pattern*.35+validation.score*.2+(official.highC!==null?10:core.tafHigh!==null?7:4)); confidence=Math.max(25,Math.min(95,confidence));
  return{predictedLowC:current[0],predictedHighC:current[1],primaryOutcomesC:current,confidence,signalWindow,validation,probabilityLadder:p.ladder,pairProbability:p.pairProbability,initialSignalOutcomesC:initial,driftC:Number(drift.toFixed(1)),driftStatus:drift>=.75?'UPWARD DRIFT':drift<=-.75?'DOWNWARD DRIFT':'STABLE',heatingTrack:validation.status==='SUPPORTED'?'ON FORECAST':validation.status==='WEAKENING'?'WATCH':'OFF FORECAST',officialForecastHighC:official.highC??core.tafHigh,officialForecastSource:official.source,model:'StationEdge High Engine V2'};
}

async function seStation(code) {
  const meta=STATIONEDGE_STATIONS[code];
  if (!meta) throw new Error('Unknown StationEdge station');
  const cached=STATIONEDGE_CACHE[code];
  if (cached && Date.now()-cached.ts < STATIONEDGE_TTL) return cached.data;
  let obs=[], forecast='';
  if (meta.source === 'hko') ({obs,forecast}=await seFetchHko());
  else { obs=await seFetchMetar(code); forecast=await seFetchTaf(code); }
  // Use only the station's current LOCAL calendar day for daily-high analysis.
  const localDayKey = (dateValue) => new Intl.DateTimeFormat('en-CA', {
    timeZone: meta.tz, year:'numeric', month:'2-digit', day:'2-digit'
  }).format(new Date(dateValue));
  const todayKey = localDayKey(new Date());
  const todayObs = obs.filter(o => localDayKey(o.observedAt) === todayKey);

  const scores=seScores(todayObs,forecast);
  const temps=todayObs.map(o=>o.temperatureC).filter(Number.isFinite);
  const highForecast=await seHighForecast(code,meta,todayObs,forecast,scores);
  const data={code,...meta, observations:todayObs, forecast, latest:todayObs.at(-1)||null,
    observedMax:temps.length?Math.max(...temps):null, localDay:todayKey, ...scores,
    highForecast,
    tradeable:scores.stability>=70 && scores.pattern>=70, state:highForecast?.tradeWindow||seState(meta,todayObs)};
  STATIONEDGE_CACHE[code]={ts:Date.now(),data};
  return data;
}
// ── STATIONEDGE V3 — FORWARD-TEST PREDICTION ENGINE ────────────────────────
// V3 does not replace the V2 research engine above (that keeps running
// untouched, writing model_version:'V2' rows). V3 is a separate, simplified
// layer: it reduces the same internal engine's output down to exactly two
// temperature outcomes with probabilities, locks ONE prediction per
// station/day between 11:00–12:59 local station time (regardless of
// stability/pattern scores — we want ALL 15 cities forward-tested), and
// later resolves it against the actual observed high.
const SE_V3_MODEL_VERSION = 'V3-FORWARD';

// Accumulates HKO's daily high in-memory across sweeps, since the HKO Open
// Data feed only returns the CURRENT reading (no historical series like
// METAR does). This is a best-effort stand-in until a dedicated HKO
// historical scraper exists — it resets on server restart, same tradeoff as
// the existing DAILY_HIGHS tracker elsewhere in this file.
const SE_HKO_DAILY = {}; // { 'YYYY-MM-DD': { maxC, lastObservedAt } }

function seIsUsStation(code) {
  return /^K[A-Z0-9]{3}$/.test(code || '');
}
function seNativeUnit(code) {
  return seIsUsStation(code) ? 'F' : 'C';
}
function seToNative(tempC, unit) {
  if (!Number.isFinite(tempC)) return null;
  return unit === 'F' ? Math.round(tempC * 9 / 5 + 32) : Math.round(tempC);
}

// Reduces the existing internal forecast engine's output (probability
// ladder, primary barbell pair) to exactly two native-unit outcomes with
// probabilities. All the dew point / cloud / TAF / pattern analysis stays
// internal — this is the only place V3 looks at it, and only to read the
// two numbers it needs.
function seBuildV3Outcomes(data) {
  const hf = data.highForecast;
  if (!hf || !Array.isArray(hf.primaryOutcomesC) || hf.primaryOutcomesC.length < 2) return null;
  const unit = seNativeUnit(data.code);
  const [c1, c2] = hf.primaryOutcomesC;
  const findProb = (tC) => hf.probabilityLadder?.find(x => x.temperatureC === tC)?.probability ?? null;
  let outcomeOne = seToNative(c1, unit);
  let outcomeTwo = seToNative(c2, unit);
  if (outcomeOne === null || outcomeTwo === null) return null;
  if (outcomeOne === outcomeTwo) outcomeTwo += 1; // unit conversion collapsed two Celsius steps into one native step

  // Third bracket: extend the existing pair by one Celsius step on whichever
  // side of the ladder carries more residual probability — i.e. c1-1 vs c2+1,
  // whichever has the higher model probability. Mirrors the pair-selection
  // logic above (contiguous, probability-ranked) rather than guessing a side.
  const lowC = Math.min(c1, c2), highC = Math.max(c1, c2);
  const belowProb = findProb(lowC - 1);
  const aboveProb = findProb(highC + 1);
  let thirdC = null;
  if (belowProb !== null || aboveProb !== null) {
    thirdC = (aboveProb ?? -1) >= (belowProb ?? -1) ? highC + 1 : lowC - 1;
  }
  let outcomeThree = thirdC !== null ? seToNative(thirdC, unit) : null;
  const outcomeThreeProbability = thirdC !== null ? findProb(thirdC) : null;
  if (outcomeThree !== null && (outcomeThree === outcomeOne || outcomeThree === outcomeTwo)) {
    outcomeThree = null;
  }
  const pairProbability = hf.pairProbability ?? null;
  const tripleProbability = (outcomeThree !== null && Number.isFinite(pairProbability) && Number.isFinite(outcomeThreeProbability))
    ? pairProbability + outcomeThreeProbability
    : null;

  return {
    unit,
    outcomeOne, outcomeTwo, outcomeThree,
    outcomeOneProbability: findProb(c1),
    outcomeTwoProbability: findProb(c2),
    outcomeThreeProbability,
    pairProbability,
    tripleProbability,
  };
}

async function seSupabaseRequest(pathAndQuery, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) return null;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    ...options,
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (!r.ok) {
    console.error('[StationEdge V3] Supabase request failed:', r.status, await r.text());
    return null;
  }
  const text = await r.text();
  return text ? JSON.parse(text) : true;
}

// Locks the first V3 prediction for a station/day. Relies on the same
// (station_code, forecast_date, model_version) unique constraint as V2 —
// Prefer: resolution=ignore-duplicates means a second attempt later in the
// 11:00–12:59 window (or from another sweep) is silently dropped, never
// overwriting the locked row. No stability/pattern gate: every station is
// forward-tested every day.
async function seLockV3Prediction(data) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) return false;
  const meta = STATIONEDGE_STATIONS[data.code];
  if (!meta) return false;
  const localHour = seLocalHour(meta);
  const [winStart, winEnd] = meta.lockWindow || [11, 13]; // end is exclusive
  if (localHour < winStart || localHour >= winEnd) return false;

  const outcomes = seBuildV3Outcomes(data);
  if (!outcomes) return false;

  const row = {
    station_code: data.code,
    city: data.city,
    forecast_date: data.localDay,
    local_signal_time: `${String(localHour).padStart(2, '0')}:00`,
    locked_at: new Date().toISOString(),
    model_version: SE_V3_MODEL_VERSION,
    display_unit: outcomes.unit,
    outcome_one: outcomes.outcomeOne,
    outcome_two: outcomes.outcomeTwo,
    outcome_three: outcomes.outcomeThree,
    outcome_one_probability: outcomes.outcomeOneProbability,
    outcome_two_probability: outcomes.outcomeTwoProbability,
    outcome_three_probability: outcomes.outcomeThreeProbability,
    pair_probability: outcomes.pairProbability,
    triple_probability: outcomes.tripleProbability,
    stability_score: Number.isFinite(data.stability) ? Math.round(data.stability) : null,
    pattern_score: Number.isFinite(data.pattern) ? Math.round(data.pattern) : null,
    result: null,
  };

  const res = await seSupabaseRequest(
    `stationedge_forecasts?on_conflict=station_code,forecast_date,model_version`,
    {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates' },
      body: JSON.stringify(row),
    }
  );
  if (res) console.log(`[StationEdge V3] Locked ${data.city} ${data.code} ${data.localDay} — ${outcomes.outcomeOne}/${outcomes.outcomeTwo}${outcomes.unit}`);
  return !!res;
}

// Pulls the direct-station actual high for a given local calendar day.
// METAR stations: filter the already-fetched 24h observation window to that
// local date and take the max. HKO: use the in-memory daily accumulator
// (see note above — best-effort until a dedicated historical scraper).
async function seActualHighC(code, forecastDate) {
  const meta = STATIONEDGE_STATIONS[code];
  if (!meta) return null;
  if (meta.source === 'hko') {
    return SE_HKO_DAILY[forecastDate]?.maxC ?? null;
  }
  const obs = await seFetchMetar(code);
  const localDayKey = (dateValue) => new Intl.DateTimeFormat('en-CA', {
    timeZone: meta.tz, year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date(dateValue));
  const dayTemps = obs.filter(o => localDayKey(o.observedAt) === forecastDate)
    .map(o => o.temperatureC).filter(Number.isFinite);
  return dayTemps.length ? Math.max(...dayTemps) : null;
}

// Resolves any locked-but-unresolved V3 predictions once it's safe to do so
// (station's local day has moved past the forecast date, or it's late —
// 20:00+ local — in the forecast date itself, i.e. well after the normal
// daily-high peak).
// Polymarket's US daily-high markets resolve in 2°F-wide buckets anchored on
// even numbers (88-89, 90-91, 92-93, 94-95...) — not single-degree exactness.
// So a 95°F prediction and a 94°F actual are the SAME winning outcome. This
// returns the low edge of the bucket a given whole-degree F reading falls
// into; two readings are "the same bucket" iff this returns the same value
// for both.
function sePolymarketBucketLowF(tempF) {
  const mod = ((tempF % 2) + 2) % 2;
  return tempF - mod;
}
function seSameOutcome(actualNative, predictedNative, unit) {
  if (unit === 'F') return sePolymarketBucketLowF(actualNative) === sePolymarketBucketLowF(predictedNative);
  return actualNative === predictedNative; // non-US markets: no confirmed bucket convention, keep exact match
}

// Drift-cover rule for the forward-test book. A forecast that misses its locked
// pair may still resolve HIT when the day lands immediately outside the pair in
// the implicated drift zone. We only allow this on a weak signal structure
// (stability or pattern below 70), matching the observed drift-alert condition.
// Tolerance: <=1°C outside the pair; US markets <=3°F. Larger moves remain MISS.
function seDriftAlertFromSignalTime(value) {
  const m = String(value || '').match(/\|DRIFT:([+-])([0-9.]+)@([0-9]{2}:[0-9]{2})/);
  return m ? { direction: m[1] === '+' ? 1 : -1, magnitude: Number(m[2]), time: m[3] } : null;
}
function seDriftCoveredHit(row, actualNative, unit) {
  if (![actualNative, row.outcome_one, row.outcome_two].every(Number.isFinite)) return false;
  const low = Math.min(row.outcome_one, row.outcome_two), high = Math.max(row.outcome_one, row.outcome_two);
  const outsideDistance = actualNative < low ? low - actualNative : actualNative > high ? actualNative - high : 0;
  const actualDirection = actualNative < low ? -1 : actualNative > high ? 1 : 0;
  if (!outsideDistance || !actualDirection) return false;
  const tolerance = unit === 'F' ? 3 : 1;
  if (outsideDistance > tolerance) return false;

  const alert = seDriftAlertFromSignalTime(row.local_signal_time);
  if (alert) {
    // Drift can be monitored/locked until 20:00, but the special
    // drift-covered HIT rule remains restricted to alerts raised in the
    // original 11:00-12:59 trade-protection window.
    const alertHour = Number(String(alert.time || '').split(':')[0]);
    const inProtectionWindow = Number.isFinite(alertHour) && alertHour >= 11 && alertHour < 13;
    return inProtectionWindow && alert.direction === actualDirection && alert.magnitude <= tolerance;
  }

  // Legacy V3 rows pre-date persisted drift markers. Preserve the existing
  // forward-test book by applying the discovered weak-structure proxy only to
  // those rows; every new row is judged from an actual 11:00-12:59 alert marker.
  return (Number.isFinite(row.stability_score) && row.stability_score < 70) ||
    (Number.isFinite(row.pattern_score) && row.pattern_score < 70);
}

function seV3Result(row, actualNative, unit) {
  const directHit = seSameOutcome(actualNative, row.outcome_one, unit) || seSameOutcome(actualNative, row.outcome_two, unit);
  const driftHit = !directHit && seDriftCoveredHit(row, actualNative, unit);
  const tripleHit = directHit || driftHit || (Number.isFinite(row.outcome_three) && seSameOutcome(actualNative, row.outcome_three, unit));
  return { result: directHit || driftHit ? 'HIT' : 'MISS', driftHit, tripleHit };
}

// Persist the first qualifying drift alert inside local_signal_time so no
// Supabase schema migration is required. Example: 11:00|DRIFT:+1@12:15.
async function seRecordV3DriftAlert(data) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !data?.highForecast) return;
  const meta = STATIONEDGE_STATIONS[data.code]; if (!meta) return;
  const hour = seLocalHour(meta);
  // Drift locking/monitoring is active only from 11:00 until the 20:00
  // local resolution sweep for this station.
  if (hour < 11 || hour >= 20) return;
  const unit = seNativeUnit(data.code);
  const driftNative = unit === 'F' ? data.highForecast.driftC * 9 / 5 : data.highForecast.driftC;
  const tolerance = unit === 'F' ? 3 : 1;
  if (!Number.isFinite(driftNative) || Math.abs(driftNative) < 0.5 || Math.abs(driftNative) > tolerance) return;
  const rows = await seSupabaseRequest(`stationedge_forecasts?station_code=eq.${encodeURIComponent(data.code)}&forecast_date=eq.${encodeURIComponent(data.localDay)}&model_version=eq.${SE_V3_MODEL_VERSION}&select=local_signal_time&limit=1`);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || String(row.local_signal_time || '').includes('|DRIFT:')) return;
  const localTime = new Intl.DateTimeFormat('en-GB',{timeZone:meta.tz,hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date());
  const marker = `${row.local_signal_time || String(hour).padStart(2,'0')+':00'}|DRIFT:${driftNative > 0 ? '+' : '-'}${Math.abs(driftNative).toFixed(unit === 'F' ? 1 : 1)}@${localTime}`;
  await seSupabaseRequest(`stationedge_forecasts?station_code=eq.${encodeURIComponent(data.code)}&forecast_date=eq.${encodeURIComponent(data.localDay)}&model_version=eq.${SE_V3_MODEL_VERSION}`, { method:'PATCH', body:JSON.stringify({ local_signal_time: marker }) });
  console.log(`[StationEdge V3] Drift alert persisted ${data.code} ${data.localDay} — ${marker}`);
}

async function seResolveV3Predictions() {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) return;
  const pending = await seSupabaseRequest(
    `stationedge_forecasts?model_version=eq.${SE_V3_MODEL_VERSION}&result=is.null&select=station_code,city,forecast_date,outcome_one,outcome_two,outcome_three,display_unit,stability_score,pattern_score,local_signal_time`
  );
  if (!Array.isArray(pending) || !pending.length) return;

  for (const row of pending) {
    try {
      const meta = STATIONEDGE_STATIONS[row.station_code];
      if (!meta) continue;
      const todayLocal = new Intl.DateTimeFormat('en-CA', { timeZone: meta.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const localHour = seLocalHour(meta);
      const dayHasPassed = todayLocal !== row.forecast_date;
      const lateInDay = todayLocal === row.forecast_date && localHour >= 20;
      if (!dayHasPassed && !lateInDay) continue;

      const actualC = await seActualHighC(row.station_code, row.forecast_date);
      if (actualC === null) continue; // data not available yet — retry next sweep

      const unit = row.display_unit || seNativeUnit(row.station_code);
      const actualNative = seToNative(actualC, unit);
      const verdict = seV3Result(row, actualNative, unit);
      const result = verdict.result;
      const error = Math.min(Math.abs(actualNative - row.outcome_one), Math.abs(actualNative - row.outcome_two));

      let v2ConvergedAt = null, v2ConvergedCorrect = null;
      const snapshots = await seSupabaseRequest(
        `stationedge_v2_snapshots?station_code=eq.${encodeURIComponent(row.station_code)}&forecast_date=eq.${encodeURIComponent(row.forecast_date)}&select=snapshot_at,low_c,high_c&order=snapshot_at.desc&limit=1`
      );
      const lastSnapshot = Array.isArray(snapshots) ? snapshots[0] : null;
      if (lastSnapshot) {
        v2ConvergedAt = lastSnapshot.snapshot_at;
        const finalLowNative = seToNative(Number(lastSnapshot.low_c), unit);
        const finalHighNative = seToNative(Number(lastSnapshot.high_c), unit);
        v2ConvergedCorrect = [finalLowNative, finalHighNative].every(Number.isFinite)
          && (seSameOutcome(actualNative, finalLowNative, unit) || seSameOutcome(actualNative, finalHighNative, unit));
      }

      await seSupabaseRequest(
        `stationedge_forecasts?station_code=eq.${encodeURIComponent(row.station_code)}&forecast_date=eq.${encodeURIComponent(row.forecast_date)}&model_version=eq.${SE_V3_MODEL_VERSION}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            actual_high: actualNative,
            result,
            forecast_error: error,
            triple_hit: verdict.tripleHit,
            v2_converged_at: v2ConvergedAt,
            v2_converged_correct: v2ConvergedCorrect,
            resolved_at: new Date().toISOString(),
          }),
        }
      );
      console.log(`[StationEdge V3] Resolved ${row.city} ${row.station_code} ${row.forecast_date} — ${result}${verdict.driftHit ? ' [DRIFT-COVERED]' : ''} (actual ${actualNative}${unit}, error ${error})`);
    } catch (e) {
      console.error(`[StationEdge V3] Resolve failed for ${row.station_code}:`, e.message);
    }
  }
}

// Logs a row to stationedge_v2_snapshots ONLY when today's V2 barbell
// (primaryOutcomesC) differs from the last logged value for this station —
// a change-point log, so the LAST row for a given station/day is, by
// construction, the moment the forecast stopped changing for the rest of
// that day.
async function seLogV2BarbellChange(data) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY || !data?.highForecast) return;
  const hf = data.highForecast;
  if (!Array.isArray(hf.primaryOutcomesC) || hf.primaryOutcomesC.length < 2) return;
  const [lowC, highC] = [Math.min(...hf.primaryOutcomesC), Math.max(...hf.primaryOutcomesC)];
  if (!Number.isFinite(lowC) || !Number.isFinite(highC)) return;

  const last = await seSupabaseRequest(
    `stationedge_v2_snapshots?station_code=eq.${encodeURIComponent(data.code)}&forecast_date=eq.${encodeURIComponent(data.localDay)}&select=low_c,high_c&order=snapshot_at.desc&limit=1`
  );
  const lastRow = Array.isArray(last) ? last[0] : null;
  if (lastRow && Number(lastRow.low_c) === lowC && Number(lastRow.high_c) === highC) return;

  await seSupabaseRequest('stationedge_v2_snapshots', {
    method: 'POST',
    body: JSON.stringify({
      station_code: data.code,
      city: data.city,
      forecast_date: data.localDay,
      snapshot_at: new Date().toISOString(),
      low_c: lowC,
      high_c: highC,
      confidence: Number.isFinite(hf.confidence) ? Math.round(hf.confidence) : null,
    }),
  });
}

// One pass over all stations: track HKO's running daily high, then attempt
// to lock a V3 prediction if we're in the signal window. Runs stations in
// PARALLEL (was a serial for-loop — each station's external weather-API
// calls waited on the previous one finishing, so a 23-station sweep took as
// long as the sum of every station's fetch time instead of the slowest one).
async function seV3Sweep() {
  await Promise.all(Object.keys(STATIONEDGE_STATIONS).map(async (code) => {
    try {
      const data = await seStation(code);
      if (STATIONEDGE_STATIONS[code].source === 'hko' && Number.isFinite(data.latest?.temperatureC)) {
        const key = data.localDay;
        const prev = SE_HKO_DAILY[key]?.maxC;
        SE_HKO_DAILY[key] = { maxC: prev === undefined ? data.latest.temperatureC : Math.max(prev, data.latest.temperatureC), lastObservedAt: data.latest.observedAt };
        for (const k of Object.keys(SE_HKO_DAILY)) if (k !== key) delete SE_HKO_DAILY[k];
      }
      await seLogV2BarbellChange(data);
      await seLockV3Prediction(data);
      await seRecordV3DriftAlert(data);
    } catch (e) {
      console.error(`[StationEdge V3] Sweep failed for ${code}:`, e.message);
    }
  }));
  await seResolveV3Predictions();
}

// One-time fix-up: re-scores every already-resolved V3 row against the
// correct Polymarket bucket logic above. Needed because rows resolved
// before this fix used exact-degree matching and may have wrongly recorded
// a MISS where the actual high shared a bucket with a predicted outcome.
// Safe to call more than once — it only re-derives result/error from the
// actual_high and outcomes already stored, nothing else changes.
app.get('/api/stationedge/rescore', async (req, res) => {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) return res.status(503).json({ error: 'Supabase not configured' });
  const rows = await seSupabaseRequest(
    `stationedge_forecasts?model_version=eq.${SE_V3_MODEL_VERSION}&result=not.is.null&select=station_code,forecast_date,display_unit,outcome_one,outcome_two,actual_high,result,stability_score,pattern_score,local_signal_time`
  );
  if (!Array.isArray(rows)) return res.status(502).json({ error: 'Could not load rows to rescore' });

  let corrected = 0;
  for (const row of rows) {
    if (!Number.isFinite(row.actual_high)) continue;
    const unit = row.display_unit || seNativeUnit(row.station_code);
    const correctResult = seV3Result(row, row.actual_high, unit).result;
    if (correctResult === row.result) continue;
    const error = Math.min(Math.abs(row.actual_high - row.outcome_one), Math.abs(row.actual_high - row.outcome_two));
    await seSupabaseRequest(
      `stationedge_forecasts?station_code=eq.${encodeURIComponent(row.station_code)}&forecast_date=eq.${encodeURIComponent(row.forecast_date)}&model_version=eq.${SE_V3_MODEL_VERSION}`,
      { method: 'PATCH', body: JSON.stringify({ result: correctResult, forecast_error: error }) }
    );
    corrected++;
  }
  res.json({ checked: rows.length, corrected });
});

app.get('/api/stationedge/audit', async (req, res) => {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return res.status(503).json({ error: 'Supabase not configured' });
  }
  // Was unbounded — grows every single day forever, and the Forward Test tab
  // doesn't need the whole history to render current cards, only the CSV
  // export does. Default to the most recent ~45 days (roughly 1000+ rows at
  // your current ~23 stations); pass ?full=1 for a complete unbounded pull
  // (used by the CSV download button).
  const full = req.query.full === '1';
  const rows = await seSupabaseRequest(
    `stationedge_forecasts?model_version=eq.${SE_V3_MODEL_VERSION}&select=*&order=forecast_date.desc,city.asc${full ? '' : '&limit=1200'}`
  );
  if (!Array.isArray(rows)) return res.status(502).json({ error: 'Could not load StationEdge audit data' });

  const enrichedRows = rows.map(r => {
    const driftAlert = seDriftAlertFromSignalTime(r.local_signal_time);
    const unit = r.display_unit || (SE_US_CODES.has(r.station_code) ? 'F' : 'C');
    const driftHit = r.result === 'HIT' && Number.isFinite(r.actual_high)
      ? (!seSameOutcome(r.actual_high, r.outcome_one, unit) &&
         !seSameOutcome(r.actual_high, r.outcome_two, unit) &&
         seDriftCoveredHit(r, r.actual_high, unit))
      : false;
    return {
      ...r,
      tz: STATIONEDGE_STATIONS[r.station_code]?.tz || null,
      driftAlertMagnitude: driftAlert?.magnitude ?? null,
      driftAlertDirection: driftAlert?.direction ?? null,
      driftAlertTime: driftAlert?.time ?? null,
      driftAlertForecastDate: driftAlert ? r.forecast_date : null,
      resolution_type: driftHit ? 'DRIFT_COVERED_HIT' : (r.result || 'PENDING')
    };
  });

  // Attach the LIVE drift reading (how far today's running forecast has moved
  // since the 11am-ish signal) so it's visible on the Forward Test card
  // without having to click into Live Monitor. Only fetched once per unique
  // station, not per historical row.
  const uniqueCodes = [...new Set(rows.map(r => r.station_code))];
  const driftByCode = {};
  await Promise.all(uniqueCodes.map(async code => {
    try {
      const data = await seStation(code);
      if (data?.highForecast) {
        driftByCode[code] = {
          driftC: data.highForecast.driftC,
          driftStatus: data.highForecast.driftStatus,
          heatingTrack: data.highForecast.heatingTrack,
          signalWindow: data.highForecast.signalWindow,
        };
      }
      const todayLocal = new Intl.DateTimeFormat('en-CA', { timeZone: STATIONEDGE_STATIONS[code]?.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const lastChange = await seSupabaseRequest(
        `stationedge_v2_snapshots?station_code=eq.${encodeURIComponent(code)}&forecast_date=eq.${encodeURIComponent(todayLocal)}&select=snapshot_at&order=snapshot_at.desc&limit=1`
      );
      if (Array.isArray(lastChange) && lastChange[0]) {
        driftByCode[code] = { ...(driftByCode[code] || {}), v2LastChangedAt: lastChange[0].snapshot_at };
      }
    } catch (e) { /* leave drift missing for this station rather than fail the whole response */ }
  }));
  for (const r of enrichedRows) {
    Object.assign(r, driftByCode[r.station_code] || {});
    // A persisted qualifying alert is historical evidence. Never replace it
    // visually with the station's current live drift after the row resolves.
    if (Number.isFinite(r.driftAlertMagnitude) && r.driftAlertDirection) {
      r.savedDrift = r.driftAlertDirection * r.driftAlertMagnitude;
      r.savedDriftStatus = r.driftAlertDirection > 0 ? 'UPWARD DRIFT' : 'DOWNWARD DRIFT';
    }
  }

  const resolved = rows.filter(r => r.result === 'HIT' || r.result === 'MISS');
  const hits = resolved.filter(r => r.result === 'HIT').length;
  const misses = resolved.filter(r => r.result === 'MISS').length;
  const errors = resolved.map(r => r.forecast_error).filter(Number.isFinite);
  const avgError = errors.length ? errors.reduce((a, b) => a + b, 0) / errors.length : null;
  const tripleEligible = resolved.filter(r => Number.isFinite(r.outcome_three));
  const tripleHits = tripleEligible.filter(r => r.triple_hit === true).length;

  res.json({
    totalPredictions: rows.length,
    resolvedPredictions: resolved.length,
    hits,
    misses,
    pairHitRate: resolved.length ? Math.round((hits / resolved.length) * 100) : null,
    tripleHitRate: tripleEligible.length ? Math.round((tripleHits / tripleEligible.length) * 100) : null,
    tripleEligibleCount: tripleEligible.length,
    averageError: avgError === null ? null : Math.round(avgError * 100) / 100,
    records: enrichedRows,
  });
});

// Live version of the manual CSV edge analysis (2026-07-21 discussion):
// per-city edge (actual hit rate vs. the market's own average price),
// price-bucket calibration (does edge hold up as the market gets more
// confident), and drift-vs-no-drift comparison. Recomputed from whatever's
// currently resolved in Supabase, not a point-in-time export.
const EDGE_MIN_SAMPLE = 15; // below this, a city's edge is flagged low-confidence

// Shared per-city edge computation — used by both /edge-dashboard (display)
// and /opportunities (to annotate live signals with how much we've actually
// trusted this city historically, instead of trading every model signal blind).
async function seCityEdgeStats() {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) return null;
  const rows = await seSupabaseRequest(
    `stationedge_forecasts?model_version=eq.${SE_V3_MODEL_VERSION}&result=not.is.null&select=city,station_code,pair_probability,stability_score,pattern_score,result,local_signal_time`
  );
  if (!Array.isArray(rows)) return null;
  const isHit = r => r.result === 'HIT';
  const byCity = {};
  for (const r of rows) {
    if (!Number.isFinite(r.pair_probability)) continue;
    (byCity[r.city] ||= []).push(r);
  }
  const byCityOut = {};
  for (const [city, rs] of Object.entries(byCity)) {
    const n = rs.length;
    const avgPrice = rs.reduce((a,r) => a + r.pair_probability, 0) / n;
    const hitRate = rs.filter(isHit).length / n * 100;
    byCityOut[city] = {
      city, code: rs[0]?.station_code || null, n,
      avgPriceCents: Math.round(avgPrice * 10) / 10,
      hitRatePct: Math.round(hitRate * 10) / 10,
      edgePct: Math.round((hitRate - avgPrice) * 10) / 10,
      lowSample: n < EDGE_MIN_SAMPLE,
    };
  }
  return { rows, byCity: byCityOut };
}

app.get('/api/stationedge/edge-dashboard', async (req, res) => {
  const stats = await seCityEdgeStats();
  if (!stats) return res.status(503).json({ error: 'Supabase not configured or unavailable' });
  const { rows } = stats;
  const isHit = r => r.result === 'HIT';
  const hasDrift = r => String(r.local_signal_time || '').includes('|DRIFT:');
  const cities = Object.values(stats.byCity).sort((a,b) => b.edgePct - a.edgePct);

  // Price-bucket calibration (does the market-price-vs-actual gap hold at every confidence level)
  const priceBuckets = {};
  for (const r of rows) {
    if (!Number.isFinite(r.pair_probability)) continue;
    const b = Math.floor(r.pair_probability / 10) * 10;
    (priceBuckets[b] ||= []).push(r);
  }
  const priceCalibration = Object.entries(priceBuckets).map(([b, rs]) => ({
    bucket: `${b}-${Number(b)+9}%`,
    n: rs.length,
    actualHitRatePct: Math.round(rs.filter(isHit).length / rs.length * 1000) / 10,
  })).sort((a,b) => parseInt(a.bucket) - parseInt(b.bucket));

  // Drift vs no-drift
  const driftRows = rows.filter(hasDrift), noDriftRows = rows.filter(r => !hasDrift(r));
  const driftComparison = {
    withDrift: { n: driftRows.length, hitRatePct: driftRows.length ? Math.round(driftRows.filter(isHit).length / driftRows.length * 1000) / 10 : null },
    withoutDrift: { n: noDriftRows.length, hitRatePct: noDriftRows.length ? Math.round(noDriftRows.filter(isHit).length / noDriftRows.length * 1000) / 10 : null },
  };

  // Today's recommended watch city: highest edge, enough sample size, market
  // still in the 40-59c coin-flip zone (where edge actually held up), and no
  // live drift flag on today's row if one exists yet.
  const todayCandidates = cities.filter(c => !c.lowSample && c.edgePct >= OPPORTUNITY_MIN_EDGE_PCT);
  const recommendedWatchCity = todayCandidates[0] || null;

  res.json({
    totalResolved: rows.length,
    minSampleForConfidence: EDGE_MIN_SAMPLE,
    cities,
    priceCalibration,
    driftComparison,
    recommendedWatchCity,
    note: 'Edge = actual hit rate minus the market\'s own average price at lock time. Positive edge means StationEdge has been beating the market\'s price on that slice; cities/buckets below the sample threshold are shown but flagged low-confidence.',
  });
});

// ── Opportunities scanner ────────────────────────────────────────────────
// The actual "what should I trade right now" feed. No hardcoded price
// threshold anywhere — every signal here comes from comparing StationEdge's
// own probability ladder (already computed per city, per bracket) against
// Polymarket's live price for that same bracket. Covers BOTH directions:
//   - Buy Yes where the model thinks a bracket is more likely than the market does
//   - Buy No  where the model thinks a bracket is LESS likely than the market does
//     (this is the "near-certain No" case — model rules a bracket out, and the
//     market's No price still leaves room, i.e. hasn't already priced it to ~100c)
// Full-coverage arb (the guaranteed-regardless-of-outcome play) doesn't need
// a forecast at all — it stays in /advance-scan as its own, separate category.

// Parses a Polymarket bracket label into a numeric range + unit.
// Handles "88-89°F", "100°F or higher", "N°C or lower", and single-value
// non-US brackets like "28°C".
function seParseBracketRange(bracketText) {
  const t = String(bracketText || '').replace(/°/g, '').trim();
  const unit = /f\b/i.test(t) ? 'F' : (/c\b/i.test(t) ? 'C' : null);
  if (!unit) return null;
  const nums = (t.match(/-?\d+(\.\d+)?/g) || []).map(Number);
  if (!nums.length) return null;
  if (/or higher|or above|\+/i.test(t)) return { min: nums[0], max: Infinity, unit };
  if (/or lower|or below|or less/i.test(t)) return { min: -Infinity, max: nums[0], unit };
  if (nums.length >= 2) return { min: nums[0], max: nums[1], unit };
  return { min: nums[0], max: nums[0], unit }; // single-degree non-US bracket
}

// Sums the model's ladder probability mass that falls inside a Polymarket
// bracket's range. NOTE: this is an approximation — the ladder is built in
// 1°C steps and US brackets are 2°F wide, so the boundary doesn't align
// perfectly. Good enough to rank opportunities; not a substitute for reading
// the actual bracket before sizing a trade.
function seModelMassForRange(ladder, range) {
  if (!range || !ladder) return null;
  let mass = 0, overlapped = false;
  for (const pt of ladder) {
    const val = range.unit === 'F' ? (pt.temperatureC * 9 / 5 + 32) : pt.temperatureC;
    if (val >= range.min - 0.5 && val <= range.max + 0.5) { mass += pt.probability; overlapped = true; }
  }
  // No overlap = the bracket sits entirely outside the model's evaluated
  // window (centre +/- 3C). That's "no data," not "the model thinks this is
  // impossible" — treating it as a genuine 0% previously manufactured false
  // 100%-confidence No signals on brackets the model never actually looked
  // at, drowning out real signals (2026-07-22, Willow's screenshot: every
  // row was NO at MODEL 100%, including mid-priced brackets the market
  // itself had near a coin flip).
  return overlapped ? Math.min(100, mass) : null;
}

const OPPORTUNITY_MIN_EDGE_PCT = 10; // minimum modeled edge in PERCENTAGE POINTS (model% - market%) before it's worth surfacing as an EDGE play
// A gap bigger than this against a LIQUID market is more likely the model
// being overconfident on one bracket than the market being genuinely wrong
// by that much — e.g. model 54% vs a 3c market isn't "51pp of free money,"
// it's a signal to distrust the model's own probability on that bracket.
// Same principle as the Austin arb bug: big disagreement with a liquid
// price is a red flag on the model, not a gift. Capped rather than dropped
// entirely — surfaced separately as OUTLIER so it's visible but not
// recommended as a clean trade.
const OPPORTUNITY_MAX_SANE_EDGE_PCT = 25;
// Separate from edge: a "FAIR VALUE" play is where model and market roughly
// AGREE a side is very likely — no pricing disagreement, so no extra expected
// value beyond the stated odds, but still a legitimate high-probability trade
// (e.g. model and market both say 88% — take the 12c if you're fine with
// those odds, it's a fair bet, just not a mispriced one). Requires the
// model's own probability to be high AND the market not to be charging
// meaningfully more than that (a small negative-edge tolerance for rounding).
const FAIR_VALUE_MIN_MODEL_PCT = 85;
const FAIR_VALUE_MIN_EDGE_PCT = -3;

// ── Structural strategy scanner ──────────────────────────────────────────
// Ported from calculator.html's original Strategy 1/2/3 logic — these are
// PURE market-price plays, deliberately not dependent on StationEdge's own
// probability model agreeing or disagreeing with the market (unlike the
// EDGE/FAIR VALUE signals above, which can blow up when the model is
// overconfident). Cross-referenced with StationEdge's stability/pattern-day
// read for confidence context, same as calculator.html's GREEN/RED pill did,
// just sourced from the newer engine instead of calculator.html's own.
//
// Strategy 1 — Tail No: brackets where the market's OWN No price already
// sits 91-97c (i.e. Yes price/prob is 3-9c) — buying near-certainty cheaply.
// Strategy 2 — Paired near-close: once a bracket's Yes is >=90c, the day's
// basically decided; pairs that leader with a Strategy 1 tail-No bracket.
// Strategy 3 — Barbell: Yes on the top-2 MID-probability brackets (20-50%
// each) — "profit if either hits" — usually topped up with cheap tail-No
// legs on the brackets outside that range (<=20%).
function seStructuralStrategies(outcomes) {
  const valid = (outcomes || []).filter(o => Number.isFinite(o.prob));
  const s1 = valid.filter(o => o.prob >= 3 && o.prob <= 9)
    .sort((a, b) => a.prob - b.prob); // closest to the 3c end = cheapest/most-certain No first
  const s2yes = valid.filter(o => o.prob >= 90).sort((a, b) => b.prob - a.prob);
  const s2 = (s1.length && s2yes.length) ? { no: s1[0], yes: s2yes[0] } : null;
  const s3mid = valid.filter(o => o.prob >= 20 && o.prob <= 50).sort((a, b) => b.prob - a.prob).slice(0, 2);
  const s3tail = valid.filter(o => o.prob <= 20).sort((a, b) => a.prob - b.prob);
  let s3 = null;
  if (s3mid.length === 2) {
    const combinedCents = s3mid[0].prob + s3mid[1].prob;
    s3 = {
      legs: s3mid,
      combinedCents,
      profitIfEitherHits: Math.round((100 - combinedCents) * 100) / 100, // per $1 total staked across both legs, in cents
      tailLegs: s3tail,
    };
  }
  return { s1, s2, s3 };
}

app.get('/api/stationedge/structural-scan', async (req, res) => {
  try {
    const codes = Object.keys(STATIONEDGE_STATIONS);
    const results = await Promise.all(codes.map(async code => {
      const meta = STATIONEDGE_STATIONS[code];
      let station;
      try { station = await seStation(code); } catch (e) { return null; }
      const poly = await fetchPolymarketEvent(meta.city);
      if (!poly || !poly.outcomes.length) return null;
      const strategies = seStructuralStrategies(poly.outcomes);
      if (!strategies.s1.length && !strategies.s2 && !strategies.s3) return null;
      return {
        city: meta.city,
        code,
        stability: station.stability,
        tradeable: station.tradeable,
        pattern: station.pattern,
        heatingTrack: station.highForecast?.heatingTrack ?? null,
        confidence: station.highForecast?.confidence ?? null,
        forecastedHighC: station.highForecast?.predictedHighC ?? null,
        observedMaxC: station.observedMax ?? null,
        unit: seNativeUnit(code),
        strategies,
      };
    }));
    const cities = results.filter(Boolean);
    res.json({ citiesScanned: codes.length, citiesWithSignal: cities.length, cities });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Pulled out of the /opportunities route so the bot (Strategy 5) can call
// the exact same per-city logic without duplicating it or hitting the route
// over HTTP internally. Behavior is unchanged from the inline version.
async function seCityOpportunity(code, edgeStats) {
      const meta = STATIONEDGE_STATIONS[code];
      let station;
      try { station = await seStation(code); } catch (e) { return null; }
      const hf = station?.highForecast;
      if (!hf || !hf.probabilityLadder) return null;
      const polyData = await fetchPolymarketEvent(meta.city);
      if (!polyData || !polyData.outcomes.length) return null;

      const hist = edgeStats?.byCity?.[meta.city] || null;

      const legs = [];
      for (const o of polyData.outcomes) {
        if (!Number.isFinite(o.prob) || o.prob <= 1 || o.prob >= 99) continue; // no real room to trade
        const range = seParseBracketRange(o.bracket);
        if (!range) continue;
        const modelYesPct = seModelMassForRange(hf.probabilityLadder, range);
        if (modelYesPct === null) continue; // bracket falls outside the model's window entirely — no basis for a signal either way
        const marketYesCents = o.prob;

        // YES is gated to the model's own stated barbell — the same two
        // brackets shown as "Primary Yes Barbell" on Live Monitor — not any
        // bracket that happens to clear a ratio-edge threshold. A 15%-
        // probability bracket priced at 2c can show a huge % edge purely
        // because the denominator is tiny; that's a longshot, not "the
        // forecast." Only one bracket can resolve true, so YES should never
        // point at more brackets than the model's own barbell does.
        // (2026-07-23, Willow's screenshot: London/Amsterdam/Istanbul each
        // showing 2+ simultaneous YES rows from low-probability tail brackets.)
        const isBarbellBracket = (hf.primaryOutcomesC || []).some(c => {
          const val = range.unit === 'F' ? (c * 9 / 5 + 32) : c;
          return val >= range.min - 0.5 && val <= range.max + 0.5;
        });
        const yesEdgePct = Math.round((modelYesPct - marketYesCents) * 10) / 10;
        let yesQualifies = null;
        if (isBarbellBracket) {
          if (yesEdgePct >= OPPORTUNITY_MIN_EDGE_PCT && yesEdgePct <= OPPORTUNITY_MAX_SANE_EDGE_PCT) yesQualifies = 'EDGE';
          else if (yesEdgePct > OPPORTUNITY_MAX_SANE_EDGE_PCT) yesQualifies = 'OUTLIER';
          else if (modelYesPct >= FAIR_VALUE_MIN_MODEL_PCT && yesEdgePct >= FAIR_VALUE_MIN_EDGE_PCT) yesQualifies = 'FAIR VALUE';
        }
        if (yesQualifies) {
          legs.push({ side: 'YES', bracket: o.bracket, priceCents: marketYesCents, modelProbPct: Math.round(modelYesPct * 10) / 10, edgePct: yesEdgePct, qualifies: yesQualifies, volume: o.volume });
        }

        const noMarketCents = 100 - marketYesCents, noModelPct = 100 - modelYesPct;
        const noEdgePct = Math.round((noModelPct - noMarketCents) * 10) / 10;
        let noQualifies = null;
        if (noEdgePct >= OPPORTUNITY_MIN_EDGE_PCT && noEdgePct <= OPPORTUNITY_MAX_SANE_EDGE_PCT) noQualifies = 'EDGE';
        else if (noEdgePct > OPPORTUNITY_MAX_SANE_EDGE_PCT) noQualifies = 'OUTLIER';
        else if (noModelPct >= FAIR_VALUE_MIN_MODEL_PCT && noEdgePct >= FAIR_VALUE_MIN_EDGE_PCT) noQualifies = 'FAIR VALUE';
        if (noQualifies) {
          legs.push({ side: 'NO', bracket: o.bracket, priceCents: noMarketCents, modelProbPct: Math.round(noModelPct * 10) / 10, edgePct: noEdgePct, qualifies: noQualifies, volume: o.volume });
        }
      }
      if (!legs.length) return null;
      return {
        city: meta.city, code, confidence: hf.confidence, driftStatus: hf.driftStatus,
        signalWindow: hf.signalWindow,
        historicalEdgePct: hist?.edgePct ?? null, historicalN: hist?.n ?? null, historicalLowSample: hist?.lowSample ?? true,
        // EDGE plays first, then FAIR VALUE, then by edge magnitude within each group
        legs: legs.sort((a,b) => (a.qualifies === b.qualifies ? b.edgePct - a.edgePct : (a.qualifies === 'EDGE' ? -1 : 1))),
      };
}

app.get('/api/stationedge/opportunities', async (req, res) => {
  try {
    const edgeStats = await seCityEdgeStats(); // may be null if Supabase unavailable — still runs without it
    const codes = Object.keys(STATIONEDGE_STATIONS);
    const perCity = await Promise.all(codes.map(code => seCityOpportunity(code, edgeStats)));

    const cities = perCity.filter(Boolean);
    const flat = cities.flatMap(c => c.legs.map(l => ({
      ...l, city: c.city, code: c.code, modelConfidence: c.confidence, driftStatus: c.driftStatus,
      historicalEdgePct: c.historicalEdgePct, historicalN: c.historicalN, historicalLowSample: c.historicalLowSample,
    }))).sort((a,b) => (a.qualifies === b.qualifies ? b.edgePct - a.edgePct : (a.qualifies === 'EDGE' ? -1 : 1)));

    res.json({
      minEdgePct: OPPORTUNITY_MIN_EDGE_PCT,
      maxSaneEdgePct: OPPORTUNITY_MAX_SANE_EDGE_PCT,
      fairValueMinModelPct: FAIR_VALUE_MIN_MODEL_PCT,
      citiesScanned: codes.length,
      hasHistoricalEdgeData: !!edgeStats,
      opportunities: flat,
      note: 'edgePct is now a percentage-POINT gap (model% minus market%), not a ratio — a 15% model vs a 5c market is a 10pp edge, not the old 200% ratio blowup. YES signals only fire on the model\'s own barbell brackets (its actual stated forecast), never on a low-probability bracket just because the pp math looks big against a cheap market price. NO has no such restriction since multiple simultaneous No bets on different brackets are not mutually exclusive. qualifies=EDGE means the model disagrees favorably with the market\'s price by at least the pp threshold. qualifies=FAIR VALUE means model and market roughly agree on a high-probability side. historicalEdgePct is that city\'s track record from Edge Dashboard, shown for context.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/stationedge', (req,res) => res.sendFile(path.join(__dirname,'public','stationedge.html')));
app.get('/api/stationedge/stations', async (req,res) => {
  const codes=Object.keys(STATIONEDGE_STATIONS);
  const settled=await Promise.allSettled(codes.map(seStation));
  const results = settled.map((x,i)=>x.status==='fulfilled'?x.value:{code:codes[i],...STATIONEDGE_STATIONS[codes[i]],error:x.reason?.message||'failed'});

  // BATCHED (was one Supabase round trip PER STATION — ~23+ sequential-ish
  // calls on every Live Monitor load, the main cause of slow loads). Stations
  // share a handful of distinct local calendar days (timezones cluster), so
  // group by localDay and fetch each group in one query instead.
  if (SUPABASE_URL && SUPABASE_SECRET_KEY) {
    const byDay = {};
    for (const s of results) { if (s.code && s.localDay) (byDay[s.localDay] ||= []).push(s); }
    await Promise.all(Object.entries(byDay).map(async ([day, group]) => {
      const codeList = group.map(s => s.code).join(',');
      try {
        const rows = await seSupabaseRequest(
          `stationedge_forecasts?station_code=in.(${codeList})&forecast_date=eq.${encodeURIComponent(day)}&model_version=eq.${SE_V3_MODEL_VERSION}&select=station_code,locked_at,v2_converged_at,v2_converged_correct`
        );
        const byCode = {};
        if (Array.isArray(rows)) for (const r of rows) byCode[r.station_code] = r;
        const needSnapshot = [];
        for (const s of group) {
          const row = byCode[s.code];
          if (row) {
            s.lockedAt = row.locked_at;
            s.v2ConvergedAt = row.v2_converged_at;
            s.v2ConvergedCorrect = row.v2_converged_correct;
          }
          if (!row?.v2_converged_at) needSnapshot.push(s.code);
        }
        if (needSnapshot.length) {
          const snaps = await seSupabaseRequest(
            `stationedge_v2_snapshots?station_code=in.(${needSnapshot.join(',')})&forecast_date=eq.${encodeURIComponent(day)}&select=station_code,snapshot_at&order=snapshot_at.desc`
          );
          const latestByCode = {};
          if (Array.isArray(snaps)) for (const r of snaps) if (!latestByCode[r.station_code]) latestByCode[r.station_code] = r.snapshot_at; // first hit per code = most recent, since already ordered desc
          for (const s of group) if (latestByCode[s.code]) s.v2LastChangedAt = latestByCode[s.code];
        }
      } catch (e) { /* leave timing fields absent for this day's stations rather than fail the whole response */ }
    }));
  }

  res.json(results);
});
// Separate from fetchPolymarketEvent on purpose — that function and its cache
// are keyed by city name only and used everywhere same-day trading depends
// on. This fetches an arbitrary days-ahead event under its OWN cache key, so
// it can never collide with or slow down the existing same-day engine.
const POLY_ADVANCE_CACHE = {};
async function fetchPolymarketEventForDate(cityName, daysAhead, market = 'high') {
  const cacheKey = `${cityName}::${daysAhead}${market === 'low' ? '::low' : ''}`;
  if (POLY_ADVANCE_CACHE[cacheKey] && (Date.now() - POLY_ADVANCE_CACHE[cacheKey].ts) < POLY_CACHE_TTL) {
    return POLY_ADVANCE_CACHE[cacheKey].data;
  }
  const eventSlug = buildEventSlug(cityName, daysAhead, market);
  if (!eventSlug) return null;
  try {
    const url = `https://gamma-api.polymarket.com/events?slug=${eventSlug}`;
    const res = await fetch(url, { headers: { 'Accept': 'application/json' }, timeout: 8000 });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json || !json.length) return null;
    const event = json[0];
    const markets = event.markets || [];
    const outcomes = markets.map(m => {
      let yesProb = null;
      try {
        const prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : m.outcomePrices;
        yesProb = prices && prices[0] ? Math.round(parseFloat(prices[0]) * 100) : null;
      } catch(e) {}
      return { bracket: m.groupItemTitle || m.question || '', slug: m.slug || '', prob: yesProb, volume: m.volume ? parseFloat(m.volume).toFixed(0) : '0' };
    }).filter(o => o.prob !== null);
    const data = { eventSlug, title: event.title || '', outcomes, volume: event.volume ? parseFloat(event.volume).toFixed(0) : '0' };
    POLY_ADVANCE_CACHE[cacheKey] = { data, ts: Date.now() };
    return data;
  } catch (e) {
    console.error(`[Advance Scan] ${cityName} +${daysAhead}d fetch failed:`, e.message);
    return null;
  }
}

// Full-coverage bracket-sum arbitrage check. Unlike the top-3 scan above
// (a market-structure screen), this sums EVERY outcome's Yes price for the
// event. If that full sum is under 100c, buying Yes on every bracket at a
// price-proportional stake split guarantees the SAME payout regardless of
// which bracket resolves true — a real, weighting-independent edge. See
// discussion 2026-07-21: weighting can only redistribute profit BETWEEN
// brackets, never turn a >=100c sum into a guaranteed profit, so this is
// the one number that actually matters for the "cover everything" strategy.
const ARB_SUM_THRESHOLD_CENTS = 99; // must clear ~1c of real edge before fees to bother flagging
const POLYMARKET_MIN_ORDER_DOLLARS = 1; // Polymarket rejects orders under $1 — a leg below this can't actually be placed
function seArbStakeSplit(outcomes, exposureDollars) {
  const sumCents = outcomes.reduce((s, o) => s + o.prob, 0);
  if (!sumCents) return null;
  const legs = outcomes.map(o => ({
    bracket: o.bracket,
    priceCents: o.prob,
    volume: o.volume,
    stake: Math.round((o.prob / sumCents) * exposureDollars * 100) / 100,
  }));
  // BUG FIX: this used to round the dollar payout to a whole number and then
  // divide by 100 again, turning e.g. $31.58 into $0.32. exposureDollars*100/sumCents
  // is already dollars — round it to the nearest CENT, not to a whole unit.
  const guaranteedPayout = Math.round((exposureDollars * 100 / sumCents) * 100) / 100;
  const edgePct = Math.round(((100 / sumCents) - 1) * 10000) / 100; // 2dp %
  const unexecutableLegs = legs.filter(l => l.stake > 0 && l.stake < POLYMARKET_MIN_ORDER_DOLLARS);
  const minPriceCents = Math.min(...legs.filter(l => l.priceCents > 0).map(l => l.priceCents));
  const minExposureForExecutable = Number.isFinite(minPriceCents) && minPriceCents > 0
    ? Math.ceil((POLYMARKET_MIN_ORDER_DOLLARS / (minPriceCents / sumCents)) * 100) / 100
    : null;
  return {
    sumCents, legs, exposureDollars, guaranteedPayout,
    guaranteedProfit: Math.round((guaranteedPayout - exposureDollars) * 100) / 100,
    edgePct,
    executable: unexecutableLegs.length === 0,
    unexecutableLegCount: unexecutableLegs.length,
    minExposureForExecutable,
  };
}

app.get('/api/stationedge/advance-scan', async (req, res) => {
  try {
    const daysAhead = Math.max(1, Math.min(30, parseInt(req.query.daysAhead) || 2));
    const exposureDollars = Math.max(1, Math.min(10000, parseFloat(req.query.exposure) || 30));
    const MIN_LEG_CENTS = 20, MAX_COMBINED_CENTS = 80;
    // Every city with a known Polymarket slug — not just the 50 stations we
    // have METAR/station mappings for. This is a Polymarket-side screen, so
    // it shouldn't be limited to the smaller station-mapped list (that's
    // what left Milan out — it has a real market but no METAR station entry).
    const cities = Object.keys(CITY_SLUGS);

    const results = await Promise.all(cities.map(async city => {
      const data = await fetchPolymarketEventForDate(city, daysAhead);
      if (!data || !data.outcomes.length) return null;
      const code = Object.entries(STATIONEDGE_STATIONS).find(([,m]) => m.city === city)?.[0] || null;

      const sorted = data.outcomes.filter(o => Number.isFinite(o.prob)).sort((a,b) => b.prob - a.prob);
      const top3 = sorted.slice(0, 3);
      let top3Match = null;
      if (top3.length === 3) {
        const combined = top3.reduce((s,o) => s + o.prob, 0);
        const allAbove20 = top3.every(o => o.prob > MIN_LEG_CENTS);
        if (allAbove20 && combined <= MAX_COMBINED_CENTS) {
          top3Match = { brackets: top3, combined };
        }
      }

      // Full-coverage arb check — needs at least 2 real outcomes to mean anything.
      let arbFlag = null;
      if (sorted.length >= 2) {
        const fullSumCents = sorted.reduce((s,o) => s + o.prob, 0);
        if (fullSumCents > 0 && fullSumCents < ARB_SUM_THRESHOLD_CENTS) {
          arbFlag = seArbStakeSplit(sorted, exposureDollars);
        }
      }

      if (!top3Match && !arbFlag) return null;
      return { city, code, daysAhead, eventSlug: data.eventSlug, top3Match, arbFlag, hasStationEdgeModel: !!code };
    }));

    const matches = results.filter(Boolean);
    const arbFlagsAll = matches.filter(m => m.arbFlag).sort((a,b) => b.arbFlag.edgePct - a.arbFlag.edgePct);
    res.json({
      daysAhead,
      exposureDollars,
      minLegCents: MIN_LEG_CENTS,
      maxCombinedCents: MAX_COMBINED_CENTS,
      arbSumThresholdCents: ARB_SUM_THRESHOLD_CENTS,
      polymarketMinOrderDollars: POLYMARKET_MIN_ORDER_DOLLARS,
      citiesScanned: cities.length,
      matches,
      arbFlagsOnly: arbFlagsAll.filter(m => m.arbFlag.executable),
      arbFlagsNeedMoreCapital: arbFlagsAll.filter(m => !m.arbFlag.executable),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/stationedge/station/:code', async (req,res) => {
  try { res.json(await seStation(String(req.params.code).toUpperCase())); }
  catch(e) { res.status(500).json({error:e.message}); }
});
// Today's forecast-trail snapshots for one station — how the model's own
// prediction moved through the day, for charting against observed temps.
// Read-only; does not touch the engine or the once-daily research lock.
app.get('/api/stationedge/snapshots/:code', async (req, res) => {
  try {
    const code = String(req.params.code).toUpperCase();
    const meta = STATIONEDGE_STATIONS[code];
    if (!meta) return res.status(404).json({ error: 'Unknown StationEdge station' });
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: meta.tz, year:'numeric', month:'2-digit', day:'2-digit' }).format(new Date());
    const rows = await seSupabaseRequest(
      `stationedge_snapshots?station_code=eq.${code}&forecast_date=eq.${today}&select=snapshot_at,predicted_low_c,predicted_high_c,barbell_one,barbell_two,confidence&order=snapshot_at.asc`
    );
    res.json(rows || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Automatic StationEdge research collection.
// Render/Uptime Robot keeps the service awake; this sweep evaluates all stations
// every 15 minutes and Supabase's unique key locks the first qualifying V2 signal.
setTimeout(() => seResearchSweep().catch(e =>
  console.error('[StationEdge Research] Initial sweep failed:', e.message)
), 30 * 1000);

setInterval(() => seResearchSweep().catch(e =>
  console.error('[StationEdge Research] Scheduled sweep failed:', e.message)
), 60 * 60 * 1000); // slowed from 15min → hourly: this is the sweep whose snapshot-save
                     // has been failing every cycle (wrong/dropped table) — cuts that
                     // noise and Supabase call volume 4x. The V3 sweep below, which does
                     // the actual forecast-locking/drift-detection you rely on, is untouched.

// StationEdge V3 forward-test engine — separate schedule, offset from the V2
// sweep above so the two don't hammer the upstream APIs at the exact same
// second. Runs all 15 stations, locks predictions in the 11:00–12:59 local
// window, and resolves any predictions whose station-day has ended.
setTimeout(() => seV3Sweep().catch(e =>
  console.error('[StationEdge V3] Initial sweep failed:', e.message)
), 45 * 1000);

setInterval(() => seV3Sweep().catch(e =>
  console.error('[StationEdge V3] Scheduled sweep failed:', e.message)
), 15 * 60 * 1000);

// ══════════════════════════════════════════════════════════════════════════
// NYAMCODER x MBE — paper-trading bot
// Reuses StationEdge's own signal functions (seStructuralStrategies,
// seCityOpportunity, seArbStakeSplit) rather than re-deriving them, so the
// bot's "what counts as a signal" logic can never drift from what the
// dashboard shows you. Everything below is paper-only: no wallet, no CLOB
// order placement, just a logged trade + P&L math on the same formula as
// the existing Calculator (computeProfit).
// ══════════════════════════════════════════════════════════════════════════

const GITHUB_DATA_PATH_BOT = process.env.GITHUB_DATA_PATH_BOT || 'data/bot.json';
let BOT_CACHE = null;
let BOT_SHA   = null;

async function botGithubGetFile() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_BOT}`;
  const res = await fetch(url, {
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'PolyScan24-7' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET failed: HTTP ${res.status}`);
  const json = await res.json();
  BOT_SHA = json.sha;
  return JSON.parse(Buffer.from(json.content, 'base64').toString('utf8'));
}
async function botGithubPutFile(data) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_BOT}`;
  const body = {
    message: `Update bot data — ${new Date().toISOString()}`,
    content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'),
    ...(BOT_SHA ? { sha: BOT_SHA } : {}),
  };
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'PolyScan24-7' },
    body: JSON.stringify(body),
  });
  if (!res.ok) { const t = await res.text().catch(()=>''); throw new Error(`GitHub PUT failed: HTTP ${res.status} ${t}`); }
  const json = await res.json();
  BOT_SHA = json.content?.sha || BOT_SHA;
}
function botMigrateAll(data) {
  for (const acc of Object.values(data.accounts || {})) {
    if (acc.settings && botMigrateSettings(acc.settings)) console.log(`[Nyamcoder x MBE] "${acc.name}" upgraded to inputs-only settings (was strategy ${acc.settings.legacyStrategy})`);
  }
}
async function loadBot() {
  if (BOT_CACHE) return BOT_CACHE;
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try {
      const data = await botGithubGetFile();
      if (data) { if (!data.accounts) data.accounts = {}; botMigrateAll(data); BOT_CACHE = data; return BOT_CACHE; }
    } catch (e) { console.error('[Bot GitHub storage] load failed, falling back to local disk:', e.message); }
  }
  try {
    const raw = fs.readFileSync(BOT_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data.accounts) data.accounts = {};
    botMigrateAll(data);
    BOT_CACHE = data;
  } catch (e) {
    BOT_CACHE = { accounts: {} };
  }
  return BOT_CACHE;
}
async function saveBot(data) {
  BOT_CACHE = data;
  try { fs.writeFileSync(BOT_FILE, JSON.stringify(data, null, 2)); } catch (e) { console.error('[Bot local storage] write failed:', e.message); }
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try { await botGithubPutFile(data); } catch (e) { console.error('[Bot GitHub storage] save failed (data still safe locally):', e.message); }
  }
}

function defaultBotSettings() {
  return {
    engine: 'inputs',           // inputs-only: no strategies, these settings decide everything
    marketType: 'high',         // 'high' = Highest temperature markets
    cities: [],                 // empty = every city
    tradeSides: ['NO'],         // 'NO', 'YES' or both
    noBuyMinCents: 90, noBuyMaxCents: 97,
    yesBuyMinCents: 90, yesBuyMaxCents: 99,
    bracketPosition: 'any',     // 'any' | 'outside' | 'lower' | 'higher' (vs the 2 favourite brackets)
    avoidPredicted: false,      // never buy No on the scanner's forecast-high bracket
    skipUnstable: false,        // skip cities whose stability check is RED
    onePerCityPerDay: false,
    maxTradesPerDay: 0,         // 0 = no limit
    requireDoubleBracket: false, // only trade when 2+ brackets are priced 20-50%
    minTradeAmount: 5,          // $ stake per trade
    maxOpenOrders: 10,
    maxSpreadCents: 3,          // CLOB bid/ask spread cap; 0 = rely on volume only
    minVolumeFallback: 500,     // used whenever the CLOB book isn't reachable for a bracket
    exitMode: 'hold',           // 'hold' | 'target' | 'scalp'
    targetUnit: 'cents', targetValue: 5,     // single cashout once hit
    scalpUnit: 'cents', scalpStep: 10, reBuyAfterScalp: true, // repeat cashout+rebuy every step
    stopLossEnabled: false, stopLossUnit: 'cents', stopLossValue: 10,
    autoTradeEnabled: false,    // master switch — off by default, always opt-in
  };
}

function botAccountBalance(acc) {
  const settled = acc.trades.filter(t => t.status !== 'open');
  const open    = acc.trades.filter(t => t.status === 'open');
  const settledProfit = settled.reduce((s, t) => s + (Number.isFinite(t.profit) ? t.profit : computeProfit(t)), 0);
  const openExposure  = open.reduce((s, t) => s + t.stake, 0);
  return {
    startingBalance: acc.startingBalance,
    balance:       parseFloat((acc.startingBalance + settledProfit - openExposure).toFixed(2)), // cash free to open new trades
    equity:        parseFloat((acc.startingBalance + settledProfit).toFixed(2)),                // net worth at cost basis (open trades marked at stake, not live price)
    settledProfit: parseFloat(settledProfit.toFixed(2)),
    openExposure:  parseFloat(openExposure.toFixed(2)),
    openCount: open.length, settledCount: settled.length,
    wins: settled.filter(t => t.status === 'WIN').length,
    losses: settled.filter(t => t.status === 'LOSS').length,
    cashouts: settled.filter(t => t.status === 'CASHOUT').length,
  };
}

// ── INPUTS-ONLY ENGINE ────────────────────────────────────────────────────
// No strategies: the account's inputs alone decide what gets traded.
//   marketType        'high' | 'low' | 'both' (Highest / Lowest temperature markets)
//   tradeSides        ['NO'] / ['YES'] / both — each side has its own price range
//   bracketPosition   'any' | 'outside' | 'lower' | 'higher' — compared with the
//                     2 favourite brackets (the 2 highest probabilities)
//   avoidPredicted    never buy NO on the bracket holding the scanner's forecast high
//   skipUnstable      skip cities whose 5-signal stability check is RED
//   onePerCityPerDay  max 1 new trade per city per SAST day
//   maxTradesPerDay   max new trades per SAST day (0 = no limit)
//   requireDoubleBracket  only trade a city when 2+ brackets are priced 20-50%
//                     (two close favourites) — the rule behind the old strategy 3

// Every city the bot can trade: weather station, local time zone, and group.
const CITY_INFO = {
  'Tokyo':        { station: 'RJTT', tz: 'Asia/Tokyo',          group: 'asia' },
  'Seoul':        { station: 'RKSI', tz: 'Asia/Seoul',          group: 'asia' },
  'Busan':        { station: 'RKPK', tz: 'Asia/Seoul',          group: 'asia' },
  'Shanghai':     { station: 'ZSPD', tz: 'Asia/Shanghai',       group: 'asia' },
  'Beijing':      { station: 'ZBAA', tz: 'Asia/Shanghai',       group: 'asia' },
  'Shenzhen':     { station: 'ZGSZ', tz: 'Asia/Shanghai',       group: 'asia' },
  'Guangzhou':    { station: 'ZGGG', tz: 'Asia/Shanghai',       group: 'asia' },
  'Chengdu':      { station: 'ZUUU', tz: 'Asia/Shanghai',       group: 'asia' },
  'Chongqing':    { station: 'ZUCK', tz: 'Asia/Shanghai',       group: 'asia' },
  'Wuhan':        { station: 'ZHHH', tz: 'Asia/Shanghai',       group: 'asia' },
  'Hong Kong':    { station: 'VHHH', tz: 'Asia/Hong_Kong',      group: 'asia' },
  'Taipei':       { station: 'RCTP', tz: 'Asia/Taipei',         group: 'asia' },
  'Singapore':    { station: 'WSSS', tz: 'Asia/Singapore',      group: 'asia' },
  'Kuala Lumpur': { station: 'WMKK', tz: 'Asia/Kuala_Lumpur',   group: 'asia' },
  'Jakarta':      { station: 'WIII', tz: 'Asia/Jakarta',        group: 'asia' },
  'Manila':       { station: 'RPLL', tz: 'Asia/Manila',         group: 'asia' },
  'Lucknow':      { station: 'VILK', tz: 'Asia/Kolkata',        group: 'asia' },
  'Karachi':      { station: 'OPKC', tz: 'Asia/Karachi',        group: 'asia' },
  'Amsterdam':    { station: 'EHAM', tz: 'Europe/Amsterdam',    group: 'europe' },
  'Paris':        { station: 'LFPB', tz: 'Europe/Paris',        group: 'europe' },
  'London':       { station: 'EGLC', tz: 'Europe/London',       group: 'europe' },
  'Madrid':       { station: 'LEMD', tz: 'Europe/Madrid',       group: 'europe' },
  'Milan':        { station: 'LIML', tz: 'Europe/Rome',         group: 'europe' },
  'Munich':       { station: 'EDDM', tz: 'Europe/Berlin',       group: 'europe' },
  'Warsaw':       { station: 'EPWA', tz: 'Europe/Warsaw',       group: 'europe' },
  'Helsinki':     { station: 'EFHK', tz: 'Europe/Helsinki',     group: 'europe' },
  'Moscow':       { station: 'UUEE', tz: 'Europe/Moscow',       group: 'europe' },
  'Istanbul':     { station: 'LTFM', tz: 'Europe/Istanbul',     group: 'europe' },
  'Ankara':       { station: 'LTAC', tz: 'Europe/Istanbul',     group: 'europe' },
  'Tel Aviv':     { station: 'LLBG', tz: 'Asia/Jerusalem',      group: 'europe' },
  'Jeddah':       { station: 'OEJN', tz: 'Asia/Riyadh',         group: 'europe' },
  'New York':     { station: 'KLGA', tz: 'America/New_York',    group: 'americas' },
  'Atlanta':      { station: 'KATL', tz: 'America/New_York',    group: 'americas' },
  'Miami':        { station: 'KMIA', tz: 'America/New_York',    group: 'americas' },
  'Toronto':      { station: 'CYYZ', tz: 'America/Toronto',     group: 'americas' },
  'Chicago':      { station: 'KORD', tz: 'America/Chicago',     group: 'americas' },
  'Houston':      { station: 'KHOU', tz: 'America/Chicago',     group: 'americas' },
  'Dallas':       { station: 'KDFW', tz: 'America/Chicago',     group: 'americas' },
  'Austin':       { station: 'KAUS', tz: 'America/Chicago',     group: 'americas' },
  'Denver':       { station: 'KBKF', tz: 'America/Denver',      group: 'americas' },
  'Seattle':      { station: 'KSEA', tz: 'America/Los_Angeles', group: 'americas' },
  'San Francisco':{ station: 'KSFO', tz: 'America/Los_Angeles', group: 'americas' },
  'Los Angeles':  { station: 'KLAX', tz: 'America/Los_Angeles', group: 'americas' },
  'Mexico City':  { station: 'MMMX', tz: 'America/Mexico_City', group: 'americas' },
  'Panama City':  { station: 'MPTO', tz: 'America/Panama',      group: 'americas' },
  'Sao Paulo':    { station: 'SBGR', tz: 'America/Sao_Paulo',   group: 'americas' },
  'Buenos Aires': { station: 'SABE', tz: 'America/Argentina/Buenos_Aires', group: 'americas' },
  'Cape Town':    { station: 'FACT', tz: 'Africa/Johannesburg', group: 'other' },
  'Lagos':        { station: 'DNMM', tz: 'Africa/Lagos',        group: 'other' },
  'Wellington':   { station: 'NZWN', tz: 'Pacific/Auckland',    group: 'other' },
};
// Weather links for a station: Wunderground history (what Polymarket resolves
// on — the page adds /date/YYYY-M-D) and, for US stations, weather.gov.
function botCityWeatherLinks(station) {
  const meta = station && STATION_META[station];
  if (!meta) return { wuUrl: null, nwsUrl: null };
  return {
    wuUrl: `https://www.wunderground.com/history/daily/${meta.cc}/${meta.city}/${station}`,
    nwsUrl: meta.cc === 'us' ? `https://forecast.weather.gov/MapClick.php?lat=${meta.lat}&lon=${meta.lon}` : null,
  };
}
const CITY_GROUP_LABELS = { asia: 'Asia', europe: 'Europe & Middle East', americas: 'Americas', other: 'Other' };

// Bracket label -> { min, max } (handles "72-73°F", "11°C", "14°C or higher", "6°C or below", "-2°C").
function botBracketRange(label) {
  const t = String(label || '').replace(/°/g, '');
  const range = t.match(/(-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)/);
  if (range) return { min: Number(range[1]), max: Number(range[2]) };
  const n = t.match(/-?\d+(?:\.\d+)?/);
  if (!n) return null;
  const v = Number(n[0]);
  if (/or higher|or above|\+/i.test(t)) return { min: v, max: Infinity };
  if (/or lower|or below|or less/i.test(t)) return { min: -Infinity, max: v };
  return { min: v, max: v };
}
function botBracketSortKey(label) {
  const r = botBracketRange(label);
  if (!r) return null;
  return Number.isFinite(r.min) ? r.min : r.max - 0.5;
}

// Pure: tags each outcome with its position compared with the 2 favourites.
function botTagPositions(outcomes) {
  const valid = outcomes.filter(o => Number.isFinite(o.prob) && botBracketSortKey(o.bracket) !== null)
    .sort((a, b) => botBracketSortKey(a.bracket) - botBracketSortKey(b.bracket));
  const favs = [...valid].sort((a, b) => b.prob - a.prob).slice(0, 2);
  if (!favs.length) return [];
  const favIdx = favs.map(f => valid.indexOf(f));
  const lo = Math.min(...favIdx), hi = Math.max(...favIdx);
  return valid.map((o, i) => ({
    outcome: o,
    position: favIdx.includes(i) ? 'favourite' : i < lo ? 'lower' : i > hi ? 'higher' : 'between',
  }));
}
function botPositionAllowed(position, wanted) {
  if (!wanted || wanted === 'any') return true;
  if (wanted === 'outside') return position === 'lower' || position === 'higher';
  return position === wanted;
}
// Does the forecast high (already in the bracket's unit) fall in this bracket?
function botBracketHoldsForecast(label, forecast) {
  if (!Number.isFinite(forecast)) return false;
  const r = botBracketRange(label);
  if (!r) return false;
  const f = Math.round(forecast);
  return f >= r.min && f <= r.max;
}

// Pure: builds the candidate list for one city from its outcomes + inputs.
function botCityCandidates(city, outcomes, settings, wx, market = 'high') {
  const sides = Array.isArray(settings.tradeSides) && settings.tradeSides.length ? settings.tradeSides : ['NO'];
  // Only a forecast HIGH exists today, so "avoid predicted" only applies on High temp markets.
  const forecast = (market === 'high' && wx && wx.stability) ? Number(wx.stability.forecastHigh) : NaN;
  const out = [];
  if (settings.requireDoubleBracket) {
    const mids = outcomes.filter(o => Number.isFinite(o.prob) && o.prob >= 20 && o.prob <= 50).length;
    if (mids < 2) return out;
  }
  const tagged = botTagPositions(outcomes).filter(x => botPositionAllowed(x.position, settings.bracketPosition));
  if (sides.includes('YES')) {
    tagged.filter(x => {
      const c = x.outcome.prob;
      return (settings.yesBuyMinCents == null || c >= settings.yesBuyMinCents) && (settings.yesBuyMaxCents == null || c <= settings.yesBuyMaxCents);
    }).sort((a, b) => b.outcome.prob - a.outcome.prob)
      .forEach(x => out.push({ city, code: null, market, side: 'YES', bracket: x.outcome.bracket, priceCents: x.outcome.prob, volume: x.outcome.volume, outcome: x.outcome, position: x.position }));
  }
  if (sides.includes('NO')) {
    tagged.filter(x => {
      const c = 100 - x.outcome.prob;
      if (settings.avoidPredicted && botBracketHoldsForecast(x.outcome.bracket, forecast)) return false;
      return (settings.noBuyMinCents == null || c >= settings.noBuyMinCents) && (settings.noBuyMaxCents == null || c <= settings.noBuyMaxCents);
    }).sort((a, b) => a.outcome.prob - b.outcome.prob) // highest No price first — same order as the old strategy 3
      .forEach(x => out.push({ city, code: null, market, side: 'NO', bracket: x.outcome.bracket, priceCents: 100 - x.outcome.prob, volume: x.outcome.volume, outcome: x.outcome, position: x.position }));
  }
  return out;
}

// Weather + stability for a city, sharing the scanner's 30-min cache.
async function botCityWeather(city) {
  const info = CITY_INFO[city];
  if (!info) return null;
  const st = info.station;
  if (CACHE[st] && (Date.now() - CACHE[st].ts) < CACHE_TTL) return CACHE[st].data;
  try {
    const data = await fetchStation(st);
    CACHE[st] = { data, ts: Date.now() };
    return data;
  } catch (e) { return null; }
}

async function botScanCandidates(settings) {
  const cityFilter = (settings.cities && settings.cities.length) ? new Set(settings.cities) : null;
  const allCityNames = Object.keys(CITY_SLUGS);
  const cityNames = cityFilter ? allCityNames.filter(c => cityFilter.has(c)) : allCityNames;
  const needWeather = !!(settings.skipUnstable || settings.avoidPredicted);

  const markets = settings.marketType === 'both' ? ['high', 'low'] : [settings.marketType === 'low' ? 'low' : 'high'];
  let candidates = [];
  for (const city of cityNames) {
    const wx = needWeather ? await botCityWeather(city) : null;
    if (settings.skipUnstable && wx && wx.stability && wx.stability.score === 'red') continue;
    for (const market of markets) {
      const poly = await fetchPolymarketEvent(city, market); // null when that city has no market of this kind today
      if (!poly || !poly.outcomes || !poly.outcomes.length) continue;
      candidates.push(...botCityCandidates(city, poly.outcomes, settings, wx, market));
    }
  }

  // Liquidity: real CLOB spread when we can get it, volume as the fallback
  // when the book isn't reachable (thin/new markets).
  const out = [];
  for (const c of candidates) {
    let ok = true;
    if (settings.maxSpreadCents && c.outcome) {
      const spread = await getBracketSpreadCents(c.outcome);
      ok = spread !== null ? spread <= settings.maxSpreadCents
        : (!settings.minVolumeFallback || parseFloat(c.volume || 0) >= settings.minVolumeFallback);
    } else if (settings.minVolumeFallback) {
      ok = parseFloat(c.volume || 0) >= settings.minVolumeFallback;
    }
    if (ok) out.push(c);
  }
  return out;
}

// One-time upgrade of an account made under the old strategy system, set up
// so it keeps trading exactly as before (strategy 3 = No on tail brackets
// inside the No price range; its Yes legs could never meet a 90c+ Yes range).
function botMigrateSettings(s) {
  if (!s || s.engine === 'inputs') return false;
  const sides = ['NO'];
  if (['2', '7', '9'].includes(s.strategy) || (s.strategy === '3' && Number(s.yesBuyMinCents) <= 50)) sides.push('YES');
  s.engine = 'inputs';
  s.legacyStrategy = s.strategy || null;
  s.marketType = s.marketType || 'high';
  s.tradeSides = sides;
  s.bracketPosition = 'any';
  s.avoidPredicted = false;
  s.skipUnstable = false;
  s.onePerCityPerDay = false;
  s.maxTradesPerDay = 0;
  s.requireDoubleBracket = ['3'].includes(s.strategy);
  for (const k of ['strategy', 'minEdgePct', 'qualifyTiers', 'requireStableDrift', 'minHistoricalN', 'alignedYesMinCents']) delete s[k];
  return true;
}

function findOpenDuplicate(acc, cand) {
  const m = cand.market || 'high';
  return acc.trades.find(t => t.status === 'open' && t.city === cand.city && t.bracketLabel === cand.bracket && t.side === cand.side && (t.market || 'high') === m);
}

// SAST = UTC+2, no DST — shifting the timestamp forward 2 hours before
// reading UTC fields gives the correct SAST clock/calendar reading without
// needing a timezone library.
function sastNow() { return new Date(Date.now() + 2 * 60 * 60 * 1000); }
function sastDateKey(iso) {
  const d = iso ? new Date(new Date(iso).getTime() + 2 * 60 * 60 * 1000) : sastNow();
  return d.toISOString().slice(0, 10); // YYYY-MM-DD in SAST
}

// Queue: specific trades picked from the account's "Scan now (preview)" list.
// Entry = { city, market, side, bracket, day }. day is the SAST date it was
// queued; older entries are dropped, so a queue never carries to the next day.
function botQueueKey(x) {
  return `${x.city}|${x.market === 'low' ? 'low' : 'high'}|${x.side}|${x.bracket}`;
}
function botActiveQueue(acc, todayKey = sastDateKey()) {
  const q = Array.isArray(acc.queue) ? acc.queue : [];
  const active = q.filter(e => e && e.city && e.bracket && e.side && e.day === todayKey);
  if (active.length !== q.length) acc.queue = active;
  return active;
}
// Queued trades first (in queue order), then everything else. A queued trade
// only appears if the scan still lists it — i.e. its price is still in range
// and every other input still allows it.
function botOrderWithQueue(candidates, queue) {
  const byKey = new Map(candidates.map(c => [botQueueKey(c), c]));
  const queued = queue.map(e => byKey.get(botQueueKey(e))).filter(Boolean);
  const qKeys = new Set(queue.map(botQueueKey));
  return [...queued, ...candidates.filter(c => !qKeys.has(botQueueKey(c)))];
}

// New entries today (SAST), not counting automatic scalp re-buys.
function botTodaysEntries(acc, todayKey) {
  return acc.trades.filter(t => !t.scalpChainId && t.openedAt && sastDateKey(t.openedAt) === todayKey);
}

async function processAccountEntries(accountId, acc) {
  const settings = acc.settings;
  if (!settings.autoTradeEnabled) return;
  let slotsLeft = settings.maxOpenOrders - acc.trades.filter(t => t.status === 'open').length;
  let cashLeft  = botAccountBalance(acc).balance;
  const todayKey = sastDateKey();
  const maxPerDay = Number(settings.maxTradesPerDay) || 0;
  let todayCount = botTodaysEntries(acc, todayKey).length;
  if (slotsLeft <= 0 || cashLeft < 1) return;
  if (maxPerDay > 0 && todayCount >= maxPerDay) return;

  const queue = botActiveQueue(acc, todayKey);
  const candidates = botOrderWithQueue(await botScanCandidates(settings), queue);
  for (const cand of candidates) {
    if (slotsLeft <= 0 || cashLeft < 1) break;
    if (maxPerDay > 0 && todayCount >= maxPerDay) break;
    if (findOpenDuplicate(acc, cand)) continue;
    if (settings.onePerCityPerDay && botTodaysEntries(acc, todayKey).some(t => t.city === cand.city)) continue;
    const stake = Math.min(settings.minTradeAmount, cashLeft);
    if (stake < 1) continue; // Polymarket's own $1 order floor — kept here so paper mirrors live constraints
    acc.trades.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      accountId, city: cand.city, code: cand.code, strategy: null, side: cand.side,
      market: cand.market || 'high', position: cand.position || null,
      bracketLabel: cand.bracket, stake: parseFloat(stake.toFixed(2)), entryPriceCents: cand.priceCents,
      status: 'open', cashoutPriceCents: null, scalpChainId: null,
      qualifies: null, edgePct: null,
      openedAt: new Date().toISOString(), settledAt: null, profit: 0,
    });
    slotsLeft--; cashLeft -= stake; todayCount++;
    // A queued trade is done once it's placed.
    acc.queue = (acc.queue || []).filter(e => botQueueKey(e) !== botQueueKey(cand));
  }
}

async function processAccountExits(accountId, acc) {
  const settings = acc.settings;
  const open = acc.trades.filter(t => t.status === 'open');
  const newTrades = [];
  for (const trade of open) {
    const polyData = await fetchEventForTrade(trade);
    const match = polyData?.outcomes?.find(o => o.bracket === trade.bracketLabel);
    if (!match || match.prob === null) continue;
    const currentSideCents = trade.side === 'YES' ? match.prob : (100 - match.prob);

    // Resolution first — a bracket at the settle extremes is effectively decided regardless of exit mode.
    if (match.prob >= 99.1 || match.prob <= 0.9) {
      const yesWon = match.prob >= 99.1;
      trade.status = (yesWon === (trade.side === 'YES')) ? 'WIN' : 'LOSS';
      trade.settledAt = new Date().toISOString();
      trade.profit = computeProfit(trade);
      trade.autoResolved = true;
      continue;
    }

    const gainCents = currentSideCents - trade.entryPriceCents;
    const gainPct   = trade.entryPriceCents > 0 ? (gainCents / trade.entryPriceCents) * 100 : 0;

    // Stop-loss can combine with any exit mode — checked first so it always wins over a target/scalp still waiting to hit.
    if (settings.stopLossEnabled) {
      const hit = settings.stopLossUnit === 'pct' ? gainPct <= -settings.stopLossValue : gainCents <= -settings.stopLossValue;
      if (hit) {
        trade.status = 'CASHOUT'; trade.cashoutPriceCents = currentSideCents;
        trade.settledAt = new Date().toISOString(); trade.profit = computeProfit(trade); trade.exitReason = 'stop_loss';
        continue;
      }
    }

    if (settings.exitMode === 'target') {
      const hit = settings.targetUnit === 'pct' ? gainPct >= settings.targetValue : gainCents >= settings.targetValue;
      if (hit) {
        trade.status = 'CASHOUT'; trade.cashoutPriceCents = currentSideCents;
        trade.settledAt = new Date().toISOString(); trade.profit = computeProfit(trade); trade.exitReason = 'target';
      }
    } else if (settings.exitMode === 'scalp') {
      const hit = settings.scalpUnit === 'pct' ? gainPct >= settings.scalpStep : gainCents >= settings.scalpStep;
      if (hit) {
        trade.status = 'CASHOUT'; trade.cashoutPriceCents = currentSideCents;
        trade.settledAt = new Date().toISOString(); trade.profit = computeProfit(trade); trade.exitReason = 'scalp';
        if (settings.reBuyAfterScalp) {
          newTrades.push({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            accountId, city: trade.city, code: trade.code, strategy: trade.strategy, side: trade.side,
            market: trade.market, position: trade.position,
            bracketLabel: trade.bracketLabel, stake: trade.stake, entryPriceCents: currentSideCents,
            status: 'open', cashoutPriceCents: null, scalpChainId: trade.scalpChainId || trade.id,
            openedAt: new Date().toISOString(), settledAt: null, profit: 0,
          });
        }
      }
    }
    // exitMode 'hold' — no action; waits for the resolution check above.
  }
  if (newTrades.length) acc.trades.unshift(...newTrades);
}

// Keeps every open trade (never trimmed) plus the most recent N closed ones
// per account. Closed-trade history beyond that lives in the CSV export
// already, so this bounds how much a single account can grow in memory —
// this is what stopped Helsinki's hundreds-of-duplicate-trades bug from
// staying in RAM forever even after the dedupe fix stopped it from growing further.
const MAX_STORED_CLOSED_TRADES_PER_ACCOUNT = 750;
function trimAccountTrades(acc) {
  const open = acc.trades.filter(t => t.status === 'open');
  const closed = acc.trades.filter(t => t.status !== 'open')
    .sort((a, b) => new Date(b.settledAt || 0) - new Date(a.settledAt || 0))
    .slice(0, MAX_STORED_CLOSED_TRADES_PER_ACCOUNT);
  acc.trades = [...open, ...closed];
}

async function runBotTick() {
  try {
    const bot = await loadBot();
    const ids = Object.keys(bot.accounts);
    if (!ids.length) return;
    for (const id of ids) {
      const acc = bot.accounts[id];
      await processAccountExits(id, acc);
      await processAccountEntries(id, acc);
      trimAccountTrades(acc);
    }
    await saveBot(bot);
  } catch (e) { console.error('[Nyamcoder x MBE] tick failed:', e.message); }
}

// ── BOT ROUTES ────────────────────────────────────────────────────────────
app.get('/api/bot/cities', (req, res) => {
  const stationEdgeCities = new Set(Object.values(STATIONEDGE_STATIONS).map(m => m.city));
  const cities = Object.keys(CITY_SLUGS).sort().map(city => {
    const info = CITY_INFO[city] || {};
    return { city, stationEdge: stationEdgeCities.has(city), group: info.group || 'other', tz: info.tz || null, station: info.station || null, ...botCityWeatherLinks(info.station) };
  });
  res.json({ cities, groups: CITY_GROUP_LABELS });
});

app.get('/api/bot/accounts', async (req, res) => {
  try {
    const bot = await loadBot(), users = await loadUsers();
    const nameOf = id => (users.users.find(u => u.id === id) || {}).name || 'Unassigned';
    const accounts = Object.values(bot.accounts)
      .map(acc => ({ acc, owner: botAccountOwner(acc, users) }))
      .filter(x => req.user.role === 'manager' || x.owner === req.user.id) // users only see their own accounts
      .map(({ acc, owner }) => ({ id: acc.id, name: acc.name, createdAt: acc.createdAt, settings: acc.settings, ownerId: owner, ownerName: nameOf(owner), ...botAccountBalance(acc) }));
    res.json({ accounts });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/bot/accounts', async (req, res) => {
  try {
    const { name, startingBalance } = req.body;
    const bal = parseFloat(startingBalance);
    if (!name || !Number.isFinite(bal)) return res.status(400).json({ error: 'name and startingBalance required' });
    const bot = await loadBot();
    const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const ownerId = req.user && !req.user.viaKey ? req.user.id : undefined;
    bot.accounts[id] = { id, name, ...(ownerId ? { ownerId } : {}), startingBalance: bal, createdAt: new Date().toISOString(), settings: defaultBotSettings(), trades: [] };
    await saveBot(bot);
    res.json({ ok: true, id, account: bot.accounts[id] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/bot/accounts/:id', async (req, res) => {
  try {
    const bot = await loadBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    // Enrich open trades with a live mark so Willow can see whether a trade
    // is going the wrong way before deciding to cash it out manually. Uses
    // the same 3-min Polymarket cache as the rest of the app, so this is as
    // fresh as everything else on the dashboard, not a separate live feed.
    const trades = await Promise.all(acc.trades.map(async t => {
      if (t.status !== 'open') return t;
      const polyData = await fetchEventForTrade(t);
      const match = polyData?.outcomes?.find(o => o.bracket === t.bracketLabel);
      if (!match || match.prob === null) return { ...t, currentPriceCents: null, unrealizedProfit: null };
      const currentSideCents = t.side === 'YES' ? match.prob : (100 - match.prob);
      const shares = t.stake / (t.entryPriceCents / 100);
      const unrealizedProfit = parseFloat((shares * (currentSideCents / 100) - t.stake).toFixed(4));
      return { ...t, currentPriceCents: currentSideCents, unrealizedProfit };
    }));
    res.json({ id: acc.id, name: acc.name, settings: acc.settings, trades, queue: botActiveQueue(acc), ...botAccountBalance(acc) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Queue one specific trade (from the account's scan preview) for the next free slot today.
function botQueueEntryFromBody(b) {
  const e = {
    city: String(b.city || ''), market: b.market === 'low' ? 'low' : 'high',
    side: b.side === 'YES' ? 'YES' : 'NO', bracket: String(b.bracket || ''),
  };
  return (CITY_SLUGS[e.city] && e.bracket) ? e : null;
}
app.post('/api/bot/accounts/:id/queue', async (req, res) => {
  try {
    const bot = await loadBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    const e = botQueueEntryFromBody(req.body || {});
    if (!e) return res.status(400).json({ error: 'need city, side and bracket' });
    const q = botActiveQueue(acc);
    if (!q.some(x => botQueueKey(x) === botQueueKey(e))) q.push({ ...e, day: sastDateKey(), addedAt: new Date().toISOString() });
    acc.queue = q;
    await saveBot(bot);
    res.json({ queue: acc.queue });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.post('/api/bot/accounts/:id/queue/remove', async (req, res) => {
  try {
    const bot = await loadBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    const e = botQueueEntryFromBody(req.body || {});
    acc.queue = botActiveQueue(acc).filter(x => !e || botQueueKey(x) !== botQueueKey(e));
    await saveBot(bot);
    res.json({ queue: acc.queue });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/bot/accounts/:id', async (req, res) => {
  try {
    const bot = await loadBot();
    if (!bot.accounts[req.params.id]) return res.status(404).json({ error: 'account not found' });
    delete bot.accounts[req.params.id];
    await saveBot(bot);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/bot/accounts/:id/settings', async (req, res) => {
  try {
    const bot = await loadBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    acc.settings = { ...acc.settings, ...req.body };
    await saveBot(bot);
    res.json({ ok: true, settings: acc.settings });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual override: cash out one open paper trade right now at the live price.
app.post('/api/bot/accounts/:id/trades/:tradeId/close', async (req, res) => {
  try {
    const bot = await loadBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    const trade = acc.trades.find(t => t.id === req.params.tradeId && t.status === 'open');
    if (!trade) return res.status(404).json({ error: 'open trade not found' });
    const polyData = await fetchEventForTrade(trade);
    const match = polyData?.outcomes?.find(o => o.bracket === trade.bracketLabel);
    const currentSideCents = match ? (trade.side === 'YES' ? match.prob : (100 - match.prob)) : trade.entryPriceCents;
    trade.status = 'CASHOUT'; trade.cashoutPriceCents = currentSideCents;
    trade.settledAt = new Date().toISOString(); trade.profit = computeProfit(trade); trade.exitReason = 'manual';
    await saveBot(bot);
    res.json({ ok: true, trade, ...botAccountBalance(acc) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/bot/accounts/:id/trades/:tradeId', async (req, res) => {
  try {
    const bot = await loadBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    acc.trades = acc.trades.filter(t => t.id !== req.params.tradeId);
    await saveBot(bot);
    res.json({ ok: true, ...botAccountBalance(acc) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// CSV export for backtesting — every trade (open + closed), one row each.
// Closed trades are what backtest analysis actually needs; open ones are
// included too so an in-progress export still shows what's currently live.
app.get('/api/bot/accounts/:id/trades.csv', async (req, res) => {
  try {
    const bot = await loadBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    const cols = ['id','city','market','position','strategy','side','bracketLabel','stake','entryPriceCents','cashoutPriceCents','status','exitReason','qualifies','edgePct','profit','openedAt','settledAt'];
    const esc = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g,'""')}"` : s; };
    const lines = [cols.join(',')];
    for (const t of acc.trades) lines.push(cols.map(c => esc(t[c])).join(','));
    const csv = lines.join('\n');
    const filename = `nyamcoder-${acc.name.replace(/[^a-z0-9]+/gi,'-').toLowerCase()}-trades.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Dry run — shows what would be traded right now under the given settings,
// without touching any account. Check this before flipping autoTradeEnabled on.
app.post('/api/bot/scan-preview', async (req, res) => {
  try {
    const settings = { ...defaultBotSettings(), ...req.body };
    const candidates = await botScanCandidates(settings);
    res.json({ ok: true, count: candidates.length, candidates });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

setTimeout(() => runBotTick().catch(e => console.error('[Nyamcoder x MBE] Initial tick failed:', e.message)), 20 * 1000);
setInterval(() => runBotTick().catch(e => console.error('[Nyamcoder x MBE] Scheduled tick failed:', e.message)), 5 * 60 * 1000);

// ── SPREAD TRACKER ────────────────────────────────────────────────────────
// Once a day (first tick after 08:00 SAST) we record how "open" tomorrow's
// High-temp market is for every city: how many brackets are priced in a
// tradeable range. After the day is over we go back and record which bracket
// actually won. Over time this shows which cities really open wide, so the
// paper accounts can be pointed at the right cities. Saved to data/spread.json
// on GitHub, the same way bot.json is saved.
const GITHUB_DATA_PATH_SPREAD = process.env.GITHUB_DATA_PATH_SPREAD || 'data/spread.json';
const SPREAD_FILE = path.join(DATA_DIR, 'spread.json');
const SPREAD_CAPTURE_HOUR_SAST = 8;
let SPREAD_CACHE = null; let SPREAD_SHA = null; let SPREAD_BUSY = false;

async function spreadGhGet() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_SPREAD}`;
  const res = await fetch(url, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'PolyScan24-7' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET failed: HTTP ${res.status}`);
  const json = await res.json(); SPREAD_SHA = json.sha;
  return JSON.parse(Buffer.from(json.content, 'base64').toString('utf8'));
}
async function spreadGhPut(data) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_SPREAD}`;
  const body = { message: `Update spread data — ${new Date().toISOString()}`, content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'), ...(SPREAD_SHA ? { sha: SPREAD_SHA } : {}) };
  const res = await fetch(url, { method: 'PUT', headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'PolyScan24-7' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`GitHub PUT failed: HTTP ${res.status}`);
  const json = await res.json(); SPREAD_SHA = json.content?.sha || SPREAD_SHA;
}
async function loadSpread() {
  if (SPREAD_CACHE) return SPREAD_CACHE;
  let data = null;
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try { data = await spreadGhGet(); } catch (e) { console.error('[Spread] GitHub load failed:', e.message); }
  }
  if (!data) { try { data = JSON.parse(fs.readFileSync(SPREAD_FILE, 'utf8')); } catch (e) { data = null; } }
  if (!data || typeof data !== 'object' || !data.days) data = { version: 1, days: {} };
  SPREAD_CACHE = data;
  return data;
}
async function saveSpread(data) {
  SPREAD_CACHE = data;
  try { fs.writeFileSync(SPREAD_FILE, JSON.stringify(data, null, 2)); } catch (e) {}
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try { await spreadGhPut(data); } catch (e) { console.error('[Spread] GitHub save failed:', e.message); }
  }
}

// 'YYYY-MM-DD' -> 'december-5-2026' (Polymarket's date format)
function spreadSlugDate(dateKey) {
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const [y, m, d] = dateKey.split('-').map(Number);
  return `${months[m - 1]}-${d}-${y}`;
}
function spreadAddDays(dateKey, n) {
  const d = new Date(dateKey + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// Reads one city's High-temp market for a given date. Keeps one decimal on prices.
async function spreadFetchEvent(city, dateKey) {
  const citySlug = CITY_SLUGS[city];
  if (!citySlug) return null;
  const slug = `highest-temperature-in-${citySlug}-on-${spreadSlugDate(dateKey)}`;
  try {
    const res = await fetch(`https://gamma-api.polymarket.com/events?slug=${slug}`, { headers: { 'Accept': 'application/json' }, timeout: 8000 });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json || !json.length) return null;
    const ev = json[0];
    const ladder = [];
    for (const m of (ev.markets || [])) {
      let p = null;
      try { const prices = typeof m.outcomePrices === 'string' ? JSON.parse(m.outcomePrices) : m.outcomePrices; p = prices && prices[0] != null ? Math.round(parseFloat(prices[0]) * 1000) / 10 : null; } catch (e) {}
      if (p == null || isNaN(p)) continue;
      ladder.push({ label: m.groupItemTitle || '', p, threshold: parseFloat(m.groupItemThreshold) });
    }
    // Keep the brackets in temperature order (cold to hot)
    if (ladder.every(x => !isNaN(x.threshold))) ladder.sort((a, b) => a.threshold - b.threshold);
    return { slug, vol: Math.round(parseFloat(ev.volume) || 0), closed: !!ev.closed, ladder: ladder.map(x => [x.label, x.p]) };
  } catch (e) { return null; }
}
// The numbers we track for one city on one day
function spreadMetrics(ladder) {
  const probs = ladder.map(x => x[1]);
  const total = probs.reduce((s, p) => s + p, 0);
  const norm = total > 0 ? probs.map(p => p / total) : probs;
  const sq = norm.reduce((s, p) => s + p * p, 0);
  const open = probs.filter(p => p >= 5 && p <= 95).length;
  const strong = probs.filter(p => p >= 10 && p <= 90).length;
  const mid = probs.filter(p => p >= 20 && p <= 50).length;
  const top = probs.length ? Math.max(...probs) : 0;
  return {
    open, strong, mid, top: Math.round(top * 10) / 10,
    noZone: probs.filter(p => p >= 8 && p <= 20).length,
    inPlay: sq > 0 ? Math.round((1 / sq) * 10) / 10 : 0,
    total: Math.round(total),
    tier: strong >= 4 ? 1 : (strong >= 3 && open >= 4) ? 2 : 3,
    double: mid >= 2,
  };
}
async function spreadInBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

async function runSpreadTick() {
  if (SPREAD_BUSY) return;
  SPREAD_BUSY = true;
  try {
    const data = await loadSpread();
    const today = sastDateKey();
    const hour = sastNow().getUTCHours();
    let changed = false;

    // 1) Record tomorrow's opening spread, once, after 08:00 SAST
    const tomorrow = spreadAddDays(today, 1);
    if (hour >= SPREAD_CAPTURE_HOUR_SAST && !data.days[tomorrow]) {
      const cities = {};
      await spreadInBatches(Object.keys(CITY_SLUGS), 5, async (city) => {
        const ev = await spreadFetchEvent(city, tomorrow);
        if (ev && ev.ladder.length) cities[city] = { vol: ev.vol, ladder: ev.ladder, ...spreadMetrics(ev.ladder), winner: null };
      });
      if (Object.keys(cities).length) {
        data.days[tomorrow] = { capturedAt: new Date().toISOString(), cities };
        changed = true;
        console.log(`[Spread] Recorded opening spread for ${tomorrow}: ${Object.keys(cities).length} cities`);
      }
    }

    // 2) Fill in the winning bracket for days that are over (look back up to 5 days)
    for (const day of Object.keys(data.days)) {
      if (day >= today || day < spreadAddDays(today, -5)) continue;
      const rec = data.days[day];
      const pending = Object.keys(rec.cities).filter(c => !rec.cities[c].winner);
      if (!pending.length) continue;
      await spreadInBatches(pending, 5, async (city) => {
        const ev = await spreadFetchEvent(city, day);
        if (!ev) return;
        const win = ev.ladder.find(x => x[1] >= 99);
        if (win) { rec.cities[city].winner = win[0]; changed = true; }
      });
    }

    if (changed) await saveSpread(data);
  } catch (e) { console.error('[Spread] tick failed:', e.message); }
  finally { SPREAD_BUSY = false; }
}
setTimeout(() => runSpreadTick(), 60 * 1000);
setInterval(() => runSpreadTick(), 5 * 60 * 1000);

// Per-city summary across every tracked day
app.get('/api/spread', async (req, res) => {
  try {
    const data = await loadSpread();
    const days = Object.keys(data.days).sort();
    const byCity = {};
    for (const day of days) {
      for (const [city, r] of Object.entries(data.days[day].cities)) {
        const c = byCity[city] || (byCity[city] = { city, group: (CITY_INFO[city] || {}).group || 'other', days: 0, inPlaySum: 0, strongSum: 0, volSum: 0, doubleDays: 0, wideDays: 0, history: [] });
        c.days++; c.inPlaySum += r.inPlay; c.strongSum += r.strong; c.volSum += r.vol;
        if (r.double) c.doubleDays++;
        if (r.tier === 1) c.wideDays++;
        c.history.push({ day, ...r });
      }
    }
    const cities = Object.values(byCity).map(c => {
      const latest = c.history[c.history.length - 1];
      return {
        city: c.city, group: c.group, days: c.days,
        avgInPlay: Math.round((c.inPlaySum / c.days) * 10) / 10,
        avgStrong: Math.round((c.strongSum / c.days) * 10) / 10,
        avgVol: Math.round(c.volSum / c.days),
        doublePct: Math.round((c.doubleDays / c.days) * 100),
        widePct: Math.round((c.wideDays / c.days) * 100),
        latest,
        history: req.query.history === '1' ? c.history : undefined,
      };
    }).sort((a, b) => b.avgInPlay - a.avgInPlay);
    res.json({ days, latestDay: days[days.length - 1] || null, captureHourSAST: SPREAD_CAPTURE_HOUR_SAST, cities });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/spread.csv', async (req, res) => {
  try {
    const data = await loadSpread();
    const rows = [['day', 'city', 'volume', 'open', 'strong', 'mid', 'no_zone', 'top', 'in_play', 'tier', 'double_bracket', 'winner', 'ladder']];
    for (const day of Object.keys(data.days).sort()) {
      for (const [city, r] of Object.entries(data.days[day].cities)) {
        rows.push([day, city, r.vol, r.open, r.strong, r.mid, r.noZone, r.top, r.inPlay, r.tier, r.double ? 'yes' : 'no', r.winner || '', r.ladder.map(x => `${x[0]}:${x[1]}`).join(' ')]);
      }
    }
    const csv = rows.map(r => r.map(v => { const s = String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(',')).join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="nyamcoder-spread.csv"');
    res.send(csv);
  } catch (e) { res.status(500).send(e.message); }
});

// ══════════════════════════════════════════════════════════════════════════
// SINGLE RUNS BOT — completely separate from Nyamcoder x MBE above. Its own
// storage file, its own accounts, its own routes, its own tick loop. The only
// things it shares with the rest of the app are generic infrastructure that
// isn't "the bot" itself: fetchPolymarketEvent/fetchPolymarketEventForDate
// (Polymarket price plumbing), seParseBracketRange (bracket-text parsing),
// computeProfit (the P&L formula), and sastNow/sastDateKey (timezone math).
// Deliberately simple: hold-to-resolution only, no scalp/target/stop-loss —
// those weren't asked for here and this tool is meant to stay minimal.
// ══════════════════════════════════════════════════════════════════════════

const SRBOT_FILE = path.join(DATA_DIR, 'srbot.json');
const GITHUB_DATA_PATH_SRBOT = process.env.GITHUB_DATA_PATH_SRBOT || 'data/srbot.json';
let SRBOT_CACHE = null;
let SRBOT_SHA = null;

async function srbotGithubGetFile() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_SRBOT}`;
  const res = await fetch(url, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'PolyScan24-7' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET failed: HTTP ${res.status}`);
  const json = await res.json();
  SRBOT_SHA = json.sha;
  return JSON.parse(Buffer.from(json.content, 'base64').toString('utf8'));
}
async function srbotGithubPutFile(data) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_SRBOT}`;
  const body = { message: `Update Single Runs bot data — ${new Date().toISOString()}`, content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'), ...(SRBOT_SHA ? { sha: SRBOT_SHA } : {}) };
  const res = await fetch(url, { method: 'PUT', headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'PolyScan24-7' }, body: JSON.stringify(body) });
  if (!res.ok) { const t = await res.text().catch(() => ''); throw new Error(`GitHub PUT failed: HTTP ${res.status} ${t}`); }
  const json = await res.json();
  SRBOT_SHA = json.content?.sha || SRBOT_SHA;
}
async function loadSrBot() {
  if (SRBOT_CACHE) return SRBOT_CACHE;
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try {
      const data = await srbotGithubGetFile();
      if (data) { if (!data.accounts) data.accounts = {}; SRBOT_CACHE = data; return SRBOT_CACHE; }
    } catch (e) { console.error('[SRBot GitHub storage] load failed, falling back to local disk:', e.message); }
  }
  try {
    const raw = fs.readFileSync(SRBOT_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data.accounts) data.accounts = {};
    SRBOT_CACHE = data;
  } catch (e) { SRBOT_CACHE = { accounts: {} }; }
  return SRBOT_CACHE;
}
async function saveSrBot(data) {
  SRBOT_CACHE = data;
  try { fs.writeFileSync(SRBOT_FILE, JSON.stringify(data, null, 2)); } catch (e) { console.error('[SRBot local storage] write failed:', e.message); }
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try { await srbotGithubPutFile(data); } catch (e) { console.error('[SRBot GitHub storage] save failed (data still safe locally):', e.message); }
  }
}

function srDefaultSettings() {
  return {
    executionTimeSAST: '09:00', // entries wait for this SAST time each day, then recur daily
    minTradeAmount: 10,          // stake per leg
    leadDays: 0,                 // 0/1/2 days ahead — test which lead time performs best
    maxOpenOrders: 10,
    cities: [],                  // which SINGLE_RUNS_CITIES codes to trade — empty = all 7
    cityModels: {},              // per-city model override, e.g. {EHAM:['icon_d2','icon_eu']} — falls back to that city's default list if unset/empty
    tradingMode: 'barbell',      // 'barbell' = 2-leg pair around the median | 'favorite' = single bracket at the median only
    barbellThresholdCents: 80,   // barbell mode only: below this combined price, split both legs; at/above it, trade the leader alone
    autoTradeEnabled: false,     // off by default, always opt-in
  };
}

function srAccountBalance(acc) {
  const settled = acc.trades.filter(t => t.status !== 'open');
  const open    = acc.trades.filter(t => t.status === 'open');
  const settledProfit = settled.reduce((s, t) => s + (Number.isFinite(t.profit) ? t.profit : computeProfit(t)), 0);
  const openExposure  = open.reduce((s, t) => s + t.stake, 0);
  return {
    startingBalance: acc.startingBalance,
    balance:       parseFloat((acc.startingBalance + settledProfit - openExposure).toFixed(2)),
    equity:        parseFloat((acc.startingBalance + settledProfit).toFixed(2)),
    settledProfit: parseFloat(settledProfit.toFixed(2)),
    openExposure:  parseFloat(openExposure.toFixed(2)),
    openCount: open.length, settledCount: settled.length,
    wins: settled.filter(t => t.status === 'WIN').length,
    losses: settled.filter(t => t.status === 'LOSS').length,
    cashouts: settled.filter(t => t.status === 'CASHOUT').length,
  };
}

// Same 8 models as backtest_platform.html's Forecast tab, exact same IDs —
// this is the full menu the per-city picker offers. "US only" ones will just
// silently return no data if picked for a non-US city; harmless, filtered out.
const MODEL_DEFS = [
  { id: 'icon_d2', label: 'DWD ICON-D2' },
  { id: 'icon_eu', label: 'DWD ICON-EU' },
  { id: 'icon_seamless', label: 'DWD ICON Seamless' },
  { id: 'ecmwf_ifs', label: 'ECMWF IFS 9km' },
  { id: 'gfs_global', label: 'NCEP GFS Global' },
  { id: 'ukmo_seamless', label: 'UKMO Seamless' },
  { id: 'ncep_hrrr_conus', label: 'NCEP HRRR (US only)' },
  { id: 'ncep_nam_conus', label: 'NCEP NAM (US only)' },
];

// Same 7-city catalog as backtest_platform.html's Forecast tab. `models` here
// is now just the DEFAULT model set for a city when the account settings
// don't specify an override — settings.cityModels is the actual source of
// truth once a user has picked something for that city.
const SINGLE_RUNS_CITIES = {
  EHAM: { city: 'Amsterdam', lat: 52.3105, lon: 4.7683,  models: ['icon_d2','icon_eu','ecmwf_ifs'], barbell: '1deg', unit: 'celsius' },
  LLBG: { city: 'Tel Aviv',  lat: 32.0055, lon: 34.8854, models: ['icon_eu','gfs_global','ecmwf_ifs'], barbell: '1deg', unit: 'celsius' },
  LTFM: { city: 'Istanbul',  lat: 41.2753, lon: 28.7519, models: ['icon_eu','ecmwf_ifs'], barbell: '1deg', unit: 'celsius' },
  KMIA: { city: 'Miami',     lat: 25.7645, lon: -80.2941, models: ['ncep_hrrr_conus','ncep_nam_conus','ecmwf_ifs','gfs_global'], barbell: '2deg', unit: 'fahrenheit' },
  KAUS: { city: 'Austin',    lat: 30.1933, lon: -97.6842, models: ['ecmwf_ifs','ukmo_seamless','ncep_nam_conus'], barbell: '2deg', unit: 'fahrenheit' },
  RKSI: { city: 'Seoul',     lat: 37.4602, lon: 126.4407, models: ['gfs_global','ecmwf_ifs'], barbell: '1deg', unit: 'celsius' },
  WSSS: { city: 'Singapore', lat: 1.3644,  lon: 103.9915, models: ['gfs_global','ecmwf_ifs'], barbell: '1deg', unit: 'celsius' },
};

// Uses Open-Meteo's LIVE forecast endpoint, not the Single Runs archive used
// for backtesting — the archive can lag for very recently issued runs (your
// own tool's comment on this), which matters for a bot deciding right now
// but not for scoring a fixed historical date.
async function fetchOpenMeteoLiveDayMax(lat, lon, model, targetDate, unit) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&hourly=temperature_2m&models=${model}&temperature_unit=${unit}&timezone=auto&forecast_days=3&format=json`;
  try {
    const res = await fetch(url, { timeout: 10000 });
    if (!res.ok) return null;
    const data = await res.json();
    const times = data.hourly?.time || [];
    const temps = data.hourly?.temperature_2m || [];
    let maxVal = null;
    for (let i = 0; i < times.length; i++) {
      if (times[i].startsWith(targetDate) && temps[i] !== null) {
        if (maxVal === null || temps[i] > maxVal) maxVal = temps[i];
      }
    }
    return maxVal;
  } catch (e) { return null; }
}

// Ported 1:1 from backtest_platform.html's computeBarbell.
function srComputeBarbell(median, style) {
  if (median === null || median === undefined) return null;
  if (style === '2deg') {
    const idx = median / 2;
    let loIdx = Math.floor(idx), hiIdx = Math.ceil(idx);
    if (loIdx === hiIdx) hiIdx = loIdx + 1;
    const loStart = loIdx * 2, hiStart = hiIdx * 2;
    return { label: `${loStart}/${loStart+1} - ${hiStart}/${hiStart+1}`, ranges: [[loStart, loStart+1], [hiStart, hiStart+1]] };
  }
  let lo = Math.floor(median), hi = Math.ceil(median);
  if (lo === hi) hi = lo + 1;
  return { label: `${lo}/${hi}`, ranges: [[lo, lo], [hi, hi]] };
}

function srFindOutcomeForRange(outcomes, rangeAB, unit) {
  const targetUnit = unit === 'fahrenheit' ? 'F' : 'C';
  const mid = (rangeAB[0] + rangeAB[1]) / 2;
  for (const o of outcomes) {
    if (!Number.isFinite(o.prob)) continue;
    const r = seParseBracketRange(o.bracket);
    if (!r) continue;
    const val = r.unit === targetUnit ? mid : (targetUnit === 'C' ? mid * 9 / 5 + 32 : (mid - 32) * 5 / 9);
    if (val >= r.min - 0.5 && val <= r.max + 0.5) return o;
  }
  return null;
}

async function srScanCandidates(settings) {
  const out = [];
  const leadDays = settings.leadDays ?? 0;
  const targetDateObj = new Date(sastNow().getTime());
  targetDateObj.setUTCDate(targetDateObj.getUTCDate() + leadDays);
  const targetDate = targetDateObj.toISOString().slice(0, 10);

  const cityFilter = (settings.cities && settings.cities.length) ? new Set(settings.cities) : null;
  const entries = cityFilter
    ? Object.entries(SINGLE_RUNS_CITIES).filter(([code]) => cityFilter.has(code))
    : Object.entries(SINGLE_RUNS_CITIES);

  for (const [code, cfg] of entries) {
    const modelsForCity = (settings.cityModels && settings.cityModels[code] && settings.cityModels[code].length)
      ? settings.cityModels[code]
      : cfg.models; // fall back to the city's default set if nothing chosen
    const vals = [];
    for (const model of modelsForCity) {
      const v = await fetchOpenMeteoLiveDayMax(cfg.lat, cfg.lon, model, targetDate, cfg.unit);
      if (v !== null) vals.push(v);
    }
    if (!vals.length) continue;
    vals.sort((a, b) => a - b);
    const median = vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2;

    const poly = leadDays === 0 ? await fetchPolymarketEvent(cfg.city) : await fetchPolymarketEventForDate(cfg.city, leadDays);
    if (!poly || !poly.outcomes.length) continue;

    // Favorite mode: skip the barbell pairing entirely — one trade, the
    // single bracket that actually contains the median forecast.
    if (settings.tradingMode === 'favorite') {
      const o = srFindOutcomeForRange(poly.outcomes, [median, median], cfg.unit);
      if (!o) continue;
      out.push({ city: cfg.city, code, side: 'YES', bracket: o.bracket, priceCents: o.prob, volume: o.volume });
      continue;
    }

    // Barbell mode (default): pair the two brackets straddling the median.
    const barbell = srComputeBarbell(median, cfg.barbell);
    if (!barbell) continue;

    const legs = [];
    const seen = new Set();
    for (const range of barbell.ranges) {
      const o = srFindOutcomeForRange(poly.outcomes, range, cfg.unit);
      if (o && !seen.has(o.bracket)) { seen.add(o.bracket); legs.push({ bracket: o.bracket, priceCents: o.prob, volume: o.volume, outcome: o }); }
    }
    if (!legs.length) continue;

    // Below the threshold combined: barbell both legs proportionally for
    // equal payout. At/above it: one leg is already dominant — trade the
    // leader only. Threshold defaults to 80c but is now a real setting.
    const threshold = Number.isFinite(settings.barbellThresholdCents) ? settings.barbellThresholdCents : 80;
    const sumCents = legs.reduce((s, l) => s + l.priceCents, 0);
    if (legs.length >= 2 && sumCents >= threshold) {
      const leader = legs.reduce((a, b) => (b.priceCents > a.priceCents ? b : a));
      out.push({ city: cfg.city, code, side: 'YES', bracket: leader.bracket, priceCents: leader.priceCents, volume: leader.volume });
      continue;
    }
    const totalBudget = (settings.minTradeAmount || 5) * legs.length;
    for (const leg of legs) {
      const stake = sumCents > 0 ? Math.round((totalBudget * leg.priceCents / sumCents) * 100) / 100 : totalBudget / legs.length;
      out.push({ city: cfg.city, code, side: 'YES', bracket: leg.bracket, priceCents: leg.priceCents, volume: leg.volume, stakeOverride: stake });
    }
  }
  return out;
}

function srFindOpenDuplicate(acc, cand) {
  return acc.trades.find(t => t.status === 'open' && t.city === cand.city && t.bracketLabel === cand.bracket && t.side === cand.side);
}

async function srProcessAccountEntries(accountId, acc) {
  const settings = acc.settings;
  if (!settings.autoTradeEnabled) return;
  const [exH, exM] = (settings.executionTimeSAST || '09:00').split(':').map(Number);
  const now = sastNow();
  if ((now.getUTCHours() * 60 + now.getUTCMinutes()) < ((exH || 0) * 60 + (exM || 0))) return;

  let slotsLeft = settings.maxOpenOrders - acc.trades.filter(t => t.status === 'open').length;
  let cashLeft = srAccountBalance(acc).balance;
  if (slotsLeft <= 0 || cashLeft < 1) return;

  const candidates = await srScanCandidates(settings);
  const todayKey = sastDateKey();
  for (const cand of candidates) {
    if (slotsLeft <= 0 || cashLeft < 1) break;
    if (srFindOpenDuplicate(acc, cand)) continue;
    // Once-per-city-per-day, regardless of open/closed status — prevents
    // re-buying an already-decided bracket every 5 minutes for the rest of the day.
    const alreadyToday = acc.trades.some(t => t.city === cand.city && t.bracketLabel === cand.bracket && t.side === cand.side && sastDateKey(t.openedAt) === todayKey);
    if (alreadyToday) continue;
    const stake = Math.min(cand.stakeOverride || settings.minTradeAmount, cashLeft);
    if (stake < 1) continue;
    acc.trades.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      accountId, city: cand.city, code: cand.code, side: cand.side,
      bracketLabel: cand.bracket, stake: parseFloat(stake.toFixed(2)), entryPriceCents: cand.priceCents,
      status: 'open', cashoutPriceCents: null,
      openedAt: new Date().toISOString(), settledAt: null, profit: 0,
    });
    slotsLeft--; cashLeft -= stake;
  }
}

async function srProcessAccountExits(accountId, acc) {
  const open = acc.trades.filter(t => t.status === 'open');
  for (const trade of open) {
    const polyData = await fetchPolymarketEvent(trade.city);
    const match = polyData?.outcomes?.find(o => o.bracket === trade.bracketLabel);
    if (!match || match.prob === null) continue;
    if (match.prob >= 99.1 || match.prob <= 0.9) {
      const yesWon = match.prob >= 99.1;
      trade.status = (yesWon === (trade.side === 'YES')) ? 'WIN' : 'LOSS';
      trade.settledAt = new Date().toISOString();
      trade.profit = computeProfit(trade);
      trade.autoResolved = true;
    }
  }
}

async function srRunTick() {
  try {
    const bot = await loadSrBot();
    const ids = Object.keys(bot.accounts);
    if (!ids.length) return;
    for (const id of ids) {
      const acc = bot.accounts[id];
      await srProcessAccountExits(id, acc);
      await srProcessAccountEntries(id, acc);
      trimAccountTrades(acc);
    }
    await saveSrBot(bot);
  } catch (e) { console.error('[SRBot] tick failed:', e.message); }
}

// ── SRBOT ROUTES — /api/srbot/*, entirely separate from /api/bot/* ────────
app.get('/api/srbot/catalog', (req, res) => {
  const cities = Object.entries(SINGLE_RUNS_CITIES).map(([code, cfg]) => ({ code, city: cfg.city, defaultModels: cfg.models }));
  res.json({ cities, models: MODEL_DEFS });
});

app.get('/api/srbot/accounts', async (req, res) => {
  try {
    const bot = await loadSrBot();
    const accounts = Object.values(bot.accounts).map(acc => ({ id: acc.id, name: acc.name, createdAt: acc.createdAt, settings: acc.settings, ...srAccountBalance(acc) }));
    res.json({ accounts });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/srbot/accounts', async (req, res) => {
  try {
    const { name, startingBalance } = req.body;
    const bal = parseFloat(startingBalance);
    if (!name || !Number.isFinite(bal)) return res.status(400).json({ error: 'name and startingBalance required' });
    const bot = await loadSrBot();
    const id = `sr_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    bot.accounts[id] = { id, name, startingBalance: bal, createdAt: new Date().toISOString(), settings: srDefaultSettings(), trades: [] };
    await saveSrBot(bot);
    res.json({ ok: true, id, account: bot.accounts[id] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/srbot/accounts/:id', async (req, res) => {
  try {
    const bot = await loadSrBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    const trades = await Promise.all(acc.trades.map(async t => {
      if (t.status !== 'open') return t;
      const polyData = await fetchPolymarketEvent(t.city);
      const match = polyData?.outcomes?.find(o => o.bracket === t.bracketLabel);
      if (!match || match.prob === null) return { ...t, currentPriceCents: null, unrealizedProfit: null };
      const currentSideCents = t.side === 'YES' ? match.prob : (100 - match.prob);
      const shares = t.stake / (t.entryPriceCents / 100);
      const unrealizedProfit = parseFloat((shares * (currentSideCents / 100) - t.stake).toFixed(4));
      return { ...t, currentPriceCents: currentSideCents, unrealizedProfit };
    }));
    res.json({ id: acc.id, name: acc.name, settings: acc.settings, trades, ...srAccountBalance(acc) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/srbot/accounts/:id', async (req, res) => {
  try {
    const bot = await loadSrBot();
    if (!bot.accounts[req.params.id]) return res.status(404).json({ error: 'account not found' });
    delete bot.accounts[req.params.id];
    await saveSrBot(bot);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/srbot/accounts/:id/settings', async (req, res) => {
  try {
    const bot = await loadSrBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    acc.settings = { ...acc.settings, ...req.body };
    await saveSrBot(bot);
    res.json({ ok: true, settings: acc.settings });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/srbot/accounts/:id/trades/:tradeId/close', async (req, res) => {
  try {
    const bot = await loadSrBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    const trade = acc.trades.find(t => t.id === req.params.tradeId && t.status === 'open');
    if (!trade) return res.status(404).json({ error: 'open trade not found' });
    const polyData = await fetchPolymarketEvent(trade.city);
    const match = polyData?.outcomes?.find(o => o.bracket === trade.bracketLabel);
    const currentSideCents = match ? (trade.side === 'YES' ? match.prob : (100 - match.prob)) : trade.entryPriceCents;
    trade.status = 'CASHOUT'; trade.cashoutPriceCents = currentSideCents;
    trade.settledAt = new Date().toISOString(); trade.profit = computeProfit(trade); trade.exitReason = 'manual';
    await saveSrBot(bot);
    res.json({ ok: true, trade, ...srAccountBalance(acc) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/srbot/accounts/:id/trades/:tradeId', async (req, res) => {
  try {
    const bot = await loadSrBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    acc.trades = acc.trades.filter(t => t.id !== req.params.tradeId);
    await saveSrBot(bot);
    res.json({ ok: true, ...srAccountBalance(acc) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/srbot/accounts/:id/trades.csv', async (req, res) => {
  try {
    const bot = await loadSrBot();
    const acc = bot.accounts[req.params.id];
    if (!acc) return res.status(404).json({ error: 'account not found' });
    const cols = ['id','city','side','bracketLabel','stake','entryPriceCents','cashoutPriceCents','status','exitReason','profit','openedAt','settledAt'];
    const esc = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g,'""')}"` : s; };
    const lines = [cols.join(',')];
    for (const t of acc.trades) lines.push(cols.map(c => esc(t[c])).join(','));
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="srbot-${acc.name.replace(/[^a-z0-9]+/gi,'-').toLowerCase()}-trades.csv"`);
    res.send(lines.join('\n'));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/srbot/scan-preview', async (req, res) => {
  try {
    const settings = { ...srDefaultSettings(), ...req.body };
    const candidates = await srScanCandidates(settings);
    res.json({ ok: true, count: candidates.length, candidates });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

setTimeout(() => srRunTick().catch(e => console.error('[SRBot] Initial tick failed:', e.message)), 25 * 1000);
setInterval(() => srRunTick().catch(e => console.error('[SRBot] Scheduled tick failed:', e.message)), 5 * 60 * 1000);

// ══════════════════════════════════════════════════════════════════════════
// LIVE COPIER CONTROL — settings + status for the real-account copier that
// runs on Willow's own laptop. THIS SERVER NEVER PLACES ORDERS AND NEVER SEES
// THE WALLET KEY (Polymarket rejects orders from Render's server regions).
// It only stores the settings the copier pulls, and shows what the copier reports.
// Every endpoint requires the LIVE_ACCESS_KEY env var (fails closed if unset).
// ══════════════════════════════════════════════════════════════════════════
const _liveCrypto = require('crypto');
const LIVE_FILE = path.join(DATA_DIR, 'live.json');
const GITHUB_DATA_PATH_LIVE = process.env.GITHUB_DATA_PATH_LIVE || 'data/live.json';
let LIVE_CACHE = null;
let LIVE_SHA = null;

async function liveGhGet() {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_LIVE}`;
  const res = await fetch(url, { headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'User-Agent': 'PolyScan24-7' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub GET failed: HTTP ${res.status}`);
  const json = await res.json();
  LIVE_SHA = json.sha;
  return JSON.parse(Buffer.from(json.content, 'base64').toString('utf8'));
}
async function liveGhPut(data) {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/contents/${GITHUB_DATA_PATH_LIVE}`;
  const body = { message: `Update live settings — ${new Date().toISOString()}`, content: Buffer.from(JSON.stringify(data, null, 2)).toString('base64'), ...(LIVE_SHA ? { sha: LIVE_SHA } : {}) };
  const res = await fetch(url, { method: 'PUT', headers: { 'Authorization': `token ${GITHUB_TOKEN}`, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'PolyScan24-7' }, body: JSON.stringify(body) });
  if (!res.ok) { const t = await res.text().catch(() => ''); throw new Error(`GitHub PUT failed: HTTP ${res.status} ${t}`); }
  const json = await res.json();
  LIVE_SHA = json.content?.sha || LIVE_SHA;
}

function liveDefaultSettings() {
  return {
    enabled: false,            // OFF until you switch it on in the page
    sourceAccountId: '',       // which paper account's new trades get copied
    cities: [],                // empty = all cities
    sides: ['YES', 'NO'],
    stakePerOrderUSD: 2,
    dailySpendLimitUSD: 10,
    minEntryPriceCents: 85,
    maxEntryPriceCents: 95,
    maxPriceMoveCents: 3,
    maxTradeAgeMinutes: 15,
  };
}
async function loadLive() {
  if (LIVE_CACHE) return LIVE_CACHE;
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try { const d = await liveGhGet(); if (d && d.settings) { LIVE_CACHE = d; return LIVE_CACHE; } }
    catch (e) { console.error('[Live GitHub storage] load failed, falling back to local disk:', e.message); }
  }
  try { const d = JSON.parse(fs.readFileSync(LIVE_FILE, 'utf8')); if (d && d.settings) { LIVE_CACHE = d; return LIVE_CACHE; } } catch (e) {}
  LIVE_CACHE = { settings: liveDefaultSettings() };
  return LIVE_CACHE;
}
async function saveLive(d) {
  LIVE_CACHE = d;
  try { fs.writeFileSync(LIVE_FILE, JSON.stringify(d, null, 2)); } catch (e) { console.error('[Live local storage] write failed:', e.message); }
  if (GITHUB_TOKEN && GITHUB_PERSISTENCE_ENABLED) {
    try { await liveGhPut(d); } catch (e) { console.error('[Live GitHub storage] save failed (data still safe locally):', e.message); }
  }
}

// Validates a (partial) settings update; throws with a readable message on bad input.
function liveSanitize(cur, inp) {
  const s = { ...liveDefaultSettings(), ...cur };
  if ('enabled' in inp) s.enabled = !!inp.enabled;
  if ('sourceAccountId' in inp) s.sourceAccountId = String(inp.sourceAccountId || '').slice(0, 100);
  if ('cities' in inp) {
    if (!Array.isArray(inp.cities)) throw new Error('cities must be a list');
    s.cities = inp.cities.map(c => String(c).slice(0, 60)).slice(0, 100);
  }
  if ('sides' in inp) {
    const ok = (Array.isArray(inp.sides) ? inp.sides : []).map(x => String(x).toUpperCase()).filter(x => x === 'YES' || x === 'NO');
    s.sides = ok.length ? [...new Set(ok)] : ['YES', 'NO'];
  }
  const num = (key, min, max, label) => {
    if (!(key in inp)) return;
    const v = Number(inp[key]);
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${label} must be a number between ${min} and ${max}`);
    s[key] = v;
  };
  num('stakePerOrderUSD', 0.5, 1000, 'Stake per order');
  num('dailySpendLimitUSD', 0.5, 10000, 'Daily limit');
  num('minEntryPriceCents', 1, 99, 'Min entry price');
  num('maxEntryPriceCents', 1, 99, 'Max entry price');
  num('maxPriceMoveCents', 0, 50, 'Max price move');
  num('maxTradeAgeMinutes', 1, 240, 'Max trade age');
  // Daily Target box on the real-account page (display only — the copier ignores these).
  num('portfolioUSD', 0, 100000000, 'Portfolio');
  num('dailyTargetPct', 0, 100, 'Daily target %');
  num('dailyExposureCapUSD', 0, 100000000, 'Exposure cap');
  if (s.maxEntryPriceCents < s.minEntryPriceCents) throw new Error('Max entry price must be at least the min entry price');
  if (s.dailySpendLimitUSD < s.stakePerOrderUSD) throw new Error('Daily limit must be at least one stake');
  return s;
}

function requireLiveKey(req, res, next) {
  const key = process.env.LIVE_ACCESS_KEY;
  if (!key) return res.status(503).json({ error: 'LIVE_ACCESS_KEY is not set on the server' });
  const a = Buffer.from(String(req.get('x-live-key') || ''));
  const b = Buffer.from(key);
  if (a.length !== b.length || !_liveCrypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'wrong access key' });
  next();
}

// Kept in memory only (a restart clears it). The copier's own log file is the permanent record.
const LIVE_STATE = { lastSeenAt: null, mode: null, version: null, spentToday: 0, effective: null, ceilings: null, events: [] };

app.get('/api/live/settings', requireLiveKey, async (req, res) => {
  try { res.json({ settings: (await loadLive()).settings }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/live/settings', requireLiveKey, async (req, res) => {
  try {
    const live = await loadLive();
    live.settings = liveSanitize(live.settings, req.body || {});
    await saveLive(live);
    res.json({ ok: true, settings: live.settings });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// The copier posts this every cycle — it doubles as the "copier is online" heartbeat.
app.post('/api/live/report', requireLiveKey, async (req, res) => {
  const b = req.body || {};
  LIVE_STATE.lastSeenAt = new Date().toISOString();
  LIVE_STATE.mode = b.mode === 'live' ? 'live' : 'dry-run';
  LIVE_STATE.version = String(b.version || '').slice(0, 20);
  LIVE_STATE.spentToday = Number(b.spentToday) || 0;
  LIVE_STATE.effective = b.effective && typeof b.effective === 'object' ? b.effective : null;
  LIVE_STATE.ceilings = b.ceilings && typeof b.ceilings === 'object' ? b.ceilings : null;
  for (const e of (Array.isArray(b.events) ? b.events : []).slice(0, 50)) {
    LIVE_STATE.events.unshift({
      at: String(e.at || new Date().toISOString()).slice(0, 40), status: String(e.status || '').slice(0, 20),
      city: String(e.city || '').slice(0, 60), side: String(e.side || '').slice(0, 5),
      bracket: String(e.bracket || '').slice(0, 60), reason: String(e.reason || '').slice(0, 400),
    });
  }
  LIVE_STATE.events = LIVE_STATE.events.slice(0, 200);
  // Record each reported order (dry-run "would buy" or a real fill) in the ledger. Re-sent events are ignored.
  try {
    const live = await loadLive(); const trades = liveTrades(live); let added = 0;
    for (const e of (Array.isArray(b.events) ? b.events : []).slice(0, 50)) {
      const o = e && e.order;
      if (!o || (e.status !== 'dry-run' && e.status !== 'bought')) continue;
      const mode = e.status === 'bought' ? 'live' : 'dry-run';
      const key = `${mode}:${String(o.paperTradeId || '').slice(0, 80)}`;
      const stake = Number(o.stake), entry = Number(o.entryCents);
      if (!o.paperTradeId || !(stake > 0) || !(entry > 0 && entry < 100) || !e.city || !e.bracket) continue;
      if (trades.some(t => t.orderKey === key)) continue;
      const ref = new Date(o.paperOpenedAt);
      trades.unshift({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, orderKey: key, mode,
        city: String(e.city).slice(0, 60), side: e.side === 'NO' ? 'NO' : 'YES', bracketLabel: String(e.bracket).slice(0, 60),
        stake: liveRound2(stake), entryPriceCents: Math.round(entry * 10) / 10, paperEntryCents: Number(o.paperEntryCents) || null,
        strategy: String(o.strategy || '').slice(0, 10), status: 'open', cashoutPriceCents: null,
        openedAt: new Date().toISOString(), marketRefAt: isNaN(ref) ? new Date().toISOString() : ref.toISOString(),
        settledAt: null, profit: 0 });
      added++;
    }
    if (added) { liveTrimTrades(live); await saveLive(live); }
  } catch (err) { console.error('[Live] could not record orders:', err.message); }
  res.json({ ok: true });
});

app.get('/api/live/status', requireLiveKey, (req, res) => {
  const online = !!LIVE_STATE.lastSeenAt && (Date.now() - Date.parse(LIVE_STATE.lastSeenAt)) < 180000; // seen in the last 3 min
  res.json({ online, ...LIVE_STATE, events: LIVE_STATE.events.slice(0, 60) });
});

// ══════════════════════════════════════════════════════════════════════════
// LIVE LEDGER — records every order the laptop copier reports (dry-run "would buy"
// and real fills) so the Real account page can show a full replica of the paper
// page: stat cards, equity chart, open/closed trades with live prices and P&L.
// View-only: this server never places or cancels anything.
// ══════════════════════════════════════════════════════════════════════════
const liveRound2 = n => Math.round(n * 100) / 100;
function liveTrades(live) { if (!Array.isArray(live.trades)) live.trades = []; return live.trades; }
function liveTrimTrades(live) {
  const all = liveTrades(live);
  const open = all.filter(t => t.status === 'open');
  const closed = all.filter(t => t.status !== 'open').sort((a, b) => Date.parse(b.settledAt || 0) - Date.parse(a.settledAt || 0)).slice(0, 500);
  live.trades = [...open, ...closed].sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt));
}

// A trade belongs to the Polymarket market of the UTC day it was opened. Polymarket's event slug is
// built from the date, so looking a trade up by "today" breaks the moment the UTC day rolls over.
function tradeEventDaysAhead(refISO, now = new Date()) {
  const o = new Date(refISO);
  if (isNaN(o)) return 0;
  const oDay = Date.UTC(o.getUTCFullYear(), o.getUTCMonth(), o.getUTCDate());
  const nDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.round((oDay - nDay) / 86400000); // 0 = today's market, -1 = yesterday's, ...
}
async function fetchEventForTrade(trade, refISO) {
  const d = tradeEventDaysAhead(refISO || trade.openedAt);
  const market = trade.market === 'low' ? 'low' : 'high';
  return d === 0 ? fetchPolymarketEvent(trade.city, market) : fetchPolymarketEventForDate(trade.city, d, market);
}

async function liveSettleTick() {
  const live = await loadLive();
  const open = liveTrades(live).filter(t => t.status === 'open');
  if (!open.length) return;
  let changed = false;
  for (const t of open) {
    let ev; try { ev = await fetchEventForTrade(t, t.marketRefAt); } catch (e) { continue; }
    const m = ev && ev.outcomes && ev.outcomes.find(o => o.bracket === t.bracketLabel);
    if (!m || m.prob === null) continue;
    if (m.prob >= 99.1 || m.prob <= 0.9) { // same rule the paper bot uses: the bracket has effectively resolved
      const yesWon = m.prob >= 99.1;
      t.status = (yesWon === (t.side === 'YES')) ? 'WIN' : 'LOSS';
      t.settledAt = new Date().toISOString();
      t.profit = computeProfit(t);
      changed = true;
    }
  }
  if (changed) { liveTrimTrades(live); await saveLive(live); }
}

app.get('/api/live/trades', requireLiveKey, async (req, res) => {
  try {
    const mode = req.query.mode === 'live' ? 'live' : 'dry-run';
    const live = await loadLive();
    const mine = liveTrades(live).filter(t => t.mode === mode);
    const trades = await Promise.all(mine.map(async t => {
      if (t.status !== 'open') return t;
      try {
        const ev = await fetchEventForTrade(t, t.marketRefAt);
        const m = ev && ev.outcomes && ev.outcomes.find(o => o.bracket === t.bracketLabel);
        if (!m || m.prob === null) return { ...t, currentPriceCents: null, unrealizedProfit: null };
        const cur = t.side === 'YES' ? m.prob : 100 - m.prob;
        const shares = t.stake / (t.entryPriceCents / 100);
        return { ...t, currentPriceCents: cur, unrealizedProfit: parseFloat((shares * (cur / 100) - t.stake).toFixed(4)) };
      } catch (e) { return { ...t, currentPriceCents: null, unrealizedProfit: null }; }
    }));
    const open = trades.filter(t => t.status === 'open'), settled = trades.filter(t => t.status !== 'open');
    res.json({ trades, summary: {
      mode, settledProfit: liveRound2(settled.reduce((s, t) => s + (t.profit || 0), 0)),
      openExposure: liveRound2(open.reduce((s, t) => s + t.stake, 0)), openCount: open.length, settledCount: settled.length,
      wins: settled.filter(t => t.status === 'WIN').length, losses: settled.filter(t => t.status === 'LOSS').length,
      totalStaked: liveRound2(trades.reduce((s, t) => s + t.stake, 0)) } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/live/trades', requireLiveKey, async (req, res) => {
  try {
    const mode = req.query.mode === 'live' ? 'live' : 'dry-run';
    const live = await loadLive();
    const before = liveTrades(live).length;
    live.trades = liveTrades(live).filter(t => t.mode !== mode);
    await saveLive(live);
    res.json({ ok: true, removed: before - live.trades.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

setTimeout(() => liveSettleTick().catch(e => console.error('[Live] settle failed:', e.message)), 40 * 1000);
setInterval(() => liveSettleTick().catch(e => console.error('[Live] settle failed:', e.message)), 5 * 60 * 1000);

app.get('/health', (req, res) => {
  res.json({ status:'ok', uptime: process.uptime(), cached: Object.keys(CACHE).length, polyCached: Object.keys(POLY_CACHE).length });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`PolyScan 24/7 by Willow running on port ${PORT}`));
