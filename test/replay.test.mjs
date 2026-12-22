// Replay tests: trades the app would have taken while it was closed. Run with: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { replayGap, volumeAt } from '../replay.js';
import { resolveFill, checkBars, newTrade, MIN_TAKE_SCORE } from '../trades.js';
import { H4, DAY, BASE_FUNDING_HR } from '../engine.js';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('ok -', name); };
const fx = JSON.parse(fs.readFileSync(new URL('./fixtures.json', import.meta.url), 'utf8'));
const markets = fx.assets.map(a => ({ mkt: { coin: a.coin, dex: a.dex, name: a.coin, ctx: a.ctx }, bars: a.bars.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v })) }));
const M15 = 15 * 60e3, T0 = 1797552000000;

function gapFor(bars, barsBack = 12) {
  const from = bars[bars.length - 1 - barsBack].t + 3600e3;
  return { from, until: bars[bars.length - 1].t + 3600e3, startPx: bars[bars.length - 1 - barsBack].o };
}

test('resolveFill: fills on the first 15m candle that reaches the entry', () => {
  const t = { ...newTrade({ coin: 'BTC', name: 'BTC' }, { dir: 'long', type: 'fvg', label: 'FVG pullback', grade: 'B', score: 78, entry: 100, stop: 95, target: 110, zone: { t: 1 } }, T0, 25), fillFrom: T0, fillTo: T0 + H4 };
  const bars = [{ t: T0, o: 102, h: 103, l: 101, c: 101.5 }, { t: T0 + M15, o: 101.5, h: 102, l: 99.6, c: 100.5 }, { t: T0 + 2 * M15, o: 100.5, h: 111, l: 100, c: 110.5 }];
  const f = resolveFill(t, bars, M15);
  assert.equal(f.status, 'live'); assert.equal(f.takenAt, T0 + M15); assert.equal(f.checkedTo, T0 + 2 * M15);
  assert.equal(f.expiresAt, T0 + M15 + 48 * 3600e3);
  assert.equal(f.fillFrom, undefined);
  const done = checkBars(f, bars, M15); // the next candle hits the target
  assert.equal(done.outcome, 'target'); assert.equal(done.r, 2);
});

test('resolveFill: the stop in the fill candle closes it, a target there is ignored', () => {
  const t = { ...newTrade({ coin: 'BTC', name: 'BTC' }, { dir: 'long', type: 'fvg', label: 'FVG pullback', grade: 'B', score: 78, entry: 100, stop: 95, target: 110, zone: { t: 1 } }, T0, 25), fillFrom: T0, fillTo: T0 + H4 };
  assert.equal(resolveFill(t, [{ t: T0, o: 105, h: 111, l: 94, c: 96 }], M15).outcome, 'stop');
  const f = resolveFill(t, [{ t: T0, o: 111, h: 112, l: 99, c: 101 }], M15);
  assert.equal(f.status, 'live'); // touched 112 > target before the fill: not counted
});

test('resolveFill: no fill when 15m candles never reach the entry', () => {
  const t = { ...newTrade({ coin: 'BTC', name: 'BTC' }, { dir: 'short', type: 'sweep', label: 'Sweep & reject', grade: 'A', score: 88, entry: 100, stop: 104, target: 92, level: 102 }, T0, 25), fillFrom: T0, fillTo: T0 + H4 };
  assert.equal(resolveFill(t, [{ t: T0, o: 98, h: 99.9, l: 97, c: 98 }, { t: T0 + H4, o: 98, h: 101, l: 97, c: 100 }], M15), null);
});

test('resolveFill: a price already past the entry is not a fill until it trades back there', () => {
  const mk = (dir, entry, stop, target) => ({ ...newTrade({ coin: 'BTC', name: 'BTC' }, { dir, type: 'sweep', label: 'x', grade: 'B', score: 78, entry, stop, target, level: 99 }, T0, 25), fillFrom: T0, fillTo: T0 + H4 });
  const under = [{ t: T0, o: 98, h: 98.6, l: 97.8, c: 98.4 }, { t: T0 + M15, o: 98.4, h: 99, l: 98.1, c: 98.8 }];
  assert.equal(resolveFill(mk('long', 100, 95, 110), under, M15), null, 'a long must not fill at 100 while the market trades at 98');
  assert.equal(resolveFill(mk('short', 96, 101, 86), under, M15), null, 'same for shorts, mirrored');
  const back = [...under, { t: T0 + 2 * M15, o: 98.8, h: 100.3, l: 98.7, c: 100.1 }];
  assert.equal(resolveFill(mk('long', 100, 95, 110), back, M15).takenAt, T0 + 2 * M15);
  const jump = [{ t: T0, o: 101, h: 101.5, l: 100.6, c: 100.8 }, { t: T0 + M15, o: 99.5, h: 99.8, l: 99.1, c: 99.4 }];
  assert.equal(resolveFill(mk('long', 100, 95, 110), jump, M15).takenAt, T0 + M15, 'a jump over the entry still fills');
});

test('replay skips a market whose volume at the time was under the minimum, even if it is busy now', () => {
  let some = 0;
  for (const { mkt, bars } of markets) {
    const { from, until, startPx } = gapFor(bars), i = bars.findIndex(b => b.t + H4 > from), vol = volumeAt(bars, i);
    const all = replayGap(mkt, bars, from, until, startPx, [], 25);
    some += all.length;
    assert.equal(replayGap(mkt, bars, from, until, startPx, [], 25, 1e15).length, 0);
    const quiet = bars.map((b, k) => (k < bars.length - 1 ? { ...b, v: b.v / 1e6 } : b)); // was quiet, got busy in the last candle
    assert.equal(replayGap({ ...mkt, ctx: { ...mkt.ctx, vol24: 5e9 } }, quiet, from, until, startPx, [], 25, Math.max(3e6, vol / 1e3)).length, 0, mkt.coin);
  }
  assert.ok(some > 0);
});

test('replay on two missed days of live data: every trade is valid and filled inside its candle', () => {
  let n = 0;
  for (const { mkt, bars } of markets) {
    const { from, until, startPx } = gapFor(bars);
    const got = replayGap(mkt, bars, from, until, startPx, [], 25);
    const combos = new Set(), keys = new Set();
    for (const t of got) {
      n++;
      assert.ok(t.replayed && t.status === 'live');
      assert.ok(t.fillFrom >= from && t.fillTo <= until && t.fillFrom < t.fillTo, mkt.coin + ' window');
      const b = bars.find(x => x.t <= t.fillFrom && t.fillFrom < x.t + H4);
      assert.ok(t.entry >= b.l - 1e-9 && t.entry <= b.h + 1e-9, `${mkt.coin} entry ${t.entry} outside candle ${b.l}-${b.h}`);
      if (t.dir === 'long') assert.ok(t.stop < t.entry && t.entry < t.target); else assert.ok(t.stop > t.entry && t.entry > t.target);
      assert.ok(t.score >= MIN_TAKE_SCORE);
      assert.ok(!keys.has(t.key)); keys.add(t.key);
      const combo = t.dir + t.type;
      assert.ok(!combos.has(combo), mkt.coin + ' two live trades of the same direction and type'); combos.add(combo);
    }
  }
  assert.ok(n >= 5, 'expected several replayed trades across 10 markets and 2 days, got ' + n);
});

test('replay respects trades that are already live', () => {
  const { mkt, bars } = markets.find(m => m.mkt.coin === 'BTC');
  const { from, until, startPx } = gapFor(bars);
  const all = replayGap(mkt, bars, from, until, startPx, [], 25);
  assert.ok(all.length > 0);
  const blocker = { ...all[0], fillFrom: undefined, fillTo: undefined, takenAt: from - 3600e3 };
  const again = replayGap(mkt, bars, from, until, startPx, [blocker], 25);
  assert.ok(!again.some(t => t.dir === blocker.dir && t.type === blocker.type), 'same direction and type should be blocked while live');
});

for (const [name, drift] of [['', 0.0025], [' (valid only once price is inside the candle: at its open the stop is still too wide)', 0.0004]])
test('replay finds a pullback into a fresh FVG that happened while closed' + name, () => {
  const bars = [];
  let p = 100;
  for (let i = 0; i < 200; i++) { const o = p, c = p * (1 + drift); bars.push({ t: T0 - 250 * H4 + i * H4, o, h: Math.max(o, c) * 1.004, l: Math.min(o, c) * 0.996, c, v: 40000 }); p = c; }
  const a = bars[bars.length - 1];
  bars.push({ t: a.t + H4, o: a.c, h: a.c * 1.03, l: a.c * 0.999, c: a.c * 1.028, v: 120000 });
  const b = bars[bars.length - 1];
  bars.push({ t: b.t + H4, o: b.c, h: b.c * 1.01, l: b.c * 0.997, c: b.c * 1.005, v: 60000 });
  const gapLo = bars[bars.length - 3].h, gapHi = bars[bars.length - 1].l;
  const c = bars[bars.length - 1];
  // the app closes, then a candle dips into the gap and closes back up, then another candle forms
  bars.push({ t: c.t + H4, o: c.c, h: c.c * 1.002, l: (gapLo + gapHi) / 2, c: c.c * 0.995, v: 48000 });
  const d = bars[bars.length - 1];
  bars.push({ t: d.t + H4, o: d.c, h: d.c * 1.004, l: d.c * 0.998, c: d.c * 1.001, v: 24000 });
  const mkt = { coin: 'TEST', name: 'TEST', ctx: { funding: BASE_FUNDING_HR, vol24: 20e6 } };
  // the app stopped watching 1 minute into candle c and reopened 1 hour into the candle after d
  const got = replayGap(mkt, bars, c.t + 60e3, d.t + H4 + 3600e3, c.o, [], 25);
  const fvg = got.find(t => t.type === 'fvg' && t.dir === 'long');
  assert.ok(fvg, 'expected an FVG long, got ' + got.map(t => t.dir + ':' + t.type).join());
  assert.ok(fvg.entry <= gapHi * 1.01 && fvg.entry >= d.l, 'filled at the gap');
  assert.equal(fvg.fillFrom, d.t);
  assert.equal(fvg.fillTo, d.t + H4);
  assert.ok(fvg.stop < gapLo);
});

test('nothing is replayed before the app stopped watching', () => {
  const { mkt, bars } = markets[0];
  const end = bars[bars.length - 1].t + 3600e3;
  assert.equal(replayGap(mkt, bars, end, end + 1000, bars[bars.length - 1].c, [], 25).length, 0);
});

// One real 4h candle from the fixtures, replayed on its own
function oneCandle(coin, i) {
  const { mkt, bars } = markets.find(m => m.mkt.coin === coin);
  return { b: bars[i], got: replayGap(mkt, bars.slice(0, i + 1), bars[i].t, bars[i].t + H4, bars[i].o, [], 25) };
}

test('replay keeps watching a setup that first reaches its zone graded under C', () => {
  const { b, got } = oneCandle('BTC', 189);
  const t = got.find(x => x.dir === 'long' && x.type === 'sweep');
  assert.ok(t && t.score >= MIN_TAKE_SCORE);
  assert.ok(t.entry < b.o && t.entry > b.l, 'fills at the first price that grades C, not at the open or the low');
});

test('a setup that appears mid-candle fills where price first made it valid, not at the best price of the candle', () => {
  const { b, got } = oneCandle('BTC', 150);
  const t = got.find(x => x.dir === 'short' && x.type === 'sweep');
  assert.ok(t);
  assert.ok(t.entry < b.o && t.entry > b.l && t.entry < b.h);
  assert.ok(b.o - t.entry < 0.2 * (b.o - b.l), 'close to the open, where it first qualified');
});

console.log(`\n${passed} replay tests passed`);
