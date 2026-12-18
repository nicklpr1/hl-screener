// Trade tab: your Hyperliquid account, and one-tap execution of A and B setups.
// Every order goes Execute -> confirm screen -> Confirm. The API wallet key stays encrypted on this phone (vault.js),
// is unlocked with your PIN, and only ever leaves as signatures on orders (hl.js).
import { vaultInfo, saveKey, unlock, forget, updateInfo } from './vault.js';

const EXCHANGE = 'https://api.hyperliquid.xyz/exchange';
const EXEC_KEY = 'hlswing.exec.v1';
const IDLE_LOCK = 15 * 60e3;   // lock after 15 minutes without trading
const HIDDEN_LOCK = 2 * 60e3;  // or 2 minutes in the background
const RISK_CAP = 0.1;          // one trade may risk at most 10% of the account
const MIN_ORDER = 10;          // Hyperliquid's minimum order value in dollars
const FEE = 0.00045;           // taker fee per side, for the estimate
export const EXEC_GRADES = ['A', 'B'];

let H = null;
const loadHl = async () => H || (H = await import('./hl.js'));
const short = a => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '');
const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

export function createTerminal(A) {
  const { S, saveSettings, M, post, toast, esc, fmtPrice, usd, money } = A;
  if (!(S.liveRisk > 0)) S.liveRisk = 10;
  if (!(S.maxLev >= 1)) S.maxLev = 10;
  let info = vaultInfo();
  let key = null, lastUse = 0, hiddenAt = 0;
  const acct = { states: new Map(), spot: null, orders: new Map(), at: 0, wsAt: 0, mode: info?.mode || '' };
  let execs = [];
  try { execs = JSON.parse(localStorage.getItem(EXEC_KEY) || '[]') || []; } catch { execs = []; }
  const subscribed = new Set();
  let busy = false, armed = null, armT = 0, pinThen = null;
  let planCoin = null, planKey = null, planEls = null, result = null;
  const $ = id => document.getElementById(id);

  // ---------- account ----------
  const positions = () => {
    const out = [];
    for (const [dex, st] of acct.states) for (const ap of st?.assetPositions || []) {
      const p = ap.position;
      if (!p || !+p.szi) continue;
      out.push({ dex, coin: p.coin, szi: +p.szi, entry: +p.entryPx, liq: +p.liquidationPx || 0, upnl: +p.unrealizedPnl || 0, margin: +p.marginUsed || 0, lev: p.leverage || {} });
    }
    return out;
  };
  const orders = () => { const out = []; for (const [dex, list] of acct.orders) for (const o of list || []) out.push({ dex, ...o }); return out; };
  const usdc = () => { const b = acct.spot?.balances?.find(x => x.coin === 'USDC'); return b ? { total: +b.total, hold: +b.hold } : null; };
  const perpValue = () => { let v = 0; for (const st of acct.states.values()) v += +(st?.marginSummary?.accountValue || 0); return v; };
  const unified = () => /unified|portfolio/i.test(acct.mode) || (!/disabled/i.test(acct.mode) && !(perpValue() > 0) && (usdc()?.total || 0) > 0);
  function balance() {
    if (unified()) {
      const u = usdc(), t = acct.spot?.tokenToAvailableAfterMaintenance?.find(x => x[0] === 0);
      return { total: u?.total || 0, avail: () => (t ? +t[1] : u ? u.total - u.hold : 0), label: 'USDC balance' };
    }
    return { total: perpValue(), avail: dex => +(acct.states.get(dex)?.withdrawable || 0), label: 'Account value' };
  }
  const loaded = () => !!(acct.at || acct.wsAt) && (acct.spot || acct.states.size);
  const livePx = coin => M.get(coin)?.live || 0;
  const pnlOf = p => { const px = livePx(p.coin); return px > 0 ? p.szi * (px - p.entry) : p.upnl; };

  function subs() {
    if (!info?.user) return [];
    const user = info.user;
    const list = [{ type: 'allDexsClearinghouseState', user }, { type: 'spotState', user }, { type: 'orderUpdates', user }];
    for (const dex of A.dexes()) list.push({ type: 'openOrders', user, dex });
    return list;
  }
  function syncSubs() {
    for (const s of subs()) {
      const k = JSON.stringify(s);
      if (subscribed.has(k)) continue;
      if (A.wsSend({ method: 'subscribe', subscription: s })) subscribed.add(k);
    }
  }
  function dropSubs() {
    for (const k of subscribed) A.wsSend({ method: 'unsubscribe', subscription: JSON.parse(k) });
    subscribed.clear();
  }
  function onWsOpen() { subscribed.clear(); syncSubs(); }
  function onWsMessage(msg) {
    const d = msg.data;
    switch (msg.channel) {
      case 'allDexsClearinghouseState':
        if (same(d?.user, info?.user)) { acct.states = new Map(d.clearinghouseStates || []); acct.wsAt = Date.now(); changed(); }
        return true;
      case 'spotState':
        if (same(d?.user, info?.user)) { acct.spot = d.spotState; acct.wsAt = Date.now(); changed(); }
        return true;
      case 'openOrders':
        if (same(d?.user, info?.user)) { acct.orders.set(d.dex || '', d.orders || []); acct.wsAt = Date.now(); changed(); }
        return true;
      case 'orderUpdates':
        for (const u of Array.isArray(d) ? d : []) {
          const o = u.order || {};
          if (u.status === 'filled') toast(`${o.coin} ${o.side === 'B' ? 'buy' : 'sell'} filled at ${fmtPrice(+o.limitPx)}`);
          else if (u.status === 'triggered') toast(`${o.coin} ${o.reduceOnly ? 'stop or target' : 'order'} triggered`);
        }
        return true;
    }
    return false;
  }
  async function refresh(dexList = ['']) {
    if (!info?.user) return;
    const user = info.user, n = dexList.length;
    try {
      const res = await Promise.all([
        post({ type: 'spotClearinghouseState', user }, 2),
        ...dexList.map(dex => post({ type: 'clearinghouseState', user, dex }, 2)),
        ...dexList.map(dex => post({ type: 'frontendOpenOrders', user, dex }, 20)),
      ]);
      acct.spot = res[0];
      dexList.forEach((dex, i) => { acct.states.set(dex, res[1 + i]); acct.orders.set(dex, res[1 + n + i]); });
      acct.at = Date.now();
      changed();
    } catch (e) { console.warn('account', e); }
  }
  const dexesInUse = () => [...new Set(['', ...positions().map(p => p.dex), ...orders().map(o => o.dex)])];

  // ---------- lock ----------
  function lock(why) {
    if (!key) return;
    key.fill(0); key = null;
    if (why) toast(why);
    render();
  }
  function askPin(then) {
    pinThen = then;
    const s = $('pinSheet');
    $('pinIn').value = ''; $('pinErr').textContent = '';
    s.classList.add('open');
    setTimeout(() => $('pinIn').focus(), 250);
  }
  function closePin() { $('pinSheet').classList.remove('open'); pinThen = null; }
  async function submitPin() {
    const pin = $('pinIn').value, go = $('pinGo');
    if (go.disabled) return;
    $('pinIn').value = '';
    go.disabled = true; go.textContent = 'Unlocking…';
    try {
      key = await unlock(pin);
      lastUse = Date.now();
      const then = pinThen;
      closePin();
      render();
      if (info?.user) { post({ type: 'userAbstraction', user: info.user }, 20).then(m => { if (typeof m === 'string') { acct.mode = m; updateInfo({ mode: m }); } }).catch(() => {}); }
      if (then) then();
    } catch (e) {
      $('pinErr').textContent = e.message;
      if (e.code === 'erased' || e.code === 'device') { info = vaultInfo(); closePin(); render(); toast(e.message); }
    } finally { go.disabled = false; go.textContent = 'Unlock'; }
  }

  // ---------- setup ----------
  async function setup() {
    const err = t => { $('tsErr').textContent = t; };
    const user = $('tsUser').value.trim();
    const keyText = $('tsKey').value;
    const pin = $('tsPin').value, pin2 = $('tsPin2').value;
    $('tsKey').value = ''; $('tsPin').value = ''; $('tsPin2').value = '';
    err('');
    const h = await loadHl();
    if (!h.isAddress(user)) return err('That account address does not look right. It starts with 0x and has 40 more letters and numbers.');
    const sk = h.parseKey(keyText);
    if (!sk) return err('That private key does not look right. It is 64 letters and numbers, with or without 0x in front. Paste it again.');
    const agent = h.addressOf(sk);
    if (same(agent, user)) { sk.fill(0); return err('That is the private key of your main wallet, which can withdraw. Use an API wallet key instead: it can trade but can\'t withdraw.'); }
    if (pin.length < 6 || !/^\d+$/.test(pin)) { sk.fill(0); return err('Pick a PIN of at least 6 digits. Paste the key again.'); }
    if (pin !== pin2) { sk.fill(0); return err('The two PINs do not match. Paste the key again.'); }
    $('tsSave').disabled = true; $('tsSave').textContent = 'Checking with Hyperliquid…';
    try {
      const role = await post({ type: 'userRole', user: agent }, 60);
      if (role?.role !== 'agent' || !same(role.data?.user, user)) {
        sk.fill(0);
        if (role?.role === 'agent') return err(`That API wallet belongs to a different account (${short(role.data?.user)}). Check the account address.`);
        if (role?.role && role.role !== 'missing') return err('That key belongs to a wallet, not an API wallet. Never paste a wallet\'s private key here.');
        return err('Hyperliquid does not know that key as an API wallet (or it expired). Create one at app.hyperliquid.xyz/API for this account, then paste its key.');
      }
      let name = '', validUntil = 0, mode = '';
      try { const ag = await post({ type: 'extraAgents', user }, 20); const hit = (ag || []).find(x => same(x.address, agent)); if (hit) { name = hit.name || ''; validUntil = hit.validUntil || 0; } } catch { /* optional */ }
      try { const m = await post({ type: 'userAbstraction', user }, 20); if (typeof m === 'string') mode = m; } catch { /* optional */ }
      await saveKey(sk, pin, { user, agent, name, validUntil, mode });
      key = sk; lastUse = Date.now(); // unlocked right after setup
      info = vaultInfo(); acct.mode = mode;
      syncSubs();
      await refresh(['']);
      render();
      toast('API wallet saved. Trading is unlocked.');
    } catch (e) {
      sk.fill(0);
      err('Could not check the key with Hyperliquid: ' + e.message);
    } finally { const b = $('tsSave'); if (b) { b.disabled = false; b.textContent = 'Save and check'; } }
  }
  async function removeKey() {
    lock();
    await forget();
    dropSubs();
    info = null; acct.states.clear(); acct.orders.clear(); acct.spot = null; acct.at = acct.wsAt = 0;
    render();
    toast('API key removed from this phone');
  }

  // ---------- plans ----------
  function setupOf(coin, k) { const m = M.get(coin); return (m?.res?.setups || []).find(s => s.dir + s.type === k) || null; }
  function busyOn(coin) {
    if (positions().some(p => p.coin === coin)) return 'You already have a position on this market. Manage it under Positions.';
    if (orders().some(o => o.coin === coin)) return 'You already have open orders on this market. Cancel them under Open orders first.';
    return '';
  }
  // Everything the confirm screen shows, recomputed from live data. problems block Confirm.
  function planFor(coin, k) {
    const m = M.get(coin), s = setupOf(coin, k);
    const problems = [];
    if (!info) problems.push('Add your API wallet in the Trade tab first.');
    if (!m || !s) return { coin, problems: ['This setup is gone: the market moved. Close this and pick a current one.'] };
    if (!EXEC_GRADES.includes(s.grade)) problems.push(`Only A and B setups can be executed. This one is graded ${s.grade}.`);
    if (m.stale || !A.priceFresh()) problems.push('Prices are not live right now. Wait for the green Live dot.');
    if (!(m.ai >= 0) || A.dexes().indexOf(m.dex) < 0) problems.push('Market details are still loading.');
    const long = s.dir === 'long', px = m.live;
    let mode = s.status === 'In zone' ? 'market' : 'limit';
    if (mode === 'limit' && (long ? s.entry >= px : s.entry <= px)) mode = 'market'; // price is already through the entry
    const entry = mode === 'market' ? px : s.entry;
    if (long ? !(s.stop < entry && entry < s.target) : !(s.stop > entry && entry > s.target)) problems.push('Price is already past the stop or the target.');
    const per = Math.abs(entry - s.stop), szDec = m.meta.szDec;
    const sz = per > 0 ? Math.floor(S.liveRisk / per * 10 ** szDec + 1e-9) / 10 ** szDec : 0;
    const notional = sz * entry;
    const mmr = 1 / (2 * m.meta.maxLev);
    const lev = Math.max(1, Math.min(m.meta.maxLev, S.maxLev, Math.floor(1 / (1.6 * per / entry + mmr))));
    const margin = notional / lev;
    const liq = long ? entry * (1 - 1 / lev + mmr) : entry * (1 + 1 / lev - mmr);
    const fees = notional * FEE * 2;
    const loss = sz * per + fees, gain = sz * Math.abs(s.target - entry) - fees;
    const b = balance(), avail = b.avail(m.dex);
    const busyMsg = busyOn(coin);
    if (busyMsg) problems.push(busyMsg);
    if (info && !loaded()) problems.push('Loading your account…');
    if (notional < MIN_ORDER) problems.push(`That is a ${usd(notional)} order; Hyperliquid's minimum is $10. Raise live risk per trade to at least ${usd(Math.ceil(MIN_ORDER / entry * per * 100) / 100)}.`);
    if (loaded() && S.liveRisk > RISK_CAP * b.total) problems.push(`Risking ${usd(S.liveRisk)} is over 10% of your ${usd(b.total)} account. Lower live risk per trade below.`);
    if (loaded() && margin > avail) problems.push(`Needs ${usd(margin)} of margin at ${lev}x; ${usd(Math.max(0, avail))} is free${m.dex && !unified() ? ` on the ${m.dex} exchange` : ''}.`);
    if (long ? liq >= s.stop : liq <= s.stop) problems.push('Liquidation would come before the stop. Lower max leverage.');
    return { coin, dex: m.dex, name: m.name, long, dir: s.dir, grade: s.grade, score: s.score, label: s.label, key: k, mode, entry, px, stop: s.stop, target: s.target, sz, szDec, notional, lev, margin, liq, fees, loss, gain, avail, problems };
  }

  // The asset number must point at this exact market, so check it against a fresh market list before signing
  async function assetFor(coin) {
    const h = await loadHl();
    const m = M.get(coin);
    if (!m) throw new Error('Unknown market ' + coin);
    const dexIdx = A.dexes().indexOf(m.dex);
    const meta = await post(m.dex ? { type: 'meta', dex: m.dex } : { type: 'meta' }, 20);
    if (dexIdx < 0 || meta?.universe?.[m.ai]?.name !== coin) throw new Error('The market list changed. Reopen the app and try again.');
    return { asset: h.assetId(dexIdx, m.ai), szDec: meta.universe[m.ai].szDecimals ?? m.meta.szDec };
  }
  async function send(action) {
    const h = await loadHl();
    if (!key) throw new Error('Trading is locked.');
    const body = h.exchangeBody(action, key, true);
    const r = await fetch(EXCHANGE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error('Hyperliquid answered HTTP ' + r.status);
    lastUse = Date.now();
    return r.json();
  }
  const errOf = res => (res?.status === 'ok' ? '' : typeof res?.response === 'string' ? res.response : 'Hyperliquid refused the request.');

  async function execute(coin, k) {
    if (busy) return;
    const p = planFor(coin, k);
    if (p.problems.length) { patchPlan(); return; }
    if (!key) return askPin(() => execute(coin, k));
    busy = true; result = { cls: '', text: 'Sending to Hyperliquid…' }; patchPlan();
    try {
      const h = await loadHl();
      const { asset, szDec } = await assetFor(coin);
      const lr = await send(h.leverageAction(asset, false, p.lev));
      if (errOf(lr)) throw new Error('Setting leverage: ' + errOf(lr));
      let text;
      if (p.mode === 'limit') {
        const r = h.statusesOf(await send(h.bracketLimit({ asset, long: p.long, entry: p.entry, stop: p.stop, target: p.target, sz: p.sz, szDec })));
        if (r.error) throw new Error(r.error);
        const st = r.statuses[0];
        if (!st || st.error) throw new Error(st?.error || 'No answer for the entry order.');
        text = st.filled ? `Filled ${st.filled.totalSz} at ${fmtPrice(+st.filled.avgPx)}. Stop and target are working.`
          : `Limit order resting at ${fmtPrice(h.roundPx(p.entry, szDec))}. The stop and target start working once it fills completely.`;
        const childErr = r.statuses.slice(1).find(x => x?.error);
        if (childErr) text += ` Warning, stop or target refused: ${childErr.error}`;
      } else {
        const r = h.statusesOf(await send(h.marketEntry({ asset, long: p.long, px: p.px, sz: p.sz, szDec })));
        if (r.error) throw new Error(r.error);
        const st = r.statuses[0];
        if (!st || st.error) throw new Error(st?.error || 'No answer for the entry order.');
        if (!st.filled) throw new Error('Not filled within 1% of the price, so nothing was opened.');
        let bad = '';
        try {
          const t = h.statusesOf(await send(h.positionTpsl({ asset, long: p.long, stop: p.stop, target: p.target, szDec })));
          bad = t.error || t.statuses.find(x => x?.error)?.error || '';
        } catch (e) { bad = e.message; }
        text = `Filled ${st.filled.totalSz} at ${fmtPrice(+st.filled.avgPx)}.` + (bad ? ` STOP NOT SET (${bad}). Tap Add stop on the position now.` : ' Stop and target are working.');
        if (bad) result = { cls: 'bad', text };
      }
      logExec(p, text);
      if (!result || result.cls !== 'bad') result = { cls: 'good', text };
      toast(`${p.name} ${p.dir} sent`);
      refresh([...new Set(['', p.dex])]);
    } catch (e) {
      result = { cls: 'bad', text: e.message };
    } finally { busy = false; patchPlan(); render(); }
  }
  function logExec(p, text) {
    execs.unshift({ at: Date.now(), coin: p.coin, dex: p.dex, dir: p.dir, grade: p.grade, score: p.score, label: p.label, mode: p.mode, entry: p.entry, stop: p.stop, target: p.target, sz: p.sz, result: text });
    execs = execs.slice(0, 100);
    try { localStorage.setItem(EXEC_KEY, JSON.stringify(execs)); } catch { /* ignore */ }
  }
  const planOf = (coin, long) => execs.find(e => e.coin === coin && (e.dir === 'long') === long) || null;

  async function closePosition(coin) {
    const p = positions().find(x => x.coin === coin);
    if (!p) return;
    if (!key) return askPin(() => closePosition(coin));
    busy = true; render();
    try {
      const h = await loadHl();
      const { asset, szDec } = await assetFor(coin);
      const long = p.szi > 0;
      const r = h.statusesOf(await send(h.marketClose({ asset, long, px: livePx(coin) || p.entry, sz: Math.abs(p.szi), szDec })));
      if (r.error) throw new Error(r.error);
      const st = r.statuses[0];
      if (!st || st.error) throw new Error(st?.error || 'No answer.');
      if (!st.filled) throw new Error('Not filled within 5% of the price. The position is still open.');
      const left = orders().filter(o => o.coin === coin && o.reduceOnly);
      if (left.length) { try { await send(h.cancelAction(left.map(o => ({ asset, oid: o.oid })))); } catch { /* the position is closed; leftovers are reduce-only */ } }
      toast(`${coin} closed at ${fmtPrice(+st.filled.avgPx)}`);
      refresh([...new Set(['', p.dex])]);
    } catch (e) { toast('Close failed: ' + e.message); } finally { busy = false; render(); }
  }
  async function cancelOrder(coin, oid) {
    if (!key) return askPin(() => cancelOrder(coin, oid));
    busy = true; render();
    try {
      const h = await loadHl();
      const { asset } = await assetFor(coin);
      const r = h.statusesOf(await send(h.cancelAction([{ asset, oid }])));
      const st = r.statuses?.[0];
      if (r.error || st?.error) throw new Error(r.error || st.error);
      toast(`${coin} order canceled`);
      refresh([...new Set(['', M.get(coin)?.dex || ''])]);
    } catch (e) { toast('Cancel failed: ' + e.message); } finally { busy = false; render(); }
  }
  async function addStop(coin) {
    const p = positions().find(x => x.coin === coin);
    const plan = p && planOf(coin, p.szi > 0);
    if (!p || !plan) return;
    if (!key) return askPin(() => addStop(coin));
    busy = true; render();
    try {
      const h = await loadHl();
      const { asset, szDec } = await assetFor(coin);
      const r = h.statusesOf(await send(h.positionTpsl({ asset, long: p.szi > 0, stop: plan.stop, target: plan.target, szDec })));
      const bad = r.error || r.statuses.find(x => x?.error)?.error;
      if (bad) throw new Error(bad);
      toast(`${coin} stop and target placed`);
      refresh([...new Set(['', p.dex])]);
    } catch (e) { toast('Could not place the stop: ' + e.message); } finally { busy = false; render(); }
  }
  // Two taps for anything that sends: the first arms the button for 4 seconds
  function armed2(id, fn) {
    if (armed === id) { armed = null; clearTimeout(armT); fn(); return; }
    armed = id; clearTimeout(armT); armT = setTimeout(() => { armed = null; render(); }, 4000);
    render();
  }

  // ---------- Trade tab ----------
  const readyList = () => {
    const out = [];
    for (const m of M.values()) {
      if (!m.res?.ok || m.stale || m.meta?.delisted || !(m.ctx?.vol24 >= S.minVol)) continue;
      const s = (m.res.setups || []).find(x => EXEC_GRADES.includes(x.grade));
      if (s) out.push({ m, s });
    }
    return out.sort((a, b) => b.s.score - a.s.score).slice(0, 12);
  };
  const tp = (o) => /take profit/i.test(o.orderType || '') || o.tpsl === 'tp';
  const sl = (o) => /stop/i.test(o.orderType || '') || o.tpsl === 'sl';
  function render() {
    const v = $('vTrade');
    if (!v || v.hidden) return;
    // don't rebuild under a field you're typing in; the next update renders
    if (v.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    let h = '';
    if (!info) h = setupHTML();
    else {
      const b = balance();
      const pos = positions(), ord = orders();
      const lockBtn = key ? `<button class="btn sm" data-act="lock">Lock</button>` : `<button class="btn sm pri" data-act="unlock">Unlock</button>`;
      h += `<div class="sum acct"><div><small>${esc(b.label)}</small><b class="num" id="tBal">${loaded() ? usd(b.total) : '…'}</b></div>
        <div class="sumr num"><span id="tAvail">${loaded() ? usd(Math.max(0, b.avail(''))) + ' free' : 'Loading account'}</span><br><span id="tPnl"></span></div></div>
        <div class="tline"><span>${key ? '<b class="pos">Unlocked</b>' : '<b>Locked</b>'} · ${esc(short(info.user))}${info.name ? ' · API wallet ' + esc(info.name) : ''}${info.validUntil ? ' · valid to ' + new Date(info.validUntil).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : ''}</span>${lockBtn}</div>`;
      h += `<h3>Ready to execute (A and B)</h3>`;
      const ready = readyList();
      h += ready.length ? ready.map(({ m, s }) => `<div class="row trow" data-coin="${esc(m.coin)}">
          <span class="g g${s.grade}">${s.grade}</span>
          <span><span class="l1">${A.logoHTML(m.coin)}<span class="sym">${esc(m.name)}</span>${m.dex ? `<span class="dex">${esc(m.dex)}</span>` : ''}<span class="dir ${s.dir}">${s.dir.toUpperCase()}</span></span>
          <span class="l2">${s.status === 'In zone' ? '<b class="st in">In zone</b> · market' : `limit at ${esc(fmtPrice(s.entry))}`} · ${esc(s.label)} · ${s.rr.toFixed(1)}R</span></span>
          <span class="right"><button class="btn sm pri" data-act="exec" data-coin="${esc(m.coin)}" data-key="${esc(s.dir + s.type)}">Execute</button></span></div>`).join('')
        : `<p class="empty sm">No A or B setups right now.</p>`;
      h += `<h3>Positions</h3>`;
      h += pos.length ? pos.map(p => {
        const long = p.szi > 0, os = ord.filter(o => o.coin === p.coin && o.reduceOnly && o.isTrigger);
        const sls = os.filter(sl), tps = os.filter(tp);
        const plan = planOf(p.coin, long);
        const id = 'close:' + p.coin;
        return `<div class="row prow" data-coin="${esc(p.coin)}">
          <span><span class="l1">${A.logoHTML(p.coin)}<span class="sym">${esc(p.coin.split(':').pop())}</span>${p.dex ? `<span class="dex">${esc(p.dex)}</span>` : ''}<span class="dir ${long ? 'long' : 'short'}">${long ? 'LONG' : 'SHORT'}</span><span class="nm num">${esc(String(Math.abs(p.szi)))}</span></span>
          <span class="l2">Entry ${esc(fmtPrice(p.entry))}${p.liq ? ` · liq ${esc(fmtPrice(p.liq))}` : ''}${sls.length ? ` · SL ${esc(fmtPrice(+sls[0].triggerPx))}` : ''}${tps.length ? ` · TP ${esc(fmtPrice(+tps[0].triggerPx))}` : ''} · ${esc(String(p.lev.value || ''))}x ${esc(p.lev.type || '')}</span>
          ${sls.length ? '' : `<span class="warn">No stop on this position.${plan ? '' : ' Set one on Hyperliquid.'}</span>`}</span>
          <span class="right"><span class="px num" data-pnl="${esc(p.coin)}"></span>
            <span class="pbtns">${!sls.length && plan ? `<button class="btn sm" data-act="stop" data-coin="${esc(p.coin)}">${armed === 'stop:' + p.coin ? 'Tap to confirm' : 'Add stop'}</button>` : ''}<button class="btn sm ${armed === id ? 'danger' : ''}" data-act="close" data-coin="${esc(p.coin)}">${armed === id ? 'Tap to close' : 'Close'}</button></span></span></div>`;
      }).join('') : `<p class="empty sm">No open positions.</p>`;
      h += `<h3>Open orders</h3>`;
      const top = ord.filter(o => !(o.reduceOnly && o.isTrigger && pos.some(p => p.coin === o.coin)));
      h += top.length ? top.map(o => {
        const id = 'cancel:' + o.oid;
        const what = o.isTrigger ? `${esc(o.orderType || 'Trigger')} ${o.side === 'B' ? 'buy' : 'sell'} at ${esc(fmtPrice(+o.triggerPx))}` : `Limit ${o.side === 'B' ? 'buy' : 'sell'} ${esc(o.origSz || o.sz)} at ${esc(fmtPrice(+o.limitPx))}`;
        return `<div class="row orow"><span><span class="l1">${A.logoHTML(o.coin)}<span class="sym">${esc(o.coin.split(':').pop())}</span>${o.dex ? `<span class="dex">${esc(o.dex)}</span>` : ''}</span>
          <span class="l2">${what}${o.children?.length ? ' · with stop and target' : ''}${o.reduceOnly ? ' · reduce only' : ''}</span></span>
          <span class="right"><button class="btn sm ${armed === id ? 'danger' : ''}" data-act="cancel" data-coin="${esc(o.coin)}" data-oid="${esc(String(o.oid))}">${armed === id ? 'Tap to cancel' : 'Cancel'}</button></span></div>`;
      }).join('') : `<p class="empty sm">No open orders.</p>`;
      h += `<h3>Live trading settings</h3>
        <div class="size"><div class="riskin"><label for="tRisk">Risk per live trade ($)</label><input id="tRisk" type="number" inputmode="decimal" min="1" step="1" value="${esc(String(S.liveRisk))}"></div>
        <div class="riskin"><label for="tLev">Max leverage</label><input id="tLev" type="number" inputmode="numeric" min="1" max="50" step="1" value="${esc(String(S.maxLev))}"></div></div>
        <p class="note tnote">Each order is sized so the stop loses your live risk (plus fees), in isolated margin at up to your max leverage, kept low enough that liquidation sits beyond the stop. Only A and B setups can be sent, one position per market, and never more than 10% of the account at risk. The key locks after 15 minutes idle or 2 minutes in the background.</p>
        <button class="btn wide" data-act="forget">${armed === 'forget' ? 'Tap again to remove the key' : 'Remove API key from this phone'}</button>`;
    }
    if (v._h !== h) { v.innerHTML = h; v._h = h; }
    patch();
  }
  function setupHTML() {
    return `<div class="tset">
      <h2>Trade from this app</h2>
      <p>Send A and B setups to your Hyperliquid account in two taps: Execute, then Confirm. Orders are signed on this phone with an <b>API wallet</b>, which can place and cancel orders but <b>can't withdraw</b>.</p>
      <ol><li>On <a href="https://app.hyperliquid.xyz/API" target="_blank" rel="noopener noreferrer">app.hyperliquid.xyz/API</a>, create an API wallet and authorize it. A short validity is safer.</li>
      <li>Paste your account address (the wallet you log in with) and the API wallet's private key.</li>
      <li>Pick a PIN of 6 or more digits. The key is encrypted on this phone with it and never sent anywhere.</li></ol>
      <label for="tsUser">Account address</label><input id="tsUser" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="0x…" value="${esc(info?.user || '')}">
      <label for="tsKey">API wallet private key</label><input id="tsKey" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="0x…">
      <label for="tsPin">PIN (6+ digits)</label><input id="tsPin" type="password" inputmode="numeric" autocomplete="off">
      <label for="tsPin2">PIN again</label><input id="tsPin2" type="password" inputmode="numeric" autocomplete="off">
      <p class="err" id="tsErr"></p>
      <button class="btn pri wide" id="tsSave" data-act="setup">Save and check</button>
      <p class="note tnote">Never paste your main wallet's private key or seed phrase; the app refuses keys that can withdraw. Anyone with this phone and your PIN could trade (not withdraw) until you remove the key here or revoke the API wallet on Hyperliquid. Keep only what you're willing to trade in the account.</p>
    </div>`;
  }
  // Every second: live P&L, idle lock
  function patch() {
    if (key && Date.now() - lastUse > IDLE_LOCK) lock('Trading locked after 15 minutes idle');
    const v = $('vTrade');
    if (!v || v.hidden || !info) return;
    let total = 0;
    for (const p of positions()) {
      const pnl = pnlOf(p); total += pnl;
      const el = v.querySelector(`[data-pnl="${CSS.escape(p.coin)}"]`);
      if (el) { el.textContent = money(pnl); el.className = 'px num ' + (pnl < 0 ? 'neg' : 'pos'); }
    }
    const tpnl = $('tPnl');
    if (tpnl) { tpnl.textContent = positions().length ? `${money(total)} open P&L` : 'No positions'; tpnl.className = positions().length ? (total < 0 ? 'neg' : 'pos') : ''; }
  }
  let renderT = 0;
  function changed() { if (!renderT) renderT = setTimeout(() => { renderT = 0; render(); if (planCoin) patchPlan(); }, 300); }

  // ---------- confirm screen ----------
  function openExecute(coin, k) {
    planCoin = coin; planKey = k; result = null;
    const sh = $('xsheet');
    $('xBody').innerHTML = `<div class="who" id="xWho"></div>
      <div class="status" id="xMode"></div>
      <div class="size" id="xCells"></div>
      <ul class="flags" id="xProblems"></ul>
      <p class="xres" id="xRes" role="status" hidden></p>
      <div class="acts"><button class="btn" data-act="xcancel">Cancel</button><button class="btn pri" id="xGo" data-act="xgo">Confirm</button></div>
      <p class="note tnote" id="xNote"></p>`;
    planEls = { who: $('xWho'), mode: $('xMode'), cells: $('xCells'), problems: $('xProblems'), res: $('xRes'), go: $('xGo'), note: $('xNote') };
    sh.classList.add('open'); sh.scrollTop = 0;
    document.documentElement.style.overflow = 'hidden';
    patchPlan();
    if (info && !loaded()) refresh(['', M.get(coin)?.dex || '']);
  }
  function closeExecute() {
    $('xsheet').classList.remove('open');
    planCoin = planKey = null; planEls = null;
    if (!document.querySelector('.sheet.open')) document.documentElement.style.overflow = '';
  }
  function patchPlan() {
    if (!planCoin || !planEls) return;
    const p = planFor(planCoin, planKey), E = planEls;
    const m = M.get(planCoin);
    const who = p.dir ? `${A.logoHTML(planCoin, true)}<div class="whot"><b>${esc(p.name)} · <span class="dir ${p.dir}">${p.dir.toUpperCase()}</span> · ${esc(p.grade)} ${p.score}</b><small>${esc(p.label)}${p.dex ? ' · ' + esc(p.dex) : ''} · ${esc(A.assetName(planCoin) || '')}</small></div>` : '';
    if (E.who._h !== who) { E.who.innerHTML = who; E.who._h = who; }
    if (p.dir) {
      const away = p.entry / p.px - 1;
      E.mode.textContent = p.mode === 'market' ? `Market order now at about ${fmtPrice(p.px)}. It fills within 1% of that price or not at all, then the stop and target are placed on the position.`
        : `Limit order at ${fmtPrice(p.entry)}, ${Math.abs(away * 100).toFixed(2)}% ${away < 0 ? 'below' : 'above'} price. It waits for price; the stop and target start working once it fills.`;
      const cells = [
        ['Size', `${p.sz.toLocaleString('en-US', { maximumFractionDigits: p.szDec })} ${p.name}`, `${usd(p.notional)} notional`],
        ['Leverage', `${p.lev}x isolated`, `${usd(p.margin)} margin`],
        ['Stop', fmtPrice(p.stop), `lose ${usd(p.loss)} with fees`, 'stop'],
        ['Target', fmtPrice(p.target), `make ${usd(p.gain)} after fees`, 'tgt'],
        ['Reward vs risk', (p.gain / p.loss).toFixed(2) + 'R', 'after fees'],
        ['Liquidation', `about ${fmtPrice(p.liq)}`, 'beyond the stop'],
      ];
      const ch = cells.map(([l, v, s, c]) => `<div class="cell${c ? ' ' + c : ''}"><small>${esc(l)}</small><b class="num">${esc(v)}</b><i>${esc(s)}</i></div>`).join('');
      if (E.cells._h !== ch) { E.cells.innerHTML = ch; E.cells._h = ch; }
    } else { E.mode.textContent = ''; E.cells.innerHTML = ''; E.cells._h = ''; }
    const ph = p.problems.map(t => `<li>${esc(t)}</li>`).join('');
    if (E.problems._h !== ph) { E.problems.innerHTML = ph; E.problems._h = ph; }
    E.res.hidden = !result;
    if (result) { E.res.textContent = result.text; E.res.className = 'xres ' + result.cls; }
    const sent = result?.cls === 'good' || result?.cls === 'bad' && /Filled/.test(result.text);
    E.go.disabled = busy || p.problems.length > 0 || sent;
    E.go.textContent = busy ? 'Sending…' : sent ? 'Sent' : !key ? `Unlock and ${p.long ? 'buy' : 'sell'}` : `Confirm ${p.dir || ''}`;
    E.go.className = 'btn pri' + (p.dir ? ' ' + p.dir : '');
    E.note.textContent = info ? `Signed on this phone by API wallet ${short(info.agent)} for account ${short(info.user)}. ${m?.dex ? 'HIP-3 market: it can gap when the underlying market reopens.' : ''}` : '';
  }

  // ---------- events ----------
  function onClick(e) {
    const b = e.target.closest('[data-act]');
    if (!b) {
      const r = e.target.closest('.trow');
      if (r && !busy) A.openSheet(r.dataset.coin);
      return;
    }
    const act = b.dataset.act, coin = b.dataset.coin;
    if (busy && act !== 'xcancel') return;
    if (act === 'exec') openExecute(coin, b.dataset.key);
    else if (act === 'setup') setup();
    else if (act === 'unlock') askPin(null);
    else if (act === 'lock') lock();
    else if (act === 'close') armed2('close:' + coin, () => closePosition(coin));
    else if (act === 'cancel') armed2('cancel:' + b.dataset.oid, () => cancelOrder(coin, +b.dataset.oid));
    else if (act === 'stop') armed2('stop:' + coin, () => addStop(coin));
    else if (act === 'forget') armed2('forget', removeKey);
    else if (act === 'xcancel') closeExecute();
    else if (act === 'xgo') execute(planCoin, planKey);
  }
  function bind() {
    $('vTrade').addEventListener('click', onClick);
    $('xsheet').addEventListener('click', onClick);
    $('vTrade').addEventListener('change', e => {
      if (e.target.id === 'tRisk') { const v = +e.target.value; if (v > 0) { S.liveRisk = v; saveSettings(); } }
      if (e.target.id === 'tLev') { const v = Math.round(+e.target.value); if (v >= 1) { S.maxLev = Math.min(50, v); saveSettings(); } }
      render();
    });
    $('pinGo').addEventListener('click', submitPin);
    $('pinIn').addEventListener('keydown', e => { if (e.key === 'Enter') submitPin(); });
    $('pinCancel').addEventListener('click', closePin);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) hiddenAt = Date.now();
      else if (key && hiddenAt && Date.now() - hiddenAt > HIDDEN_LOCK) lock('Trading locked while the app was in the background');
    });
  }

  return {
    bind, render, patch, onWsOpen, onWsMessage, syncSubs, openExecute,
    tick() { patch(); if (planCoin) patchPlan(); },
    show() { render(); if (info && Date.now() - Math.max(acct.at, acct.wsAt) > 20e3) refresh(dexesInUse()); },
    periodic() { if (info && !$('vTrade').hidden && Date.now() - acct.wsAt > 30e3) refresh(dexesInUse()); syncSubs(); },
    canExecute: s => !!s && EXEC_GRADES.includes(s.grade),
    hasKey: () => !!info,
  };
}
