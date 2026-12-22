// HL Swing: replay of the time the app wasn't watching. Pure functions: no DOM, no network, no storage.
//
// Steps through the missed 4h candles one at a time, grading the market exactly as the live app would have
// at each moment, and returns the paper trades it would have opened:
// - a setup graded C or better already in its entry zone when a candle opened, filled at that open, or
// - a setup whose entry (trigger) price was reached inside a candle, filled at the first price where the
//   live app would have seen it "In zone" and graded C or better.
// A market counts only if its volume at that moment (from the candles, not today's figure) cleared the user's
// minimum: a market that got busy because it moved wasn't on the live app's list before the move.
// Each returned trade carries fillFrom/fillTo (the window its entry was reached in); trades.resolveFill
// later pins the exact fill on 15m candles and drops it if the entry never actually printed.
import { analyze, thesis, H4, MIN_BARS } from './engine.js';
import { newTrade, isTaken, shouldTake, setupKey } from './trades.js';

export const MAX_GAP = 7 * 864e5;

// Dollar volume over the 24 hours of candles before bars[i]. Within about 10% of the exchange's own figure.
export function volumeAt(bars, i) {
  let v = 0;
  for (let j = Math.max(0, i - 6); j < i; j++) v += bars[j].v * bars[j].c;
  return v;
}

export function replayGap(mkt, bars, from, until, startPx, existing, riskUsd, minVol = 0) {
  const out = [], seen = [...existing];
  const i0 = bars.findIndex(b => b.t + H4 > from);
  if (i0 < 0) return out;
  for (let i = Math.max(i0, MIN_BARS - 1); i < bars.length; i++) {
    const b = bars[i];
    if (b.t >= until) break;
    const sliceStart = Math.max(b.t, from), sliceEnd = Math.min(b.t + H4, until);
    const first = b.t < from; // the app watched the start of this candle
    const p0 = first && startPx > 0 ? startPx : b.o;
    const vol24 = volumeAt(bars, i);
    if (vol24 < minVol) continue;
    const hist = bars.slice(0, i), then = { ...mkt, ctx: { ...mkt.ctx, vol24 } };
    const at = px => analyze({ ...then, bars: [...hist, { t: b.t, o: b.o, h: Math.max(b.o, p0, px), l: Math.min(b.o, p0, px), c: px, v: 0 }], price: px });
    const r0 = at(p0);
    if (!r0.ok) continue;
    // Some setups only become valid as price moves inside the candle (at the open the stop was still too wide, say).
    // The live app sees those, so look at both ends of the candle too, then walk price there from where it started:
    // the trade opens at the first price that qualifies, not at the candle's extreme.
    const known = new Set(r0.setups.map(s => setupKey(mkt.coin, s, sliceStart)));
    const late = [];
    for (const px of [b.l, b.h]) for (const s of at(px).setups) {
      const k = setupKey(mkt.coin, s, sliceStart);
      if (s.trigger != null && !known.has(k)) { known.add(k); late.push({ s, end: px }); }
    }
    for (const { s, end } of [...r0.setups.map(s => ({ s })), ...late]) {
      let pick = null, res = null;
      if (end == null && shouldTake(s)) {
        if (first) continue; // the live app already saw this one
        pick = s; res = r0;
      } else if (s.trigger != null) {
        // Walk price toward the candle's extreme, as the live app would have seen it, and take the first price where
        // this setup is in zone and graded C or better. Either can start or stop being true along the way (the stop
        // is too far for a swing near the top of a zone; the score rises as R:R improves), so check every step.
        const long = s.dir === 'long', step = 0.05 * r0.hATR;
        // Usually price still has to come to the entry (down to it for a long). If it's already past the entry and out
        // of the zone, the live app takes the setup only if price comes back, so walk the other way from where price is.
        const past = end == null && !s.inZone && (long ? p0 < s.trigger : p0 > s.trigger);
        const to = end ?? (long !== past ? b.l : b.h), start = end != null || s.inZone || past ? p0 : s.trigger;
        if (end == null && !past && (long ? start < to : start > to)) continue; // price never got there in this candle
        const key = setupKey(mkt.coin, s, sliceStart);
        const n = Math.min(80, Math.floor(Math.abs(start - to) / step)), way = to < start ? -step : step;
        const prices = Array.from({ length: n + 1 }, (_, k) => start + k * way);
        if (prices[prices.length - 1] !== to) prices.push(to);
        for (const p of prices) {
          const r1 = at(p);
          const s1 = r1.setups.find(x => x.dir === s.dir && x.type === s.type && setupKey(mkt.coin, x, sliceStart) === key);
          if (shouldTake(s1)) { pick = s1; res = r1; break; }
        }
      }
      if (!pick || isTaken(seen, mkt.coin, pick, sliceStart)) continue;
      const t = newTrade(mkt, pick, sliceStart, riskUsd, thesis(res, pick));
      if (!t) continue;
      Object.assign(t, { replayed: true, fillFrom: sliceStart, fillTo: sliceEnd });
      out.push(t); seen.push(t);
    }
  }
  return out;
}
