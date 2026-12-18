// Run with: npm test   (Node 18+). No dependencies.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analyze, ema, atr, toDaily, mirror, gradeOf, fmtPrice, thesis, GRADES, BASE_FUNDING_HR, H4, DAY } from '../engine.js';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('ok -', name); };

const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
const toBars = r => r.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));
const inputs = fx.assets.map(a => {
  const bars = toBars(a.bars);
  bars[bars.length - 1].c = a.price;
  return { coin: a.coin, dex: a.dex, bars, price: a.price, ctx: a.ctx };
});

test('ema and atr basics', () => {
  assert.deepEqual(ema([1, 1, 1], 3), [1, 1, 1]);
  const e = ema([10, 20], 3); // k = 0.5
  assert.equal(e[1], 15);
  const bars = [{ h: 11, l: 9, c: 10 }, { h: 12, l: 10, c: 11 }, { h: 13, l: 11, c: 12 }];
  assert.equal(atr(bars, 14), 2);
});

test('toDaily groups by UTC day and drops a partial first day', () => {
  const t0 = 20000 * DAY + 2 * H4; // starts mid-day
  const bars = Array.from({ length: 16 }, (_, i) => ({ t: t0 + i * H4, o: i, h: i + 1, l: i - 1, c: i + 0.5, v: 1 }));
  const d = toDaily(bars);
  assert.equal(d[0].t, 20001 * DAY);
  assert.equal(d[0].o, 4);
  assert.equal(d[0].c, 9.5);
  assert.equal(d[0].h, 10);
  assert.equal(d[0].l, 3);
});

test('every setup on live data has stop < entry < target (long) or the reverse (short), R:R >= 1.5', () => {
  let n = 0;
  for (const a of inputs) {
    const r = analyze(a);
    assert.ok(r.ok, a.coin + ' ' + r.reason);
    for (const s of r.setups) {
      n++;
      if (s.dir === 'long') assert.ok(s.stop < s.entry && s.entry < s.target, a.coin + ' long order');
      else assert.ok(s.stop > s.entry && s.entry > s.target, a.coin + ' short order');
      assert.ok(s.rr >= 1.5 - 1e-9, a.coin + ' rr');
      assert.ok(s.score >= 0 && s.score <= 100);
      assert.ok(Math.abs(s.entry - s.stop) <= 1.25 * r.dATR + 1e-9, a.coin + ' stop too wide');
      assert.equal(s.grade, gradeOf(s.score));
      assert.ok(thesis(r, s).length > 40);
    }
  }
  assert.ok(n > 5, 'expected several setups across fixtures, got ' + n);
});

test('longs and shorts use identical rules (mirrored prices give mirrored setups and equal scores)', () => {
  for (const a of inputs) {
    const base = { ...a, ctx: { ...a.ctx, funding: BASE_FUNDING_HR } };
    const m = { ...base, bars: mirror(base.bars), price: -base.price };
    const k1 = analyze(base).setups.map(s => s.dir + s.type + s.score).sort().join();
    const k2 = analyze(m).setups.map(s => (s.dir === 'long' ? 'short' : 'long') + s.type + s.score).sort().join();
    assert.equal(k1, k2, a.coin);
  }
});

test('setups far from entry are never graded A', () => {
  for (const a of inputs) for (const s of analyze(a).setups) {
    if (!s.inZone && s.dist > 1) assert.ok(s.score < GRADES[0][1], a.coin);
  }
});

test('synthetic uptrend with a fresh 4h FVG gives an in-zone FVG long', () => {
  const bars = [];
  let p = 100;
  const t0 = 20000 * DAY;
  for (let i = 0; i < 200; i++) { // steady uptrend, 0.25% per bar with a wiggle
    const o = p, c = p * 1.0025, h = Math.max(o, c) * 1.004, l = Math.min(o, c) * 0.996;
    bars.push({ t: t0 + i * H4, o, h, l, c, v: 100 }); p = c;
  }
  // displacement candle leaves a gap between bar[n-3].h and bar[n-1].l
  const n = bars.length;
  const a0 = bars[n - 1];
  bars.push({ t: a0.t + H4, o: a0.c, h: a0.c * 1.03, l: a0.c * 0.999, c: a0.c * 1.028, v: 300 });
  const b1 = bars[bars.length - 1];
  bars.push({ t: b1.t + H4, o: b1.c, h: b1.c * 1.01, l: b1.c * 0.997, c: b1.c * 1.005, v: 150 });
  const gapLo = bars[bars.length - 3].h, gapHi = bars[bars.length - 1].l;
  assert.ok(gapHi > gapLo);
  // forming bar pulls back into the gap
  const price = (gapLo + gapHi) / 2;
  const last = bars[bars.length - 1];
  bars.push({ t: last.t + H4, o: last.c, h: last.c, l: price, c: price, v: 50 });
  const r = analyze({ coin: 'TEST', bars, price, ctx: { funding: BASE_FUNDING_HR, vol24: 20e6 } });
  const fvg = r.setups.find(s => s.type === 'fvg' && s.dir === 'long');
  assert.ok(fvg, 'expected an FVG long, got ' + r.setups.map(s => s.dir + ':' + s.type).join());
  assert.equal(fvg.inZone, true);
  assert.ok(fvg.stop < gapLo && fvg.target > price);
});

test('short history is skipped, not graded', () => {
  const r = analyze({ coin: 'NEW', bars: inputs[0].bars.slice(-50), ctx: {} });
  assert.equal(r.ok, false);
});

test('price formatting', () => {
  assert.equal(fmtPrice(45377), '45,377');
  assert.equal(fmtPrice(142.351), '142.35');
  assert.equal(fmtPrice(0.66263), '0.66263');
  assert.equal(fmtPrice(null), '-');
});

console.log(`\n${passed} tests passed`);
