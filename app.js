// HL Swing: live Hyperliquid swing-setup screener.
// Data: Hyperliquid public API only (no keys). Prices stream over WebSocket every second;
// 4h candles load through a rate limiter, are cached in IndexedDB, and refresh when each 4h candle closes.
import { analyze, thesis, fmtPrice, GRADES, H4, DAY, MIN_BARS } from './engine.js';
import { drawChart } from './chart.js';

const API = 'https://api.hyperliquid.xyz/info';
const WS_URL = 'wss://api.hyperliquid.xyz/ws';
const HISTORY_DAYS = 50;
const KEEP_BARS = 320;
const REST_BUDGET = 800; // weight per rolling minute; Hyperliquid allows 1200 per IP, the rest is headroom for your other HL apps
const SET_KEY = 'hlswing.settings.v1';

const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const etClock = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit' });
const etShort = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const usd = (v, d = 2) => (v < 0 ? '-$' : '$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (v, d = 1) => (v >= 0 ? '+' : '') + (v * 100).toFixed(d) + '%';

// ---------- settings ----------
const S = { risk: 25, minVol: 3e6, type: 'all', side: 'both', minGrade: 'C', q: '' };
try { Object.assign(S, JSON.parse(localStorage.getItem(SET_KEY) || '{}')); } catch { /* private mode */ }
S.q = '';
function saveSettings() { try { const { q, ...keep } = S; localStorage.setItem(SET_KEY, JSON.stringify(keep)); } catch { /* ignore */ } }

// ---------- state ----------
const M = new Map(); // coin -> market
let dexes = [''];
let booted = false;
let mode = 'connecting';

// ---------- REST with a rolling weight budget ----------
const spent = [];
let pauseUntil = 0;
function usedWeight(now = Date.now()) {
  while (spent.length && now - spent[0][0] > 60000) spent.shift();
  let u = 0; for (const x of spent) u += x[1];
  return u;
}
async function take(w) {
  for (;;) {
    const now = Date.now();
    const used = usedWeight(now);
    if (now >= pauseUntil && used + w <= REST_BUDGET) { spent.push([now, w]); return; }
    const wait = now < pauseUntil ? pauseUntil - now : 60000 - (now - spent[0][0]) + 25;
    await sleep(Math.min(Math.max(wait, 100), 3000));
  }
}
async function post(body, w = 20) {
  for (let i = 0; i < 4; i++) {
    await take(w);
    try {
      const r = await fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r.status === 429) { pauseUntil = Date.now() + 15000 * (i + 1); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      if (i === 3) throw e;
      await sleep(1500 * (i + 1));
    }
  }
  throw new Error('Rate limited');
}

// ---------- IndexedDB candle cache ----------
let db = null;
function idbOpen() {
  return new Promise(res => {
    try {
      const r = indexedDB.open('hlswing', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('candles');
      r.onsuccess = () => { db = r.result; res(); };
      r.onerror = () => res();
    } catch { res(); }
  });
}
function idbAll() {
  return new Promise(res => {
    if (!db) return res([]);
    try {
      const out = [];
      const req = db.transaction('candles').objectStore('candles').openCursor();
      req.onsuccess = () => { const c = req.result; if (c) { out.push([c.key, c.value]); c.continue(); } else res(out); };
      req.onerror = () => res(out);
    } catch { res([]); }
  });
}
function idbPut(k, v) { if (!db) return; try { db.transaction('candles', 'readwrite').objectStore('candles').put(v, k); } catch { /* quota */ } }

// ---------- markets ----------
function upsertMarket(dex, u, c) {
  const coin = u.name;
  let m = M.get(coin);
  if (!m) { m = { coin, dex, name: coin.includes(':') ? coin.split(':')[1] : coin, bars: null, res: null, live: 0 }; M.set(coin, m); }
  m.meta = { maxLev: u.maxLeverage || 1, szDec: u.szDecimals ?? 2, isolated: !!u.onlyIsolated || /isolated|nocross/i.test(u.marginMode || ''), delisted: !!u.isDelisted };
  m.ctx = { funding: +c.funding || 0, vol24: +c.dayNtlVlm || 0, impact: (c.impactPxs || []).map(Number), mark: +c.markPx, prevDay: +c.prevDayPx };
  const mid = seen.get(coin) || +c.midPx || +c.markPx;
  if (!(m.live > 0) && mid > 0) m.live = mid;
}
const seen = new Map(); // latest streamed price for every coin, even ones not loaded yet
const universe = () => { const out = []; for (const m of M.values()) if (!m.meta.delisted && m.ctx.vol24 >= S.minVol) out.push(m); return out; };
const activeDexes = () => [...new Set(universe().map(m => m.dex))];

let dexesOk = false, ctxOk = false;
async function loadDexes() {
  try { const pd = await post({ type: 'perpDexs' }); dexes = pd.map(d => (d ? d.name : '')); dexesOk = true; }
  catch (e) { console.warn('perpDexs', e); }
}
async function refreshCtx(all) {
  let ok = true;
  for (const d of all ? dexes : activeDexes()) {
    try {
      const [meta, ctxs] = await post(d ? { type: 'metaAndAssetCtxs', dex: d } : { type: 'metaAndAssetCtxs' });
      meta.universe.forEach((u, i) => { if (ctxs[i]) upsertMarket(d, u, ctxs[i]); });
    } catch (e) { ok = false; console.warn('ctx', d, e); }
  }
  if (all && ok && dexesOk) ctxOk = true;
}
// Runs every minute: retries anything that failed at startup (rate limits, offline), refreshes funding and volume.
async function periodic() {
  if (!dexesOk) await loadDexes();
  await refreshCtx(!ctxOk);
  syncSubs();
  for (const m of universe()) if (!m.bars && !pending.has(m.coin) && !(m.failed >= 3)) enqueue(m);
  render();
}

// ---------- candles ----------
const pending = new Set();
let fetching = 0;
function enqueue(m) { pending.add(m.coin); pump(); }
function nextMarket() {
  let best = null, bestKey = -Infinity;
  for (const coin of pending) {
    const m = M.get(coin);
    if (!m || m.ctx.vol24 < S.minVol) { pending.delete(coin); continue; }
    // never-loaded first (by volume), then refreshes by current score, then volume
    const key = (m.bars ? 0 : 2e13) + (m.bars ? (m.res?.best?.score || 0) * 1e10 : 0) + Math.min(m.ctx.vol24, 9e9);
    if (key > bestKey) { bestKey = key; best = m; }
  }
  if (best) pending.delete(best.coin);
  return best;
}
function pump() {
  while (fetching < 2 && pending.size) {
    const m = nextMarket();
    if (!m) break;
    fetching++;
    loadCandles(m)
      .catch(e => { console.warn('candles', m.coin, e); m.failed = (m.failed || 0) + 1; if (m.failed < 3) setTimeout(() => enqueue(m), 30000); })
      .finally(() => { fetching--; updateScan(); pump(); });
  }
  updateScan();
}
async function loadCandles(m) {
  const now = Date.now();
  let start = now - HISTORY_DAYS * DAY, keepOld = false;
  if (m.bars?.length >= MIN_BARS) {
    const t = m.bars[m.bars.length - 2].t; // last closed bar we have
    if (now - t < (HISTORY_DAYS - 2) * DAY) { start = t; keepOld = true; }
  }
  const n = Math.ceil((now - start) / H4) + 1;
  const raw = await post({ type: 'candleSnapshot', req: { coin: m.coin, interval: '4h', startTime: start, endTime: now } }, 20 + Math.ceil(n / 60));
  const fresh = raw.map(b => ({ t: b.t, o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v }));
  if (!fresh.length) throw new Error('no candles');
  m.bars = merge(keepOld ? m.bars : null, fresh);
  m.fetchedAt = now; m.stale = false; m.failed = 0;
  applyLive(m, now);
  analyzeOne(m);
  idbPut(m.coin, { at: now, b: m.bars.map(b => [b.t, b.o, b.h, b.l, b.c, b.v]) });
  if (!rows.has(m.coin)) scheduleRender(); // a newly graded market joins the list right away
}
let renderT = 0;
function scheduleRender() { if (!renderT) renderT = setTimeout(() => { renderT = 0; render(); }, 600); }
function merge(old, fresh) {
  if (!old?.length) return fresh.slice(-KEEP_BARS);
  const map = new Map(old.map(b => [b.t, b]));
  for (const b of fresh) map.set(b.t, b);
  return [...map.values()].sort((a, b) => a.t - b.t).slice(-KEEP_BARS);
}

// Keep the forming 4h candle in step with the live price; roll to a new candle at each 4h boundary.
function applyLive(m, now = Date.now()) {
  const B = m.bars;
  if (!B?.length || !(m.live > 0)) return;
  const cur = Math.floor(now / H4) * H4;
  let lb = B[B.length - 1];
  if (lb.t < cur) {
    if (lb.t === cur - H4 && !m.stale) {
      B.push({ t: cur, o: lb.c, h: m.live, l: m.live, c: m.live, v: 0 });
      if (B.length > KEEP_BARS) B.shift();
      lb = B[B.length - 1];
    } else { m.stale = true; return; }
  }
  lb.c = m.live;
  if (m.live > lb.h) lb.h = m.live;
  if (m.live < lb.l) lb.l = m.live;
}

function analyzeOne(m) {
  if (!m.bars || m.stale) return;
  const prev = m.res?.best?.grade;
  m.res = analyze({ coin: m.coin, dex: m.dex, bars: m.bars, price: m.live, ctx: m.ctx });
  m.anPx = m.live; m.anT = m.bars[m.bars.length - 1].t;
  const s = m.res.best;
  if (booted && s?.grade === 'A' && prev && prev !== 'A' && passType(m) && (S.side === 'both' || S.side === s.dir)) toast(`${m.name} ${s.dir} just graded A`);
}

// ---------- live prices ----------
// fastAssetCtxs: one subscription covers every market on every exchange, about one frame a second.
// Each frame is base64 + raw DEFLATE JSON: the first is a snapshot, later ones carry only changed prices.
// (allMids is the fallback for browsers without DecompressionStream; Hyperliquid throttles it to ~12s.)
const FAST = typeof DecompressionStream === 'function';
let ws = null, wsBackoff = 0, lastMsg = 0, pinger = 0, subs = new Set(), chain = Promise.resolve();
let lastPoll = 0, polling = false, lastPollOk = 0;
async function inflate(b64) {
  const bin = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
  const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return JSON.parse(await new Response(stream).text());
}
function connectWS() {
  if (ws && ws.readyState <= 1) return;
  try { ws = new WebSocket(WS_URL); } catch { ws = null; return; }
  subs = new Set();
  ws.onopen = () => {
    wsBackoff = 0;
    if (FAST) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'fastAssetCtxs' } }));
    else syncSubs();
    clearInterval(pinger);
    pinger = setInterval(() => { if (ws?.readyState === 1) ws.send('{"method":"ping"}'); }, 30000);
  };
  ws.onmessage = e => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.channel === 'fastAssetCtxs' && typeof msg.data === 'string') {
      const data = msg.data; // decode in arrival order so an older frame never overwrites a newer price
      chain = chain.then(() => inflate(data)).then(applyFast).catch(err => console.warn('fastAssetCtxs', err));
    } else if (msg.channel === 'allMids' && msg.data?.mids) { lastMsg = Date.now(); applyMids(msg.data.mids); }
  };
  ws.onclose = () => {
    clearInterval(pinger); ws = null;
    if (!document.hidden) { wsBackoff = Math.min(wsBackoff + 1, 5); setTimeout(connectWS, 1000 * 2 ** wsBackoff); }
  };
}
function syncSubs() { // allMids fallback needs one subscription per exchange
  if (FAST || ws?.readyState !== 1) return;
  for (const d of activeDexes()) {
    if (subs.has(d)) continue;
    ws.send(JSON.stringify({ method: 'subscribe', subscription: d ? { type: 'allMids', dex: d } : { type: 'allMids' } }));
    subs.add(d);
  }
}
function applyFast(d) {
  lastMsg = Date.now();
  for (const k in d) {
    const mid = +d[k].midPx;
    if (mid > 0) seen.set(k, mid);
    const m = M.get(k);
    if (!m) continue;
    if (mid > 0) m.live = mid;
    else if (!(m.live > 0) && +d[k].markPx > 0) m.live = +d[k].markPx;
  }
}
function applyMids(mids) { for (const k in mids) { const v = +mids[k]; if (!(v > 0)) continue; seen.set(k, v); const m = M.get(k); if (m) m.live = v; } }
async function pollMids() {
  polling = true; lastPoll = Date.now();
  try {
    for (const d of activeDexes()) applyMids(await post(d ? { type: 'allMids', dex: d } : { type: 'allMids' }, 2));
    lastPollOk = Date.now();
  } catch (e) { console.warn('poll', e); } finally { polling = false; }
}
function setMode(next) {
  if (mode === next) return;
  mode = next;
  $('live').dataset.mode = next;
}

// ---------- main loop ----------
let tickN = 0, lastBoundary = 0;
function tick() {
  const now = Date.now();
  if (now - lastMsg < 6000) setMode('live');
  else {
    if (!polling && now - lastPoll >= 2000) pollMids();
    setMode(now - lastPollOk < 8000 ? 'polling' : (booted && now - Math.max(lastMsg, lastPollOk) > 15000 ? 'offline' : mode));
  }
  const curB = Math.floor(now / H4) * H4;
  if (curB !== lastBoundary) {
    if (lastBoundary) setTimeout(() => { for (const m of universe()) enqueue(m); }, 90000); // let Hyperliquid finalize the closed candle
    lastBoundary = curB;
  }
  for (const m of universe()) {
    if (!m.bars || m.stale || !(m.live > 0)) continue;
    applyLive(m, now);
    if (m.live !== m.anPx || m.bars[m.bars.length - 1].t !== m.anT) analyzeOne(m);
  }
  const t = etClock.format(now) + ' ET';
  $('clock').textContent = mode === 'live' ? `Live · ${t}` : mode === 'polling' ? `Polling · ${t}` : mode === 'offline' ? 'Offline' : 'Connecting';
  tickN++;
  if (tickN % 15 === 0) render(); else patchAll();
  if (openCoin) patchSheet();
}

// ---------- list ----------
const rows = new Map();
const ROW_HTML = '<span class="g"></span><span><span class="l1"><span class="sym"></span><span class="dex"></span><span class="dir"></span></span><span class="l2"></span></span><span class="right"><span class="px num"></span><span class="chg num"></span></span>';
const minScore = () => (GRADES.find(g => g[0] === S.minGrade) || GRADES[2])[1];
const passType = m => S.type === 'all' || (S.type === 'crypto' ? m.dex === '' : m.dex !== '');
const pick = m => (m.res?.setups || []).find(s => S.side === 'both' || s.dir === S.side) || null;
const stCls = st => (st === 'In zone' ? 'in' : st === 'Near' ? 'near' : 'wait');

function listItems() {
  const q = S.q.trim().toUpperCase();
  const out = [];
  for (const m of universe()) {
    if (!passType(m)) continue;
    const s = pick(m);
    if (q) { if (m.name.toUpperCase().includes(q) || m.coin.toUpperCase().includes(q)) out.push({ m, s }); continue; }
    if (s && s.score >= minScore()) out.push({ m, s });
  }
  out.sort((a, b) => (b.s?.score ?? -1) - (a.s?.score ?? -1) || b.m.ctx.vol24 - a.m.ctx.vol24);
  return out;
}

function patchRow(el, m, s) {
  const q = el._q || (el._q = {
    g: el.querySelector('.g'), sym: el.querySelector('.sym'), dex: el.querySelector('.dex'), dir: el.querySelector('.dir'),
    l2: el.querySelector('.l2'), px: el.querySelector('.px'), chg: el.querySelector('.chg'),
  });
  const grade = s ? s.grade : '-';
  q.g.textContent = grade;
  q.g.className = 'g' + (s && grade !== '-' ? ' g' + grade : '');
  q.sym.textContent = m.name;
  q.dex.textContent = m.dex; q.dex.hidden = !m.dex;
  q.dir.textContent = s ? s.dir.toUpperCase() : '';
  q.dir.className = 'dir ' + (s ? s.dir : '');
  const status = m.stale ? 'Updating' : s ? s.status : '';
  const l2 = !m.bars ? 'Loading candles' : !s ? (m.res?.ok === false ? m.res.reason : 'No setup right now')
    : `<span class="st ${stCls(status)}">${esc(status)}</span> · ${esc(s.label)} · R:R ${s.rr.toFixed(1)}`;
  if (el._l2 !== l2) { q.l2.innerHTML = s ? l2 : esc(l2); el._l2 = l2; }
  if (m.live !== el._px) {
    if (el._px) {
      q.px.classList.remove('up', 'dn'); void q.px.offsetWidth;
      q.px.classList.add(m.live > el._px ? 'up' : 'dn');
      clearTimeout(el._ft); el._ft = setTimeout(() => q.px.classList.remove('up', 'dn'), 700);
    }
    el._px = m.live;
    q.px.textContent = fmtPrice(m.live);
    const ch = m.ctx.prevDay > 0 ? m.live / m.ctx.prevDay - 1 : 0;
    q.chg.textContent = pct(ch);
    q.chg.className = 'chg num ' + (ch >= 0 ? 'pos' : 'neg');
  }
  el.classList.toggle('none', !s);
  el.setAttribute('aria-label', `${m.name}${m.dex ? ' ' + m.dex : ''}, grade ${grade}${s ? ', ' + s.dir + ', ' + s.label + ', ' + status : ''}, price ${fmtPrice(m.live)}`);
}

function render() {
  const items = listItems();
  const list = $('list');
  const keep = new Set();
  items.forEach((it, i) => {
    let el = rows.get(it.m.coin);
    if (!el) { el = document.createElement('button'); el.className = 'row'; el.dataset.coin = it.m.coin; el.innerHTML = ROW_HTML; rows.set(it.m.coin, el); }
    patchRow(el, it.m, it.s);
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
    keep.add(it.m.coin);
  });
  for (const [coin, el] of rows) if (!keep.has(coin)) { el.remove(); rows.delete(coin); }

  // counts across the type and side filter, ignoring the grade filter
  const c = { A: 0, B: 0, C: 0 };
  let total = 0;
  for (const m of universe()) { if (!passType(m)) continue; total++; const s = pick(m); if (s && c[s.grade] != null) c[s.grade]++; }
  $('counts').innerHTML = total ? `<b>A ${c.A}</b> · B ${c.B} · C ${c.C} <span>of ${total}</span>` : 'Loading markets';

  const empty = $('empty');
  if (items.length) empty.hidden = true;
  else {
    empty.hidden = false;
    const loading = universe().some(m => !m.bars);
    if (S.q.trim()) {
      const q = S.q.trim().toUpperCase();
      const below = [...M.values()].find(m => m.name.toUpperCase().includes(q) && m.ctx.vol24 < S.minVol);
      empty.textContent = below ? `${below.name} trades ${usd(below.ctx.vol24, 0)} a day, under your scan filter. Lower it in settings to include it.` : 'No market matches that search.';
    } else empty.textContent = loading ? 'Grading markets. The first load takes a few minutes while candles download; prices are already live.' : 'No setups at this grade right now. Try A to C, or both sides.';
  }
  updateScan();
}
function patchAll() { for (const [coin, el] of rows) { const m = M.get(coin); if (m) patchRow(el, m, pick(m)); } }

function updateScan() {
  const U = universe();
  const done = U.filter(m => m.bars && !m.stale).length;
  const bar = $('scanBar');
  bar.querySelector('i').style.width = U.length ? (done / U.length * 100).toFixed(1) + '%' : '0';
  bar.classList.toggle('done', !U.length || (done === U.length && !pending.size && !fetching));
  const wait = Math.ceil((pauseUntil - Date.now()) / 1000);
  $('scanText').textContent = wait > 0 ? `Hyperliquid rate limit, retrying in ${wait}s`
    : !U.length ? '' : done < U.length ? `Grading ${done} of ${U.length}` : pending.size || fetching ? 'Refreshing candles' : 'All graded';
}

// ---------- detail sheet ----------
let openCoin = null, openKey = null, sheetEls = null;
const SHEET_HTML = `
<div class="hero"><span class="g" data-k="g"></span><div><div class="big num" data-k="px"></div><div class="sub num" data-k="sub"></div></div></div>
<div class="status" data-k="status"></div>
<div class="plan">
  <div class="cell"><small>Entry</small><b class="num" data-k="entry"></b><i class="num" data-k="entryD"></i></div>
  <div class="cell stop"><small>Stop</small><b class="num" data-k="stop"></b><i class="num" data-k="stopD"></i></div>
  <div class="cell tgt"><small>Target</small><b class="num" data-k="target"></b><i class="num" data-k="targetD"></i></div>
</div>
<canvas class="chart" data-k="chart" role="img" aria-label="4 hour chart with entry, stop and target"></canvas>
<h3>Size it</h3>
<div class="size">
  <div class="riskin"><label for="riskIn">Risk per trade ($)</label><input id="riskIn" type="number" inputmode="decimal" min="1" step="1"></div>
  <div class="cell"><small>Size</small><b class="num" data-k="size"></b><i class="num" data-k="notional"></i></div>
  <div class="cell"><small>Reward vs risk</small><b class="num" data-k="rr"></b><i data-k="rrSub"></i></div>
  <div class="cell stop"><small>Max loss</small><b class="num" data-k="loss"></b><i>if the stop hits</i></div>
  <div class="cell tgt"><small>Target gain</small><b class="num" data-k="gain"></b><i>before fees</i></div>
  <div class="cell"><small>Funding per day</small><b class="num" data-k="fund"></b><i data-k="fundSub"></i></div>
  <div class="cell"><small>Margin at max leverage</small><b class="num" data-k="margin"></b><i data-k="marginSub"></i></div>
</div>
<h3>Why this grade</h3>
<div class="bars" data-k="bars"></div>
<h3>Thesis</h3>
<p class="thesis" data-k="thesis"></p>
<ul class="flags" data-k="flags"></ul>
<div data-k="altsWrap"><h3>Other setups on this market</h3><div class="alts" data-k="alts"></div></div>
<div class="acts"><a class="btn" data-k="hl" target="_blank" rel="noopener">Open on Hyperliquid</a><button class="btn pri" data-k="copy">Copy plan</button></div>`;

function openSheet(coin) {
  const m = M.get(coin);
  const s = m && pick(m);
  if (!m || !m.res) return;
  openCoin = coin; openKey = s ? s.dir + s.type : null;
  const body = $('sheetBody');
  body.innerHTML = SHEET_HTML;
  sheetEls = {};
  for (const el of body.querySelectorAll('[data-k]')) sheetEls[el.dataset.k] = el;
  const ri = $('riskIn');
  ri.value = S.risk;
  ri.addEventListener('input', () => { const v = +ri.value; if (v > 0) { S.risk = v; saveSettings(); patchSheet(); } });
  sheetEls.copy.addEventListener('click', copyPlan);
  sheetEls.alts.addEventListener('click', e => { const b = e.target.closest('[data-key]'); if (b) { openKey = b.dataset.key; patchSheet(); $('sheet').scrollTo({ top: 0, behavior: 'smooth' }); } });
  sheetEls.hl.href = `https://app.hyperliquid.xyz/trade/${m.coin}`;
  $('sheet').classList.add('open');
  $('sheet').scrollTop = 0;
  document.documentElement.style.overflow = 'hidden';
  patchSheet();
}
function closeSheet() { $('sheet').classList.remove('open'); openCoin = null; sheetEls = null; document.documentElement.style.overflow = ''; }

function currentSetup(m) {
  const set = m.res?.setups || [];
  return set.find(s => s.dir + s.type === openKey) || null;
}
function sizing(m, s) {
  const per = Math.abs(s.entry - s.stop);
  const f = 10 ** m.meta.szDec;
  const size = Math.floor(S.risk / per * f) / f;
  const notional = size * s.entry;
  return {
    size, notional, loss: size * per, gain: size * Math.abs(s.target - s.entry),
    fundDay: notional * m.ctx.funding * 24 * (s.dir === 'long' ? 1 : -1), // positive = you pay
    margin: notional / m.meta.maxLev,
  };
}

function patchSheet() {
  const m = M.get(openCoin);
  if (!m || !sheetEls) return;
  const E = sheetEls;
  let s = currentSetup(m);
  const gone = !s && openKey;
  if (!s) s = pick(m) || m.res?.best || null;
  $('sheetTitle').textContent = `${m.name}${m.dex ? ' · ' + m.dex : ''}${s ? ' · ' + s.dir.toUpperCase() : ''}`;
  E.px.textContent = fmtPrice(m.live);
  const ch = m.ctx.prevDay > 0 ? m.live / m.ctx.prevDay - 1 : 0;
  E.sub.innerHTML = `<span class="${ch >= 0 ? 'pos' : 'neg'}">${pct(ch)}</span> 24h · ${usd(m.ctx.vol24 / 1e6, 1)}M volume · funding ${(m.ctx.funding * 24 * 365 * 100).toFixed(0)}% APR`;
  if (!s) {
    E.g.textContent = '-'; E.g.className = 'g';
    E.status.textContent = m.stale ? 'Updating candles.' : 'No setup on this market right now.';
    for (const k of ['entry', 'stop', 'target', 'entryD', 'stopD', 'targetD', 'size', 'notional', 'rr', 'rrSub', 'loss', 'gain', 'fund', 'fundSub', 'margin', 'marginSub', 'thesis']) E[k].textContent = '';
    E.bars.innerHTML = ''; E.flags.innerHTML = ''; E.altsWrap.hidden = true;
    drawChart(E.chart, m.bars, null);
    return;
  }
  E.g.textContent = s.grade; E.g.className = 'g' + (s.grade !== '-' ? ' g' + s.grade : '');
  const long = s.dir === 'long';
  const away = s.entry / m.live - 1;
  const st = m.stale ? 'Updating candles; numbers may be stale.'
    : s.status === 'In zone' ? `In the entry zone now. ${long ? 'Long' : 'Short'} at market, or rest a limit near ${fmtPrice(s.entry)}.`
    : `${Math.abs(away * 100).toFixed(2)}% ${away < 0 ? 'below' : 'above'} price. Waiting for a ${long ? 'pullback' : 'bounce'} to ${fmtPrice(s.entry)}.`;
  E.status.textContent = (gone ? 'The setup you opened is no longer valid; showing the current best. ' : '') + `${s.label}, score ${s.score}. ${st}`;
  E.entry.textContent = fmtPrice(s.entry); E.entryD.textContent = s.status === 'In zone' ? 'at market' : pct(away, 2) + ' away';
  E.stop.textContent = fmtPrice(s.stop); E.stopD.textContent = pct(s.stop / s.entry - 1, 2);
  E.target.textContent = fmtPrice(s.target); E.targetD.textContent = pct(s.target / s.entry - 1, 2);
  const z = sizing(m, s);
  E.size.textContent = z.size > 0 ? `${z.size.toLocaleString('en-US', { maximumFractionDigits: m.meta.szDec })} ${m.name}` : 'Under min size';
  E.notional.textContent = z.size > 0 ? `${usd(z.notional)} notional` : `Raise risk above ${usd(Math.abs(s.entry - s.stop) / 10 ** m.meta.szDec)}`;
  E.rr.textContent = s.rr.toFixed(2) + 'R';
  E.rrSub.textContent = 'to ' + s.targetLabel.replace(/^the |^a /, '');
  E.loss.textContent = usd(-z.loss); E.gain.textContent = '+' + usd(z.gain);
  E.fund.textContent = (z.fundDay > 0 ? '-' : '+') + usd(Math.abs(z.fundDay));
  E.fund.className = 'num ' + (z.fundDay > 0 ? 'neg' : 'pos');
  E.fundSub.textContent = z.fundDay > 0 ? 'you pay to hold' : 'you earn to hold';
  E.margin.textContent = usd(z.margin); E.marginSub.textContent = `${m.meta.maxLev}x max`;
  E.bars.innerHTML = s.factors.map(f => `<div class="f${f.pts < 0 ? ' pen' : ''}"><span>${esc(f.label)}</span><span class="num">${f.pts < 0 ? Math.round(f.pts) : Math.round(f.pts) + ' / ' + f.max}</span><div class="track"><i style="width:${f.pts < 0 ? Math.min(100, -f.pts / 15 * 100) : (f.pts / f.max * 100).toFixed(0)}%"></i></div></div>`).join('');
  E.thesis.textContent = thesis(m.res, s);
  const flags = [];
  if (m.dex) flags.push(`HIP-3 market on the ${m.dex} exchange. The underlying can close nights and weekends, so holding through a close carries gap risk.`);
  if (m.meta.isolated) flags.push('Isolated margin only on this market.');
  if (s.crowded) flags.push('Funding is crowded against this side, over 30% APR beyond normal.');
  if (s.extended) flags.push('Extended: price is more than 2.5 daily ATRs from the 20-day EMA, so a chase here carries extra risk.');
  E.flags.innerHTML = flags.map(f => `<li>${esc(f)}</li>`).join('');
  const alts = (m.res.setups || []).filter(x => x !== s);
  E.altsWrap.hidden = !alts.length;
  E.alts.innerHTML = alts.map(x => `<button data-key="${esc(x.dir + x.type)}"><span><b class="dir ${x.dir}">${x.dir.toUpperCase()}</b> ${esc(x.label)}</span><span class="num">${x.grade} · ${x.score}</span></button>`).join('');
  drawChart(E.chart, m.bars, s);
}

async function copyPlan() {
  const m = M.get(openCoin);
  const s = m && (currentSetup(m) || pick(m));
  if (!s) return;
  const z = sizing(m, s);
  const text = [
    `${m.name}${m.dex ? ` (${m.dex})` : ''} ${s.dir.toUpperCase()} · ${s.label} · Grade ${s.grade} (${s.score})`,
    `Entry ${fmtPrice(s.entry)} · Stop ${fmtPrice(s.stop)} · Target ${fmtPrice(s.target)} · R:R ${s.rr.toFixed(2)}`,
    `Risk ${usd(S.risk, 0)}: ${z.size} ${m.name} (${usd(z.notional)}) · max loss ${usd(z.loss)} · target +${usd(z.gain)}`,
    `Thesis: ${thesis(m.res, s)}`,
    `${etShort.format(Date.now())} ET · price ${fmtPrice(m.live)}`,
  ].join('\n');
  try { await navigator.clipboard.writeText(text); toast('Plan copied'); } catch { toast('Copy blocked by the browser'); }
}

// ---------- settings sheet ----------
function openSettings() {
  $('setRisk').value = S.risk;
  $('setVol').value = String(S.minVol);
  $('setInfo').textContent = `${M.size} markets on Hyperliquid · ${universe().length} in your scan · REST weight used ${usedWeight()} of 1200 per minute`;
  $('settings').classList.add('open');
  document.documentElement.style.overflow = 'hidden';
}
function closeSettings() { $('settings').classList.remove('open'); document.documentElement.style.overflow = openCoin ? 'hidden' : ''; }

// ---------- toast ----------
let toastT = 0;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3200); }

// ---------- UI wiring ----------
function bindSeg(id, key) {
  const seg = $(id);
  for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === S[key]));
  seg.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    S[key] = b.dataset.v; saveSettings();
    for (const x of seg.querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
    render();
  });
}
function bindUI() {
  bindSeg('segType', 'type');
  bindSeg('segSide', 'side');
  const g = $('minGrade');
  g.value = S.minGrade;
  g.addEventListener('change', () => { S.minGrade = g.value; saveSettings(); render(); });
  $('q').addEventListener('input', e => { S.q = e.target.value; render(); });
  $('list').addEventListener('click', e => { const r = e.target.closest('.row'); if (r) openSheet(r.dataset.coin); });
  $('closeSheet').addEventListener('click', closeSheet);
  $('openSettings').addEventListener('click', openSettings);
  $('closeSettings').addEventListener('click', closeSettings);
  $('setRisk').addEventListener('input', e => { const v = +e.target.value; if (v > 0) { S.risk = v; saveSettings(); } });
  $('setVol').addEventListener('change', e => {
    S.minVol = +e.target.value; saveSettings();
    syncSubs();
    for (const m of universe()) if (!m.bars || m.stale) enqueue(m);
    render();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { if ($('settings').classList.contains('open')) closeSettings(); else if (openCoin) closeSheet(); } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { try { ws?.close(); } catch { /* ignore */ } }
    else { connectWS(); refreshCtx(false).then(() => { syncSubs(); tick(); }); }
  });
  window.addEventListener('resize', () => { if (openCoin) patchSheet(); });
}

// ---------- boot ----------
async function boot() {
  bindUI();
  render();
  connectWS(); // prices start streaming while markets and candles load
  setInterval(tick, 1000);
  await idbOpen();
  await loadDexes();
  await refreshCtx(true);
  const cur = Math.floor(Date.now() / H4) * H4;
  for (const [coin, v] of await idbAll()) {
    const m = M.get(coin);
    if (!m || !v?.b?.length) continue;
    m.bars = v.b.map(([t, o, h, l, c, vv]) => ({ t, o, h, l, c, v: vv }));
    m.fetchedAt = v.at || 0;
    if (m.bars[m.bars.length - 1].t < cur - H4) {
      m.stale = true; // show the cached grade until fresh candles arrive
      m.res = analyze({ coin, dex: m.dex, bars: m.bars, price: m.bars[m.bars.length - 1].c, ctx: m.ctx });
    } else { applyLive(m); analyzeOne(m); }
  }
  for (const m of universe()) if (!m.bars || m.stale || (m.fetchedAt || 0) < cur) enqueue(m);
  lastBoundary = cur;
  syncSubs();
  booted = true;
  render();
  setInterval(periodic, 60000);
}
boot();
