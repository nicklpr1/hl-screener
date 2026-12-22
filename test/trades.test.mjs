// Paper-trade tests. Run with: npm test
import assert from 'node:assert/strict';
import { newTrade, checkTick, checkBars, isTaken, setupKey, shouldTake, stats, pnlAt, realistic, HOLD_MS, COOLDOWN_MS, MIN_TAKE_SCORE } from '../trades.js';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('ok -', name); };
const T0 = 1797552000000; // a 4h boundary
const M15 = 15 * 60e3;
const mkt = { coin: 'BTC', dex: '', name: 'BTC' };
const longS = { dir: 'long', type: 'fvg', label: 'FVG pullback', grade: 'B', score: 78, status: 'In zone', entry: 100, stop: 95, target: 110, targetLabel: 'the 10-day high', zone: { lo: 97, hi: 100, t: T0 - 8 * 3600e3 } };
const shortS = { dir: 'short', type: 'sweep', label: 'Sweep & reject', grade: 'A', score: 88, status: 'In zone', entry: 100, stop: 104, target: 92, level: 102.5 };

test('opens at the setup entry with size from dollar risk', () => {
  const t = newTrade(mkt, longS, T0, 25);
  assert.equal(t.status, 'live');
  assert.equal(t.size, 5);       // $25 / $5 risk per unit
  assert.equal(t.rr, 2);
  assert.equal(t.expiresAt, T0 + HOLD_MS);
  assert.deepEqual(pnlAt(t, 104), { pnl: 20, r: 0.8 });
});

test('only C or better setups in their entry zone are taken', () => {
  assert.equal(shouldTake(longS), true);
  assert.equal(shouldTake({ ...longS, status: 'Near' }), false);
  assert.equal(shouldTake({ ...longS, score: MIN_TAKE_SCORE - 1 }), false);
});

test('rejects a setup whose levels are out of order', () => {
  assert.equal(newTrade(mkt, { ...longS, stop: 101 }, T0, 25), null);
  assert.equal(newTrade(mkt, { ...shortS, target: 105 }, T0, 25), null);
});

test('long closes at target for +R, and at the stop for -1R', () => {
  const t = newTrade(mkt, longS, T0, 25);
  assert.equal(checkTick(t, 105, T0 + 1000), null);
  const win = checkTick(t, 110.4, T0 + 2000);
  assert.equal(win.outcome, 'target'); assert.equal(win.exit, 110); assert.equal(win.r, 2); assert.equal(win.pnl, 50);
  const loss = checkTick(t, 95, T0 + 3000);
  assert.equal(loss.outcome, 'stop'); assert.equal(loss.r, -1);
});

test('a live stop fills at the worse price when price jumps past it', () => {
  const t = newTrade(mkt, longS, T0, 25);
  const loss = checkTick(t, 94, T0 + 1000);
  assert.equal(loss.exit, 94); assert.equal(loss.r, -1.2);
});

test('short wins when price falls to target', () => {
  const t = newTrade(mkt, shortS, T0, 40);
  const win = checkTick(t, 91.9, T0 + 1000);
  assert.equal(win.outcome, 'target'); assert.equal(win.r, 2); assert.equal(win.pnl, 80);
  const loss = checkTick(t, 104.1, T0 + 1000);
  assert.equal(loss.outcome, 'stop'); assert.ok(Math.abs(loss.r + 1.025) < 1e-9);
});

test('closes at market after 48 hours', () => {
  const t = newTrade(mkt, longS, T0, 25);
  const done = checkTick(t, 103, T0 + HOLD_MS);
  assert.equal(done.outcome, 'time'); assert.ok(Math.abs(done.r - 0.6) < 1e-9);
});

test('candle catch-up: skips candles already watched, finds the target later', () => {
  const t = { ...newTrade(mkt, longS, T0, 25), checkedTo: T0 + 30 * 60e3 };
  const bars = [
    { t: T0, o: 100, h: 112, l: 99, c: 101 },           // before checkedTo: ignored even though it hit target
    { t: T0 + 2 * M15, o: 101, h: 104, l: 96, c: 103 },  // no hit
    { t: T0 + 3 * M15, o: 103, h: 111, l: 102, c: 110 }, // target
  ];
  const done = checkBars(t, bars, M15);
  assert.equal(done.outcome, 'target'); assert.equal(done.exit, 110); assert.equal(done.exitAt, T0 + 3 * M15);
});

test('candle catch-up: a candle touching both stop and target counts as the stop', () => {
  const t = newTrade(mkt, longS, T0, 25);
  const done = checkBars(t, [{ t: T0 + M15, o: 100, h: 111, l: 94, c: 100 }], M15);
  assert.equal(done.outcome, 'stop'); assert.equal(done.exit, 95);
});

test('candle catch-up: a gap through the stop fills at the open', () => {
  const t = newTrade(mkt, longS, T0, 25);
  const done = checkBars(t, [{ t: T0 + M15, o: 93, h: 94, l: 92, c: 93 }], M15);
  assert.equal(done.exit, 93); assert.equal(done.r, -1.4);
});

test('candle catch-up: expires inside the gap at 48 hours', () => {
  const t = newTrade(mkt, longS, T0, 25);
  const bars = [{ t: T0 + HOLD_MS - M15, o: 102, h: 103, l: 101, c: 102.5 }];
  const done = checkBars(t, bars, M15);
  assert.equal(done.outcome, 'time'); assert.equal(done.exit, 102.5); assert.equal(done.exitAt, T0 + HOLD_MS);
});

test('the same setup is never taken twice, a different setup on the market can be', () => {
  const t = newTrade(mkt, longS, T0, 25);
  assert.equal(isTaken([t], 'BTC', longS, T0 + 1000), true);
  // another FVG long on BTC while the first is live: blocked (one live trade per direction and type)
  assert.equal(isTaken([t], 'BTC', { ...longS, zone: { ...longS.zone, t: T0 } }, T0 + 1000), true);
  // a sweep short on the same market: allowed
  assert.equal(isTaken([t], 'BTC', shortS, T0 + 1000), false);
  // after it closes: same FVG still blocked, a new FVG allowed once the 4h cooldown passes
  const closed = checkTick(t, 110, T0 + 2000);
  assert.equal(isTaken([closed], 'BTC', longS, T0 + 2000 + COOLDOWN_MS + 1), true);
  assert.equal(isTaken([closed], 'BTC', { ...longS, zone: { ...longS.zone, t: T0 } }, T0 + 2000 + 1000), true);
  assert.equal(isTaken([closed], 'BTC', { ...longS, zone: { ...longS.zone, t: T0 } }, T0 + 2000 + COOLDOWN_MS + 1), false);
  assert.notEqual(setupKey('BTC', longS, T0), setupKey('ETH', longS, T0));
});

test('stats: win rate, average R and P&L', () => {
  const a = checkTick(newTrade(mkt, longS, T0, 25), 110, T0 + 1);  // +2R, +$50
  const b = checkTick(newTrade(mkt, longS, T0, 25), 95, T0 + 1);   // -1R, -$25
  const c = checkTick(newTrade(mkt, shortS, T0, 40), 92, T0 + 1);  // +2R, +$80
  const s = stats([a, b, c]);
  assert.equal(s.n, 3); assert.equal(s.wins, 2); assert.equal(s.pnl, 105); assert.equal(s.r, 3); assert.equal(s.avgR, 1);
  assert.equal(s.targets, 2); assert.equal(s.stops, 1);
  assert.equal(stats([]).winRate, 0);
});

test('realistic: caps each side, one trade per asset, and frees the slot when a trade closes', () => {
  const t = (coin, dir, takenAt, exitAt, score = 70) => ({ id: coin + takenAt, coin, dir, score, takenAt, exitAt, status: exitAt ? 'closed' : 'live' });
  const ids = l => l.map(x => x.id);
  assert.deepEqual(ids(realistic([t('A', 'long', 1), t('B', 'long', 2), t('C', 'long', 3), t('D', 'short', 4)], 2)), ['A1', 'B2', 'D4']);
  assert.deepEqual(ids(realistic([t('A', 'long', 1, 5), t('B', 'long', 2), t('C', 'long', 6)], 2)), ['A1', 'B2', 'C6'], 'a closed trade frees its slot');
  assert.deepEqual(ids(realistic([t('xyz:NVDA', 'long', 1), t('io:NVDA', 'long', 2), t('xyz:NVDA', 'short', 3)], 5)), ['xyz:NVDA1'], 'same asset on two exchanges is one bet');
  assert.deepEqual(ids(realistic([t('A', 'long', 1, null, 65), t('B', 'long', 1, null, 90)], 1)), ['B1'], 'best score first when tied');
});

console.log(`\n${passed} trade tests passed`);
