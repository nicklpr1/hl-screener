// HL Swing: live Hyperliquid swing-setup screener.
// Data: Hyperliquid public API only (no keys). Prices stream over WebSocket every second;
// 4h candles load through a rate limiter, are cached in IndexedDB, and refresh when each 4h candle closes.
import { analyze, thesis, fmtPrice, GRADES, H4, DAY, MIN_BARS } from './engine.js';
import { drawChart } from './chart.js';
import { newTrade, checkTick, checkBars, resolveFill, isTaken, shouldTake, stats, pnlAt, realistic } from './trades.js';
import { replayGap, MAX_GAP } from './replay.js';
import { about, assetName, logoSources, monogram, hueOf, cgIdOf, slimCg, slimInfo, unitOf, DEX_NAMES } from './info.js';
import { createTerminal } from './terminal.js';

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
const money = v => (v < 0 ? '-$' : '+$') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtR = r => (r < 0 ? '' : '+') + r.toFixed(2) + 'R';
const dur = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
const durShort = ms => { const m = Math.max(0, Math.floor(ms / 60000)); return m >= 2880 ? `${Math.floor(m / 1440)}d` : m >= 60 ? `${Math.floor(m / 60)}h` : `${m}m`; };
const signCls = v => (v < 0 ? 'neg' : 'pos');

// ---------- settings ----------
const S = { risk: 25, minVol: 3e6, type: 'all', side: 'both', minGrade: 'C', q: '', tab: 'scr' };
try { Object.assign(S, JSON.parse(localStorage.getItem(SET_KEY) || '{}')); } catch { /* private mode */ }
S.q = '';
function saveSettings() { try { const { q, ...keep } = S; localStorage.setItem(SET_KEY, JSON.stringify(keep)); } catch { /* ignore */ } }

// ---------- state ----------
const M = new Map(); // coin -> market
let dexes = [''];
const dexFull = {}; // dex -> display name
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
      const r = indexedDB.open('hlswing', 2); // v2 adds the trades store; candles are kept
      r.onupgradeneeded = () => { const d = r.result; for (const s of ['candles', 'trades']) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s); };
      r.onsuccess = () => { db = r.result; res(); };
      r.onerror = () => res();
      r.onblocked = () => res();
    } catch { res(); }
  });
}
function idbAll(store = 'candles') {
  return new Promise(res => {
    if (!db) return res([]);
    try {
      const out = [];
      const req = db.transaction(store).objectStore(store).openCursor();
      req.onsuccess = () => { const c = req.result; if (c) { out.push([c.key, c.value]); c.continue(); } else res(out); };
      req.onerror = () => res(out);
    } catch { res([]); }
  });
}
function idbPut(k, v, store = 'candles') { if (!db) return; try { db.transaction(store, 'readwrite').objectStore(store).put(v, k); } catch { /* quota */ } }
function idbDel(k, store) { if (!db) return; try { db.transaction(store, 'readwrite').objectStore(store).delete(k); } catch { /* ignore */ } }

// ---------- watch time (for replaying what the app missed) ----------
const WATCH_KEY = 'hlswing.watch.v1';
const REPLAY_MIN_GAP = 180e3; // shorter pauses (switching apps) aren't replayed; open trades' exits are still caught
let watchedUntil = 0;
function readWatch() { try { return JSON.parse(localStorage.getItem(WATCH_KEY) || 'null'); } catch { return null; } }
function persistWatch() {
  if (!watchedUntil) return;
  const px = {};
  for (const m of universe()) if (m.live > 0) px[m.coin] = m.live;
  try { localStorage.setItem(WATCH_KEY, JSON.stringify({ at: watchedUntil, px })); } catch { /* ignore */ }
}

// ---------- paper trades ----------
const T = new Map();  // id -> trade
const TC = new Map(); // coin -> trades on that market
let tradesReady = false;
let opened = [], closed = [];
const tradesFor = coin => TC.get(coin) || [];
function indexTrade(t) {
  T.set(t.id, t);
  const a = TC.get(t.coin) || [];
  const i = a.findIndex(x => x.id === t.id);
  if (i >= 0) a[i] = t; else a.push(t);
  TC.set(t.coin, a);
}
function saveTrade(t) {
  indexTrade(t);
  const { catching, catchRetry, ...keep } = t;
  idbPut(t.id, keep, 'trades');
}
function removeTrade(t) {
  T.delete(t.id);
  TC.set(t.coin, tradesFor(t.coin).filter(x => x.id !== t.id));
  idbDel(t.id, 'trades');
}
let replayed = [];
const liveTrades = () => [...T.values()].filter(t => t.status === 'live');
const priceFresh = (now = Date.now()) => now - lastMsg < 6000 || now - lastPollOk < 8000;

// Open a paper trade when a C-or-better setup is in its entry zone and hasn't been taken.
function maybeTake(m) {
  if (!booted || !tradesReady || m.stale || m.replayFrom || !m.res?.ok || !priceFresh()) return;
  const now = Date.now();
  for (const s of m.res.setups) {
    if (!shouldTake(s) || isTaken(tradesFor(m.coin), m.coin, s, now)) continue;
    const t = newTrade(m, s, now, S.risk, thesis(m.res, s));
    if (!t) continue;
    saveTrade(t);
    opened.push(t);
  }
}

// Trades not watched for over 90s (app closed or asleep) are held until 15-minute candles fill the gap.
function markGaps(now = Date.now()) {
  for (const t of T.values()) if (t.status === 'live' && !t.catching && now - t.checkedTo > 90e3) t.catching = true;
}
const M15 = 15 * 60e3;
let catchingUp = false, catchAgain = false, catchT = 0;
function scheduleCatchUp() { clearTimeout(catchT); catchT = setTimeout(catchUp, 1500); }
async function catchUp() {
  if (catchingUp) { catchAgain = true; return; }
  catchingUp = true;
  try {
    const groups = new Map();
    for (const t of T.values()) if (t.status === 'live' && t.catching) { const g = groups.get(t.coin) || []; g.push(t); groups.set(t.coin, g); }
    for (const [coin, list] of groups) {
      const now = Date.now();
      const from = Math.max(Math.min(...list.map(t => t.fillFrom ?? t.checkedTo)) - M15, now - MAX_GAP);
      try {
        const raw = await post({ type: 'candleSnapshot', req: { coin, interval: '15m', startTime: from, endTime: now } }, 20 + Math.ceil((now - from) / M15 / 60));
        const bars = raw.map(b => ({ t: b.t, o: +b.o, h: +b.h, l: +b.l, c: +b.c }));
        for (const t of list) {
          delete t.catching; delete t.catchRetry;
          let cur = t;
          if (t.fillFrom != null) { // a trade the replay found: pin its fill first
            cur = resolveFill(t, bars, M15);
            if (!cur) { removeTrade(t); continue; }
            replayed.push(cur);
            if (cur.status === 'closed') { saveTrade(cur); continue; }
          }
          const done = checkBars(cur, bars, M15);
          if (done) { saveTrade(done); if (t.fillFrom != null) replayed[replayed.length - 1] = done; else closed.push(done); }
          else { cur.checkedTo = now; saveTrade(cur); }
        }
      } catch (e) { console.warn('catch-up', coin, e); for (const t of list) t.catchRetry = true; }
    }
  } finally {
    catchingUp = false;
    if (catchAgain) { catchAgain = false; scheduleCatchUp(); }
  }
  renderTrades();
}

// After a pause of 3+ minutes, every scanned market gets its missed candles replayed once fresh candles arrive.
function startReplay(w) {
  const now = Date.now();
  if (!w?.at || now - w.at < REPLAY_MIN_GAP) return 0;
  const from = Math.max(w.at, now - MAX_GAP);
  let n = 0;
  for (const m of universe()) { m.replayFrom = from; m.replayPx = w.px?.[m.coin] || 0; enqueue(m); n++; }
  return n;
}
function runReplay(m, now) {
  const from = m.replayFrom, px = m.replayPx;
  delete m.replayFrom; delete m.replayPx;
  let got = [];
  try { got = replayGap({ coin: m.coin, dex: m.dex, name: m.name, ctx: m.ctx }, m.bars, from, now, px, tradesFor(m.coin), S.risk, S.minVol); }
  catch (e) { console.warn('replay', m.coin, e); }
  for (const t of got) { t.catching = true; saveTrade(t); }
  if (got.length) scheduleCatchUp();
}
function persistLive() { for (const t of liveTrades()) saveTrade(t); }

// ---------- markets ----------
function upsertMarket(dex, u, c, ai) {
  const coin = u.name;
  let m = M.get(coin);
  if (!m) { m = { coin, dex, name: coin.includes(':') ? coin.split(':')[1] : coin, bars: null, res: null, live: 0 }; M.set(coin, m); }
  m.ai = ai; // index in the exchange's market list: part of the asset number orders use
  m.meta = { maxLev: u.maxLeverage || 1, szDec: u.szDecimals ?? 2, isolated: !!u.onlyIsolated || /isolated|nocross/i.test(u.marginMode || ''), delisted: !!u.isDelisted };
  m.ctx = { funding: +c.funding || 0, vol24: +c.dayNtlVlm || 0, impact: (c.impactPxs || []).map(Number), mark: +c.markPx, prevDay: +c.prevDayPx, oi: +c.openInterest || 0, oracle: +c.oraclePx || 0 };
  const mid = seen.get(coin) || +c.midPx || +c.markPx;
  if (!(m.live > 0) && mid > 0) m.live = mid;
}
const seen = new Map(); // latest streamed price for every coin, even ones not loaded yet
const universe = () => { const out = []; for (const m of M.values()) if (!m.meta.delisted && m.ctx.vol24 >= S.minVol) out.push(m); return out; };
// Exchanges that need prices: every one with a scanned market, plus any with an open trade (its market may be under the volume minimum now)
const tradeDexes = () => new Set(liveTrades().map(t => (t.coin.includes(':') ? t.coin.split(':')[0] : '')));
const activeDexes = () => [...new Set([...universe().map(m => m.dex), ...tradeDexes()])];

let dexesOk = false, ctxOk = false;
async function loadDexes() {
  try {
    const pd = await post({ type: 'perpDexs' });
    dexes = pd.map(d => (d ? d.name : ''));
    for (const d of pd) if (d) dexFull[d.name] = DEX_NAMES[d.name] || d.fullName || d.name;
    dexesOk = true;
  }
  catch (e) { console.warn('perpDexs', e); }
}
async function refreshCtx(all) {
  let ok = true;
  const first = tradeDexes(); // exchanges with open trades load first, so their P&L shows sooner
  for (const d of all ? [...dexes].sort((a, b) => first.has(b) - first.has(a)) : activeDexes()) {
    try {
      const [meta, ctxs] = await post(d ? { type: 'metaAndAssetCtxs', dex: d } : { type: 'metaAndAssetCtxs' });
      meta.universe.forEach((u, i) => { if (ctxs[i]) upsertMarket(d, u, ctxs[i], i); });
    } catch (e) { ok = false; console.warn('ctx', d, e); }
  }
  if (all && ok && dexesOk) ctxOk = true;
}
// Runs every minute: retries anything that failed at startup (rate limits, offline), refreshes funding and volume.
async function periodic() {
  if (liveTrades().some(t => t.catching)) catchUp(); // retry a catch-up that failed
  if (!dexesOk) await loadDexes();
  await refreshCtx(!ctxOk);
  syncSubs();
  for (const m of universe()) if (!m.bars && !pending.has(m.coin) && !(m.failed >= 3)) enqueue(m);
  refreshCg();
  term.periodic();
  render();
}

// ---------- what each asset is ----------
// HIP-3 profiles live in assets.js. Crypto market data comes from CoinGecko's public API, called from your phone:
// one call every 10 minutes for every coin, plus one per coin you open (descriptions, cached for a week).
const CG_API = 'https://api.coingecko.com/api/v3';
const CG_KEY = 'hlswing.cg.v1', CGI_KEY = 'hlswing.cginfo.v1', CGX_KEY = 'hlswing.cgmap.v1';
const CG_EVERY = 10 * 60e3;
const CGD = new Map(); // CoinGecko id -> market data
let cgAt = 0, cgBusy = false, cgPause = 0;
let cgFound = {}; // coin -> { id, at } for coins listed after assets.js was written
let cgInfo = {};  // CoinGecko id -> { at, d, cats, web, x, gen }
const infoBusy = new Set();
const cgIds = () => { const o = {}; for (const k in cgFound) if (cgFound[k].id) o[k] = cgFound[k].id; return o; };
const cgOf = coin => CGD.get(cgIdOf(coin, cgIds())) || null;
function loadCg() {
  try { const c = JSON.parse(localStorage.getItem(CG_KEY) || 'null'); if (c?.rows) { for (const r of c.rows) CGD.set(r.id, r); cgAt = c.at || 0; } } catch { /* ignore */ }
  try { cgFound = JSON.parse(localStorage.getItem(CGX_KEY) || '{}') || {}; } catch { cgFound = {}; }
  try { cgInfo = JSON.parse(localStorage.getItem(CGI_KEY) || '{}') || {}; } catch { cgInfo = {}; }
}
async function cgGet(path) {
  if (Date.now() < cgPause) throw new Error('CoinGecko rate limit, waiting');
  const r = await fetch(CG_API + path, { headers: { accept: 'application/json' } });
  if (r.status === 429) { cgPause = Date.now() + 120e3; throw new Error('CoinGecko rate limit'); }
  if (!r.ok) throw new Error('CoinGecko HTTP ' + r.status);
  return r.json();
}
// New Hyperliquid listings: find the CoinGecko coin with the same symbol and a price within 10%
async function mapNewCoins() {
  const now = Date.now(), todo = [];
  for (const m of M.values()) {
    if (m.dex || m.meta.delisted || cgIdOf(m.coin) || !(m.live > 0)) continue;
    const f = cgFound[m.coin];
    if (f && (f.id || now - f.at < 3 * DAY)) continue;
    todo.push(m);
  }
  if (!todo.length) return;
  const batch = todo.slice(0, 40);
  const syms = [...new Set(batch.map(m => unitOf(m.coin).base.toLowerCase()))];
  const rows = await cgGet(`/coins/markets?vs_currency=usd&per_page=250&symbols=${encodeURIComponent(syms.join(','))}`);
  for (const m of batch) {
    const { base, mult } = unitOf(m.coin), px = m.live / mult;
    const hit = rows.filter(r => r.symbol?.toLowerCase() === base.toLowerCase() && r.current_price > 0)
      .sort((a, b) => Math.abs(a.current_price / px - 1) - Math.abs(b.current_price / px - 1))[0];
    cgFound[m.coin] = { id: hit && Math.abs(hit.current_price / px - 1) < 0.1 ? hit.id : '', at: now };
  }
  try { localStorage.setItem(CGX_KEY, JSON.stringify(cgFound)); } catch { /* ignore */ }
}
async function refreshCg(force = false) {
  if (cgBusy || document.hidden || !ctxOk || (!force && Date.now() - cgAt < CG_EVERY)) return;
  cgBusy = true;
  try {
    try { await mapNewCoins(); } catch (e) { console.warn('coingecko lookup', e.message); }
    const ids = [...new Set(Object.values({ ...cgStatic(), ...cgIds() }))];
    const rows = [];
    for (let i = 0; i < ids.length; i += 250) {
      rows.push(...await cgGet(`/coins/markets?vs_currency=usd&per_page=250&price_change_percentage=7d,30d,1y&ids=${encodeURIComponent(ids.slice(i, i + 250).join(','))}`));
    }
    if (!rows.length) return;
    const keep = rows.map(slimCg);
    CGD.clear();
    for (const r of keep) CGD.set(r.id, r);
    cgAt = Date.now();
    try { localStorage.setItem(CG_KEY, JSON.stringify({ at: cgAt, rows: keep })); } catch { /* ignore */ }
    refreshIdentity();
  } catch (e) { console.warn('coingecko', e.message); } finally { cgBusy = false; }
}
const cgStatic = () => { const o = {}; for (const m of M.values()) { const id = cgIdOf(m.coin); if (id) o[m.coin] = id; } return o; };
async function ensureInfo(id) {
  const c = cgInfo[id];
  if (!id || (c && Date.now() - c.at < 7 * DAY) || infoBusy.has(id)) return;
  infoBusy.add(id);
  try {
    const d = await cgGet(`/coins/${encodeURIComponent(id)}?localization=false&tickers=false&market_data=false&community_data=false&developer_data=false&sparkline=false`);
    cgInfo[id] = { at: Date.now(), ...slimInfo(d) };
    const keys = Object.keys(cgInfo);
    if (keys.length > 80) { keys.sort((a, b) => cgInfo[a].at - cgInfo[b].at); for (const k of keys.slice(0, keys.length - 80)) delete cgInfo[k]; }
    try { localStorage.setItem(CGI_KEY, JSON.stringify(cgInfo)); } catch { /* ignore */ }
  } catch (e) { console.warn('coin info', id, e.message); } finally { infoBusy.delete(id); }
  if (openCoin || openTradeId) patchIdentity(true);
}
// Logo: Hyperliquid's icon first, then CoinGecko or the stock logo, then a monogram (see the error handler in bindUI)
function logoHTML(coin, big = false) {
  const src = logoSources(coin, cgOf(coin));
  return `<span class="lg${big ? ' big' : ''}" style="--h:${hueOf(coin)}" aria-hidden="true"><b>${esc(monogram(coin))}</b><img alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${esc(src[0])}" data-alt="${esc(src.slice(1).join(' '))}"></span>`;
}
function onLogoError(e) {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.parentElement?.classList.contains('lg')) return;
  const alts = (img.dataset.alt || '').split(' ').filter(Boolean);
  if (alts.length) { img.dataset.alt = alts.slice(1).join(' '); img.src = alts[0]; } else img.remove();
}
// After CoinGecko data arrives: names in the lists, and logos that fell back to a monogram
function refreshIdentity() {
  for (const map of [rows, liveRows]) for (const el of map.values()) {
    const coin = el.dataset.coin || T.get(el.dataset.id)?.coin;
    if (!coin) continue;
    const lg = el.querySelector('.lg');
    if (lg && !lg.querySelector('img') && cgOf(coin)?.img) lg.outerHTML = logoHTML(coin);
    const nm = el.querySelector('.nm');
    if (nm) nm.textContent = assetName(coin, cgOf(coin));
  }
  if (S.tab === 'res') renderResults();
  if (openCoin || openTradeId) patchIdentity(true);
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
      .catch(e => { console.warn('candles', m.coin, e); m.failed = (m.failed || 0) + 1; if (m.failed < 3) setTimeout(() => enqueue(m), 30000); else delete m.replayFrom; })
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
  if (m.replayFrom) runReplay(m, now);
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
  if (booted && s?.grade === 'A' && prev && prev !== 'A' && passType(m) && (S.side === 'both' || S.side === s.dir) && !isTaken(tradesFor(m.coin), m.coin, s, Date.now())) toast(`${m.name} ${s.dir} just graded A`);
  maybeTake(m);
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
    term.onWsOpen();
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
    else term.onWsMessage(msg);
  };
  ws.onclose = () => {
    clearInterval(pinger); ws = null;
    if (!document.hidden) { wsBackoff = Math.min(wsBackoff + 1, 5); setTimeout(connectWS, 1000 * 2 ** wsBackoff); }
  };
}
const wsSend = obj => { if (ws?.readyState !== 1) return false; ws.send(JSON.stringify(obj)); return true; };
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
  // paper trades: exits on live prices (trades waiting on a candle catch-up are skipped)
  if (tradesReady && priceFresh(now)) {
    for (const tr of liveTrades()) {
      if (tr.catching) continue;
      const px = M.get(tr.coin)?.live;
      if (!(px > 0)) continue;
      const done = checkTick(tr, px, now);
      if (done) { saveTrade(done); closed.push(done); } else tr.checkedTo = now;
    }
  }
  const t = etClock.format(now) + ' ET';
  $('clock').textContent = mode === 'live' ? `Live · ${t}` : mode === 'polling' ? `Polling · ${t}` : mode === 'offline' ? 'Offline' : 'Connecting';
  tickN++;
  if (booted && priceFresh(now) && !document.hidden) watchedUntil = now;
  if (tickN % 30 === 0) { persistLive(); persistWatch(); }
  if (opened.length || closed.length || replayed.length) noticeTrades();
  if (S.tab === 'scr') { if (tickN % 15 === 0) render(); else patchAll(); }
  else if (S.tab === 'live') patchLive();
  else if (S.tab === 'res' && tickN % 5 === 0) renderTotals();
  term.tick();
  updateBadge();
  if (openCoin) patchSheet(); else if (openTradeId) patchTradeSheet();
}

function noticeTrades() {
  const parts = [];
  if (replayed.length) {
    const done = replayed.filter(t => t.status === 'closed').length;
    parts.push(`${replayed.length} trade${replayed.length === 1 ? '' : 's'} filled while closed${done ? `, ${done} already finished` : ''}`);
    replayed = [];
  }
  if (closed.length === 1) { const c = closed[0]; parts.push(`${c.name} ${c.dir} ${c.outcome === 'target' ? 'hit target' : c.outcome === 'stop' ? 'stopped out' : 'closed at 48h'} ${money(c.pnl)}`); }
  else if (closed.length) parts.push(`${closed.length} trades closed ${money(closed.reduce((s, c) => s + c.pnl, 0))}`);
  if (opened.length === 1) { const o = opened[0]; parts.push(`Took ${o.name} ${o.dir} (${o.grade}) at ${fmtPrice(o.entry)}`); }
  else if (opened.length) parts.push(`Took ${opened.length} new trades`);
  opened = []; closed = [];
  toast(parts.join(' · '));
  renderTrades();
}
function renderTrades() {
  if (S.tab === 'live') renderLive();
  if (S.tab === 'res') renderResults();
  if (S.tab === 'scr') scheduleRender();
  updateBadge();
}
function updateBadge() { const n = liveTrades().length, b = $('liveBadge'); b.hidden = !n; b.textContent = n; }

// ---------- Live and Results ----------
const rowHTML = coin => `<span class="g"></span><span><span class="l1">${logoHTML(coin)}<span class="sym"></span><span class="dex"></span><span class="dir"></span><span class="nm"></span></span><span class="l2"></span></span><span class="right"><span class="px num"></span><span class="chg num"></span></span>`;
const liveRows = new Map();
function fillTradeRow(el, t) {
  const q = el._q || (el._q = { g: el.querySelector('.g'), sym: el.querySelector('.sym'), dex: el.querySelector('.dex'), dir: el.querySelector('.dir'), l2: el.querySelector('.l2'), px: el.querySelector('.px'), chg: el.querySelector('.chg'), prog: el.querySelector('.prog') });
  q.g.textContent = t.grade; q.g.className = 'g g' + t.grade;
  q.sym.textContent = t.name;
  q.dex.textContent = t.dex; q.dex.hidden = !t.dex;
  q.dir.textContent = t.dir.toUpperCase(); q.dir.className = 'dir ' + t.dir;
  const nm = el.querySelector('.nm'); if (nm) nm.textContent = assetName(t.coin, cgOf(t.coin));
  return q;
}
function renderLive() {
  const list = liveTrades().sort((a, b) => b.takenAt - a.takenAt);
  const box = $('liveList'), keep = new Set();
  list.forEach((t, i) => {
    let el = liveRows.get(t.id);
    if (!el) {
      el = document.createElement('button'); el.className = 'row'; el.dataset.id = t.id;
      el.innerHTML = rowHTML(t.coin) + '<span class="prog"><i></i></span>';
      liveRows.set(t.id, el);
      fillTradeRow(el, t);
    }
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null);
    keep.add(t.id);
  });
  for (const [id, el] of liveRows) if (!keep.has(id)) { el.remove(); liveRows.delete(id); }
  $('liveEmpty').hidden = list.length > 0;
  patchLive();
}
function patchLive() {
  const now = Date.now();
  let total = 0, totalR = 0, n = 0, longs = 0, waiting = 0;
  for (const [id, el] of liveRows) {
    const t = T.get(id);
    if (!t || t.status !== 'live') continue;
    const live = M.get(t.coin)?.live, has = live > 0, px = has ? live : t.entry;
    const { pnl, r } = pnlAt(t, px);
    if (has) { total += pnl; totalR += r; } else waiting++; // no price yet: say so instead of showing it as flat
    n++; if (t.dir === 'long') longs++;
    const q = el._q;
    q.px.textContent = has ? money(pnl) : '–'; q.px.className = 'px num ' + (has ? signCls(pnl) : '');
    q.chg.textContent = has ? fmtR(r) : 'no price yet'; q.chg.className = 'chg num ' + (has ? signCls(r) : '');
    const lab = (t.replayed ? '↺ ' : '') + t.label; // ↺ = filled while the app was closed
    q.l2.textContent = t.catching ? `${lab} · checking candles` : `${lab} · ${durShort(now - t.takenAt)} in · ${durShort(t.expiresAt - now)} left`;
    const span = t.target - t.stop;
    el.style.setProperty('--e', ((t.entry - t.stop) / span * 100).toFixed(1) + '%');
    el.style.setProperty('--p', Math.min(100, Math.max(0, (px - t.stop) / span * 100)).toFixed(1) + '%');
    el.setAttribute('aria-label', `${t.name} ${t.dir}, grade ${t.grade}, ${has ? `${money(pnl)}, ${fmtR(r)}` : 'no price yet'}${t.replayed ? ', filled while the app was closed' : ''}`);
  }
  const lp = $('livePnl');
  lp.textContent = money(total); lp.className = 'num ' + signCls(total);
  $('liveSub').innerHTML = n ? `${longs} long · ${n - longs} short<br>${fmtR(totalR)} total${waiting ? ` · ${waiting} waiting` : ''}` : 'No open trades';
}
const OUTCOME = { target: 'Target', stop: 'Stop', time: '48h exit' };
function renderResults() {
  const done = [...T.values()].filter(t => t.status === 'closed').sort((a, b) => b.exitAt - a.exitAt);
  const all = stats(done);
  const rp = $('resPnl');
  rp.textContent = money(all.pnl); rp.className = 'num ' + signCls(all.pnl);
  $('resSub').innerHTML = all.n ? `${all.n} trade${all.n === 1 ? '' : 's'} · ${(all.winRate * 100).toFixed(0)}% won<br>avg ${fmtR(all.avgR)} per trade` : 'No closed trades';
  const row = (label, s) => `<tr><td>${label}</td><td>${s.n}</td><td>${s.n ? (s.winRate * 100).toFixed(0) + '%' : '-'}</td><td class="${signCls(s.avgR)}">${s.n ? fmtR(s.avgR) : '-'}</td><td class="${signCls(s.pnl)}">${s.n ? money(s.pnl) : '-'}</td></tr>`;
  $('gradeRows').innerHTML = ['A', 'B', 'C'].map(g => row(g, stats(done.filter(t => t.grade === g)))).join('') + row('All', all);
  $('resList').innerHTML = done.slice(0, 300).map(t => `<button class="row" data-id="${esc(t.id)}">
    <span class="g g${esc(t.grade)}">${esc(t.grade)}</span>
    <span><span class="l1">${logoHTML(t.coin)}<span class="sym">${esc(t.name)}</span>${t.dex ? `<span class="dex">${esc(t.dex)}</span>` : ''}<span class="dir ${t.dir}">${t.dir.toUpperCase()}</span><span class="nm">${esc(assetName(t.coin, cgOf(t.coin)))}</span></span>
    <span class="l2"><span class="oc ${t.outcome}">${OUTCOME[t.outcome]}</span> · ${t.replayed ? '↺ ' : ''}${esc(t.label)} · ${durShort(Date.now() - t.exitAt)} ago</span></span>
    <span class="right"><span class="px num ${signCls(t.pnl)}">${money(t.pnl)}</span><span class="chg num ${signCls(t.r)}">${fmtR(t.r)}</span></span></button>`).join('');
  $('resEmpty').hidden = done.length > 0;
  $('copyRes').hidden = !done.length;
  renderTotals(done, all);
}
function renderTotals(done = [...T.values()].filter(t => t.status === 'closed'), all = stats(done)) {
  // Stops get hit sooner than targets, so closed trades alone read worse than the full picture while others are open.
  const live = liveTrades().map(liveNow).filter(x => x.px), n = all.n + live.length;
  const sum = l => l.reduce((a, x) => a + x.r, 0), cash = l => l.reduce((a, x) => a + x.pnl, 0);
  $('resAll').hidden = !n || !live.length;
  $('resAll').innerHTML = `Counting the ${live.length} still open: <b class="num ${signCls(cash(live) + all.pnl)}">${money(all.pnl + cash(live))}</b>, avg ${fmtR((all.r + sum(live)) / n)} per trade. Losers close sooner than winners, so this is the fairer number.`;
  // The same trades, limited to what one person could hold at a time.
  const px = new Map(live.map(x => [x.t.id, x])), kept = realistic([...done, ...live.map(x => x.t)], MAX_SIDE).map(t => px.get(t.id) || t);
  $('resReal').hidden = kept.length === n;
  $('resReal').innerHTML = `Holding at most ${MAX_SIDE} longs and ${MAX_SIDE} shorts, one per asset: <b class="num ${signCls(cash(kept))}">${money(cash(kept))}</b> over ${kept.length} trades, avg ${fmtR(sum(kept) / kept.length)}.`;
}
const MAX_SIDE = 5;
const liveNow = t => { const px = M.get(t.coin)?.live || 0; return { t, px, ...pnlAt(t, px || t.entry) }; };

// Every paper trade as text, open ones included, to paste to Claude or ChatGPT for a review. Paper trades only: nothing from the Trade tab.
const etStamp = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function resultsText() {
  const done = [...T.values()].filter(t => t.status === 'closed').sort((a, b) => a.takenAt - b.takenAt);
  const live = liveTrades().sort((a, b) => a.takenAt - b.takenAt).map(liveNow), now = Date.now();
  const n = v => (v == null ? '' : +Number(v).toPrecision(6)), sum = l => l.reduce((a, x) => a + x.r, 0).toFixed(1);
  const priced = live.filter(x => x.px), none = live.length - priced.length;
  const row = (t, end, outcome, r, exit) => [t.grade, t.score, t.coin, t.dir, t.type, etStamp.format(t.takenAt).replace(',', ''), ((end - t.takenAt) / 3600e3).toFixed(1), outcome, r == null ? '' : r.toFixed(2), n(t.rr?.toFixed(2)), n(t.entry), n(t.stop), n(t.target), n(exit), t.replayed ? 1 : 0].join(',');
  return [
    `HL Swing paper trades, ${etStamp.format(now)} ET. ${done.length} closed (${sum(done)}R), ${live.length} open (${sum(priced)}R at current prices${none ? `, ${none} without a price yet` : ''}). R is before fees and funding. Minimum volume $${S.minVol / 1e6}M.`,
    'grade,score,market,side,setup,opened ET,hours held,outcome,R,planned RR,entry,stop,target,exit,replayed',
    ...done.map(t => row(t, t.exitAt, t.outcome, t.r, t.exit)),
    ...live.map(x => row(x.t, now, 'open', x.px ? x.r : null, x.px || null)),
  ].join('\n');
}
async function copyResults() {
  try { await navigator.clipboard.writeText(resultsText()); toast('Results copied. Paste them to Claude.'); } catch { toast('Copy blocked by the browser'); }
}

function setTab(tab) {
  S.tab = tab; saveSettings();
  for (const b of $('tabs').querySelectorAll('button')) { if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  $('vScr').hidden = tab !== 'scr'; $('scrCtl').hidden = tab !== 'scr';
  $('vLive').hidden = tab !== 'live'; $('vRes').hidden = tab !== 'res'; $('vTrade').hidden = tab !== 'trade';
  if (tab === 'scr') render(); else if (tab === 'live') renderLive(); else if (tab === 'res') renderResults(); else term.show();
  window.scrollTo(0, 0);
}

// ---------- trade sheet ----------
let openTradeId = null;
const TRADE_HTML = `
<div class="who"><span data-k="whoLogo"></span><div class="whot"><b data-k="whoName"></b><small data-k="whoKind"></small></div></div>
<div class="hero"><span class="g" data-k="g"></span><div><div class="big num" data-k="pnl"></div><div class="sub num" data-k="sub"></div></div></div>
<div class="status" data-k="status"></div>
<div class="plan">
  <div class="cell"><small>Entry</small><b class="num" data-k="entry"></b><i class="num" data-k="entryD"></i></div>
  <div class="cell stop"><small>Stop</small><b class="num" data-k="stop"></b><i class="num" data-k="stopD"></i></div>
  <div class="cell tgt"><small>Target</small><b class="num" data-k="target"></b><i class="num" data-k="targetD"></i></div>
</div>
<canvas class="chart" data-k="chart" role="img" aria-label="4 hour chart with the trade's entry, stop and target"></canvas>
<h3>Trade</h3>
<div class="size">
  <div class="cell"><small>Size</small><b class="num" data-k="size"></b><i class="num" data-k="notional"></i></div>
  <div class="cell"><small>Risk</small><b class="num" data-k="risk"></b><i data-k="rr"></i></div>
  <div class="cell"><small>Opened</small><b class="num" data-k="opened"></b><i data-k="openedSub"></i></div>
  <div class="cell"><small data-k="endLabel"></small><b class="num" data-k="end"></b><i data-k="endSub"></i></div>
</div>
<h3>Thesis at entry</h3>
<p class="thesis" data-k="thesis"></p>
<div data-k="aboutWrap"><h3 data-k="aboutH">About</h3><p class="desc" data-k="desc"></p><div class="chips" data-k="cats"></div><div class="size" data-k="stats"></div><div class="rng" data-k="range"></div>
<h3>On Hyperliquid</h3><div class="size" data-k="hlStats"></div><div class="links" data-k="links"></div><p class="foot" data-k="foot"></p></div>
<button class="btn pri wide xbtn" data-k="exec" hidden>Execute for real</button>
<div class="acts"><button class="btn" data-k="market">Current setups</button><a class="btn" data-k="hl" target="_blank" rel="noopener">Open on Hyperliquid</a></div>`;

function openTradeSheet(id) {
  const t = T.get(id);
  if (!t) return;
  openCoin = null; openTradeId = id;
  const body = $('sheetBody');
  body.innerHTML = TRADE_HTML;
  sheetEls = {};
  for (const el of body.querySelectorAll('[data-k]')) sheetEls[el.dataset.k] = el;
  sheetEls.hl.href = `https://app.hyperliquid.xyz/trade/${t.coin}`;
  sheetEls.whoLogo.outerHTML = logoHTML(t.coin, true);
  sheetEls.market.hidden = !M.get(t.coin)?.res;
  sheetEls.market.addEventListener('click', () => openSheet(t.coin));
  sheetEls.exec.addEventListener('click', () => { if (sheetEls.exec._key) term.openExecute(t.coin, sheetEls.exec._key); });
  $('sheet').classList.add('open'); $('sheet').scrollTop = 0;
  document.documentElement.style.overflow = 'hidden';
  patchTradeSheet();
}
function patchTradeSheet() {
  const t = T.get(openTradeId);
  if (!t || !sheetEls) return;
  patchIdentity();
  const E = sheetEls, live = t.status === 'live', now = Date.now();
  const m = M.get(t.coin);
  const px = live ? (m?.live || t.entry) : t.exit;
  const { pnl, r } = live ? pnlAt(t, px) : t;
  $('sheetTitle').textContent = `${t.name}${t.dex ? ' · ' + t.dex : ''} · ${t.dir.toUpperCase()} · ${live ? 'Live' : 'Closed'}`;
  E.g.textContent = t.grade; E.g.className = 'g g' + t.grade;
  E.pnl.textContent = money(pnl); E.pnl.className = 'big num ' + signCls(pnl);
  E.sub.textContent = `${fmtR(r)} · ${t.label} · score ${t.score} at entry`;
  const span = t.target - t.stop, prog = Math.min(100, Math.max(0, (px - t.stop) / span * 100));
  const rep = t.replayed ? 'Filled while the app was closed, found by replaying the candles it missed. ' : '';
  E.status.textContent = live
    ? `${rep}${t.catching ? 'Checking candles from while the app was closed. ' : ''}Price ${fmtPrice(px)}, ${prog.toFixed(0)}% of the way from stop to target. Closes at the target, the stop, or at market in ${dur(t.expiresAt - now)}.`
    : `${rep}${OUTCOME[t.outcome]}: closed at ${fmtPrice(t.exit)} after ${dur(t.exitAt - t.takenAt)}.`;
  E.entry.textContent = fmtPrice(t.entry); E.entryD.textContent = live ? pct(px / t.entry - 1, 2) + ' now' : 'filled';
  E.stop.textContent = fmtPrice(t.stop); E.stopD.textContent = pct(t.stop / t.entry - 1, 2);
  E.target.textContent = fmtPrice(t.target); E.targetD.textContent = pct(t.target / t.entry - 1, 2);
  E.size.textContent = `${t.size.toLocaleString('en-US', { maximumSignificantDigits: 5 })} ${t.name}`;
  E.notional.textContent = `${usd(t.size * t.entry)} notional`;
  E.risk.textContent = usd(t.riskUsd); E.rr.textContent = `${t.rr.toFixed(2)}R to ${(t.targetLabel || 'target').replace(/^the |^a /, '')}`;
  E.opened.textContent = etShort.format(t.takenAt) + ' ET'; E.openedSub.textContent = `at ${fmtPrice(t.entry)}`;
  E.endLabel.textContent = live ? 'Closes by' : 'Closed';
  E.end.textContent = etShort.format(live ? t.expiresAt : t.exitAt) + ' ET';
  E.endSub.textContent = live ? `${dur(t.expiresAt - now)} left` : `at ${fmtPrice(t.exit)}`;
  E.thesis.textContent = t.thesis || '';
  setExec(E.exec, live ? (m?.res?.setups || []).find(x => x.dir + x.type === t.dir + t.type) : null, true);
  E.chart.hidden = !m?.bars;
  if (m?.bars) drawChart(E.chart, m.bars, { dir: t.dir, type: t.type, entry: t.entry, stop: t.stop, target: t.target, zone: t.zone, level: t.level });
}

// Execute button on a sheet: A and B setups only (C shows why it can't be sent)
function setExec(btn, s, fromTrade = false) {
  if (!btn) return;
  btn.hidden = !s;
  if (!s) { btn._key = null; return; }
  const ok = term.canExecute(s);
  btn._key = ok ? s.dir + s.type : null;
  btn.disabled = !ok;
  const t = ok ? `${fromTrade ? 'Execute for real' : 'Execute'}: ${s.grade} ${s.dir}${term.hasKey() ? '' : ' (set up in Trade)'}` : `Grade ${s.grade}: only A and B can be executed`;
  if (btn.textContent !== t) btn.textContent = t;
  btn.className = 'btn wide xbtn ' + (ok ? 'pri ' + s.dir : '');
}

// ---------- what it is: name line and About card ----------
const infoFail = new Map(); // CoinGecko id -> when a description request last failed
const cellsHTML = cs => cs.map(c => `<div class="cell"><small>${esc(c.l)}</small><b class="num${c.c ? ' ' + c.c : ''}">${esc(c.v)}</b>${c.s ? `<i>${esc(c.s)}</i>` : ''}</div>`).join('');
const setHTML = (el, h, force) => { if (el && (force || el._h !== h)) { el.innerHTML = h; el._h = h; } };
function patchIdentity(force = false) {
  const E = sheetEls;
  if (!E?.whoName) return;
  const coin = openCoin || T.get(openTradeId)?.coin;
  const m = coin && M.get(coin);
  if (!m) { E.aboutWrap.hidden = true; return; }
  const id = cgIdOf(coin, cgIds());
  const info = id ? cgInfo[id] : null;
  if (id && !info && !infoBusy.has(id) && Date.now() - (infoFail.get(id) || 0) > 300e3) {
    ensureInfo(id).then(() => { if (!cgInfo[id]) infoFail.set(id, Date.now()); });
  }
  const a = about(m, cgOf(coin), info, dexFull[m.dex]);
  E.whoName.textContent = a.title;
  E.whoKind.textContent = [a.kind + (!m.dex && a.cats[0] ? ' · ' + a.cats[0] : ''), a.venue].filter(Boolean).join(' · ');
  E.aboutWrap.hidden = false;
  E.aboutH.textContent = 'About ' + a.title;
  const desc = a.desc || (id && !info ? (infoBusy.has(id) ? 'Loading description…' : '') : '');
  if (E.desc.textContent !== desc) E.desc.textContent = desc;
  E.desc.hidden = !desc;
  setHTML(E.cats, a.cats.map(c => `<span class="chip">${esc(c)}</span>`).join(''), force);
  setHTML(E.stats, cellsHTML(a.cells) + (a.ret.length ? `<div class="tri">${cellsHTML(a.ret)}</div>` : ''), force);
  E.stats.hidden = !a.cells.length;
  const r = a.range;
  setHTML(E.range, r ? `<div class="rl"><span>52-week range</span><span class="num">${esc(r.text)}</span></div><div class="track"><i style="left:${((r.at ?? 0) * 100).toFixed(1)}%"></i></div>` : '', force);
  E.range.hidden = !r;
  setHTML(E.hlStats, cellsHTML(a.hl), force);
  setHTML(E.links, a.links.map(l => `<a class="btn" href="${esc(l.u)}" target="_blank" rel="noopener noreferrer">${esc(l.t)}</a>`).join(''), force);
  E.links.hidden = !a.links.length;
  const foot = a.foot.join(' ');
  if (E.foot.textContent !== foot) E.foot.textContent = foot;
  E.foot.hidden = !foot;
}

// ---------- list ----------
const rows = new Map();
const minScore = () => (GRADES.find(g => g[0] === S.minGrade) || GRADES[2])[1];
const passType = m => S.type === 'all' || (S.type === 'crypto' ? m.dex === '' : m.dex !== '');
// The market's best setup for the side filter, skipping setups already taken as paper trades.
const pick = m => {
  const now = Date.now(), tr = tradesFor(m.coin);
  return (m.res?.setups || []).find(s => (S.side === 'both' || s.dir === S.side) && !isTaken(tr, m.coin, s, now)) || null;
};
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
    if (!el) {
      el = document.createElement('button'); el.className = 'row'; el.dataset.coin = it.m.coin; el.innerHTML = rowHTML(it.m.coin); rows.set(it.m.coin, el);
      el.querySelector('.nm').textContent = assetName(it.m.coin, cgOf(it.m.coin));
    }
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
<div class="who"><span data-k="whoLogo"></span><div class="whot"><b data-k="whoName"></b><small data-k="whoKind"></small></div></div>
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
<div data-k="aboutWrap"><h3 data-k="aboutH">About</h3><p class="desc" data-k="desc"></p><div class="chips" data-k="cats"></div><div class="size" data-k="stats"></div><div class="rng" data-k="range"></div>
<h3>On Hyperliquid</h3><div class="size" data-k="hlStats"></div><div class="links" data-k="links"></div><p class="foot" data-k="foot"></p></div>
<div data-k="tradesWrap"><h3>Paper trades on this market</h3><div class="alts" data-k="trades"></div></div>
<div data-k="altsWrap"><h3>Other setups on this market</h3><div class="alts" data-k="alts"></div></div>
<button class="btn pri wide xbtn" data-k="exec" hidden>Execute</button>
<div class="acts"><a class="btn" data-k="hl" target="_blank" rel="noopener">Open on Hyperliquid</a><button class="btn" data-k="copy">Copy plan</button></div>`;

function openSheet(coin) {
  const m = M.get(coin);
  const s = m && pick(m);
  if (!m || !m.res) return;
  openCoin = coin; openTradeId = null; openKey = s ? s.dir + s.type : null;
  const body = $('sheetBody');
  body.innerHTML = SHEET_HTML;
  sheetEls = {};
  for (const el of body.querySelectorAll('[data-k]')) sheetEls[el.dataset.k] = el;
  const ri = $('riskIn');
  ri.value = S.risk;
  ri.addEventListener('input', () => { const v = +ri.value; if (v > 0) { S.risk = v; saveSettings(); patchSheet(); } });
  sheetEls.copy.addEventListener('click', copyPlan);
  sheetEls.exec.addEventListener('click', () => { if (sheetEls.exec._key) term.openExecute(m.coin, sheetEls.exec._key); });
  sheetEls.alts.addEventListener('click', e => { const b = e.target.closest('[data-key]'); if (b) { openKey = b.dataset.key; patchSheet(); $('sheet').scrollTo({ top: 0, behavior: 'smooth' }); } });
  sheetEls.trades.addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) openTradeSheet(b.dataset.id); });
  sheetEls.hl.href = `https://app.hyperliquid.xyz/trade/${m.coin}`;
  sheetEls.whoLogo.outerHTML = logoHTML(m.coin, true);
  $('sheet').classList.add('open');
  $('sheet').scrollTop = 0;
  document.documentElement.style.overflow = 'hidden';
  patchSheet();
}
function closeSheet() { $('sheet').classList.remove('open'); openCoin = null; openTradeId = null; sheetEls = null; document.documentElement.style.overflow = ''; }

function currentSetup(m) {
  const now = Date.now(), tr = tradesFor(m.coin);
  return (m.res?.setups || []).find(s => s.dir + s.type === openKey && !isTaken(tr, m.coin, s, now)) || null;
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
  patchIdentity();
  let s = currentSetup(m);
  const gone = !s && openKey;
  const nowLive = gone && tradesFor(m.coin).some(t => t.status === 'live' && t.dir + t.type === openKey);
  if (!s) s = pick(m) || null;
  $('sheetTitle').textContent = `${m.name}${m.dex ? ' · ' + m.dex : ''}${s ? ' · ' + s.dir.toUpperCase() : ''}`;
  E.px.textContent = fmtPrice(m.live);
  const ch = m.ctx.prevDay > 0 ? m.live / m.ctx.prevDay - 1 : 0;
  E.sub.innerHTML = `<span class="${ch >= 0 ? 'pos' : 'neg'}">${pct(ch)}</span> 24h · ${usd(m.ctx.vol24 / 1e6, 1)}M volume · funding ${(m.ctx.funding * 24 * 365 * 100).toFixed(0)}% APR`;
  const mine = tradesFor(m.coin).filter(t => t.status === 'live' || Date.now() - t.exitAt < DAY);
  E.tradesWrap.hidden = !mine.length;
  // static text (no ticking P&L) so the buttons aren't rebuilt under your finger every second
  const th = mine.map(t => `<button data-id="${esc(t.id)}"><span><b class="dir ${t.dir}">${t.dir.toUpperCase()}</b> ${esc(t.label)} · ${t.grade}</span><span class="num ${t.status === 'live' ? '' : signCls(t.r)}">${t.status === 'live' ? 'Live, tap for P&amp;L' : OUTCOME[t.outcome] + ' ' + fmtR(t.r)}</span></button>`).join('');
  if (E.trades._h !== th) { E.trades.innerHTML = th; E.trades._h = th; }
  setExec(E.exec, s);
  if (!s) {
    E.g.textContent = '-'; E.g.className = 'g';
    E.status.textContent = m.stale ? 'Updating candles.' : nowLive ? 'This setup is now a live paper trade (below). No other setup on this market right now.' : 'No setup on this market right now.';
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
  E.status.textContent = (nowLive ? 'The setup you opened is now a live paper trade (below); showing the next one. ' : gone ? 'The setup you opened is no longer valid; showing the current best. ' : '') + `${s.label}, score ${s.score}. ${st}`;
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
  const alts = (m.res.setups || []).filter(x => x !== s && !isTaken(tradesFor(m.coin), m.coin, x, Date.now()));
  E.altsWrap.hidden = !alts.length;
  const ah = alts.map(x => `<button data-key="${esc(x.dir + x.type)}"><span><b class="dir ${x.dir}">${x.dir.toUpperCase()}</b> ${esc(x.label)}</span><span class="num">${x.grade} · ${x.score}</span></button>`).join('');
  if (E.alts._h !== ah) { E.alts.innerHTML = ah; E.alts._h = ah; }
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
  $('copyRes').addEventListener('click', copyResults);
  document.addEventListener('error', onLogoError, true); // image errors don't bubble
  bindSeg('segType', 'type');
  bindSeg('segSide', 'side');
  const g = $('minGrade');
  g.value = S.minGrade;
  g.addEventListener('change', () => { S.minGrade = g.value; saveSettings(); render(); });
  $('q').addEventListener('input', e => { S.q = e.target.value; render(); });
  $('list').addEventListener('click', e => { const r = e.target.closest('.row'); if (r) openSheet(r.dataset.coin); });
  for (const id of ['liveList', 'resList']) $(id).addEventListener('click', e => { const r = e.target.closest('.row'); if (r) openTradeSheet(r.dataset.id); });
  $('tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });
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
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if ($('pinSheet').classList.contains('open')) $('pinCancel').click();
    else if ($('xsheet').classList.contains('open')) $('xsheet').querySelector('[data-act=xcancel]')?.click();
    else if ($('settings').classList.contains('open')) closeSettings();
    else if (openCoin || openTradeId) closeSheet();
  });
  term.bind();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { persistLive(); persistWatch(); try { ws?.close(); } catch { /* ignore */ } }
    else {
      markGaps(); catchUp();
      if (booted) startReplay(readWatch());
      connectWS(); refreshCtx(false).then(() => { syncSubs(); tick(); });
    }
  });
  window.addEventListener('pagehide', () => { persistLive(); persistWatch(); });
  window.addEventListener('resize', () => { if (openCoin) patchSheet(); else if (openTradeId) patchTradeSheet(); });
}

// ---------- Trade tab ----------
const term = createTerminal({
  S, saveSettings, M, post, toast, esc, fmtPrice, usd, money, priceFresh, wsSend, openSheet,
  dexes: () => dexes,
  logoHTML,
  assetName: coin => assetName(coin, cgOf(coin)),
});

// ---------- boot ----------
async function boot() {
  const lastWatch = readWatch(); // when the app last saw live prices, before this session overwrites it
  loadCg();
  bindUI();
  render();
  connectWS(); // prices start streaming while markets and candles load
  setInterval(tick, 1000);
  await idbOpen();
  for (const [, t] of await idbAll('trades')) if (t?.id) indexTrade(t);
  markGaps(); // hold exits on trades that weren't watched while the app was closed, until candles fill the gap
  tradesReady = true;
  setTab(S.tab);
  await loadDexes();
  await refreshCtx(true);
  term.syncSubs(); // open-order streams for every exchange, now that the exchange list is known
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
  await catchUp(); // trade outcomes first, then the candle refresh
  startReplay(lastWatch); // replays each market as its fresh candles arrive
  for (const m of universe()) if (!m.bars || m.stale || (m.fetchedAt || 0) < cur) enqueue(m);
  lastBoundary = cur;
  syncSubs();
  booted = true;
  render();
  refreshCg();
  setInterval(periodic, 60000);
}
boot();
