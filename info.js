// What each market is: names, logos and the About card's figures. Pure: no DOM, no network, no storage.
import { ALIAS, CG, KIND, ASOF, profileOf, liveFundamentals } from './assets.js';

export const DEX_NAMES = { xyz: 'trade[XYZ]', para: 'Paragon', io: 'EntropyIO', km: 'Markets by Kinetiq', mkts: 'Markets by Kinetiq', flx: 'Felix', vntl: 'Ventuals', hyna: 'HyENA', abcd: 'ABCDEx', cash: 'dreamcash' };

// kPEPE trades 1,000 PEPE: base symbol and multiplier
export function unitOf(coin) {
  return /^k[A-Z0-9]{2,}$/.test(coin) ? { base: coin.slice(1), mult: 1000 } : { base: coin, mult: 1 };
}
export const tickerOf = coin => (coin.includes(':') ? coin.split(':')[1] : coin);

// CoinGecko id for a crypto perp (static map first, then ids found at runtime)
export function cgIdOf(coin, extra) {
  if (coin.includes(':')) return null;
  return CG[coin] || extra?.[coin] || null;
}

// Keep only the CoinGecko fields the app uses
export function slimCg(r) {
  return {
    id: r.id, sym: r.symbol, name: r.name, img: r.image, px: r.current_price,
    mc: r.market_cap, rank: r.market_cap_rank, fdv: r.fully_diluted_valuation, vol: r.total_volume,
    circ: r.circulating_supply, total: r.total_supply, max: r.max_supply,
    ath: r.ath, athDate: r.ath_date, athPct: r.ath_change_percentage, atl: r.atl, atlDate: r.atl_date,
    c7: r.price_change_percentage_7d_in_currency, c30: r.price_change_percentage_30d_in_currency, c1y: r.price_change_percentage_1y_in_currency,
  };
}

// CoinGecko descriptions are HTML; keep the first few sentences as plain text
export function cleanDesc(html, max = 440) {
  if (!html) return '';
  let t = String(html).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > max * 0.4 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '') + '…';
}

// Categories worth showing: drop investor portfolios and duplicate ecosystem tags
export function pickCats(cats, n = 4) {
  const out = [];
  for (const c of cats || []) {
    if (!c || /portfolio|holdings|alleged|made in|fan token|ftx/i.test(c)) continue;
    if (!out.includes(c)) out.push(c);
    if (out.length >= n) break;
  }
  return out;
}

export function slimInfo(d) {
  const links = d.links || {};
  const web = (links.homepage || []).find(u => /^https?:\/\//.test(u || '')) || '';
  return {
    d: cleanDesc(d.description?.en),
    cats: pickCats(d.categories),
    web,
    x: links.twitter_screen_name || '',
    gen: d.genesis_date || '',
    algo: d.hashing_algorithm || '',
  };
}

// Name shown next to the ticker in lists
export function assetName(coin, cg) {
  const p = profileOf(coin);
  if (p) return p.n;
  if (cg?.name && cg.name.toUpperCase() !== unitOf(coin).base.toUpperCase()) return cg.name;
  return '';
}

export function kindOf(coin) {
  if (!coin.includes(':')) return 'crypto';
  return profileOf(coin)?.k || '';
}

// Logo candidates, best first: Hyperliquid's own icon, then CoinGecko or the stock logo
export function logoSources(coin, cg) {
  const out = [`https://app.hyperliquid.xyz/coins/${coin.includes(':') ? coin : unitOf(coin).base}.svg`];
  if (cg?.img) out.push(cg.img);
  const p = profileOf(coin), same = ALIAS[tickerOf(coin)];
  // An aliased ticker (ANTH is Anthropic's ANT) can belong to another company, so reuse the known market's icon instead
  if (same) out.push(`https://app.hyperliquid.xyz/coins/xyz:${same}.svg`);
  else if (p && p.sh) out.push(`https://financialmodelingprep.com/image-stock/${tickerOf(coin) === 'PURRDAT' ? 'PURR' : tickerOf(coin)}.png`);
  return out;
}
export function monogram(coin) {
  const t = unitOf(tickerOf(coin)).base.replace(/[^A-Z0-9]/gi, '');
  return (t.slice(0, t.length > 3 ? 2 : 3) || '?').toUpperCase();
}
// Stable hue per ticker for the monogram
export function hueOf(coin) { let h = 0; for (const ch of coin) h = (h * 31 + ch.charCodeAt(0)) % 360; return h; }

// ---------- formatting ----------
export function money(v) {
  if (v == null || !isFinite(v)) return '-';
  const a = Math.abs(v), s = v < 0 ? '-$' : '$';
  if (a >= 1e12) return s + (a / 1e12).toPrecision(3) + 'T';
  if (a >= 1e9) return s + (a / 1e9).toPrecision(3) + 'B';
  if (a >= 1e6) return s + (a / 1e6).toPrecision(3) + 'M';
  if (a >= 1e3) return s + (a / 1e3).toPrecision(3) + 'K';
  return s + a.toPrecision(3);
}
export function count(v) {
  if (v == null || !isFinite(v)) return '-';
  const a = Math.abs(v);
  if (a >= 1e12) return (v / 1e12).toPrecision(3) + 'T';
  if (a >= 1e9) return (v / 1e9).toPrecision(3) + 'B';
  if (a >= 1e6) return (v / 1e6).toPrecision(3) + 'M';
  if (a >= 1e3) return (v / 1e3).toPrecision(3) + 'K';
  return String(Math.round(v));
}
export function price(v) {
  if (v == null || !isFinite(v) || v <= 0) return '-';
  if (v >= 1000) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (v >= 1) return '$' + v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return '$' + v.toPrecision(3);
}
const pctS = (v, d = 1) => (v == null || !isFinite(v) ? '-' : (v >= 0 ? '+' : '') + v.toFixed(d) + '%');
const day = iso => { const t = Date.parse(iso); return isFinite(t) ? new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : ''; };
const cls = v => (v == null || !isFinite(v) ? '' : v < 0 ? 'neg' : 'pos');

// ---------- the About card ----------
// m: { coin, dex, live, ctx: { funding, vol24, oi, mark }, meta: { maxLev, isolated } }
// Returns { title, kind, desc, cells: [{ l, v, s, c }], range, links, cats, foot }
export function about(m, cg, info, dexFull) {
  const coin = m.coin, px = m.live;
  const p = profileOf(coin);
  const kind = kindOf(coin);
  const { base, mult } = unitOf(coin);
  const out = { title: '', kind: KIND[kind] || (m.dex ? 'HIP-3 market' : ''), desc: '', cells: [], ret: [], range: null, links: [], cats: [], foot: [] };
  const cell = (l, v, s = '', c = '') => out.cells.push({ l, v, s, c });

  if (p) {
    out.title = p.n;
    out.desc = p.d;
    if (p.sec || p.ind) out.kind += ' · ' + (p.ind || p.sec);
    const f = liveFundamentals(p, px) || {};
    if (kind === 'stock' && p.sh) {
      cell('Market cap', money(f.cap), 'at this price');
      if (p.eps != null) cell('P/E', f.pe ? f.pe.toFixed(1) : 'n/a', p.eps > 0 ? `EPS $${p.eps.toFixed(2)} (TTM)` : `loss of $${Math.abs(p.eps).toFixed(2)}/share`);
      if (p.dps) cell('Dividend yield', (f.yield * 100).toFixed(2) + '%', `$${p.dps.toFixed(2)} a year`);
      cell('Shares', count(p.sh), 'outstanding');
    } else if (kind === 'etf' && p.sh) {
      cell('Fund size', money(f.cap), 'at this price');
      if (p.sy) cell('SEC yield', p.sy.toFixed(2) + '%', '30-day');
      else if (p.dps) cell('Dividend yield', (f.yield * 100).toFixed(2) + '%', `$${p.dps.toFixed(2)} a year`);
    }
    if (p.hi && p.lo) out.range = { lo: p.lo, hi: p.hi, at: f.range, text: `${price(p.lo)} to ${price(p.hi)}` };
    if (p.ceo) cell('CEO', p.ceo);
    if (p.hq) cell('Headquarters', p.hq);
    if (p.emp) cell('Employees', p.emp.toLocaleString('en-US'));
    if (p.fy) cell('Founded', String(p.fy));
    if (p.sh) out.foot.push(`Company figures as of ${day(ASOF)}; market cap, P/E and yield use the live price.`);
  } else if (!m.dex) {
    out.title = cg?.name || base;
    out.desc = info?.d || '';
    out.cats = info?.cats || [];
    if (cg) {
      cell('Market cap', money(cg.mc), cg.rank ? `rank #${cg.rank}` : '');
      cell('Fully diluted', money(cg.fdv), cg.fdv && cg.mc ? `${(cg.mc / cg.fdv * 100).toFixed(0)}% is circulating` : '');
      const sym = (cg.sym || base).toUpperCase();
      cell('Circulating', count(cg.circ) + ' ' + sym, cg.max ? `of ${count(cg.max)} max` : cg.total ? `of ${count(cg.total)} total` : 'no max supply');
      cell('24h volume', money(cg.vol), 'all exchanges');
      if (cg.ath) cell('All-time high', price(cg.ath), `${day(cg.athDate)} · ${pctS(cg.athPct, 0)}`, '');
      if (cg.atl) cell('All-time low', price(cg.atl), day(cg.atlDate));
      out.ret = [['7 days', cg.c7], ['30 days', cg.c30], ['1 year', cg.c1y]].map(([l, v]) => ({ l, v: pctS(v), s: '', c: cls(v) }));
      if (info?.gen) cell('Launched', day(info.gen));
      out.foot.push('Crypto data from CoinGecko.');
    }
    if (mult > 1) out.foot.unshift(`This market trades in units of ${mult.toLocaleString('en-US')} ${base}; figures above are per 1 ${base}.`);
    if (info?.web) out.links.push({ t: 'Website', u: info.web });
    if (info?.x) out.links.push({ t: 'X', u: 'https://x.com/' + encodeURIComponent(info.x) });
  } else {
    out.title = tickerOf(coin);
    out.desc = 'No profile for this market yet.';
  }

  // Hyperliquid stats for every market
  const c = m.ctx || {};
  const hl = [];
  if (c.oi > 0 && c.mark > 0) hl.push({ l: 'Open interest', v: money(c.oi * c.mark), s: 'on Hyperliquid' });
  hl.push({ l: '24h volume', v: money(c.vol24), s: 'on Hyperliquid' });
  const apr = (c.funding || 0) * 24 * 365 * 100;
  hl.push({ l: 'Funding', v: (apr >= 0 ? '+' : '') + apr.toFixed(1) + '% APR', s: apr >= 0 ? 'longs pay shorts' : 'shorts pay longs', c: '' });
  hl.push({ l: 'Max leverage', v: (m.meta?.maxLev || 1) + 'x', s: m.meta?.isolated ? 'isolated margin only' : 'cross or isolated' });
  out.hl = hl;
  out.venue = m.dex ? `HIP-3 market on ${dexFull || DEX_NAMES[m.dex] || m.dex}` : 'Hyperliquid perp';
  return out;
}
