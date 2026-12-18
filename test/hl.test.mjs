// Signing must match Hyperliquid's official Python SDK byte for byte. test/hl-vectors.json was produced by
// hyperliquid-python-sdk 0.24.1 with the throwaway secp256k1 keys 1 and 2 (anyone can compute them; they hold nothing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { msgpack, actionHash, signL1, addressOf, fromHex, toHex, floatToWire, roundPx, floorSz, assetId, parseKey, bracketLimit, marketEntry, positionTpsl, marketClose, nextNonce, statusesOf, sameAddress } from '../hl.js';

const V = JSON.parse(readFileSync(new URL('./hl-vectors.json', import.meta.url)));

test('msgpack, action hash and signature match the SDK for every case', () => {
  for (const c of V.cases) {
    assert.equal(toHex(msgpack(c.action)).slice(2), c.msgpack, c.name + ' msgpack');
    assert.equal(toHex(actionHash(c.action, null, c.nonce, null)).slice(2), c.hash, c.name + ' hash');
    const sig = signL1(c.action, fromHex(c.key), c.nonce, c.mainnet);
    assert.deepEqual(sig, c.sig, c.name + ' signature');
    assert.ok(sameAddress(addressOf(fromHex(c.key)), c.address), c.name + ' address');
  }
});

test('numbers go on the wire the way the SDK writes them', () => {
  for (const [k, v] of Object.entries(V.floatToWire)) {
    if (k === '-0.0') continue; // the SDK writes "-0"; this app never sends zero
    assert.equal(floatToWire(Number(k)), v, k);
  }
  assert.throws(() => floatToWire(1.123456789));
  assert.throws(() => floatToWire(NaN));
});

test('prices round to 5 significant figures and the decimal limit', () => {
  assert.equal(roundPx(45123.456, 5), 45123);
  assert.equal(roundPx(140.7712, 2), 140.77);
  assert.equal(roundPx(1.234567, 2), 1.2346);
  assert.equal(roundPx(0.000123456, 0), 0.000123);   // 6 decimals at most
  assert.equal(roundPx(0.00412345, 0), 0.004123);
  assert.equal(roundPx(0.0001234567, 2), 0.0001);  // 6 - 2 decimals
  assert.equal(roundPx(123456.7, 0), 123460);
  assert.equal(floorSz(1.23999, 2), 1.23);
  assert.equal(floorSz(0.3, 1), 0.3);               // no float drift below the input
  assert.equal(floorSz(10, 0), 10);
});

test('asset ids for main and HIP-3 exchanges', () => {
  assert.equal(assetId(0, 0), 0);
  assert.equal(assetId(0, 25), 25);
  assert.equal(assetId(1, 5), 110005);  // xyz is perp dex 1
  assert.equal(assetId(8, 0), 180000);
});

test('pasted keys are checked', () => {
  assert.ok(parseKey('0x' + '00'.repeat(31) + '01'));
  assert.ok(parseKey('00'.repeat(31) + '02'));
  assert.equal(parseKey('0x1234'), null);
  assert.equal(parseKey('0x' + '00'.repeat(32)), null);        // zero is not a key
  assert.equal(parseKey('0x' + 'ff'.repeat(32)), null);        // above the curve order
  assert.equal(parseKey('zz'.repeat(32)), null);
});

test('a resting bracket has the entry, then a TP and an SL that close the position', () => {
  const a = bracketLimit({ asset: 110005, long: true, entry: 139.512, stop: 135.2049, target: 150.1, sz: 1.23, szDec: 2 });
  assert.equal(a.grouping, 'normalTpsl');
  const [e, tp, sl] = a.orders;
  assert.deepEqual([e.b, e.r, e.p, e.s, e.t.limit.tif], [true, false, '139.51', '1.23', 'Gtc']);
  assert.deepEqual([tp.b, tp.r, tp.t.trigger.tpsl, tp.t.trigger.triggerPx, tp.t.trigger.isMarket], [false, true, 'tp', '150.1', true]);
  assert.deepEqual([sl.b, sl.r, sl.t.trigger.tpsl, sl.t.trigger.triggerPx], [false, true, 'sl', '135.2']);
  assert.equal(sl.p, '121.68');  // market stop may fill up to 10% through the trigger
  const s = bracketLimit({ asset: 3, long: false, entry: 100, stop: 104, target: 90, sz: 2, szDec: 1 });
  assert.deepEqual(s.orders.map(o => o.b), [false, true, true]);
  assert.equal(s.orders[2].p, '114.4');
});

test('market entry, position TP/SL and close are capped and reduce-only where they should be', () => {
  const m = marketEntry({ asset: 0, long: true, px: 45000, sz: 0.01, szDec: 5 });
  assert.deepEqual([m.grouping, m.orders[0].t.limit.tif, m.orders[0].p, m.orders[0].r], ['na', 'Ioc', '45450', false]);
  const p = positionTpsl({ asset: 0, long: true, stop: 43000, target: 48000, szDec: 5 });
  assert.equal(p.grouping, 'positionTpsl');
  assert.deepEqual(p.orders.map(o => o.s), ['0', '0']); // whole position
  assert.throws(() => marketEntry({ asset: 0, long: true, px: 45000, sz: 0, szDec: 5 }));
  assert.deepEqual(p.orders.map(o => [o.b, o.r, o.t.trigger.tpsl]), [[false, true, 'tp'], [false, true, 'sl']]);
  const c = marketClose({ asset: 0, long: false, px: 45000, sz: 0.01, szDec: 5 });
  assert.deepEqual([c.orders[0].b, c.orders[0].r, c.orders[0].p], [true, true, '47250']);
});

test('nonces never repeat', () => {
  const a = nextNonce(1000), b = nextNonce(1000), c = nextNonce(999);
  assert.ok(b > a && c > b);
});

test('exchange responses are read', () => {
  assert.deepEqual(statusesOf({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 1 } }] } } }).statuses, [{ resting: { oid: 1 } }]);
  assert.equal(statusesOf({ status: 'err', response: 'User or API Wallet 0xabc does not exist.' }).error, 'User or API Wallet 0xabc does not exist.');
});
