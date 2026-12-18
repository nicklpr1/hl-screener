// Small canvas candle chart: last ~80 4h candles with the setup's zone, level, entry, stop and target.
import { fmtPrice, DAY } from './engine.js';

const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export function drawChart(canvas, bars, s) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h || !bars?.length) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);

  const C = { up: css('--long'), dn: css('--short'), ink: css('--ink'), dim: css('--dim'), faint: css('--faint'), line: css('--line'), accent: css('--accent'), entry: css('--entry'), b: css('--b') };
  const B = bars.slice(-80);
  let lo = Infinity, hi = -Infinity;
  for (const b of B) { if (b.l < lo) lo = b.l; if (b.h > hi) hi = b.h; }
  const marks = s ? [s.entry, s.stop, s.target, s.level, s.zone?.lo, s.zone?.hi].filter(v => v != null && isFinite(v)) : [];
  for (const v of marks) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const pad = (hi - lo) * 0.06 || hi * 0.01;
  lo -= pad; hi += pad;

  const padL = 6, padR = 70, padT = 10, padB = 20;
  const pw = w - padL - padR, ph = h - padT - padB;
  const step = pw / B.length, cw = Math.max(1.5, Math.min(9, step * 0.62));
  const X = i => padL + i * step + step / 2;
  const Y = p => padT + (hi - p) / (hi - lo) * ph;

  // day separators with dates
  g.font = '11px -apple-system, system-ui, sans-serif';
  g.textBaseline = 'alphabetic';
  let lastLabel = -Infinity;
  for (let i = 1; i < B.length; i++) {
    if (B[i].t % DAY !== 0) continue;
    const x = X(i) - step / 2;
    g.strokeStyle = C.line; g.lineWidth = 1;
    g.beginPath(); g.moveTo(Math.round(x) + .5, padT); g.lineTo(Math.round(x) + .5, padT + ph); g.stroke();
    if (x - lastLabel >= 48 && x < padL + pw - 30) {
      g.fillStyle = C.faint;
      g.fillText(new Date(B[i].t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }), x + 3, h - 6);
      lastLabel = x;
    }
  }

  // zone (FVG or EMA band)
  if (s?.zone) {
    let i0 = 0;
    if (s.zone.t) { const k = B.findIndex(b => b.t >= s.zone.t); i0 = k < 0 ? 0 : k; }
    g.fillStyle = hexA(C.accent, 0.16);
    const y1 = Y(s.zone.hi), y2 = Y(s.zone.lo);
    g.fillRect(X(i0) - step / 2, y1, padL + pw - (X(i0) - step / 2), Math.max(1, y2 - y1));
  }

  // candles
  for (let i = 0; i < B.length; i++) {
    const b = B[i], up = b.c >= b.o, col = up ? C.up : C.dn;
    g.strokeStyle = col; g.fillStyle = col; g.lineWidth = 1;
    const x = Math.round(X(i)) + .5;
    g.beginPath(); g.moveTo(x, Y(b.h)); g.lineTo(x, Y(b.l)); g.stroke();
    const yo = Y(b.o), yc = Y(b.c);
    g.fillRect(x - cw / 2, Math.min(yo, yc), cw, Math.max(1, Math.abs(yc - yo)));
  }

  // level lines across the chart, price tags on the right
  const line = (v, col, dash, lw) => {
    const y = Math.round(Y(v)) + .5;
    g.setLineDash(dash); g.strokeStyle = col; g.lineWidth = lw;
    g.beginPath(); g.moveTo(padL, y); g.lineTo(padL + pw, y); g.stroke(); g.setLineDash([]);
  };
  const tags = [];
  if (s) {
    if (s.level != null) line(s.level, C.dim, [2, 3], 1); // swept or broken level (named in the thesis)
    line(s.target, C.up, [6, 4], 1.2); tags.push({ v: s.target, col: C.up, pre: 'TP ' });
    line(s.entry, C.entry, [], 1.5); tags.push({ v: s.entry, col: C.entry, pre: 'E ' });
    line(s.stop, C.dn, [6, 4], 1.2); tags.push({ v: s.stop, col: C.dn, pre: 'SL ' });
  }
  const lastC = B[B.length - 1].c;
  if (!s || Math.abs(lastC - s.entry) / Math.abs(s.entry) > 0.001) tags.push({ v: lastC, col: C.b, pre: '', solid: true });
  for (const t of tags) t.y = Y(t.v);
  tags.sort((a, b) => a.y - b.y);
  for (let pass = 0; pass < 8; pass++) {
    for (let i = 1; i < tags.length; i++) {
      if (tags[i].y - tags[i - 1].y < 16) { const mid = (tags[i].y + tags[i - 1].y) / 2; tags[i - 1].y = mid - 8; tags[i].y = mid + 8; }
    }
    for (const t of tags) t.y = Math.max(padT + 8, Math.min(padT + ph - 8, t.y));
  }
  g.font = '600 10.5px -apple-system, system-ui, sans-serif';
  for (const t of tags) {
    g.fillStyle = t.solid ? t.col : hexA(t.col, 0.2);
    roundRect(g, padL + pw + 4, t.y - 8, padR - 6, 16, 4); g.fill();
    g.fillStyle = t.solid ? '#06141a' : t.col;
    g.fillText(t.pre + fmtPrice(t.v), padL + pw + 8, t.y + 4, padR - 14);
  }
}

function roundRect(g, x, y, w, h, r) { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }
function hexA(hex, a) {
  const m = hex.replace('#', '');
  const n = parseInt(m.length === 3 ? m.split('').map(c => c + c).join('') : m, 16);
  return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`;
}
