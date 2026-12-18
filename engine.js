// HL Swing Screener: grading engine.
// Pure functions: no DOM, no network. Runs in the browser and in Node (npm test).
//
// Input per market: ~50 days of 4h candles (the last one still forming), the live price,
// and Hyperliquid's asset context (funding, 24h volume, impact prices).
// Output: the best swing setup (1-2 day hold) with entry, stop, target, R:R and a 0-100 score.
//
// Short setups are found by mirroring the price series (every price negated) and running
// the long rules, so longs and shorts follow exactly the same logic.

export const H4 = 4 * 3600e3;
export const DAY = 864e5;
export const BASE_FUNDING_HR = 0.0000125; // Hyperliquid's interest baseline: 0.00125%/hr, about 11% APR
const BASE_APR = BASE_FUNDING_HR * 24 * 365;
export const MIN_BARS = 140; // about 23 days of 4h candles

// Calibrated on a live snapshot of 90 liquid markets (Dec 2026): about 5% A, 25% B, 25% C.
export const GRADES = [['A', 85], ['B', 75], ['C', 62]];
export const gradeOf = s => (GRADES.find(([, min]) => s >= min) || ['-'])[0];

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
function hiOf(B, from, to) { let m = -Infinity; for (let i = Math.max(0, from); i <= to; i++) if (B[i].h > m) m = B[i].h; return m; }
function loOf(B, from, to) { let m = Infinity; for (let i = Math.max(0, from); i <= to; i++) if (B[i].l < m) m = B[i].l; return m; }

export function ema(vals, n) {
  const k = 2 / (n + 1), out = new Array(vals.length);
  let e = vals[0];
  for (let i = 0; i < vals.length; i++) { e = i ? vals[i] * k + e * (1 - k) : vals[0]; out[i] = e; }
  return out;
}

// Wilder ATR over the given bars
export function atr(bars, n = 14) {
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].c;
    trs.push(Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc)));
  }
  if (!trs.length) return NaN;
  if (trs.length < n) return trs.reduce((s, x) => s + x, 0) / trs.length;
  let a = trs.slice(0, n).reduce((s, x) => s + x, 0) / n;
  for (let i = n; i < trs.length; i++) a = (a * (n - 1) + trs[i]) / n;
  return a;
}

// Group 4h bars into UTC days. Drops a partial first day.
export function toDaily(bars) {
  const out = [];
  let cur = null;
  for (const b of bars) {
    const d = Math.floor(b.t / DAY);
    if (!cur || cur.d !== d) { cur = { d, t: d * DAY, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, first: b.t }; out.push(cur); }
    else { if (b.h > cur.h) cur.h = b.h; if (b.l < cur.l) cur.l = b.l; cur.c = b.c; cur.v += b.v; }
  }
  if (out.length && out[0].first % DAY !== 0) out.shift();
  return out;
}

export const mirror = bars => bars.map(b => ({ t: b.t, o: -b.o, h: -b.l, l: -b.h, c: -b.c, v: b.v }));

function context(bars, px) {
  const n = bars.length, last = n - 1;
  const hATR = atr(bars.slice(-61), 14);
  const daily = toDaily(bars);
  const dATR = atr(daily.slice(-41), 14);
  const dE = ema(daily.map(d => d.c), 20);
  const dEMA = dE[dE.length - 1], dEMA5 = dE[dE.length - 6];
  const hc = bars.map(b => b.c);
  const e20 = ema(hc, 20)[last], e50 = ema(hc, 50)[last];
  const c20 = daily[daily.length - 21].c;
  // Trend score in [-1, 1]: location vs daily EMA20, its 5-day slope, 4h EMA20 vs EMA50, 20-day momentum.
  const a = clamp((px - dEMA) / dATR, -2, 2) / 2;
  const b = clamp((dEMA - dEMA5) / dATR, -1, 1);
  const c = clamp((e20 - e50) / hATR, -1, 1);
  const d = clamp((px - c20) / (dATR * Math.sqrt(20)), -2, 2) / 2;
  const T = 0.30 * a + 0.25 * b + 0.20 * c + 0.25 * d;
  return { bars, last, px, hATR, dATR, dEMA, dEMA5, e20, e50, c20, T, daily };
}

// Attach target, R:R and distance. Rejects stops that are too tight or too wide for a 1-2 day swing.
function plan(x, s) {
  const { bars: B, last, px, hATR, dATR, daily: D } = x;
  const risk = s.entry - s.stop;
  if (!(risk > 0) || risk > 1.25 * dATR || risk < 0.3 * hATR) return null;
  const td = D.length - 1, cands = [];
  if (s.type === 'sweep') cands.push([hiOf(B, last - 12, last), 'the recent high'], [hiOf(B, last - 36, last), 'the 5-day high']);
  else if (s.type !== 'breakout') {
    let h10 = -Infinity, h20 = -Infinity;
    for (let i = Math.max(0, td - 20); i <= td; i++) { if (D[i].h > h20) h20 = D[i].h; if (i >= td - 10 && D[i].h > h10) h10 = D[i].h; }
    cands.push([h10, 'the 10-day high'], [h20, 'the 20-day high']);
  }
  let target = null, targetLabel = '';
  for (const [lvl, lab] of cands) if (lvl - s.entry >= 1.5 * risk) { target = lvl; targetLabel = lab; break; }
  if (target === null) {
    const m = s.type === 'breakout' ? 2.5 : 2;
    target = s.entry + m * risk;
    targetLabel = `a ${m}R projection`;
  }
  return { ...s, risk, target, targetLabel, rr: (target - s.entry) / risk, dist: Math.abs(px - s.entry) / hATR };
}

// Long-side setups in "long space" (short setups run this on mirrored bars).
function findLong(x) {
  const { bars: B, last, px, hATR, dATR, dEMA, dEMA5, T } = x;
  const out = [];

  // 1) Trend pullback into an unfilled 4h fair value gap, or into the daily EMA20 if there is none.
  if (T >= 0.2) {
    let z = null;
    for (let i = last - 1; i >= Math.max(2, last - 36); i--) {
      const lo = B[i - 2].h, hi = B[i].l;
      if (hi - lo < 0.15 * hATR) continue;
      let filled = false, touched = false;
      for (let j = i + 1; j <= last; j++) {
        if (B[j].l <= lo) { filled = true; break; }
        if (j < last && B[j].l <= hi) touched = true;
      }
      if (filled || px - hi > 3 * hATR) continue;
      z = { lo, hi, age: last - i, touched, size: (hi - lo) / hATR, t: B[i - 1].t };
      break;
    }
    if (z) {
      const inZone = px <= z.hi + 0.1 * hATR;
      const q = (z.age <= 12 ? 6 : z.age <= 24 ? 4 : 2) + (z.size >= 0.5 ? 4 : z.size >= 0.25 ? 2 : 1) + (z.touched ? 0 : 3);
      out.push(plan(x, { type: 'fvg', entry: inZone ? px : (z.lo + z.hi) / 2, stop: z.lo - 0.5 * hATR, inZone, trigger: z.hi + 0.1 * hATR, zone: z, quality: q }));
    } else if (px > dEMA && px - dEMA <= 1.5 * dATR) {
      const zone = { lo: dEMA - 0.25 * dATR, hi: dEMA + 0.25 * dATR };
      const inZone = px <= zone.hi;
      const q = 7 + Math.round(clamp((dEMA - dEMA5) / dATR, 0, 1) * 3);
      out.push(plan(x, { type: 'ema', entry: inZone ? px : dEMA, stop: zone.lo - 0.35 * dATR, inZone, trigger: zone.hi, zone, quality: q }));
    }
  }

  // 2) Liquidity sweep and reclaim: the last ~28h ran under a prior low, then a 4h candle closed back above it.
  {
    const w0 = last - 6;
    let sweepLow = Infinity, sweepIdx = -1;
    for (let j = w0; j <= last; j++) if (B[j].l < sweepLow) { sweepLow = B[j].l; sweepIdx = j; }
    const levels = [[loOf(B, last - 36, w0 - 1), 'the 5-day low', 4], [loOf(B, last - 12, w0 - 1), 'the prior-day low', 3]];
    for (const [L, label, sig] of levels) {
      if (!(sweepLow < L - 0.1 * hATR)) continue;
      const depth = (L - sweepLow) / hATR;
      if (depth > 2.5) continue;
      let k = -1;
      for (let j = sweepIdx; j < last; j++) if (B[j].c > L) { k = j; break; }
      if (k < 0 || px < L - 0.15 * hATR) continue;
      const inZone = px <= L + 0.4 * hATR;
      const strength = (B[k].c - L) / hATR;
      const q = (depth >= 0.25 && depth <= 1.5 ? 5 : 2) + (strength >= 0.25 ? 4 : 2) + sig;
      out.push(plan(x, { type: 'sweep', entry: inZone ? px : L + 0.1 * hATR, stop: sweepLow - 0.25 * hATR, inZone, trigger: L + 0.4 * hATR, level: L, levelLabel: label, sweepLow, quality: q }));
      break;
    }
  }

  // 3) Breakout above the 20-day high (on volume) in the last 2 days, now holding or retesting it.
  if (T >= 0) {
    const level = hiOf(B, last - 132, last - 13);
    let k = -1;
    for (let j = last - 12; j < last; j++) if (B[j].c > level) { k = j; break; }
    let failed = false;
    if (k >= 0) for (let j = k + 1; j < last; j++) if (B[j].c < level - 0.3 * hATR) { failed = true; break; }
    if (k >= 30 && !failed && px >= level - 0.3 * hATR && px <= level + 2 * hATR) {
      let sv = 0;
      for (let j = k - 30; j < k; j++) sv += B[j].v;
      const vr = sv > 0 ? B[k].v / (sv / 30) : 1;
      if (vr >= 1.3) {
        const inZone = px <= level + 0.5 * hATR;
        const ext = (px - level) / hATR;
        const q = (vr >= 2 ? 6 : vr >= 1.5 ? 4 : 2) + (ext <= 0.5 ? 4 : ext <= 1 ? 2 : 0) + 3;
        out.push(plan(x, { type: 'breakout', entry: inZone ? px : level + 0.2 * hATR, stop: level - hATR, inZone, trigger: level + 0.5 * hATR, level, levelLabel: 'the 20-day high', volRatio: vr, quality: q }));
      }
    }
  }
  return out.filter(Boolean);
}

// Score one setup in long space. Max raw 95, scaled to 0-100.
function score(s, x, dir, a) {
  const T = x.T;
  const trend = T > 0 ? 30 * Math.min(1, T / 0.7) : Math.max(0, 6 + 15 * T);

  const fHr = Number(a.ctx?.funding ?? BASE_FUNDING_HR);
  const apr = fHr * 24 * 365;
  const c = dir === 1 ? -(apr - BASE_APR) : apr - BASE_APR; // funding edge for you vs the baseline
  const carry = c >= 0.10 ? 15 : c >= -0.10 ? 10 + 50 * c : c >= -0.30 ? 5 + 25 * (c + 0.10) : 0;

  const prox = s.inZone ? 12 : s.dist <= 0.5 ? 9 : s.dist <= 1 ? 6 : s.dist <= 2 ? 3 : 0;
  const location = prox + s.quality;

  const rr = s.rr >= 3 ? 15 : s.rr >= 2.5 ? 13 : s.rr >= 2 ? 10 : s.rr >= 1.5 ? 6 : 0;

  const vol = Number(a.ctx?.vol24 ?? 0);
  let liq = vol >= 50e6 ? 6 : vol >= 10e6 ? 5 : vol >= 3e6 ? 3 : vol >= 1e6 ? 2 : 0;
  const ip = a.ctx?.impact;
  const P = Math.abs(x.px);
  if (ip && ip[0] > 0 && ip[1] > 0) {
    const ratio = (Math.abs(ip[1] - ip[0]) / P) / (s.risk / P);
    liq += ratio <= 0.02 ? 4 : ratio <= 0.05 ? 2 : 0;
  } else liq += 2;

  const extended = (x.px - x.dEMA) / x.dATR > 2.5 && s.type !== 'sweep';
  const crowded = c < -0.30;
  const penalty = (extended ? 6 : 0) + (crowded ? 5 : 0);

  const raw = trend + carry + location + rr + liq - penalty;
  let total = clamp(Math.round(raw / 95 * 100), 0, 100);
  // A setup still more than one 4h ATR from its entry can't be an A: it may never fill.
  if (!s.inZone && s.dist > 1) total = Math.min(total, GRADES[0][1] - 1);
  return {
    score: total,
    factors: [
      { k: 'trend', label: 'Trend', pts: trend, max: 30 },
      { k: 'carry', label: 'Funding', pts: carry, max: 15 },
      { k: 'location', label: 'Setup and location', pts: location, max: 25 },
      { k: 'rr', label: 'Reward vs risk', pts: rr, max: 15 },
      { k: 'liq', label: 'Liquidity', pts: liq, max: 10 },
      ...(penalty ? [{ k: 'penalty', label: extended && crowded ? 'Extended and crowded' : extended ? 'Extended move' : 'Crowded funding', pts: -penalty, max: 0 }] : []),
    ],
    fundingApr: apr, fundingEdge: c, extended, crowded,
  };
}

const TYPE_LABEL = { fvg: 'FVG pullback', ema: 'EMA pullback', sweep: 'Sweep & reclaim', breakout: 'Breakout retest' };
const TYPE_LABEL_SHORT = { fvg: 'FVG rally', ema: 'EMA rally', sweep: 'Sweep & reject', breakout: 'Breakdown retest' };

const swapHL = t => t && t.replace(/high|low/g, m => (m === 'high' ? 'low' : 'high'));

function finish(s, x, dir, a) {
  const sc = score(s, x, dir, a);
  const neg = v => (v == null ? v : -v);
  const out = {
    ...s, ...sc, dir: dir === 1 ? 'long' : 'short',
    label: (dir === 1 ? TYPE_LABEL : TYPE_LABEL_SHORT)[s.type],
    status: s.inZone ? 'In zone' : s.dist <= 1 ? 'Near' : 'Waiting',
  };
  out.grade = gradeOf(out.score);
  if (dir === -1) {
    out.entry = -s.entry; out.stop = -s.stop; out.target = -s.target; out.trigger = -s.trigger;
    if (s.zone) out.zone = { ...s.zone, lo: -s.zone.hi, hi: -s.zone.lo };
    out.level = neg(s.level); out.sweepLow = neg(s.sweepLow);
    out.targetLabel = swapHL(s.targetLabel); out.levelLabel = swapHL(s.levelLabel);
  }
  return out;
}

// Main entry. a = { coin, dex, bars:[{t,o,h,l,c,v}] (4h, last forming), price, ctx:{funding, vol24, impact:[bid, ask]} }
export function analyze(a) {
  const res = { coin: a.coin, dex: a.dex || '', ok: false, setups: [], best: null };
  const bars = a.bars;
  if (!bars || bars.length < MIN_BARS) { res.reason = 'Under 24 days of history'; return res; }
  const px = a.price > 0 ? a.price : bars[bars.length - 1].c;
  const L = context(bars, px);
  if (!(L.hATR > 0 && L.dATR > 0)) { res.reason = 'No price movement'; return res; }
  const S = context(mirror(bars), -px);
  const setups = [
    ...findLong(L).map(s => finish(s, L, 1, a)),
    ...findLong(S).map(s => finish(s, S, -1, a)),
  ].sort((p, q) => q.score - p.score);
  Object.assign(res, {
    ok: true, px, setups, best: setups[0] || null,
    T: L.T, bias: L.T >= 0.2 ? 'up' : L.T <= -0.2 ? 'down' : 'flat',
    hATR: L.hATR, dATR: L.dATR, dEMA: L.dEMA, pct20: px / L.c20 - 1,
    extension: (px - L.dEMA) / L.dATR,
  });
  return res;
}

// Plain-English thesis for a setup, with ICT terms explained inline.
export function thesis(res, s) {
  const up = s.dir === 'long';
  const f = v => fmtPrice(v);
  const trendWord = Math.abs(res.T) >= 0.5 ? 'Strong daily ' : 'Daily ';
  const pct = (res.pct20 * 100).toFixed(1);
  const parts = [];
  if ((up && res.T >= 0.2) || (!up && res.T <= -0.2)) {
    parts.push(`${trendWord}${up ? 'uptrend' : 'downtrend'}: price is ${Math.abs(res.extension).toFixed(1)} daily ATRs ${res.extension >= 0 ? 'above' : 'below'} the 20-day EMA and ${res.pct20 >= 0 ? '+' : ''}${pct}% over 20 days.`);
  } else {
    parts.push(`Counter-trend idea: the daily trend is ${res.bias === 'flat' ? 'flat' : res.bias} (${res.pct20 >= 0 ? '+' : ''}${pct}% over 20 days), so size down.`);
  }
  if (s.type === 'fvg') parts.push(`Price is ${up ? 'pulling back' : 'rallying'} into a 4h fair value gap at ${f(s.zone.lo)} to ${f(s.zone.hi)} (FVG: a price gap the last ${up ? 'push up' : 'drop'} left untraded, which price often revisits before continuing).`);
  if (s.type === 'ema') parts.push(`Price is ${up ? 'pulling back to' : 'rallying into'} the ${up ? 'rising' : 'falling'} 20-day EMA, the trend's average price, at ${f(res.dEMA)}.`);
  if (s.type === 'sweep') parts.push(`Price swept ${s.levelLabel} at ${f(s.level)} (ran the stop orders sitting ${up ? 'under' : 'over'} it) and a 4h candle closed back ${up ? 'above' : 'below'}, a sign ${up ? 'sellers' : 'buyers'} got trapped.`);
  if (s.type === 'breakout') parts.push(`Price ${up ? 'broke above' : 'broke below'} ${s.levelLabel} at ${f(s.level)} on ${s.volRatio.toFixed(1)}x normal volume and is ${s.inZone ? 'retesting' : 'holding'} it.`);
  const e = s.fundingEdge, apr = (s.fundingApr * 100).toFixed(0);
  if (e >= 0.10) parts.push(`Funding favors this side: ${apr}% APR vs the ~11% norm means ${up ? 'shorts' : 'longs'} are the crowded side.`);
  else if (e <= -0.10) parts.push(`Funding is against you: ${apr}% APR vs the ~11% norm means ${up ? 'longs' : 'shorts'} are crowded.`);
  else parts.push(`Funding is near normal (${apr}% APR), so no crowding signal.`);
  parts.push(`Target is ${s.targetLabel}${/high|low/.test(s.targetLabel) ? `, where ${up ? 'buy' : 'sell'} stops tend to rest` : ' (no nearby swing level)'}.`);
  return parts.join(' ');
}

// Hyperliquid-style price formatting: 5 significant figures, max 6 decimals.
export function fmtPrice(v) {
  if (v == null || !isFinite(v)) return '-';
  const a = Math.abs(v);
  if (a >= 1e5) return Math.round(v).toLocaleString('en-US');
  const int = a >= 1 ? Math.floor(Math.log10(a)) + 1 : 0;
  let dec = Math.max(0, 5 - int);
  if (a < 1) dec = Math.min(6, Math.max(4, -Math.floor(Math.log10(a)) + 4));
  return v.toLocaleString('en-US', { minimumFractionDigits: Math.min(dec, 6), maximumFractionDigits: Math.min(dec, 6) });
}
