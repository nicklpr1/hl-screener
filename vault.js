// The API wallet key, encrypted on this device. Two locks:
//  1. your PIN: PBKDF2-SHA256 (600,000 rounds) -> AES-GCM
//  2. a device key: a non-extractable AES-GCM key kept in IndexedDB ('hlswing-vault'). The browser never reveals its
//     bytes, so a copy of the stored data can't be brute-forced off the phone.
// 10 wrong PINs in a row erase the key. Nothing here touches the network.
const STORE = 'hlswing.vault.v1';
const DB = 'hlswing-vault';
const ITER = 600000;
export const MAX_FAILS = 10;

const b64 = u => btoa(String.fromCharCode(...u));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const read = () => { try { return JSON.parse(localStorage.getItem(STORE) || 'null'); } catch { return null; } };
const write = v => localStorage.setItem(STORE, JSON.stringify(v));

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idb(mode, fn) {
  const d = await db();
  try {
    return await new Promise((res, rej) => {
      const tx = d.transaction('keys', mode);
      const req = fn(tx.objectStore('keys'));
      tx.oncomplete = () => res(req?.result);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } finally { d.close(); }
}
async function deviceKey(create) {
  let k = await idb('readonly', s => s.get('device'));
  if (!k && create) {
    k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    await idb('readwrite', s => s.put(k, 'device'));
  }
  return k || null;
}
async function pinKey(pin, salt, iter = ITER) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// Public part of the vault (no secrets): { user, agent, name, validUntil, mode, fails }
export function vaultInfo() {
  const v = read();
  if (!v?.ct) return null;
  const { ct, iv1, iv2, salt, iter, ...pub } = v;
  return pub;
}
export function updateInfo(patch) { const v = read(); if (v?.ct) write({ ...v, ...patch }); }

export async function saveKey(secretKey, pin, info) {
  if (String(pin).length < 6) throw new Error('Use a PIN of at least 6 digits.');
  const dk = await deviceKey(true);
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv1 = crypto.getRandomValues(new Uint8Array(12)), iv2 = crypto.getRandomValues(new Uint8Array(12));
  const inner = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv1 }, await pinKey(String(pin), salt), secretKey));
  const outer = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv2 }, dk, inner));
  write({ v: 1, ...info, salt: b64(salt), iv1: b64(iv1), iv2: b64(iv2), ct: b64(outer), iter: ITER, fails: 0 });
}

// Returns the 32-byte key, or throws Error with .code: 'wrong-pin' (with .left), 'erased', 'device', 'none'
export async function unlock(pin) {
  const v = read();
  if (!v?.ct) throw Object.assign(new Error('No key saved.'), { code: 'none' });
  const dk = await deviceKey(false);
  if (!dk) throw Object.assign(new Error('This phone no longer has the key that protects your API key (browser data was cleared). Add the API key again.'), { code: 'device' });
  let inner;
  try { inner = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv2) }, dk, unb64(v.ct))); }
  catch { throw Object.assign(new Error('The saved key does not match this phone. Add the API key again.'), { code: 'device' }); }
  try {
    const key = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv1) }, await pinKey(String(pin), unb64(v.salt), v.iter || ITER), inner));
    if (v.fails) write({ ...v, fails: 0 });
    return key;
  } catch {
    const fails = (v.fails || 0) + 1;
    if (fails >= MAX_FAILS) { await forget(); throw Object.assign(new Error(`Wrong PIN ${MAX_FAILS} times, so the key was erased. Add it again.`), { code: 'erased' }); }
    write({ ...v, fails });
    throw Object.assign(new Error(`Wrong PIN. ${MAX_FAILS - fails} ${MAX_FAILS - fails === 1 ? 'try' : 'tries'} left before the key is erased.`), { code: 'wrong-pin', left: MAX_FAILS - fails });
  } finally { inner.fill(0); }
}

export async function forget() {
  try { localStorage.removeItem(STORE); } catch { /* ignore */ }
  try { await idb('readwrite', s => s.delete('device')); } catch { /* ignore */ }
}
