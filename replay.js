// HL Swing: replay of the time the app wasn't watching. Pure functions: no DOM, no network, no storage.
//
// Steps through the missed 4h candles one at a time, grading the market exactly as the live app would have
// at each moment, and returns the paper trades it would have opened:
// - a setup graded C or better already in its entry zone when a candle opened, filled at that open, or
// - a setup whose entry (trigger) price was reached inside a candle, filled at the first price where the
//   live app would have seen it "In zone".
// Each returned trade carries fillFrom/fillTo (the window its entry was reached in); trades.resolveFill
// later pins the exact fill on 15m candles and drops it if the entry never actually printed.
import { analyze, thesis, H4, MIN_BARS } from './engine.js';
import { newTrade, isTaken, shouldTake, setupKey } from './trades.js';

export const MAX_GAP = 7 * 864e5;

export function replayGap(mkt, bars, from, until, startPx, existing, riskUsd) {
  const out = [], seen = [...existing];
  const i0 = bars.findIndex(b => b.t + H4 > from);
  if (i0 < 0) return out;
  for (let i = Math.max(i0, MIN_BARS - 1); i < bars.length; i++) {
    const b = bars[i];
    if (b.t >= until) break;
    const sliceStart = Math.max(b.t, from), sliceEnd = Math.min(b.t + H4, until);
    const first = b.t < from; // the app watched the start of this candle
    const p0 = first && startPx > 0 ? startPx : b.o;
    const hist = bars.slice(0, i);
    const at = px => analyze({ ...mkt, bars: [...hist, { t: b.t, o: b.o, h: Math.max(b.o, p0, px), l: Math.min(b.o, p0, px), c: px, v: 0 }], price: px });
    const r0 = at(p0);
    if (!r0.ok) continue;
    for (const s of r0.setups) {
      let pick = null, res = null;
      if (s.inZone) {
        if (first) continue; // the live app already saw this one
        pick = s; res = r0;
      } else if (s.trigger != null) {
        // Walk price from the trigger toward the candle's extreme, as the live app would have seen it, and take
        // the first price where this setup is in zone. It can be missing near the top of a zone (stop too far
        // for a swing), so keep going rather than stopping at the first miss.
        const long = s.dir === 'long', step = 0.05 * r0.hATR, extreme = long ? b.l : b.h;
        if (long ? s.trigger < extreme : s.trigger > extreme) continue; // price never got there in this candle
        const key = setupKey(mkt.coin, s, sliceStart);
        const n = Math.min(80, Math.floor(Math.abs(s.trigger - extreme) / step));
        const prices = Array.from({ length: n + 1 }, (_, k) => s.trigger + (long ? -k : k) * step);
        if (prices[prices.length - 1] !== extreme) prices.push(extreme);
        for (const p of prices) {
          const r1 = at(p);
          const s1 = r1.setups.find(x => x.dir === s.dir && x.type === s.type && setupKey(mkt.coin, x, sliceStart) === key);
          if (s1?.inZone) { pick = s1; res = r1; break; }
        }
      }
      if (!pick || !shouldTake(pick) || isTaken(seen, mkt.coin, pick, sliceStart)) continue;
      const t = newTrade(mkt, pick, sliceStart, riskUsd, thesis(res, pick));
      if (!t) continue;
      Object.assign(t, { replayed: true, fillFrom: sliceStart, fillTo: sliceEnd });
      out.push(t); seen.push(t);
    }
  }
  return out;
}
