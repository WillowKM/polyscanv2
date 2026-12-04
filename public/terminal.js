// ══════════════════════════════════════════════════════════════════════════
// Nyamcoder terminal — chart-first page for the paper bot and the real account.
// Talks to the same server routes as the old page (/api/bot/*, /api/live/*,
// /poly/batch, /weather/batch). No logic lives here that the server relies on.
// ══════════════════════════════════════════════════════════════════════════
const $ = id => document.getElementById(id);
const SAST = 'Africa/Johannesburg';
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = v => `${v < 0 ? '-' : ''}$${Math.abs(v || 0).toFixed(2)}`;
const moneyR = v => `${v < 0 ? '-' : ''}$${Math.round(Math.abs(v || 0)).toLocaleString('en-US')}`;
const signed = v => `${v >= 0 ? '+' : ''}${money(v)}`;
const isPhone = () => window.matchMedia('(max-width:820px)').matches;

const ICONS = {
  trade: '<polyline points="3 17 9 11 13 15 21 7"/><polyline points="15 7 21 7 21 13"/>',
  history: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/>',
  stats: '<line x1="6" y1="20" x2="6" y2="12"/><line x1="12" y1="20" x2="12" y2="5"/><line x1="18" y1="20" x2="18" y2="9"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  queue: '<line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><polyline points="4 5 5 6 4 7"/><polyline points="4 11 5 12 4 13"/><polyline points="4 17 5 18 4 19"/>',
  settings: '<line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="7" cy="18" r="2"/>',
  scanner: '<circle cx="12" cy="12" r="9"/><path d="M12 12 L18 6"/><path d="M12 3a9 9 0 0 1 9 9"/>',
  spread: '<rect x="3" y="13" width="3" height="7"/><rect x="8" y="8" width="3" height="12"/><rect x="13" y="5" width="3" height="15"/><rect x="18" y="10" width="3" height="10"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><circle cx="17" cy="9" r="2.5"/><path d="M16.5 14.2c2.6.2 4.4 1.9 5 4.8"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9"/><path d="M16 7l3 3"/>',
  real: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1.2"/>',
  copier: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  market: '<path d="M12 3v12"/><path d="M8 11l4 4 4-4"/><path d="M5 21h14"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18a14 14 0 0 1 0-18"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9c-4.5-1-8-4-8-9V6z"/>',
  exit: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/>',
  limits: '<rect x="4" y="4" width="16" height="16" rx="2"/><line x1="4" y1="10" x2="20" y2="10"/><line x1="10" y1="10" x2="10" y2="20"/>',
  stop: '<circle cx="12" cy="12" r="9"/><line x1="8" y1="12" x2="16" y2="12"/>',
  swap: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
};
const ico = n => `<svg class="ico" viewBox="0 0 24 24">${ICONS[n] || ''}</svg>`;

// ── state ────────────────────────────────────────────────────────────────
let ME = null;                        // signed-in user { name, username, role }
const isManager = () => !!ME && ME.role === 'manager';
let MODE = localStorage.getItem('nyMode') === 'real' ? 'real' : 'paper';
const CITY_META = {};                 // city -> { tz, group, wuUrl, nwsUrl, station }
let ACCOUNTS = [], ACC = null, ACC_ID = localStorage.getItem('nyAccount') || null;
let SCAN_RESULTS = null;              // last "Scan now" result for the queue tab
let SCANNER = null, SCANNER_AT = 0;   // opportunity scanner cache
let SPREAD = null, SPREAD_AT = 0, SPREAD_VIEW = { group: '', onlyDouble: false, open: null }; // spread tracker
let LIVE = { settings: null, trades: [], summary: null, status: null, accounts: [] };
let ACTIVE = null;                    // open PC panel
let DRAWER = null;                    // open phone section
const CH = { filter: { city: '', market: '', position: '' }, range: 'all', candles: [], hover: null, step: 22, cw: 13 };

// ── helpers ──────────────────────────────────────────────────────────────
function fmtInTz(iso, tz) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return '—';
  return d.toLocaleString('en-GB', { timeZone: tz, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
}
const sastDay = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: SAST });
const timeOnly = (iso, tz) => (fmtInTz(iso, tz).split(', ')[1] || '');
function cityLinks(city, iso) {
  const m = CITY_META[city] || {};
  let wu = m.wuUrl;
  if (wu && iso && m.tz) {
    const [y, mo, d] = new Date(iso).toLocaleDateString('en-CA', { timeZone: m.tz }).split('-').map(Number);
    wu += `/date/${y}-${mo}-${d}`;
  }
  return `${esc(city)}${wu ? `<a class="wx" href="${wu}" target="_blank" rel="noopener" title="Wunderground history — what Polymarket resolves on">WU</a>` : ''}${m.nwsUrl ? `<a class="wx" href="${m.nwsUrl}" target="_blank" rel="noopener" title="weather.gov">NWS</a>` : ''}`;
}
function timeLine(label, iso, city) {
  if (!iso) return '';
  const tz = (CITY_META[city] || {}).tz;
  return `${label} ${fmtInTz(iso, SAST)} SAST${tz ? ` · ${timeOnly(iso, tz)} ${esc(city)}` : ''}`;
}
const sidePill = t => `<span class="pill ${t.side === 'YES' ? 'green' : 'red'}">${esc(t.side)}</span>`;
function statusPill(t) {
  if (t.status === 'open') return '<span class="pill grey">OPEN</span>';
  if (t.status === 'WIN') return '<span class="pill green">WIN</span>';
  if (t.status === 'LOSS') return '<span class="pill red">LOSS</span>';
  return `<span class="pill amber">CASHOUT${t.exitReason ? ' · ' + esc(t.exitReason) : ''}</span>`;
}
function typePill(t) {
  if (t.strategy) return `<span class="pill grey">S${esc(String(t.strategy).replace(/[^0-9a-z]/gi, ''))}</span>`;
  const pos = { lower: '↓ lower', higher: '↑ higher', between: 'between', favourite: 'favourite' }[t.position] || '';
  return `<span class="pill grey">${t.market === 'low' ? 'Low' : 'High'}${pos ? ' · ' + pos : ''}</span>`;
}
function pnlOf(t) {
  if (t.status === 'open') {
    if (t.unrealizedProfit == null) return '<span class="muted">—</span>';
    return `<span class="${t.unrealizedProfit >= 0 ? 'hi' : 'lo'}">${signed(t.unrealizedProfit)}</span>`;
  }
  return `<span class="${t.profit >= 0 ? 'hi' : 'lo'}">${signed(t.profit)}</span>`;
}
function stats(trades) {
  const wins = trades.filter(t => t.profit > 0), losses = trades.filter(t => t.profit <= 0);
  const avgW = wins.length ? wins.reduce((s, t) => s + t.profit, 0) / wins.length : 0;
  const avgL = losses.length ? -losses.reduce((s, t) => s + t.profit, 0) / losses.length : 0;
  const winRate = trades.length ? 100 * wins.length / trades.length : 0;
  const breakEven = (avgW + avgL) > 0 ? 100 * avgL / (avgW + avgL) : null;
  return { n: trades.length, wins: wins.length, losses: losses.length, avgW, avgL, winRate, breakEven, winsPerLoss: avgW > 0 && avgL > 0 ? avgL / avgW : null };
}
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  let body = {}; try { body = await r.json(); } catch (e) {}
  if (r.status === 401 && body.error === 'not signed in') { location.replace('/login.html'); throw new Error('Signed out'); }
  if (r.status === 403 && body.error === 'must-change-password') { location.replace('/login.html?change=1'); throw new Error('Change your password'); }
  if (!r.ok || body.error) throw new Error(body.error || ('HTTP ' + r.status));
  return body;
}
const liveKey = () => localStorage.getItem('liveKey') || '';
const liveApi = (path, opts = {}) => api(path, { ...opts, headers: { 'x-live-key': liveKey() } });

// ── data for the current mode ────────────────────────────────────────────
function modeTrades() { return MODE === 'paper' ? (ACC ? ACC.trades : []) : (LIVE.trades || []); }
function modeStart() { return MODE === 'paper' ? (ACC ? ACC.startingBalance || 0 : 0) : 0; }
function closedTrades() { return modeTrades().filter(t => t.status !== 'open' && t.settledAt).sort((a, b) => new Date(b.settledAt) - new Date(a.settledAt)); }
function openTrades() { return modeTrades().filter(t => t.status === 'open'); }
function todayProfit() { const k = sastDay(new Date().toISOString()); return closedTrades().filter(t => sastDay(t.settledAt) === k).reduce((s, t) => s + (t.profit || 0), 0); }

// ══ LOADING ══════════════════════════════════════════════════════════════
async function loadCities() {
  const { cities } = await api('/api/bot/cities');
  cities.forEach(c => { CITY_META[c.city] = c; });
}
async function loadAccounts() {
  const { accounts } = await api('/api/bot/accounts');
  ACCOUNTS = accounts;
  if (!ACCOUNTS.find(a => a.id === ACC_ID)) ACC_ID = ACCOUNTS[0] ? ACCOUNTS[0].id : null;
}
async function loadAccount() {
  if (!ACC_ID) { ACC = null; return; }
  ACC = await api(`/api/bot/accounts/${ACC_ID}`);
  localStorage.setItem('nyAccount', ACC_ID);
}
async function loadLive() {
  if (!liveKey()) { LIVE = { settings: null, trades: [], summary: null, status: null, accounts: LIVE.accounts, locked: 'Enter your access key in the Copier tab to see the real account.' }; return; }
  const view = localStorage.getItem('liveView') || 'dry-run';
  try {
    const [st, tr, set] = await Promise.all([liveApi('/api/live/status'), liveApi('/api/live/trades?mode=' + view), liveApi('/api/live/settings')]);
    LIVE = { ...LIVE, status: st, trades: tr.trades, summary: tr.summary, settings: set.settings, view, locked: null };
  } catch (e) { LIVE = { ...LIVE, trades: [], locked: 'Could not load the real account: ' + e.message }; }
}

async function refresh(full = false) {
  try {
    if (MODE === 'paper') { if (full) await loadAccounts(); await loadAccount(); }
    else { await loadLive(); if (full || !LIVE.accounts.length) LIVE.accounts = (await api('/api/bot/accounts')).accounts; }
  } catch (e) { console.warn(e); }
  renderTop(); renderSummary(); drawChart(); renderTabs();
  // keep open data panels fresh; forms are left alone so typing isn't lost
  const live = ['trade', 'history', 'stats', 'queue'];
  if (ACTIVE && (full || live.includes(ACTIVE))) renderSection(ACTIVE, $('panelBody'));
  if (DRAWER && (full || live.includes(DRAWER))) renderSection(DRAWER, $('drawerBody'));
}

// ══ TOP BAR + SUMMARY ════════════════════════════════════════════════════
function renderTop() {
  document.querySelector('.top .seg').style.display = isManager() ? '' : 'none';
  $('segPaper').classList.toggle('on', MODE === 'paper');
  $('segReal').classList.toggle('on', MODE === 'real');
  const sel = $('acctSel');
  if (MODE === 'paper') {
    sel.disabled = false; $('newAccBtn').style.display = '';
    const opt = a => `<option value="${esc(a.id)}" ${a.id === ACC_ID ? 'selected' : ''}>${esc(a.name)} — ${money(a.id === ACC_ID && ACC ? ACC.equity : a.equity)}</option>`;
    const owners = [...new Set(ACCOUNTS.map(a => a.ownerId))];
    if (isManager() && owners.length > 1) {
      // your own accounts first, then everyone else's, one group per person
      owners.sort((x, y) => (x === ME.id ? -1 : y === ME.id ? 1 : 0));
      sel.innerHTML = owners.map(o => { const list = ACCOUNTS.filter(a => a.ownerId === o); return `<optgroup label="${esc((list[0].ownerName || 'Unassigned') + (o === ME.id ? ' (you)' : ''))}">${list.map(opt).join('')}</optgroup>`; }).join('');
    } else sel.innerHTML = ACCOUNTS.length ? ACCOUNTS.map(opt).join('') : '<option>No paper accounts yet</option>';
    const on = ACC && ACC.settings && ACC.settings.autoTradeEnabled;
    $('botStatus').innerHTML = `<span class="dot ${on ? 'on' : ''}"></span><span class="txt">${on ? 'Auto-trade on · scans every 5 min' : 'Auto-trade off'}</span>`;
  } else {
    sel.disabled = true; $('newAccBtn').style.display = 'none';
    const v = localStorage.getItem('liveView') || 'dry-run';
    sel.innerHTML = `<option>Real account · ${v === 'live' ? 'Live (real money)' : 'Dry run'}</option>`;
    const st = LIVE.status;
    $('botStatus').innerHTML = st ? `<span class="dot ${st.online ? 'on' : 'warn'}"></span><span class="txt">Copier ${st.online ? 'online' : 'offline'}${st.mode ? ' · ' + (st.mode === 'live' ? 'LIVE' : 'dry run') : ''}</span>`
      : `<span class="dot"></span><span class="txt">Real account locked</span>`;
  }
}
function renderSummary() {
  const closed = closedTrades(), open = openTrades(), st = stats(closed), today = todayProfit();
  const kv = (k, v, c = '') => `<div class="kv"><div class="k">${k}</div><div class="v ${c}">${v}</div></div>`;
  const wr = st.n ? `${st.winRate.toFixed(1)}%` : '—', wrC = st.breakEven != null ? (st.winRate >= st.breakEven ? 'hi' : 'lo') : '';
  const exposure = open.reduce((s, t) => s + (t.stake || 0), 0);
  if (MODE === 'paper') {
    if (!ACC) { $('summary').innerHTML = kv('Account', 'Create one with +'); return; }
    $('summary').innerHTML = kv('Equity', money(ACC.equity)) + kv('Today', signed(today), today >= 0 ? 'hi' : 'lo') + kv('Win rate', wr, wrC)
      + kv('Open', `${open.length} · ${moneyR(exposure)}`) + kv('Settled P&L', signed(ACC.settledProfit), ACC.settledProfit >= 0 ? 'hi' : 'lo')
      + kv('Free cash', money(ACC.balance)) + kv('Break-even', st.breakEven != null ? st.breakEven.toFixed(1) + '%' : '—');
  } else {
    const s = LIVE.summary;
    $('summary').innerHTML = s ? kv('Settled P&L', signed(s.settledProfit), s.settledProfit >= 0 ? 'hi' : 'lo') + kv('Today', signed(today), today >= 0 ? 'hi' : 'lo') + kv('Win rate', wr, wrC)
      + kv('Open', `${s.openCount} · ${moneyR(s.openExposure)}`) + kv('Total staked', moneyR(s.totalStaked)) + kv('Break-even', st.breakEven != null ? st.breakEven.toFixed(1) + '%' : '—')
      : kv('Real account', `<span class="muted" style="font-weight:400;font-size:12px;">${esc(LIVE.locked || 'Loading…')}</span>`);
  }
}

// ══ CHART ════════════════════════════════════════════════════════════════
// One candle per closed trade (balance before → after). Crosshair + info bar,
// zoom (Today / 7D / 30D / All), filters, biggest drop, daily target, open trades.
function drawChart() {
  const all = [...closedTrades()].reverse(); // oldest first
  const open = openTrades();
  const f = CH.filter;
  const cities = [...new Set(all.map(t => t.city))].sort();
  const sel = (key, opts) => `<select onchange="CH.filter.${key}=this.value;drawChart()">${opts.map(([v, l]) => `<option value="${esc(v)}" ${f[key] === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  $('chartTools').innerHTML = `<div class="zoom">${[['today', 'Today'], ['7d', '7D'], ['30d', '30D'], ['all', 'All']].map(([k, l]) => `<button class="${CH.range === k ? 'on' : ''}" onclick="CH.range='${k}';drawChart()">${l}</button>`).join('')}</div>
    ${sel('city', [['', 'All cities'], ...cities.map(c => [c, c])])}${sel('market', [['', 'High + Low'], ['high', 'High temp'], ['low', 'Low temp']])}${sel('position', [['', 'Any position'], ['lower', 'Lower brackets'], ['higher', 'Higher brackets']])}`;

  const isFiltered = !!(f.city || f.market || f.position);
  const match = t => (!f.city || t.city === f.city) && (!f.market || (t.market || 'high') === f.market) && (!f.position || t.position === f.position);
  const now = Date.now();
  const rangeStart = CH.range === 'today' ? new Date(sastDay(new Date().toISOString()) + 'T00:00:00+02:00').getTime()
    : CH.range === '7d' ? now - 7 * 864e5 : CH.range === '30d' ? now - 30 * 864e5 : -Infinity;
  const matched = all.filter(match);
  const before = matched.filter(t => new Date(t.settledAt).getTime() < rangeStart);
  const shown = matched.filter(t => new Date(t.settledAt).getTime() >= rangeStart);
  const base = (isFiltered ? 0 : modeStart()) + before.reduce((s, t) => s + (t.profit || 0), 0);

  let bal = base;
  const candles = shown.map((t, i) => { const o = bal; bal += t.profit || 0; return { t, i, open: o, close: bal }; });
  const liveC = isFiltered ? [] : open.filter(t => t.unrealizedProfit != null).map((t, k) => ({ t, i: candles.length + k, open: bal, close: bal + t.unrealizedProfit, live: true }));
  const allC = [...candles, ...liveC];
  CH.candles = allC;

  const scroll = $('chartScroll'), axis = $('chartAxis');
  const labelTxt = isFiltered ? 'P&L of the filtered trades' : (MODE === 'paper' ? 'Balance' : 'Profit');
  if (!allC.length) {
    scroll.innerHTML = ''; axis.innerHTML = '';
    $('infoBar').innerHTML = `<span class="muted">${all.length ? 'No closed trades in this view — try another zoom or filter.' : (MODE === 'paper' ? 'The chart starts once a trade has settled.' : (LIVE.locked || 'No real-account trades yet.'))}</span>`;
    $('chartFoot').textContent = '';
    return;
  }

  // daily target lines (paper, unfiltered)
  const pct = MODE === 'paper' && !isFiltered && ACC ? Number(ACC.settings.dailyTargetPct) || 0 : 0;
  const days = [];
  if (pct > 0) candles.forEach(c => {
    const day = sastDay(c.t.settledAt), last = days[days.length - 1];
    if (!last || last.day !== day) days.push({ day, from: c.i, to: c.i, level: c.open * (1 + pct / 100), start: c.open, end: c.close });
    else { last.to = c.i; last.end = c.close; }
  });
  // biggest fall from a peak, within the view
  let dd = null; { let pk = base, pi = 0, best = 0;
    candles.forEach(c => { if (c.open > pk) { pk = c.open; pi = c.i; } if (pk - c.close > best) { best = pk - c.close; dd = { from: pi, to: c.i, amount: best, peak: pk, trough: c.close }; } }); }

  const vals = allC.flatMap(c => [c.open, c.close]).concat(days.map(d => d.level));
  let min = Math.min(...vals), max = Math.max(...vals);
  const pad = ((max - min) || Math.abs(max) || 1) * 0.08; min -= pad; max += pad;
  const axisW = 64, h = Math.max(160, scroll.clientHeight || 300), padT = 12, padB = 26, plotH = h - padT - padB;
  const avail = Math.max(200, scroll.clientWidth - 4);
  const step = Math.min(60, Math.max(isPhone() ? 18 : 22, (avail - 30) / allC.length));
  const cw = Math.round(Math.min(26, step * 0.6));
  CH.step = step; CH.cw = cw; CH.min = min; CH.max = max; CH.padT = padT; CH.plotH = plotH; CH.h = h;
  const w = Math.max(avail, allC.length * step + 30);
  const y = v => padT + plotH - ((v - min) / (max - min)) * plotH;
  const xOf = i => 12 + i * step;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(k => min + (max - min) * k);
  const axisFmt = (max - min) < 40 ? money : moneyR; // show cents when the amounts are small
  CH.axisFmt = axisFmt;

  axis.setAttribute('width', axisW); axis.setAttribute('height', h);
  axis.innerHTML = ticks.map(v => `<text x="${axisW - 6}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--muted)">${axisFmt(v)}</text>`).join('')
    + `<g id="chAxisLbl" style="display:none"><rect x="2" width="${axisW - 4}" height="16" rx="3" fill="var(--accent)"/><text x="${axisW - 6}" font-size="10" font-weight="700" fill="#fff" text-anchor="end"></text></g>`;

  const grid = ticks.map(v => `<line x1="0" y1="${y(v).toFixed(1)}" x2="${w}" y2="${y(v).toFixed(1)}" stroke="var(--border)" stroke-dasharray="4,3"/>`).join('');
  const ddL = dd && dd.amount > 0 ? `<rect x="${xOf(dd.from) - 4}" y="${padT}" width="${xOf(dd.to) - xOf(dd.from) + cw + 8}" height="${plotH}" fill="#EA3943" opacity="0.08"/>
    <text x="${xOf(dd.to) + cw + 6}" y="${(y(dd.trough) + 4).toFixed(1)}" font-size="10" font-weight="600" fill="#F26A72">Biggest drop −${moneyR(dd.amount).replace('-', '')}</text>` : '';
  const tgtL = days.map(d => `<line x1="${xOf(d.from) - 3}" y1="${y(d.level).toFixed(1)}" x2="${xOf(d.to) + cw + 3}" y2="${y(d.level).toFixed(1)}" stroke="${d.end >= d.level ? '#16C784' : '#F5A524'}" stroke-width="1.5" stroke-dasharray="5,3"/>`).join('');
  let lastDay = '', lastX = -999;
  const bars = allC.map(c => {
    const x = xOf(c.i), top = y(Math.max(c.open, c.close)), bot = y(Math.min(c.open, c.close));
    let lbl = '';
    if (!c.live) { const day = fmtInTz(c.t.settledAt, SAST).split(',')[0]; if (day !== lastDay) { lastDay = day; if (x - lastX >= 44) { lastX = x; lbl = `<text x="${x + cw / 2}" y="${h - 9}" text-anchor="middle" font-size="9.5" fill="var(--muted)">${day}</text><line x1="${x - 4}" y1="${padT}" x2="${x - 4}" y2="${h - padB}" stroke="var(--border)" opacity="0.6"/>`; } } }
    const shape = c.live
      ? `<rect x="${x + 1}" y="${top.toFixed(1)}" width="${cw - 2}" height="${Math.max(2, bot - top).toFixed(1)}" rx="2" fill="none" stroke="#8A94A6" stroke-width="1.5" stroke-dasharray="3,2"/>`
      : `<rect x="${x}" y="${top.toFixed(1)}" width="${cw}" height="${Math.max(2, bot - top).toFixed(1)}" rx="2" fill="${c.close >= c.open ? '#16C784' : '#EA3943'}"/>`;
    return lbl + shape;
  }).join('');
  const openMark = liveC.length ? `<line x1="${xOf(liveC[0].i) - 4}" y1="${padT}" x2="${xOf(liveC[0].i) - 4}" y2="${h - padB}" stroke="#8A94A6" stroke-dasharray="2,3" opacity="0.6"/><text x="${xOf(liveC[0].i) - 1}" y="${padT + 10}" font-size="9.5" fill="#8A94A6">open now</text>` : '';
  const cross = `<g id="chCross" style="display:none;pointer-events:none"><line id="chV" y1="${padT}" y2="${h - padB}" stroke="#AFC4E8" stroke-dasharray="3,3" opacity="0.8"/><line id="chH" x1="0" x2="${w}" stroke="#AFC4E8" stroke-dasharray="3,3" opacity="0.8"/></g>`;

  const prevLeft = scroll.firstChild ? scroll.scrollLeft : null;
  const atEnd = !scroll.firstChild || scroll.scrollLeft + scroll.clientWidth >= scroll.scrollWidth - 6;
  scroll.innerHTML = `<svg width="${w}" height="${h}">${grid}${ddL}${tgtL}${bars}${openMark}${cross}</svg>`;
  scroll.scrollLeft = atEnd ? scroll.scrollWidth : prevLeft;

  const first = candles.length ? candles[0].open : base, last = candles.length ? candles[candles.length - 1].close : base;
  $('chartFoot').innerHTML = `${labelTxt}: ${moneyR(first)} → <b class="${last >= first ? 'hi' : 'lo'}">${money(last)}</b> over ${candles.length} closed trade${candles.length === 1 ? '' : 's'}`
    + (days.length ? ` · <span style="color:#16C784">- -</span> daily target hit / <span style="color:#F5A524">- -</span> missed (${pct}%)` : '')
    + (liveC.length ? ' · dashed = open trades now' : '')
    + ` · ${isPhone() ? 'tap' : 'hover'} a candle for details${isPhone() ? '' : ', click to open it'}`;

  CH.hover = null;
  showInfo(allC.length - 1 - liveC.length >= 0 ? allC.length - 1 - liveC.length : allC.length - 1);
}
function idxFromEvent(e) {
  const r = $('chartScroll').getBoundingClientRect();
  const x = (e.clientX - r.left) + $('chartScroll').scrollLeft;
  return Math.max(0, Math.min(CH.candles.length - 1, Math.round((x - 12 - CH.cw / 2) / CH.step)));
}
function showInfo(i, cross = false) {
  const c = CH.candles[i];
  if (!c) return;
  CH.hover = i;
  const t = c.t;
  const sep = '<span class="sep">|</span>';
  $('infoBar').innerHTML = c.live
    ? `<b>${cityLinks(t.city, t.openedAt)}</b> ${sidePill(t)} <b>${esc(t.bracketLabel)}</b> <span class="pill grey">OPEN</span>${sep}<span>entry ${t.entryPriceCents}¢ → now ${t.currentPriceCents != null ? Number(t.currentPriceCents).toFixed(1) + '¢' : '?'}</span>${sep}<span class="${t.unrealizedProfit >= 0 ? 'hi' : 'lo'}">${signed(t.unrealizedProfit)} unrealised</span>${sep}<span class="muted">${timeLine('Opened', t.openedAt, t.city)}</span>`
    : `<span class="muted">#${c.i + 1}</span> <b>${cityLinks(t.city, t.openedAt)}</b> ${sidePill(t)} <b>${esc(t.bracketLabel)}</b> ${statusPill(t)}${sep}<span>${money(t.stake)} @ ${t.entryPriceCents}¢${t.cashoutPriceCents != null ? ' → ' + t.cashoutPriceCents + '¢' : ''}</span>${sep}<b class="${t.profit >= 0 ? 'hi' : 'lo'}">${signed(t.profit)}</b>${sep}<span class="mono">${money(c.open)} → ${money(c.close)}</span>${sep}<span class="muted">${timeLine('Open', t.openedAt, t.city)} · ${timeLine('Close', t.settledAt, t.city)}</span>`;
  const g = $('chCross'), al = $('chAxisLbl');
  if (!g) return;
  if (!cross) { g.style.display = 'none'; al.style.display = 'none'; return; }
  const x = 12 + i * CH.step + CH.cw / 2;
  const yy = CH.padT + CH.plotH - ((c.close - CH.min) / (CH.max - CH.min)) * CH.plotH;
  g.style.display = ''; $('chV').setAttribute('x1', x); $('chV').setAttribute('x2', x);
  $('chH').setAttribute('y1', yy); $('chH').setAttribute('y2', yy);
  al.style.display = ''; al.querySelector('rect').setAttribute('y', yy - 8); al.querySelector('text').setAttribute('y', yy + 3.5); al.querySelector('text').textContent = (CH.axisFmt || moneyR)(c.close);
}
function setupChartEvents() {
  const sc = $('chartScroll');
  sc.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' && CH.candles.length) showInfo(idxFromEvent(e), true); });
  sc.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse' && CH.candles.length) { const n = CH.candles.filter(c => !c.live).length; showInfo(n ? n - 1 : CH.candles.length - 1); } });
  sc.addEventListener('click', e => {
    if (!CH.candles.length) return;
    const i = idxFromEvent(e);
    showInfo(i, true);
    const c = CH.candles[i];
    if (!isPhone() && c) focusTrade(c.t, c.live);
  });
}
function focusTrade(t, isOpen) {
  const sec = isOpen ? 'trade' : 'history';
  if (ACTIVE !== sec) togglePanel(sec);
  setTimeout(() => {
    const row = document.querySelector(`#panelBody [data-tid="${CSS.escape(t.id || '')}"]`);
    if (!row) return;
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 2200);
  }, 260);
}

// ══ SECTIONS (same content in the PC panel and the phone drawer) ════════
function sectionsFor() {
  const o = openTrades().length, c = closedTrades().length;
  if (MODE === 'paper') return [
    ['trade', 'Trade', 'trade', o, 'Open trades, live prices'],
    ['history', 'History', 'history', c, 'Closed trades, newest first'],
    ['stats', 'Stats', 'stats', null, 'How the account is really doing'],
    ['target', 'Daily Target', 'target', null, 'Resets each SAST day'],
    ['queue', 'Queue', 'queue', ACC && ACC.queue ? ACC.queue.length : 0, 'Scan now, then queue the trades you want next'],
    ['settings', 'What to trade', 'settings', null, 'No strategies — these inputs decide'],
    ['scanner', 'Scanner', 'scanner', null, 'Live markets and weather for every city'],
    ['spread', 'Spread', 'spread', null, 'How wide each city opens, day after day'],
  ];
  return [
    ['trade', 'Trade', 'trade', o, 'Open real-account trades'],
    ['history', 'History', 'history', c, 'Closed real-account trades'],
    ['stats', 'Stats', 'stats', null, 'Real-account results'],
    ['target', 'Daily Target', 'target', null, 'Resets each SAST day'],
    ['copier', 'Copier', 'copier', null, 'Laptop copier settings and activity'],
    ['scanner', 'Scanner', 'scanner', null, 'Live markets and weather for every city'],
    ['spread', 'Spread', 'spread', null, 'How wide each city opens, day after day'],
  ];
}
// Sections that open from the user menu, not from the bottom tabs
function allSections() {
  const extra = [['password', 'Change my password', 'key', null, 'Signs you out on other devices']];
  if (isManager()) extra.push(['users', 'Manage users', 'users', null, 'Manager only']);
  return sectionsFor().concat(extra);
}
function renderTabs() {
  $('tabs').innerHTML = sectionsFor().map(([id, label, icon, count]) => `<button data-id="${id}" class="${ACTIVE === id ? 'on' : ''}" onclick="togglePanel('${id}')">${ico(icon)} ${label}${count != null ? ` <span class="count">${count}</span>` : ''}</button>`).join('');
}
function renderSection(id, el) {
  const fn = { trade: secTrade, history: secHistory, stats: secStats, target: secTarget, queue: secQueue, settings: secSettings, scanner: secScanner, copier: secCopier, spread: secSpread, users: secUsers, password: secPassword }[id];
  if (!fn) { el.innerHTML = ''; return; }
  el.innerHTML = fn();
  if (id === 'scanner') loadScanner(el);
  if (id === 'spread') loadSpread(el);
  if (id === 'users') loadUsers(el);
}
function togglePanel(id) {
  if (ACTIVE === id) return closePanel();
  ACTIVE = id;
  const s = allSections().find(x => x[0] === id);
  if (!s) return closePanel();
  $('panelTitle').textContent = s[1]; $('panelNote').textContent = '— ' + s[4];
  renderSection(id, $('panelBody'));
  renderTabs();
  $('app').classList.add('panel-open');
  setTimeout(drawChart, 240);
}
function closePanel() { ACTIVE = null; $('app').classList.remove('panel-open', 'panel-tall'); renderTabs(); setTimeout(drawChart, 240); }
function openDrawer() { drawerHome(); $('app').classList.add('drawer-open'); }
function closeDrawer() { DRAWER = null; $('app').classList.remove('drawer-open'); }
function drawerHome() {
  DRAWER = null;
  $('drawerTitle').textContent = 'Menu'; $('drawerBack').style.display = 'none';
  $('drawerBody').innerHTML = '<div class="nav-list">' + sectionsFor().map(([id, label, icon, count]) => `<button onclick="drawerOpen('${id}')">${ico(icon)}${label}<span class="count">${count != null ? count + ' ›' : '›'}</span></button>`).join('')
    + (isManager() ? `<button onclick="closeDrawer();setMode('${MODE === 'paper' ? 'real' : 'paper'}')">${ico('swap')}Switch to ${MODE === 'paper' ? 'Real' : 'Paper'} account<span class="count">›</span></button>` : '')
    + `<div class="nav-sep">${esc(ME ? ME.name : '')} · ${isManager() ? 'Manager' : 'User'}</div>`
    + (isManager() ? `<button onclick="drawerOpen('users')">${ico('users')}Manage users<span class="count">›</span></button>` : '')
    + `<button onclick="drawerOpen('password')">${ico('key')}Change my password<span class="count">›</span></button>`
    + `<button onclick="signOut()">${ico('exit')}Sign out<span class="count">›</span></button></div>`;
}
function drawerOpen(id) {
  DRAWER = id;
  const s = allSections().find(x => x[0] === id);
  $('drawerTitle').textContent = s[1]; $('drawerBack').style.display = 'block';
  renderSection(id, $('drawerBody'));
}
const body = () => (ACTIVE ? $('panelBody') : $('drawerBody'));

// ── trade lists ──
function tradeList(list, isOpen) {
  if (!list.length) return `<div class="empty-note">${isOpen ? 'No open trades right now.' : 'Nothing closed yet.'}</div>`;
  const paper = MODE === 'paper';
  const actions = t => paper ? `${isOpen ? `<button class="btn ghost small" onclick="cashOut('${esc(t.id)}')">Cash out</button> ` : ''}<button class="btn ghost small" onclick="deleteTrade('${esc(t.id)}')">Delete</button>` : '';
  const price = t => `${t.entryPriceCents}¢${isOpen && t.currentPriceCents != null ? ` → ${Number(t.currentPriceCents).toFixed(1)}¢` : (t.cashoutPriceCents != null ? ' → ' + t.cashoutPriceCents + '¢' : '')}${t.paperEntryCents != null ? ` <span class="dim">(paper ${t.paperEntryCents}¢)</span>` : ''}`;
  const rows = list.map(t => `<tr data-tid="${esc(t.id || '')}"><td><b>${cityLinks(t.city, t.openedAt)}</b></td><td>${typePill(t)}</td><td>${sidePill(t)}</td><td>${esc(t.bracketLabel)}</td><td class="mono">${money(t.stake)}</td><td class="mono">${price(t)}</td><td class="mono">${pnlOf(t)}</td><td>${statusPill(t)}</td>
    <td class="times-cell">${timeLine('Open', t.openedAt, t.city)}${t.settledAt ? '<br>' + timeLine('Close', t.settledAt, t.city) : ''}</td><td style="white-space:nowrap">${actions(t)}</td></tr>`).join('');
  const cards = list.map(t => `<div class="card" data-tid="${esc(t.id || '')}"><div class="row1">${cityLinks(t.city, t.openedAt)} ${sidePill(t)} ${esc(t.bracketLabel)}<span class="end">${pnlOf(t)}</span></div>
    <div class="row2"><span>${money(t.stake)} @ ${price(t)}</span>${typePill(t)} ${statusPill(t)}</div>
    <div class="times">${timeLine('Open', t.openedAt, t.city)}${t.settledAt ? '<br>' + timeLine('Close', t.settledAt, t.city) : ''}</div>${paper ? `<div style="margin-top:8px;display:flex;gap:6px">${actions(t)}</div>` : ''}</div>`).join('');
  return `<table class="desktop"><thead><tr><th>City</th><th>Type</th><th>Side</th><th>Bracket</th><th>Stake</th><th>${isOpen ? 'Entry → now' : 'Entry → exit'}</th><th>P&amp;L</th><th>Status</th><th>Time (SAST · city)</th><th></th></tr></thead><tbody>${rows}</tbody></table><div class="cards">${cards}</div>`;
}
function secTrade() { return tradeList(openTrades(), true); }
function secHistory() {
  const csv = MODE === 'paper' ? (ACC ? `<a class="btn ghost small" href="/api/bot/accounts/${esc(ACC.id)}/trades.csv" style="text-decoration:none">Download CSV</a>` : '')
    : `<button class="btn ghost small" onclick="liveCsv()">Download CSV</button>`;
  return `<div style="margin-bottom:10px;display:flex;gap:8px">${csv}</div>` + tradeList(closedTrades(), false);
}
async function cashOut(id) {
  if (!confirm('Cash this trade out now at the live price?')) return;
  try { await api(`/api/bot/accounts/${ACC_ID}/trades/${id}/close`, { method: 'POST' }); } catch (e) { alert('Not cashed out: ' + e.message); }
  refresh();
}
async function deleteTrade(id) {
  if (!confirm('Delete this trade from the history? Its profit/loss is removed from the balance.')) return;
  try { await api(`/api/bot/accounts/${ACC_ID}/trades/${id}`, { method: 'DELETE' }); } catch (e) { alert('Not deleted: ' + e.message); }
  refresh();
}

// ── stats ──
function secStats() {
  const closed = closedTrades(), st = stats(closed);
  if (!st.n) return '<div class="empty-note">Stats appear once trades have settled.</div>';
  const good = st.breakEven != null && st.winRate >= st.breakEven;
  let peak = modeStart(), bal = modeStart(), dd = 0;
  [...closed].reverse().forEach(t => { bal += t.profit; peak = Math.max(peak, bal); dd = Math.max(dd, peak - bal); });
  const group = key => { const m = {}; closed.forEach(t => { const k = key(t); const g = m[k] || (m[k] = { n: 0, w: 0, p: 0 }); g.n++; if (t.profit > 0) g.w++; g.p += t.profit; }); return Object.entries(m).sort((a, b) => a[1].p - b[1].p); };
  const table = (title, rows) => `<div class="section-title">${title}</div><table><thead><tr><th></th><th>Trades</th><th>Win %</th><th>P&amp;L</th></tr></thead><tbody>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td class="mono">${v.n}</td><td class="mono">${Math.round(100 * v.w / v.n)}%</td><td class="mono ${v.p >= 0 ? 'hi' : 'lo'}">${signed(v.p)}</td></tr>`).join('')}</tbody></table>`;
  const grp = c => ({ asia: 'Asia', europe: 'Europe & ME', americas: 'Americas', other: 'Other' }[(CITY_META[c] || {}).group] || 'Other');
  return `<div class="stat-row">
    <div class="stat ${good ? 'hi' : 'lo'}"><div class="lbl">Win rate</div><div class="val">${st.winRate.toFixed(1)}%</div></div>
    <div class="stat"><div class="lbl">Break-even win rate</div><div class="val">${st.breakEven != null ? st.breakEven.toFixed(1) + '%' : '—'}</div></div>
    <div class="stat ${good ? 'hi' : 'lo'}"><div class="lbl">Margin</div><div class="val">${st.breakEven != null ? (good ? '+' : '') + (st.winRate - st.breakEven).toFixed(1) + '%' : '—'}</div></div>
    <div class="stat"><div class="lbl">Avg win / avg loss</div><div class="val">+${moneyR(st.avgW)} / -${moneyR(st.avgL).replace('-', '')}</div></div>
    <div class="stat"><div class="lbl">Wins to cover 1 loss</div><div class="val">${st.winsPerLoss ? st.winsPerLoss.toFixed(1) : '—'}</div></div>
    <div class="stat lo"><div class="lbl">Biggest drop</div><div class="val">-${moneyR(dd).replace('-', '')}</div></div>
    <div class="stat"><div class="lbl">Trades</div><div class="val">${st.n} <span class="muted" style="font-size:11px">(${st.wins}W / ${st.losses}L)</span></div></div></div>
    ${table('Profit by city (worst first)', group(t => t.city))}
    ${table('Profit by region', group(t => grp(t.city)))}
    ${table('Profit by market', group(t => t.market === 'low' ? 'Low temp' : 'High temp'))}`;
}

// ── daily target ──
function targetNumbers(startOfDay, pct, cap, exposure) {
  const today = todayProfit(), tgt = startOfDay * (Number(pct) || 0) / 100;
  return { today, tgt, start: startOfDay, met: tgt > 0 && today >= tgt, remaining: Math.max(0, tgt - today), cap: Number(cap) || 0, exposure };
}
function targetCards(n) {
  return `<div class="stat-row">
    <div class="stat"><div class="lbl">Portfolio (start of today)</div><div class="val">${money(n.start)}</div></div>
    <div class="stat"><div class="lbl">Daily target</div><div class="val">${n.tgt > 0 ? money(n.tgt) : '<span class="muted" style="font-size:13px">set a %</span>'}</div></div>
    <div class="stat ${n.today >= 0 ? 'hi' : 'lo'}"><div class="lbl">Made today</div><div class="val">${signed(n.today)}</div></div>
    <div class="stat ${n.met ? 'hi' : ''}"><div class="lbl">Still needed</div><div class="val">${n.tgt <= 0 ? '—' : n.met ? 'Met' : money(n.remaining)}</div></div>
    <div class="stat"><div class="lbl">Exposure used / cap</div><div class="val" style="font-size:15px">${money(n.exposure)} / ${n.cap ? money(n.cap) : '—'}</div></div></div>`;
}
function secTarget() {
  const exposure = openTrades().reduce((s, t) => s + (t.stake || 0), 0);
  if (MODE === 'paper') {
    if (!ACC) return '<div class="empty-note">No account.</div>';
    const s = ACC.settings;
    const n = targetNumbers(ACC.equity - todayProfit(), s.dailyTargetPct, s.dailyExposureCap, exposure);
    return `<div class="form-grid" style="max-width:520px"><div class="field"><label>Daily target (%)</label><input id="tgPct" type="number" step="0.1" min="0" value="${s.dailyTargetPct ?? ''}"></div>
      <div class="field"><label>Exposure cap ($)</label><input id="tgCap" type="number" step="1" min="0" value="${s.dailyExposureCap ?? ''}"></div>
      <div class="field"><label>&nbsp;</label><button class="btn" onclick="saveTarget()">Save</button></div></div>
      <div class="hint" style="margin:-4px 0 12px">Portfolio is this account's equity at the start of today (SAST) — it fills in by itself.</div>${targetCards(n)}`;
  }
  const s = LIVE.settings;
  if (!s) return `<div class="empty-note">${esc(LIVE.locked || 'Loading…')}</div>`;
  const n = targetNumbers(Number(s.portfolioUSD) || 0, s.dailyTargetPct, s.dailyExposureCapUSD, exposure);
  return `<div class="form-grid" style="max-width:680px"><div class="field"><label>Portfolio ($)</label><input id="tgPort" type="number" step="0.01" min="0" value="${s.portfolioUSD ?? ''}"></div>
    <div class="field"><label>Daily target (%)</label><input id="tgPct" type="number" step="0.1" min="0" value="${s.dailyTargetPct ?? ''}"></div>
    <div class="field"><label>Exposure cap ($)</label><input id="tgCap" type="number" step="1" min="0" value="${s.dailyExposureCapUSD ?? ''}"></div>
    <div class="field"><label>&nbsp;</label><button class="btn" onclick="saveTarget()">Save</button></div></div>
    <div class="hint" style="margin:-4px 0 12px">Type your Polymarket balance until it's connected automatically.</div>${targetCards(n)}`;
}
async function saveTarget() {
  try {
    if (MODE === 'paper') {
      const pct = parseFloat($('tgPct').value), cap = parseFloat($('tgCap').value);
      await api(`/api/bot/accounts/${ACC_ID}/settings`, { method: 'POST', body: JSON.stringify({ dailyTargetPct: pct >= 0 ? pct : 0, dailyExposureCap: cap >= 0 ? cap : 0 }) });
    } else {
      await liveApi('/api/live/settings', { method: 'PUT', body: JSON.stringify({ portfolioUSD: parseFloat($('tgPort').value) || 0, dailyTargetPct: parseFloat($('tgPct').value) || 0, dailyExposureCapUSD: parseFloat($('tgCap').value) || 0 }) });
    }
  } catch (e) { return alert('Not saved: ' + e.message); }
  await refresh();
  renderSection('target', body());
}

// ── queue + scan now ──
const qKey = x => `${x.city}|${x.market === 'low' ? 'low' : 'high'}|${x.side}|${x.bracket}`;
function secQueue() {
  const q = (ACC && ACC.queue) || [];
  const queued = new Set(q.map(qKey));
  const list = q.length ? `<div style="display:flex;gap:6px;flex-wrap:wrap">${q.map((e, i) => `<span class="pill amber" style="font-size:11.5px;padding:4px 9px">${i + 1}. ${esc(e.city)} ${esc(e.side)} ${esc(e.bracket)}${e.market === 'low' ? ' (Low)' : ''}
      <a href="#" onclick="queueCall('queue/remove',${esc(JSON.stringify(e))});return false;" style="margin-left:6px;text-decoration:none" title="Remove">✕</a></span>`).join('')}</div>
      <div class="hint">Traded first when a slot frees up, if the price is still in range. Clears at midnight SAST.</div>`
    : '<div class="msg">Queue is empty. Click <b>Scan now</b>, then <b>+ Queue</b> on a trade you want the bot to take next.</div>';
  let scan = '';
  if (SCAN_RESULTS === 'loading') scan = '<div class="empty-note">Scanning every city…</div>';
  else if (SCAN_RESULTS && SCAN_RESULTS.error) scan = `<div class="empty-note">Scan failed: ${esc(SCAN_RESULTS.error)}</div>`;
  else if (SCAN_RESULTS) {
    const c = SCAN_RESULTS.candidates || [];
    const btn = (x, i) => queued.has(qKey(x)) ? '<span class="pill amber">QUEUED</span>' : `<button class="btn ghost small" onclick="queueCall('queue', SCAN_RESULTS.candidates[${i}])">+ Queue</button>`;
    scan = !c.length ? '<div class="empty-note">Nothing matches the saved settings right now — nothing would be traded this tick.</div>'
      : `<table class="desktop"><thead><tr><th>City</th><th>Market</th><th>Side</th><th>Bracket</th><th>Price</th><th>Position</th><th></th></tr></thead><tbody>${c.map((x, i) => `<tr><td>${cityLinks(x.city)}</td><td>${x.market === 'low' ? 'Low' : 'High'}</td><td>${sidePill(x)}</td><td>${esc(x.bracket)}</td><td class="mono">${x.priceCents}¢</td><td>${esc(x.position || '—')}</td><td>${btn(x, i)}</td></tr>`).join('')}</tbody></table>
        <div class="cards">${c.map((x, i) => `<div class="card"><div class="row1">${cityLinks(x.city)} ${sidePill(x)} ${esc(x.bracket)}<span class="end">${x.priceCents}¢</span></div><div class="row2">${x.market === 'low' ? 'Low' : 'High'} · ${esc(x.position || '—')}<span style="margin-left:auto">${btn(x, i)}</span></div></div>`).join('')}</div>
        <div class="hint">${c.length} trade${c.length === 1 ? '' : 's'} the bot would take right now with the saved settings. Preview only — nothing was placed.</div>`;
  }
  return `<div class="section-title" style="margin-top:0">${ico('queue')} Queue</div>${list}
    <div class="section-title">${ico('scanner')} Scan now <button class="btn small" style="margin-left:6px" onclick="scanNow()">Scan now</button></div>${scan}`;
}
async function scanNow() {
  if (!ACC) return;
  SCAN_RESULTS = 'loading'; renderSection('queue', body());
  try { const r = await api('/api/bot/scan-preview', { method: 'POST', body: JSON.stringify(ACC.settings) }); SCAN_RESULTS = { candidates: r.candidates || [] }; }
  catch (e) { SCAN_RESULTS = { error: e.message }; }
  renderSection('queue', body());
}
async function queueCall(path, e) {
  if (!ACC_ID) return;
  try {
    const r = await api(`/api/bot/accounts/${ACC_ID}/${path}`, { method: 'POST', body: JSON.stringify({ city: e.city, market: e.market, side: e.side, bracket: e.bracket }) });
    ACC.queue = r.queue;
  } catch (err) { return alert('Queue not updated: ' + err.message); }
  renderSection('queue', body()); renderTabs();
}

// ── what to trade (full settings) ──
function secSettings() {
  if (!ACC) return '<div class="empty-note">Create a paper account with the + button at the top.</div>';
  const s = ACC.settings, sides = s.tradeSides || ['NO'], ticked = new Set(s.cities || []);
  const sel = (id, opts, v) => `<select id="${id}">${opts.map(([k, l]) => `<option value="${k}" ${String(v) === String(k) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const num = (id, lbl, v, hint = '', stepv = '1') => `<div class="field"><label>${lbl}</label><input id="${id}" type="number" step="${stepv}" value="${v ?? ''}">${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  const sw = (id, lbl, on, sub) => `<label class="sw"><span>${lbl}${sub ? `<small>${sub}</small>` : ''}</span><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><span class="knob"></span></label>`;
  const groups = { asia: 'Asia', europe: 'Europe & Middle East', americas: 'Americas', other: 'Other' };
  const cityBox = Object.entries(groups).map(([g, l]) => {
    const cs = Object.values(CITY_META).filter(c => c.group === g).map(c => c.city).sort();
    return `<div class="city-group">${l}</div><div class="city-list">${cs.map(c => `<label data-city="${esc(c.toLowerCase())}" data-group="${g}"><input type="checkbox" class="setCity" value="${esc(c)}" ${ticked.has(c) ? 'checked' : ''} onchange="cityCount()"> ${esc(c)}</label>`).join('')}</div>`;
  }).join('');
  return `<div class="set-grid">
  <div class="set-card"><h4>${ico('market')} Market &amp; side</h4>
    <div class="form-grid">
      <div class="field"><label>Market</label>${sel('sMarket', [['high', 'High temp'], ['low', 'Low temp'], ['both', 'Both']], s.marketType || 'high')}</div>
      <div class="field"><label>Bracket position</label>${sel('sPos', [['any', 'Any bracket'], ['outside', 'Outside the favourites'], ['lower', 'Lower than favourites'], ['higher', 'Higher than favourites']], s.bracketPosition || 'any')}</div>
    </div>
    <div class="field" style="margin-bottom:10px"><label>Side</label><div class="side-toggle"><label><input type="checkbox" id="sNo" ${sides.includes('NO') ? 'checked' : ''}>Buy No</label><label><input type="checkbox" id="sYes" ${sides.includes('YES') ? 'checked' : ''}>Buy Yes</label></div></div>
    <div class="form-grid">${num('sNoMin', 'No min (¢)', s.noBuyMinCents)}${num('sNoMax', 'No max (¢)', s.noBuyMaxCents)}${num('sYesMin', 'Yes min (¢)', s.yesBuyMinCents)}${num('sYesMax', 'Yes max (¢)', s.yesBuyMaxCents)}</div>
    <div class="hint">Bracket position compares with the 2 favourite brackets. E.g. favourites 12°C &amp; 13°C: lower = 11°C and below, higher = 14°C and above.</div>
  </div>
  <div class="set-card"><h4>${ico('globe')} Cities <span id="cityCount" style="margin-left:auto;text-transform:none;letter-spacing:0"></span></h4>
    <div class="field" style="margin-bottom:8px"><input type="text" id="citySearch" placeholder="Search cities…" oninput="citySearch()"></div>
    <div class="chips"><button class="chip" onclick="citySet(true)">All</button><button class="chip" onclick="citySet(false)">None</button>
      <button class="chip" onclick="cityGroup('asia')">+ Asia</button><button class="chip" onclick="cityGroup('europe')">+ Europe &amp; ME</button><button class="chip" onclick="cityGroup('americas')">+ Americas</button><button class="chip" onclick="cityGroup('other')">+ Other</button></div>
    <div class="city-box">${cityBox}</div>
    <div class="hint">None ticked = every city. A group button ticks that group; click again to untick it.</div>
  </div>
  <div class="set-card"><h4>${ico('limits')} Size &amp; limits</h4>
    <div class="form-grid">${num('sAmount', 'Trade amount ($)', s.minTradeAmount, '', '0.5')}${num('sMaxOpen', 'Max open trades', s.maxOpenOrders)}${num('sPerDay', 'Max new trades / day', s.maxTradesPerDay || 0, '0 = no limit')}${num('sSpread', 'Max spread (¢)', s.maxSpreadCents, '', '0.1')}${num('sVolume', 'Min volume fallback ($)', s.minVolumeFallback, '', '10')}</div>
  </div>
  <div class="set-card"><h4>${ico('shield')} Rules</h4>
    ${sw('sDouble', 'Double-bracket markets only', s.requireDoubleBracket, 'Only trade a city when 2 brackets are priced 20–50%')}
    ${sw('sOnePerCity', '1 trade per city per day', s.onePerCityPerDay, 'Max one new trade per city each SAST day')}
    ${sw('sSkipUnstable', 'Skip unstable weather', s.skipUnstable, 'Skip cities whose 5-signal stability check is red')}
    ${sw('sAvoidPred', "Don't buy No on the predicted bracket", s.avoidPredicted, 'Uses the scanner forecast high (High temp markets)')}
  </div>
  <div class="set-card"><h4>${ico('exit')} Exit strategy</h4>
    <div class="form-grid">
      <div class="field" style="grid-column:1/-1"><label>Exit mode</label>${sel('sExit', [['hold', 'Hold to resolution'], ['target', 'Cash out at target'], ['scalp', 'Scalp (repeat cash out + re-buy)']], s.exitMode)}</div>
      <div class="field"><label>Target unit</label>${sel('sTgtUnit', [['cents', '¢'], ['pct', '%']], s.targetUnit)}</div>${num('sTgtVal', 'Target value', s.targetValue)}
      <div class="field"><label>Scalp unit</label>${sel('sScalpUnit', [['cents', '¢'], ['pct', '%']], s.scalpUnit)}</div>${num('sScalpStep', 'Scalp step', s.scalpStep)}
    </div>
    ${sw('sRebuy', 'Re-buy after each scalp', s.reBuyAfterScalp)}
  </div>
  <div class="set-card"><h4>${ico('stop')} Stop-loss</h4>
    ${sw('sSlOn', 'Enable stop-loss', s.stopLossEnabled, 'Cash out automatically if the price falls this far')}
    <div class="form-grid" style="margin-top:8px"><div class="field"><label>Stop-loss unit</label>${sel('sSlUnit', [['cents', '¢'], ['pct', '%']], s.stopLossUnit)}</div>${num('sSlVal', 'Stop-loss value', s.stopLossValue)}</div>
  </div>
  </div>
  <div class="action-bar">
    <button class="btn" onclick="saveSettings()">Save settings</button><span class="msg" id="setMsg"></span>
    <label class="sw push" style="border:0;padding:0;gap:10px"><span><b>Auto-trade</b><small>Off = settings save, nothing trades</small></span><input type="checkbox" id="sAuto" ${s.autoTradeEnabled ? 'checked' : ''}><span class="knob"></span></label>
  </div>
  <div class="danger-zone"><span><b>Delete "${esc(ACC.name)}"</b><br><span class="msg">Removes the account and all its trade history. Can't be undone.</span></span><button class="btn danger" style="margin-left:auto" onclick="deleteAccount()">Delete account</button></div>`;
}
function cityCount() { const el = $('cityCount'); if (el) { const n = document.querySelectorAll('.setCity:checked').length; el.textContent = n ? `${n} selected` : 'All cities'; } }
function citySearch() { const q = $('citySearch').value.trim().toLowerCase(); document.querySelectorAll('.city-list label').forEach(l => { l.style.display = l.dataset.city.includes(q) ? '' : 'none'; }); }
function citySet(on) { document.querySelectorAll('.city-list label').forEach(l => { if (l.style.display !== 'none') l.querySelector('input').checked = on; }); cityCount(); }
function cityGroup(g) { const b = [...document.querySelectorAll(`.city-list label[data-group="${g}"] input`)]; const allOn = b.length && b.every(x => x.checked); b.forEach(x => { x.checked = !allOn; }); cityCount(); }
function collectSettings() {
  const v = id => $(id).value, n = id => parseFloat($(id).value), c = id => $(id).checked;
  const tradeSides = []; if (c('sNo')) tradeSides.push('NO'); if (c('sYes')) tradeSides.push('YES');
  return {
    marketType: v('sMarket'), bracketPosition: v('sPos'), tradeSides,
    noBuyMinCents: n('sNoMin'), noBuyMaxCents: n('sNoMax'), yesBuyMinCents: n('sYesMin'), yesBuyMaxCents: n('sYesMax'),
    cities: [...document.querySelectorAll('.setCity:checked')].map(x => x.value),
    minTradeAmount: n('sAmount') || 0, maxOpenOrders: parseInt(v('sMaxOpen')) || 0, maxTradesPerDay: parseInt(v('sPerDay')) || 0,
    maxSpreadCents: n('sSpread') || 0, minVolumeFallback: n('sVolume') || 0,
    requireDoubleBracket: c('sDouble'), onePerCityPerDay: c('sOnePerCity'), skipUnstable: c('sSkipUnstable'), avoidPredicted: c('sAvoidPred'),
    exitMode: v('sExit'), targetUnit: v('sTgtUnit'), targetValue: n('sTgtVal') || 0, scalpUnit: v('sScalpUnit'), scalpStep: n('sScalpStep') || 0, reBuyAfterScalp: c('sRebuy'),
    stopLossEnabled: c('sSlOn'), stopLossUnit: v('sSlUnit'), stopLossValue: n('sSlVal') || 0,
    autoTradeEnabled: c('sAuto'),
  };
}
async function saveSettings() {
  const b = collectSettings();
  if (!b.tradeSides.length) return alert('Pick at least one side (Buy No or Buy Yes).');
  $('setMsg').textContent = 'Saving…';
  try { await api(`/api/bot/accounts/${ACC_ID}/settings`, { method: 'POST', body: JSON.stringify(b) }); }
  catch (e) { $('setMsg').textContent = 'Not saved: ' + e.message; return; }
  SCAN_RESULTS = null;
  await refresh();
  $('setMsg').textContent = 'Saved.';
}
async function deleteAccount() {
  if (!ACC || !confirm(`Delete "${ACC.name}" and all its trade history? This cannot be undone.`)) return;
  try { await api(`/api/bot/accounts/${ACC_ID}`, { method: 'DELETE' }); } catch (e) { return alert('Not deleted: ' + e.message); }
  ACC_ID = null; closePanel(); closeDrawer(); await refresh(true);
}

// ── opportunity scanner ──
function secScanner() { return '<div class="empty-note">Loading live markets and weather for every city…</div>'; }
async function loadScanner(el) {
  try {
    if (!SCANNER || Date.now() - SCANNER_AT > 5 * 60e3) {
      const names = Object.keys(CITY_META).sort();
      const stations = names.map(c => CITY_META[c].station).filter(Boolean);
      const [poly, wx] = await Promise.all([
        api('/poly/batch', { method: 'POST', body: JSON.stringify({ cities: names }) }),
        api('/weather/batch', { method: 'POST', body: JSON.stringify({ stations }) }).catch(() => ({})),
      ]);
      SCANNER = { poly, wx }; SCANNER_AT = Date.now();
    }
  } catch (e) { el.innerHTML = `<div class="empty-note">Scanner failed: ${esc(e.message)}</div>`; return; }
  if (!el.isConnected) return;
  const openCities = new Set(openTrades().map(t => t.city));
  const rows = Object.keys(CITY_META).sort().map(city => {
    const m = CITY_META[city], p = SCANNER.poly[city], pd = p && p.polyData;
    const outs = (pd && pd.outcomes || []).filter(o => o.prob != null).sort((a, b) => b.prob - a.prob);
    const st = SCANNER.wx[m.station] && SCANNER.wx[m.station].stability;
    const hour = parseInt(new Date().toLocaleTimeString('en-US', { timeZone: m.tz, hour: 'numeric', hour12: false }), 10);
    return { city, m, pd, outs, st, hour, active: openCities.has(city) };
  }).sort((a, b) => (b.active - a.active) || ((a.st && a.st.score === 'green' ? 0 : 1) - (b.st && b.st.score === 'green' ? 0 : 1)) || a.city.localeCompare(b.city));
  const stab = st => !st ? '<span class="pill grey">—</span>' : st.score === 'green' ? '<span class="pill green">STABLE</span>' : st.score === 'red' ? `<span class="pill red" title="${esc((st.notes || []).join(' | '))}">UNSTABLE${st.redCount ? ' · ' + st.redCount : ''}</span>` : '<span class="pill grey">N/A</span>';
  const peak = h => h < 11 ? '<span class="pill grey">Pre-peak</span>' : h <= 16 ? '<span class="pill amber">In-peak</span>' : '<span class="pill green">Post-peak</span>';
  const favs = r => r.outs.slice(0, 3).map(o => `${esc(o.bracket)} <b>${o.prob}%</b>`).join(' · ') || '<span class="muted">no market</span>';
  const link = r => r.pd && r.pd.eventSlug ? `<a class="wx" href="https://polymarket.com/event/${esc(r.pd.eventSlug)}" target="_blank" rel="noopener">Polymarket</a>` : '';
  const fc = r => r.st && r.st.forecastHigh != null ? `${r.st.forecastHigh}°` : '—';
  el.innerHTML = `<table class="desktop"><thead><tr><th>City</th><th>Local time</th><th>Stability</th><th>Forecast high</th><th>Top brackets (market %)</th><th></th></tr></thead><tbody>${rows.map(r => `<tr><td><b>${cityLinks(r.city)}</b>${r.active ? ' <span class="pill green">OPEN TRADE</span>' : ''}</td><td>${new Date().toLocaleTimeString('en-GB', { timeZone: r.m.tz, hour: '2-digit', minute: '2-digit' })} ${peak(r.hour)}</td><td>${stab(r.st)}</td><td class="mono">${fc(r)}</td><td>${favs(r)}</td><td>${link(r)}</td></tr>`).join('')}</tbody></table>
    <div class="cards">${rows.map(r => `<div class="card"><div class="row1">${cityLinks(r.city)} ${r.active ? '<span class="pill green">OPEN</span>' : ''}<span class="end">${fc(r)}</span></div><div class="row2">${new Date().toLocaleTimeString('en-GB', { timeZone: r.m.tz, hour: '2-digit', minute: '2-digit' })} ${peak(r.hour)} ${stab(r.st)} ${link(r)}</div><div class="times">${favs(r)}</div></div>`).join('')}</div>
    <div class="hint">Updated ${new Date(SCANNER_AT).toLocaleTimeString('en-GB')} · refreshes every 5 minutes while open. Stable/unstable is your 5-signal stability check.</div>`;
}

// ── spread tracker ──
// Every morning at 08:00 SAST the server records how many brackets are open in
// tomorrow's High-temp market for each city, and later which bracket won.
function secSpread() { return '<div class="empty-note">Loading the spread history…</div>'; }
function spreadColor(p) { return p >= 20 && p <= 50 ? 'var(--green)' : p >= 10 && p <= 90 ? 'var(--accent)' : p >= 5 ? 'var(--amber)' : 'var(--bg4)'; }
function spreadLadder(r, big) {
  if (!r || !r.ladder) return '<span class="muted">—</span>';
  const h = big ? 46 : 22;
  return `<span class="ladder${big ? ' big' : ''}">${r.ladder.map(([lbl, p]) => `<i title="${esc(lbl)}: ${p}%${r.winner === lbl ? ' (won)' : ''}" style="height:${Math.max(2, Math.round(h * Math.min(p, 60) / 60))}px;background:${spreadColor(p)}${r.winner === lbl ? ';box-shadow:0 3px 0 0 var(--text)' : ''}"></i>`).join('')}</span>`;
}
async function loadSpread(el) {
  try {
    if (!SPREAD || Date.now() - SPREAD_AT > 10 * 60e3) { SPREAD = await api('/api/spread?history=1'); SPREAD_AT = Date.now(); }
  } catch (e) { el.innerHTML = `<div class="empty-note">Spread history failed to load: ${esc(e.message)}</div>`; return; }
  if (el.isConnected) drawSpread(el);
}
function spreadSet(k, v) { SPREAD_VIEW[k] = v; drawSpread(body()); }
function drawSpread(el) {
  const d = SPREAD; if (!d) return;
  // this account's closed trades, per city
  const mine = {};
  for (const t of closedTrades()) { const m = mine[t.city] || (mine[t.city] = []); m.push(t); }
  const myCell = c => { const l = mine[c]; if (!l) return '<span class="dim">—</span>'; const st = stats(l), pl = l.reduce((s, t) => s + (t.profit || 0), 0);
    return `${st.n} · ${Math.round(st.winRate)}% · <span class="${pl >= 0 ? 'hi' : 'lo'}">${signed(pl)}</span>`; };
  const v = SPREAD_VIEW;
  const rows = d.cities.filter(c => (!v.group || c.group === v.group) && (!v.onlyDouble || c.doublePct >= 50));
  const groups = [['', 'All'], ['asia', 'Asia'], ['europe', 'Europe'], ['americas', 'Americas'], ['other', 'Other']];
  const latestWinner = c => { const w = [...(c.history || [])].reverse().find(h => h.winner); return w ? esc(w.winner) : '<span class="dim">waiting</span>'; };
  const pct = (n, good) => `<span class="${n >= good ? 'hi' : n === 0 ? 'dim' : ''}">${n}%</span>`;
  const detail = c => !c.history ? '' : `<div class="spread-detail"><table><thead><tr><th>Day</th><th>Opening ladder</th><th>In play</th><th>Strong</th><th>20–50%</th><th>Top</th><th>Volume</th><th>Won</th></tr></thead><tbody>${[...c.history].reverse().map(h => `<tr><td class="mono">${h.day}</td><td>${spreadLadder(h, true)}</td><td class="mono">${h.inPlay}</td><td class="mono">${h.strong}</td><td class="mono">${h.mid}</td><td class="mono">${h.top}%</td><td class="mono">${moneyR(h.vol)}</td><td>${h.winner ? esc(h.winner) : '<span class="dim">waiting</span>'}</td></tr>`).join('')}</tbody></table></div>`;
  const tr = c => `<tr class="click" onclick="spreadSet('open', SPREAD_VIEW.open === '${esc(c.city)}' ? null : '${esc(c.city)}')"><td><b>${esc(c.city)}</b>${c.avgVol < 1000 ? ' <span class="pill red" title="Under $1,000 traded on average — prices are unreliable">THIN</span>' : ''}</td>
    <td class="mono">${c.days}</td><td class="mono"><b>${c.avgInPlay}</b></td><td>${pct(c.doublePct, 50)}</td><td>${pct(c.widePct, 50)}</td><td class="mono">${moneyR(c.avgVol)}</td><td>${spreadLadder(c.latest)}</td><td>${latestWinner(c)}</td><td class="mono">${myCell(c.city)}</td></tr>
    ${v.open === c.city ? `<tr><td colspan="9" style="padding:0">${detail(c)}</td></tr>` : ''}`;
  const card = c => `<div class="card" onclick="spreadSet('open', SPREAD_VIEW.open === '${esc(c.city)}' ? null : '${esc(c.city)}')"><div class="row1"><b>${esc(c.city)}</b>${c.avgVol < 1000 ? ' <span class="pill red">THIN</span>' : ''}<span class="end">${c.avgInPlay} in play</span></div>
    <div class="row2">${spreadLadder(c.latest)} <span>2 at 20–50%: ${c.doublePct}%</span> <span>Wide: ${c.widePct}%</span></div>
    <div class="times">${c.days} day${c.days === 1 ? '' : 's'} · avg ${moneyR(c.avgVol)} · last won ${latestWinner(c)}${mine[c.city] ? ' · you: ' + myCell(c.city) : ''}</div>${v.open === c.city ? detail(c) : ''}</div>`;
  const first = d.days[0], last = d.latestDay;
  el.innerHTML = `<div class="spread-bar">
      <div class="seg">${groups.map(([k, l]) => `<button class="${v.group === k ? 'on' : ''}" onclick="spreadSet('group','${k}')">${l}</button>`).join('')}</div>
      <label class="chk"><input type="checkbox" ${v.onlyDouble ? 'checked' : ''} onchange="spreadSet('onlyDouble', this.checked)"> Only cities that usually pass double-bracket</label>
      <a class="btn ghost small" href="/api/spread.csv" style="text-decoration:none;margin-left:auto">Download CSV</a></div>
    <div class="kvs">
      <div class="kv"><div class="k">Days tracked</div><div class="v">${d.days.length}</div></div>
      <div class="kv"><div class="k">Cities</div><div class="v">${d.cities.length}</div></div>
      <div class="kv"><div class="k">Latest opening</div><div class="v">${last ? new Date(last + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '—'}</div></div>
      <div class="kv"><div class="k">Usually wide (4+ strong)</div><div class="v">${d.cities.filter(c => c.widePct >= 50).length}</div></div>
    </div>
    <table class="desktop"><thead><tr><th>City</th><th>Days</th><th title="How many brackets the money is really spread over">Brackets in play</th><th title="Days with 2 or more brackets priced 20–50%">Double-bracket days</th><th title="Days with 4 or more brackets priced 10–90%">Wide days</th><th>Avg volume</th><th>Latest opening</th><th>Last winner</th><th>${MODE === 'paper' ? 'This account here' : 'Real trades here'} (trades · win · P&amp;L)</th></tr></thead><tbody>${rows.map(tr).join('')}</tbody></table>
    <div class="cards">${rows.map(card).join('')}</div>
    ${rows.length ? '' : '<div class="empty-note">No cities match.</div>'}
    <div class="legend"><span><i style="background:var(--green)"></i>20–50%</span><span><i style="background:var(--accent)"></i>10–90%</span><span><i style="background:var(--amber)"></i>5–10%</span><span><i style="background:var(--bg4)"></i>under 5%</span><span><i style="background:var(--bg4);box-shadow:0 3px 0 0 var(--text)"></i>white line under = bracket that won</span></div>
    <div class="hint">Recorded every day at ${d.captureHourSAST}:00 SAST for tomorrow's High temp market${first ? `, since ${first}` : ''}. The winning bracket is filled in after the day ends. Click a city to see every day. Averages get meaningful after about 2 weeks.</div>`;
}

// ── real account: copier ──
function secCopier() {
  const keyBox = `<div class="form-grid" style="max-width:520px"><div class="field"><label>Access key</label><input id="lvKey" type="password" placeholder="${liveKey() ? 'saved in this browser' : 'paste once'}" autocomplete="off"></div>
    <div class="field"><label>&nbsp;</label><button class="btn ghost" onclick="saveKey()">Save key</button></div><div class="field"><label>&nbsp;</label><button class="btn ghost" onclick="forgetKey()">Forget key</button></div></div>`;
  if (!LIVE.settings) return keyBox + `<div class="empty-note">${esc(LIVE.locked || 'Loading…')}</div>`;
  const s = LIVE.settings, st = LIVE.status || {}, view = localStorage.getItem('liveView') || 'dry-run';
  const src = LIVE.accounts.find(a => a.id === s.sourceAccountId);
  const lowWarn = src && src.settings && ['low', 'both'].includes(src.settings.marketType)
    ? '<div class="hint" style="color:var(--red)">This paper account trades Low temp markets. The laptop copier only knows High temp markets — don\'t copy it to real money until the copier is updated.</div>' : '';
  const num = (id, lbl, v, stepv = '1') => `<div class="field"><label>${lbl}</label><input id="${id}" type="number" step="${stepv}" value="${v ?? ''}"></div>`;
  const ticked = new Set(s.cities || []);
  const ev = st.events || [];
  return `<div class="set-grid">
    <div class="set-card"><h4>${ico('copier')} Copier status</h4>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">${st.online ? '<span class="pill green">Copier online</span>' : '<span class="pill grey">Copier offline</span>'}
        ${st.mode ? `<span class="pill ${st.mode === 'live' ? 'red' : 'amber'}">${st.mode === 'live' ? 'LIVE — REAL MONEY' : 'DRY RUN'}</span>` : ''}
        <button class="btn danger small" style="margin-left:auto" onclick="pauseCopier()">Pause copying now</button></div>
      <div class="msg" style="margin-top:8px">${st.lastSeenAt ? 'Last seen ' + new Date(st.lastSeenAt).toLocaleString('en-GB', { timeZone: SAST }) + ' SAST' : 'Not seen since the server last restarted — start it on the laptop (node copier.js).'}
        ${st.spentToday != null ? ` · spent today $${Number(st.spentToday).toFixed(2)}` : ''}${st.ceilings ? ` · laptop ceilings $${st.ceilings.maxStakeUSD}/order, $${st.ceilings.maxDailySpendUSD}/day` : ''}</div>
      <div class="section-title">Show trades from</div>
      <div class="seg"><button class="${view === 'dry-run' ? 'on' : ''}" onclick="setLiveView('dry-run')">Dry run</button><button class="${view === 'live' ? 'on' : ''}" onclick="setLiveView('live')">Live (real money)</button></div>
      ${view === 'dry-run' ? '<div style="margin-top:8px"><button class="btn ghost small" onclick="clearDryRun()">Clear dry-run history</button></div>' : ''}
    </div>
    <div class="set-card"><h4>${ico('settings')} What to copy</h4>
      <label class="sw"><span><b>Copying on</b><small>Off = the copier does nothing</small></span><input type="checkbox" id="lvOn" ${s.enabled ? 'checked' : ''}><span class="knob"></span></label>
      <div class="field" style="margin:8px 0"><label>Copy new trades from paper account</label><select id="lvSrc"><option value="">— choose —</option>${LIVE.accounts.map(a => `<option value="${esc(a.id)}" ${a.id === s.sourceAccountId ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}</select>${lowWarn}</div>
      <div class="field" style="margin-bottom:8px"><label>Sides to copy</label><div class="side-toggle"><label><input type="checkbox" id="lvNo" ${(s.sides || []).includes('NO') ? 'checked' : ''}>No</label><label><input type="checkbox" id="lvYes" ${(s.sides || []).includes('YES') ? 'checked' : ''}>Yes</label></div></div>
      <div class="form-grid">${num('lvStake', 'Stake per order ($)', s.stakePerOrderUSD, '0.5')}${num('lvDaily', 'Daily spend limit ($)', s.dailySpendLimitUSD)}${num('lvMinPx', 'Entry min (¢)', s.minEntryPriceCents)}${num('lvMaxPx', 'Entry max (¢)', s.maxEntryPriceCents)}${num('lvMove', 'Max price move (¢)', s.maxPriceMoveCents)}${num('lvAge', 'Max trade age (min)', s.maxTradeAgeMinutes)}</div>
    </div>
    <div class="set-card"><h4>${ico('globe')} Cities to copy <span style="margin-left:auto;text-transform:none;letter-spacing:0">${ticked.size || 'All'}</span></h4>
      <div class="city-box"><div class="city-list">${Object.keys(CITY_META).sort().map(c => `<label><input type="checkbox" class="lvCity" value="${esc(c)}" ${ticked.has(c) ? 'checked' : ''}> ${esc(c)}</label>`).join('')}</div></div>
      <div class="hint">None ticked = every city is copied.</div>
    </div>
  </div>
  <div class="action-bar"><button class="btn" onclick="saveCopier()">Save copier settings</button><span class="msg" id="lvMsg"></span><span class="msg push">The laptop enforces its own hard ceilings. Switching dry run ↔ live is done on the laptop only.</span></div>
  <details style="margin-top:12px"><summary style="cursor:pointer;font-weight:600">Recent copier activity <span class="muted" style="font-weight:400">(${ev.length})</span></summary>
    ${ev.length ? `<table style="margin-top:8px"><thead><tr><th>When</th><th>Result</th><th>City</th><th>Side</th><th>Bracket</th><th>Detail</th></tr></thead><tbody>${ev.map(e => `<tr><td style="white-space:nowrap">${fmtInTz(e.at, SAST)}</td><td><span class="pill ${e.status === 'bought' ? 'green' : e.status === 'dry-run' ? 'amber' : e.status === 'skipped' ? 'grey' : 'red'}">${esc(e.status)}</span></td><td>${esc(e.city)}</td><td>${esc(e.side)}</td><td>${esc(e.bracket)}</td><td>${esc(e.reason)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty-note">Nothing yet.</div>'}
  </details>
  <div style="margin-top:14px">${keyBox}</div>`;
}
function saveKey() { const v = $('lvKey').value.trim(); if (!v) return; localStorage.setItem('liveKey', v); refresh(true).then(() => renderSection('copier', body())); }
function forgetKey() { localStorage.removeItem('liveKey'); refresh(true).then(() => renderSection('copier', body())); }
function setLiveView(v) { localStorage.setItem('liveView', v); refresh(true).then(() => renderSection('copier', body())); }
async function saveCopier() {
  const sides = []; if ($('lvYes').checked) sides.push('YES'); if ($('lvNo').checked) sides.push('NO');
  const b = { enabled: $('lvOn').checked, sourceAccountId: $('lvSrc').value, sides, cities: [...document.querySelectorAll('.lvCity:checked')].map(x => x.value),
    stakePerOrderUSD: parseFloat($('lvStake').value), dailySpendLimitUSD: parseFloat($('lvDaily').value), minEntryPriceCents: parseFloat($('lvMinPx').value),
    maxEntryPriceCents: parseFloat($('lvMaxPx').value), maxPriceMoveCents: parseFloat($('lvMove').value), maxTradeAgeMinutes: parseFloat($('lvAge').value) };
  $('lvMsg').textContent = 'Saving…';
  try { await liveApi('/api/live/settings', { method: 'PUT', body: JSON.stringify(b) }); } catch (e) { $('lvMsg').textContent = 'Not saved: ' + e.message; return; }
  await refresh(); renderSection('copier', body()); $('lvMsg').textContent = 'Saved. The copier picks this up within a minute.';
}
async function pauseCopier() {
  try { await liveApi('/api/live/settings', { method: 'PUT', body: JSON.stringify({ enabled: false }) }); } catch (e) { return alert('Could not pause: ' + e.message); }
  await refresh(); renderSection('copier', body());
}
async function clearDryRun() {
  if (!confirm('Delete all DRY-RUN history? Real (live) trades are not touched.')) return;
  try { await liveApi('/api/live/trades?mode=dry-run', { method: 'DELETE' }); } catch (e) {}
  await refresh(); renderSection('copier', body());
}
function liveCsv() {
  const cols = ['mode', 'city', 'market', 'side', 'bracketLabel', 'stake', 'entryPriceCents', 'paperEntryCents', 'status', 'profit', 'openedAt', 'settledAt'];
  const e = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([[cols.join(',')].concat(LIVE.trades.map(t => cols.map(c => e(t[c])).join(','))).join('\n')], { type: 'text/csv' }));
  a.download = `real-account-${localStorage.getItem('liveView') || 'dry-run'}-trades.csv`; a.click();
}

// ══ SIGNED-IN USER: menu, password, manage users ════════════════════════
function renderUserMenu() {
  if (!ME) return;
  const u = $('user');
  u.firstChild.textContent = (ME.name || '?').trim().charAt(0).toUpperCase();
  const go = id => `<a href="#" onclick="openFromMenu('${id}');return false;">`;
  u.querySelector('.user-menu').innerHTML = `<div class="who">${esc(ME.name)}</div><div class="muted" style="font-size:11px;">${isManager() ? 'Manager · sees everything' : 'User · your own paper accounts'}</div><hr>`
    + (isManager() ? `${go('users')}Manage users</a><a href="#" onclick="setMode(MODE==='paper'?'real':'paper');$('user').classList.remove('open');return false;">Switch to ${MODE === 'paper' ? 'Real' : 'Paper'} account</a>` : '')
    + `${go('password')}Change my password</a>`
    + (isManager() ? '<hr><a href="/backtest.html">SorroS bot</a><a href="/stationedge">StationEdge</a><a href="/calculator.html">Old page (backup)</a>' : '')
    + '<hr><a href="#" onclick="signOut();return false;" style="color:var(--red)">Sign out</a>';
}
function openFromMenu(id) { $('user').classList.remove('open'); if (isPhone()) { openDrawer(); drawerOpen(id); } else { ACTIVE = null; togglePanel(id); } }
async function signOut() { try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (e) {} location.replace('/login.html'); }

function secPassword() {
  return `<div style="max-width:360px">
    <div class="field" style="margin-bottom:10px"><label>Current password</label><input id="pwCur" type="password" autocomplete="current-password"></div>
    <div class="field" style="margin-bottom:10px"><label>New password (at least 10 characters)</label><input id="pwNew" type="password" autocomplete="new-password"></div>
    <div class="field" style="margin-bottom:10px"><label>Repeat new password</label><input id="pwNew2" type="password" autocomplete="new-password"></div>
    <div class="action-bar"><button class="btn" onclick="changeMyPassword()">Change password</button><span class="msg" id="pwMsg"></span></div>
    <div class="hint">Changing it signs you out everywhere else (other phones and computers).</div></div>`;
}
async function changeMyPassword() {
  if ($('pwNew').value !== $('pwNew2').value) return ($('pwMsg').textContent = 'The two new passwords are not the same.');
  $('pwMsg').textContent = 'Saving…';
  try { await api('/api/auth/password', { method: 'POST', body: JSON.stringify({ current: $('pwCur').value, password: $('pwNew').value }) }); }
  catch (e) { $('pwMsg').textContent = 'Not changed: ' + e.message; return; }
  ['pwCur', 'pwNew', 'pwNew2'].forEach(i => $(i).value = '');
  $('pwMsg').textContent = 'Changed.';
}

// A temporary password that's easy to read out: word-word-1234
function tempPassword() {
  const w = ['kite', 'river', 'stone', 'cloud', 'maple', 'tiger', 'ember', 'harbor', 'falcon', 'meadow', 'copper', 'lotus', 'summit', 'breeze', 'orbit', 'canyon', 'willow', 'zebra', 'pepper', 'glacier'];
  const r = new Uint32Array(3); crypto.getRandomValues(r);
  return `${w[r[0] % w.length]}-${w[r[1] % w.length]}-${1000 + r[2] % 9000}`;
}
let USERS = [];
function secUsers() { return '<div class="empty-note">Loading users…</div>'; }
async function loadUsers(el) {
  try { USERS = (await api('/api/auth/users')).users; } catch (e) { el.innerHTML = `<div class="empty-note">Could not load users: ${esc(e.message)}</div>`; return; }
  if (el.isConnected) drawUsers(el);
}
function drawUsers(el) {
  const fmt = iso => iso ? new Date(iso).toLocaleString('en-GB', { timeZone: SAST, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Never';
  const status = u => u.disabled ? '<span class="pill red">SWITCHED OFF</span>' : u.mustChange ? '<span class="pill grey">NEW · TEMP PASSWORD</span>' : '<span class="pill green">ACTIVE</span>';
  const role = u => `<span class="pill ${u.role === 'manager' ? 'amber' : 'grey'}">${u.role.toUpperCase()}</span>`;
  const acts = u => u.you ? `<button class="btn ghost small" onclick="openFromMenu('password')">Change my password</button>`
    : `<button class="btn ghost small" onclick="resetUser('${esc(u.id)}')">Reset password</button> <button class="btn ghost small" onclick="toggleUser('${esc(u.id)}', ${!u.disabled})">${u.disabled ? 'Switch on' : 'Switch off'}</button> <button class="btn danger small" onclick="removeUser('${esc(u.id)}')">Remove</button>`;
  el.innerHTML = `<div style="display:flex;gap:10px;align-items:center;margin-bottom:12px;flex-wrap:wrap">
      <div class="msg">${USERS.length} ${USERS.length === 1 ? 'person' : 'people'} · ${USERS.filter(u => !u.disabled).length} active. Users only see their own paper accounts; managers see everything.</div>
      <button class="btn" style="margin-left:auto" onclick="openAddUser()">+ Add user</button></div>
    <div id="userNote"></div>
    <table class="desktop"><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Paper accounts</th><th>Last sign-in (SAST)</th><th>Status</th><th></th></tr></thead><tbody>
    ${USERS.map(u => `<tr><td><b>${esc(u.name)}</b>${u.you ? ' <span class="muted">(you)</span>' : ''}</td><td class="mono">${esc(u.username)}</td><td>${role(u)}</td><td class="mono">${u.accounts}</td><td>${fmt(u.lastLoginAt)}</td><td>${status(u)}</td><td style="white-space:nowrap">${acts(u)}</td></tr>`).join('')}</tbody></table>
    <div class="cards">${USERS.map(u => `<div class="card"><div class="row1">${esc(u.name)} ${role(u)}<span class="end">${status(u)}</span></div><div class="row2">@${esc(u.username)} · ${u.accounts} paper account${u.accounts === 1 ? '' : 's'} · last sign-in ${fmt(u.lastLoginAt)}</div><div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">${acts(u)}</div></div>`).join('')}</div>
    <div class="hint" style="margin-top:10px">Removing someone moves their paper accounts to you, so no history is lost. Switching someone off signs them out straight away.</div>`;
}
function showTempPassword(who, pw) {
  $('userNote').innerHTML = `<div class="set-card" style="margin-bottom:12px;border-color:var(--amber-border)"><b>Send this to ${esc(who)}:</b> username and temporary password <span class="mono" style="font-size:15px;font-weight:700;margin:0 6px">${esc(pw)}</span>
    <button class="btn ghost small" onclick="navigator.clipboard&&navigator.clipboard.writeText('${esc(pw)}')">Copy</button><div class="hint">They must choose their own password the first time they sign in. This is the only time it's shown.</div></div>`;
}
function openAddUser() { $('auName').value = ''; $('auUser').value = ''; $('auPass').value = tempPassword(); $('auRole').value = 'user'; $('auMsg').textContent = ''; $('addUserModal').classList.add('open'); setTimeout(() => $('auName').focus(), 50); }
function closeAddUser() { $('addUserModal').classList.remove('open'); }
async function submitAddUser() {
  const b = { name: $('auName').value.trim(), username: $('auUser').value.trim(), password: $('auPass').value, role: $('auRole').value };
  $('auMsg').textContent = 'Adding…';
  try { await api('/api/auth/users', { method: 'POST', body: JSON.stringify(b) }); } catch (e) { $('auMsg').textContent = e.message; return; }
  closeAddUser(); await loadUsers(body()); showTempPassword(b.name, b.password);
}
async function resetUser(id) {
  const u = USERS.find(x => x.id === id); if (!u || !confirm(`Give ${u.name} a new temporary password? They are signed out until they use it.`)) return;
  const pw = tempPassword();
  try { await api(`/api/auth/users/${id}/reset`, { method: 'POST', body: JSON.stringify({ password: pw }) }); } catch (e) { return alert('Not reset: ' + e.message); }
  await loadUsers(body()); showTempPassword(u.name, pw);
}
async function toggleUser(id, off) {
  const u = USERS.find(x => x.id === id); if (!u) return;
  if (off && !confirm(`Switch ${u.name} off? They are signed out and can't sign in until you switch them back on.`)) return;
  try { await api(`/api/auth/users/${id}/disable`, { method: 'POST', body: JSON.stringify({ disabled: off }) }); } catch (e) { return alert(e.message); }
  loadUsers(body());
}
async function removeUser(id) {
  const u = USERS.find(x => x.id === id); if (!u || !confirm(`Remove ${u.name}? Their ${u.accounts} paper account(s) move to you.`)) return;
  try { await api(`/api/auth/users/${id}`, { method: 'DELETE' }); } catch (e) { return alert('Not removed: ' + e.message); }
  await refresh(true); loadUsers(body());
}

// ══ ACCOUNTS + MODE ══════════════════════════════════════════════════════
function onAccountChange() { ACC_ID = $('acctSel').value; SCAN_RESULTS = null; CH.filter = { city: '', market: '', position: '' }; refresh(true); }
function setMode(m) {
  if (m === 'real' && !isManager()) return;
  MODE = m; localStorage.setItem('nyMode', m); renderUserMenu();
  CH.filter = { city: '', market: '', position: '' };
  const keep = ACTIVE && sectionsFor().some(s => s[0] === ACTIVE) ? ACTIVE : null;
  ACTIVE = null; $('app').classList.remove('panel-open');
  refresh(true).then(() => { if (keep && sectionsFor().some(s => s[0] === keep)) togglePanel(keep); });
}
function openNewAccount() { $('newAccName').value = ''; $('newAccBalance').value = 1000; $('newAccModal').classList.add('open'); setTimeout(() => $('newAccName').focus(), 50); }
function closeNewAccount() { $('newAccModal').classList.remove('open'); }
async function submitNewAccount() {
  const name = $('newAccName').value.trim(), startingBalance = parseFloat($('newAccBalance').value);
  if (!name || !Number.isFinite(startingBalance)) return alert('Name and starting balance are required.');
  try { const r = await api('/api/bot/accounts', { method: 'POST', body: JSON.stringify({ name, startingBalance }) }); ACC_ID = r.id; }
  catch (e) { return alert('Not created: ' + e.message); }
  closeNewAccount(); await refresh(true);
  togglePanel('settings');
}

// ══ START ════════════════════════════════════════════════════════════════
document.addEventListener('click', e => { if (!e.target.closest('#user')) $('user').classList.remove('open'); });
window.addEventListener('resize', () => { clearTimeout(window._rt); window._rt = setTimeout(drawChart, 200); });
setupChartEvents();
(async () => {
  try { ME = (await api('/api/auth/me')).user; } catch (e) { return; }
  if (!isManager()) MODE = 'paper';
  renderUserMenu();
  try { await loadCities(); } catch (e) { console.warn('cities', e); }
  await refresh(true);
  setInterval(() => refresh(false), 20000);
  setInterval(() => { if ((ACTIVE === 'scanner' || DRAWER === 'scanner') && Date.now() - SCANNER_AT > 5 * 60e3) loadScanner(body()); }, 60000);
})();
