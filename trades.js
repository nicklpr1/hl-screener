// HL Swing: paper-trade tracking. Pure functions: no DOM, no network, no storage.
//
// Rules
// - A trade opens when a setup graded C or better reaches its entry (status "In zone"), at that price.
// - Each setup is taken once. While a trade is live, and for 4 hours after it closes, no second trade of the
//   same direction and setup type opens on that market. A different setup on the same market can still open.
// - A trade closes at its target, at its stop (at the worse of the stop and the price if price jumped past it),
//   or at market after 48 hours.
// - P&L uses the risk per trade at entry: size = risk / |entry - stop|. R = P&L / risk. Before fees and funding.
import { DAY, H4, GRADES, fmtPrice } from './engine.js';

export const HOLD_MS = 48 * 3600e3;
export const COOLDOWN_MS = H4;
export const MIN_TAKE_SCORE = GRADES[2][1]; // C or better
const KEY_MEMORY = 7 * DAY;

// Identity of a setup, from the structure it hangs on, so the same setup isn't taken twice.
export function setupKey(coin, s, now) {
  const anchor = s.type === 'fvg' ? s.zone?.t : s.type === 'ema' ? Math.floor(now / DAY) : fmtPrice(s.level);
  return `${coin}|${s.dir}|${s.type}|${anchor}`;
}

export function isTaken(trades, coin, s, now) {
  const key = setupKey(coin, s, now);
  for (const t of trades) {
    if (t.coin !== coin) continue;
    if (t.key === key && now - t.takenAt < KEY_MEMORY) return true;
    if (t.dir === s.dir && t.type === s.type && (t.status === 'live' || now - (t.exitAt || 0) < COOLDOWN_MS)) return true;
  }
  return false;
}

export const shouldTake = s => s && s.status === 'In zone' && s.score >= MIN_TAKE_SCORE;

export function newTrade(mkt, s, now, riskUsd, thesisText = '') {
  const long = s.dir === 'long';
  const entry = s.entry;
  if (!(riskUsd > 0) || !(long ? s.stop < entry && entry < s.target : s.stop > entry && entry > s.target)) return null;
  const per = Math.abs(entry - s.stop);
  return {
    id: now.toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    key: setupKey(mkt.coin, s, now),
    coin: mkt.coin, dex: mkt.dex || '', name: mkt.name || mkt.coin,
    dir: s.dir, type: s.type, label: s.label, grade: s.grade, score: s.score,
    entry, stop: s.stop, target: s.target, targetLabel: s.targetLabel || '',
    rr: Math.abs(s.target - entry) / per, riskUsd, size: riskUsd / per,
    zone: s.zone || null, level: s.level ?? null,
    thesis: thesisText,
    takenAt: now, expiresAt: now + HOLD_MS, checkedTo: now,
    status: 'live',
  };
}

export function pnlAt(t, price) {
  const pnl = t.size * (price - t.entry) * (t.dir === 'long' ? 1 : -1);
  return { pnl, r: pnl / t.riskUsd };
}

export function closeTrade(t, exit, at, outcome) {
  return { ...t, ...pnlAt(t, exit), exit, exitAt: at, outcome, status: 'closed', checkedTo: at };
}

// One live price observation. Returns the closed trade, or null if still open.
export function checkTick(t, px, now) {
  if (t.status !== 'live' || !(px > 0)) return null;
  const long = t.dir === 'long';
  if (long ? px <= t.stop : px >= t.stop) return closeTrade(t, px, now, 'stop');
  if (long ? px >= t.target : px <= t.target) return closeTrade(t, t.target, now, 'target');
  if (now >= t.expiresAt) return closeTrade(t, px, now, 'time');
  return null;
}

// Catch up on candles (oldest first) for the time the app wasn't watching.
// If one candle touched both the stop and the target, the stop is assumed first (conservative).
export function checkBars(t, bars, barMs) {
  if (t.status !== 'live') return null;
  const long = t.dir === 'long';
  for (const b of bars) {
    const end = b.t + barMs;
    if (end <= t.checkedTo) continue;
    if (b.t >= t.expiresAt) return closeTrade(t, b.o, t.expiresAt, 'time');
    const at = Math.max(b.t, t.checkedTo);
    if (long ? b.l <= t.stop : b.h >= t.stop) {
      const gapped = long ? b.o < t.stop : b.o > t.stop;
      return closeTrade(t, gapped && b.t >= t.checkedTo ? b.o : t.stop, at, 'stop');
    }
    if (long ? b.h >= t.target : b.l <= t.target) {
      const gapped = long ? b.o > t.target : b.o < t.target;
      return closeTrade(t, gapped && b.t >= t.checkedTo ? b.o : t.target, at, 'target');
    }
    if (end >= t.expiresAt) return closeTrade(t, b.c, t.expiresAt, 'time');
  }
  return null;
}

// A replayed trade (found while the app was closed) knows only the 4h window its entry was reached in.
// Find the first 15m candle in that window that traded at the entry (or jumped over it): that's the fill. Being
// beyond the entry isn't enough, or a long could "fill" above a market that never came back up to it. Inside the
// fill candle only the stop is checked (a target there may have printed before the fill). Returns null if it never filled.
export function resolveFill(t, bars, barMs) {
  const long = t.dir === 'long';
  let prev = null;
  for (const b of bars) {
    if (b.t + barMs <= t.fillFrom) continue;
    if (b.t >= t.fillTo) break;
    const jumped = prev && (prev.c - t.entry) * (b.o - t.entry) < 0;
    prev = b;
    if (!(b.l <= t.entry && b.h >= t.entry) && !jumped) continue;
    const at = Math.max(b.t, t.fillFrom);
    const { fillFrom, fillTo, ...rest } = t;
    const opened = { ...rest, takenAt: at, expiresAt: at + HOLD_MS, checkedTo: b.t + barMs };
    if (long ? b.l <= t.stop : b.h >= t.stop) return closeTrade(opened, t.stop, at, 'stop');
    return opened;
  }
  return null;
}

export function stats(list) {
  const s = { n: 0, wins: 0, pnl: 0, r: 0, targets: 0, stops: 0, timeouts: 0 };
  for (const t of list) {
    s.n++; s.pnl += t.pnl; s.r += t.r;
    if (t.r > 0) s.wins++;
    if (t.outcome === 'target') s.targets++; else if (t.outcome === 'stop') s.stops++; else s.timeouts++;
  }
  s.winRate = s.n ? s.wins / s.n : 0;
  s.avgR = s.n ? s.r / s.n : 0;
  return s;
}

// The trades a person could actually have held: at most `perSide` longs and `perSide` shorts open at once, and one trade
// per asset (NVDA on two exchanges is one asset). Taken in the order they opened, best score first when tied.
const assetOf = coin => coin.split(':').pop();
export function realistic(trades, perSide = 5) {
  const out = [];
  let open = [];
  for (const t of [...trades].sort((a, b) => a.takenAt - b.takenAt || b.score - a.score)) {
    open = open.filter(x => x.status === 'live' || x.exitAt > t.takenAt);
    if (open.some(x => assetOf(x.coin) === assetOf(t.coin)) || open.filter(x => x.dir === t.dir).length >= perSide) continue;
    open.push(t); out.push(t);
  }
  return out;
}
