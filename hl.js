// Hyperliquid order signing. Pure: no DOM, no network, no storage.
// Matches the official Python SDK byte for byte (test/hl.test.mjs checks it against vectors the SDK produced):
// action -> msgpack -> + nonce (8 bytes) + vault flag -> keccak256 = connectionId,
// then EIP-712 "Agent" { source: 'a' mainnet | 'b' testnet, connectionId } in the "Exchange" domain, chain 1337.
import { secp256k1, keccak_256 } from './vendor/noble.js';

const enc = new TextEncoder();
export const MAINNET = 'https://api.hyperliquid.xyz';
export const TESTNET = 'https://api.hyperliquid-testnet.xyz';

// ---------- numbers on the wire ----------
// Same as the SDK's float_to_wire: 8 decimals, trailing zeros dropped, no exponent.
export function floatToWire(x) {
  if (typeof x !== 'number' || !isFinite(x)) throw new Error('Not a number: ' + x);
  let s = x.toFixed(8);
  if (Math.abs(parseFloat(s) - x) >= 1e-12) throw new Error('Rounding would change ' + x);
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}
// Perp prices: at most 5 significant figures and 6 - szDecimals decimals (whole numbers are always allowed).
export function roundPx(px, szDec) {
  if (!(px > 0)) throw new Error('Bad price ' + px);
  const dec = Math.max(0, 6 - szDec);
  const sig = Number(px.toPrecision(5));
  const out = Number(sig.toFixed(dec));
  return out > 0 ? out : Number(px.toFixed(dec));
}
// Sizes: rounded down to szDecimals so the risk never exceeds what you set
export function floorSz(sz, szDec) {
  const f = 10 ** szDec;
  return Math.floor(sz * f + 1e-9) / f;
}
export const assetId = (dexIndex, indexInMeta) => (dexIndex > 0 ? 100000 + dexIndex * 10000 + indexInMeta : indexInMeta);

// ---------- actions ----------
const limitType = tif => ({ limit: { tif } });
const triggerType = (triggerPx, tpsl) => ({ trigger: { isMarket: true, triggerPx: floatToWire(triggerPx), tpsl } });
export function orderWire({ asset, isBuy, px, sz, reduceOnly = false, type }) {
  if (!Number.isInteger(asset) || asset < 0) throw new Error('Bad asset ' + asset);
  // size 0 only for a position TP/SL, where it means the whole position (as Hyperliquid's own app sends it)
  if (!(sz > 0) && !(sz === 0 && reduceOnly && type?.trigger)) throw new Error('Bad size ' + sz);
  return { a: asset, b: !!isBuy, p: floatToWire(px), s: floatToWire(sz), r: !!reduceOnly, t: type };
}
export const orderAction = (orders, grouping = 'na') => ({ type: 'order', orders, grouping });
export const cancelAction = cancels => ({ type: 'cancel', cancels: cancels.map(c => ({ a: c.asset, o: c.oid })) });
export const leverageAction = (asset, isCross, leverage) => {
  if (!Number.isInteger(leverage) || leverage < 1) throw new Error('Bad leverage ' + leverage);
  return { type: 'updateLeverage', asset, isCross: !!isCross, leverage };
};

// Market TP/SL fill with up to 10% slippage (Hyperliquid's rule); the limit sits at that bound.
const slip = (px, isBuy, f, szDec) => roundPx(px * (isBuy ? 1 + f : 1 - f), szDec);

// Entry plus its stop and target. Market entries go first on their own (see marketEntry); a resting limit carries
// its TP/SL as children that start working once it fills completely.
export function bracketLimit({ asset, long, entry, stop, target, sz, szDec }) {
  const close = !long;
  return orderAction([
    orderWire({ asset, isBuy: long, px: roundPx(entry, szDec), sz, type: limitType('Gtc') }),
    orderWire({ asset, isBuy: close, px: slip(target, close, 0.1, szDec), sz, reduceOnly: true, type: triggerType(roundPx(target, szDec), 'tp') }),
    orderWire({ asset, isBuy: close, px: slip(stop, close, 0.1, szDec), sz, reduceOnly: true, type: triggerType(roundPx(stop, szDec), 'sl') }),
  ], 'normalTpsl');
}
export function marketEntry({ asset, long, px, sz, szDec, slippage = 0.01 }) {
  return orderAction([orderWire({ asset, isBuy: long, px: slip(px, long, slippage, szDec), sz, type: limitType('Ioc') })]);
}
// TP/SL on the whole position (size 0), so a partial fill or a later add is still covered
export function positionTpsl({ asset, long, stop, target, sz = 0, szDec }) {
  const close = !long, out = [];
  if (target) out.push(orderWire({ asset, isBuy: close, px: slip(target, close, 0.1, szDec), sz, reduceOnly: true, type: triggerType(roundPx(target, szDec), 'tp') }));
  if (stop) out.push(orderWire({ asset, isBuy: close, px: slip(stop, close, 0.1, szDec), sz, reduceOnly: true, type: triggerType(roundPx(stop, szDec), 'sl') }));
  return orderAction(out, 'positionTpsl');
}
export function marketClose({ asset, long, px, sz, szDec, slippage = 0.05 }) {
  return orderAction([orderWire({ asset, isBuy: !long, px: slip(px, !long, slippage, szDec), sz, reduceOnly: true, type: limitType('Ioc') })]);
}

// ---------- msgpack (the subset actions use, same encoding as Python's msgpack.packb) ----------
export function msgpack(value) {
  const out = [];
  const u8 = (...b) => out.push(...b);
  const be = (n, bytes) => { for (let i = bytes - 1; i >= 0; i--) out.push(Number((BigInt(n) >> BigInt(8 * i)) & 0xffn)); };
  const put = v => {
    if (v === null || v === undefined) return u8(0xc0);
    if (v === true) return u8(0xc3);
    if (v === false) return u8(0xc2);
    if (typeof v === 'number') {
      if (!Number.isSafeInteger(v)) throw new Error('msgpack: only safe integers are allowed, got ' + v);
      if (v >= 0) {
        if (v < 0x80) return u8(v);
        if (v < 0x100) return u8(0xcc, v);
        if (v < 0x10000) { u8(0xcd); return be(v, 2); }
        if (v < 0x100000000) { u8(0xce); return be(v, 4); }
        u8(0xcf); return be(v, 8);
      }
      if (v >= -32) return u8(0x100 + v);
      if (v >= -128) return u8(0xd0, 0x100 + v);
      if (v >= -32768) { u8(0xd1); return be(0x10000 + v, 2); }
      if (v >= -2147483648) { u8(0xd2); return be(0x100000000 + v, 4); }
      u8(0xd3); return be((1n << 64n) + BigInt(v), 8);
    }
    if (typeof v === 'string') {
      const b = enc.encode(v), n = b.length;
      if (n < 32) u8(0xa0 | n);
      else if (n < 0x100) u8(0xd9, n);
      else if (n < 0x10000) { u8(0xda); be(n, 2); } else { u8(0xdb); be(n, 4); }
      for (const x of b) out.push(x);
      return;
    }
    if (Array.isArray(v)) {
      const n = v.length;
      if (n < 16) u8(0x90 | n); else if (n < 0x10000) { u8(0xdc); be(n, 2); } else { u8(0xdd); be(n, 4); }
      for (const x of v) put(x);
      return;
    }
    if (typeof v === 'object') {
      const keys = Object.keys(v).filter(k => v[k] !== undefined), n = keys.length;
      if (n < 16) u8(0x80 | n); else if (n < 0x10000) { u8(0xde); be(n, 2); } else { u8(0xdf); be(n, 4); }
      for (const k of keys) { put(k); put(v[k]); }
      return;
    }
    throw new Error('msgpack: unsupported ' + typeof v);
  };
  put(value);
  return Uint8Array.from(out);
}

// ---------- hashing and signing ----------
const hex = b => '0x' + [...b].map(x => x.toString(16).padStart(2, '0')).join('');
export const toHex = hex;
export function fromHex(h) {
  const s = h.startsWith('0x') ? h.slice(2) : h;
  if (s.length % 2 || /[^0-9a-f]/i.test(s)) throw new Error('Not hex');
  return Uint8Array.from(s.match(/../g) || [], x => parseInt(x, 16));
}
const cat = (...parts) => { const n = parts.reduce((s, p) => s + p.length, 0), out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const u64 = n => { const b = new Uint8Array(8); let x = BigInt(n); for (let i = 7; i >= 0; i--) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const word = n => { const b = new Uint8Array(32); let x = BigInt(n); for (let i = 31; i >= 0; i--) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const k = s => keccak_256(enc.encode(s));

export function actionHash(action, vaultAddress, nonce, expiresAfter) {
  const parts = [msgpack(action), u64(nonce)];
  if (vaultAddress) parts.push(Uint8Array.of(1), fromHex(vaultAddress)); else parts.push(Uint8Array.of(0));
  if (expiresAfter != null) parts.push(Uint8Array.of(0), u64(expiresAfter));
  return keccak_256(cat(...parts));
}
const DOMAIN_TYPE = k('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
const AGENT_TYPE = k('Agent(string source,bytes32 connectionId)');
const DOMAIN_SEP = keccak_256(cat(DOMAIN_TYPE, k('Exchange'), k('1'), word(1337), new Uint8Array(32)));
export function agentDigest(connectionId, mainnet) {
  const struct = keccak_256(cat(AGENT_TYPE, k(mainnet ? 'a' : 'b'), connectionId));
  return keccak_256(cat(Uint8Array.of(0x19, 0x01), DOMAIN_SEP, struct));
}
// Sign an L1 action (orders, cancels, leverage) with an API wallet key. Returns { r, s, v } as the API expects.
export function signL1(action, secretKey, nonce, mainnet = true, vaultAddress = null, expiresAfter = null) {
  const digest = agentDigest(actionHash(action, vaultAddress, nonce, expiresAfter), mainnet);
  const sig = secp256k1.sign(digest, secretKey, { prehash: false, lowS: true, format: 'recovered' });
  // r and s as hex numbers without leading zeros, as the Python SDK sends them
  const num = b => '0x' + BigInt(hex(b)).toString(16);
  return { r: num(sig.slice(1, 33)), s: num(sig.slice(33, 65)), v: 27 + sig[0] };
}
// Address of a secret key: last 20 bytes of keccak256(uncompressed public key without its prefix)
export function addressOf(secretKey) {
  return hex(keccak_256(secp256k1.getPublicKey(secretKey, false).slice(1)).slice(12));
}
// Parse a pasted private key: 32 bytes of hex, optional 0x, inside the curve order
export function parseKey(text) {
  const s = String(text || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]{64}$/i.test(s)) return null;
  const b = fromHex(s);
  try { secp256k1.getPublicKey(b); } catch { return null; }
  return b;
}
export const isAddress = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || '').trim());
export const sameAddress = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

// Nonces must be unique and rising; two actions in the same millisecond get consecutive values.
let lastNonce = 0;
export function nextNonce(now = Date.now()) { lastNonce = Math.max(now, lastNonce + 1); return lastNonce; }

// The request body for POST /exchange
export function exchangeBody(action, secretKey, mainnet = true, nonce = nextNonce()) {
  return { action, nonce, signature: signL1(action, secretKey, nonce, mainnet), vaultAddress: null, expiresAfter: null };
}

// Read an /exchange response: one entry per order ({ resting }, { filled }, { error } or a waiting string)
export function statusesOf(res) {
  if (!res || res.status !== 'ok') return { error: typeof res?.response === 'string' ? res.response : JSON.stringify(res) };
  const st = res.response?.data?.statuses;
  return { statuses: Array.isArray(st) ? st : [] };
}
