import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CG, HIP3, KIND, ALIAS, OVERRIDE, profileOf, liveFundamentals } from '../assets.js';
import { about, assetName, cleanDesc, pickCats, unitOf, cgIdOf, logoSources, monogram, money } from '../info.js';

const fixtures = JSON.parse(readFileSync(new URL('./fixtures.json', import.meta.url))).assets;

test('every profile has a name, a known kind and a description', () => {
  for (const [t, p] of Object.entries(HIP3)) {
    assert.ok(p.n && p.d, t);
    assert.ok(KIND[p.k], `${t} kind ${p.k}`);
    if (p.hi || p.lo) assert.ok(p.hi > p.lo, `${t} 52-week range`);
    if (p.eps != null) assert.ok(p.sh > 0, `${t} EPS without shares`);
  }
  for (const [c, p] of Object.entries(OVERRIDE)) assert.ok(c.includes(':') && p.n && KIND[p.k], c);
  for (const [a, t] of Object.entries(ALIAS)) assert.ok(HIP3[t], `alias ${a} -> ${t}`);
});

test('crypto ids are CoinGecko slugs', () => {
  for (const [coin, id] of Object.entries(CG)) assert.match(id, /^[a-z0-9-]+$/, coin);
  assert.equal(CG.BTC, 'bitcoin');
  assert.equal(cgIdOf('kPEPE'), 'pepe');
  assert.equal(cgIdOf('xyz:NVDA'), null);
  assert.equal(cgIdOf('NEWCOIN', { NEWCOIN: 'new-coin' }), 'new-coin');
});

test('profiles resolve across exchanges, aliases and overrides', () => {
  assert.equal(profileOf('xyz:NVDA').n, 'NVIDIA');
  assert.equal(profileOf('io:NVDA'), profileOf('xyz:NVDA'));
  assert.equal(profileOf('para:ANTH'), HIP3.ANT);      // follows the Nasdaq shares
  assert.equal(profileOf('io:ANTH').k, 'preipo');      // its own price scale
  assert.equal(profileOf('BTC'), null);
  assert.equal(profileOf('xyz:NOTREAL'), null);
});

test('live fundamentals scale with price', () => {
  const p = { sh: 1e9, eps: 5, dps: 2, hi: 150, lo: 50 };
  const f = liveFundamentals(p, 100);
  assert.equal(f.cap, 1e11);
  assert.equal(f.pe, 20);
  assert.equal(f.yield, 0.02);
  assert.equal(f.range, 0.5);
  assert.equal(liveFundamentals({ ...p, eps: -3 }, 100).pe, null); // losses: no P/E
  assert.equal(liveFundamentals(p, 200).range, 1);                 // clamped above the 52-week high
  assert.equal(liveFundamentals(p, 0), null);
});

test('k-prefixed coins are 1,000 units', () => {
  assert.deepEqual(unitOf('kPEPE'), { base: 'PEPE', mult: 1000 });
  assert.deepEqual(unitOf('KAS'), { base: 'KAS', mult: 1 });
  assert.deepEqual(unitOf('kBONK'), { base: 'BONK', mult: 1000 });
  assert.match(logoSources('kPEPE')[0], /\/coins\/PEPE\.svg$/);
  assert.match(logoSources('xyz:NVDA')[0], /\/coins\/xyz:NVDA\.svg$/);
  assert.match(logoSources('xyz:NVDA').at(-1), /image-stock\/NVDA\.png$/);
  assert.match(logoSources('para:ANTH').at(-1), /\/coins\/xyz:ANT\.svg$/, 'an aliased ticker never falls back to another company');
  assert.equal(monogram('xyz:SP500'), 'SP');
});

test('descriptions are cleaned and trimmed at a sentence', () => {
  assert.equal(cleanDesc('<p>A <a href="x">coin</a> &amp; a chain.</p>'), 'A coin & a chain.');
  const long = 'One sentence here. '.repeat(60);
  const d = cleanDesc(long);
  assert.ok(d.length <= 440 && d.endsWith('.'));
  assert.deepEqual(pickCats(['Layer 1 (L1)', 'Binance Labs Portfolio', 'Layer 1 (L1)', 'Meme']), ['Layer 1 (L1)', 'Meme']);
  assert.equal(money(3.46e12), '$3.46T');
  assert.equal(money(422e6), '$422M');
});

test('the About card covers every fixture market', () => {
  for (const f of fixtures) {
    const coin = f.coin;
    const m = { coin, dex: f.dex || '', live: f.price, ctx: { funding: 0.0000125, vol24: 5e7, oi: 1000, mark: f.price }, meta: { maxLev: 10, isolated: false } };
    const cg = coin.includes(':') ? null : { name: 'Coin', sym: coin.toLowerCase(), mc: 1e9, fdv: 2e9, circ: 5e8, total: 1e9, max: null, vol: 1e8, ath: 10, athDate: '2025-01-01T00:00:00Z', athPct: -50, atl: 1, atlDate: '2020-01-01T00:00:00Z', c7: 1, c30: -2, c1y: 30 };
    const a = about(m, cg, { d: 'desc', cats: ['Meme'], web: 'https://example.org', x: 'example' }, 'trade[XYZ]');
    assert.ok(a.title, coin);
    assert.ok(a.hl.length >= 3, coin);
    if (!m.dex) { assert.equal(a.ret.length, 3); assert.equal(a.links.length, 2); }
    assert.ok(assetName(coin, cg) !== undefined);
  }
});
