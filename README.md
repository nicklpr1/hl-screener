# HL Swing Screener

A phone-first web app that scans every liquid Hyperliquid perp, including HIP-3 markets (stocks, indices, commodities, FX), and grades the best 1 to 2 day swing setup on each one A, B or C. Prices update every second. Each setup comes with entry, stop, target, R:R, a dollar sizing calculator and a plain-English thesis.

It also paper-trades every setup graded C or better that reaches its entry, so the Live and Results tabs show how each grade actually performs.

Every market shows what it is: its logo and full name in the lists, and an About card in its detail sheet with the fundamentals behind it.

The **Trade** tab connects your Hyperliquid account through an API wallet, shows your balance, positions and orders live, and sends A and B setups as real orders in two taps: Execute, then Confirm. Everything runs in your browser against Hyperliquid's API; there is no server.

## Use it on iPhone

1. Open the GitHub Pages link in Safari.
2. Tap Share, then **Add to Home Screen**. It opens full screen like an app.
3. The first load takes a few minutes while candles download (about 30 markets a minute, to stay under Hyperliquid's rate limit). After that they're cached on the phone, and grades show instantly.

Settings (top right): risk per trade in dollars, and which markets to scan by 24h volume ($1M, $3M, $5M or $10M).

## How a setup is graded

Each market is scored on 4h candles (about 50 days of history):

| Part | Points | What it measures |
|---|---|---|
| Trend | 30 | Daily close vs the 20-day EMA, the EMA's slope, 4h EMA20 vs EMA50, 20-day momentum in ATRs |
| Funding | 15 | Funding vs Hyperliquid's normal ~11% APR. Paying the crowded side's opposite earns points; crowded against you loses them |
| Setup and location | 25 | How close price is to the entry, plus setup quality |
| Reward vs risk | 15 | R:R to the target (1.5R minimum, 3R+ scores full) |
| Liquidity | 10 | 24h volume and spread vs your stop distance |

The total is scaled to 0-100. A is 85+, B 75+, C 62+. A setup more than one 4h ATR from its entry is capped at B, because it may never fill. Penalties: extended more than 2.5 daily ATRs from the 20-day EMA (-6), funding crowded more than 30% APR against you (-5).

Setups (shorts use the exact same rules on a mirrored price series):

- **FVG pullback**: trend up, price pulls back into an unfilled 4h fair value gap (a three-candle gap the last push left untraded). Stop half a 4h ATR under the gap.
- **EMA pullback**: trend up with no open FVG, price pulls back to the daily 20 EMA.
- **Sweep & reclaim**: price runs under the 5-day or prior-day low, then a 4h candle closes back above it. Stop under the sweep.
- **Breakout retest**: a 4h close above the 20-day high on 1.3x+ volume in the last 2 days, now holding or retesting it.

Targets are the next liquidity level (10 or 20-day high, recent or 5-day high for sweeps) if it is at least 1.5R away, else a 2R (2.5R for breakouts) projection. Stops wider than 1.25 daily ATRs are rejected.

Grades describe setup quality. They are not win rates, and so far they don't predict results: see the backtest below.

### What the backtests say (Dec 22, 2026)

The app's own rules on 83 markets, counting each only while its volume was over $3M a day, Nov 1, 2025 to Dec 20, 2026, about 15,300 paper trades, after 0.045% a side in fees and before funding payments. Average R per trade:

| Period | A | B | C | All |
|---|---|---|---|---|
| Nov 2025 to May 2026 | +0.02 | -0.04 | +0.05 | +0.02 |
| May to Oct 2026 | -0.06 | -0.02 | -0.03 | -0.03 |
| Nov to Dec 2026 | +0.07 | +0.07 | -0.04 | +0.01 |

- **No proven edge.** The setups come out about even after fees, and A and B don't reliably beat C.
- **Tried and not shipped:** fewer trend points for very strong trends, a sliding penalty for stretched price, and a minimum sweep depth. Tuned on May to December it made A the best grade, but on November 2025 to May 2026, which it had never seen, it did nothing (A 0.01, C 0.03).
- **No help in any consistent way:** break-even stops, 24h or 72h holds, 1.5R, 2R or 3R targets, a higher cutoff for taking trades.
- **Leaning bad in all three periods, but within luck once trades in the same week are counted together:** HIP-3 entries while the underlying market is closed for the weekend (-0.15R, 1,566 trades) and entries 1.5 to 2.5 daily ATRs from the 20-day EMA (-0.08R). Worth re-checking with new data.
- **Checked and not acted on:** sweeps, longs, C grades, targets of 3R or more, and entries while many other markets trigger the same way. Each can look bad for a few days, but none is at least 0.10R worse than the rest in all three periods. Sweeps with 10+ other markets firing within 4 hours came closest, but the gap disappears at 12+ or with a slightly different window.
- **Market filters tested on the same trades, none passed (Dec 22):** only trading with the 20-day market trend (BTC, or XYZ100 for HIP-3), only with the market's last 24 hours, only relatively strong markets for longs and weak ones for shorts, and combinations. The pass mark was +0.05R in all three periods with t of 2 or more; the best averaged 0.00R.
- **Different signals tested on daily candles, none passed (Dec 22):** all 235 main perps including delisted ones, volume checked at the time, 0.07% a side in costs, settings picked on May 2023 to Oct 2025 only. Trend following (20/10 and 50/20 day breakouts) had a Sharpe of 0.2 to 0.6. Buying the strongest fifth and shorting the weakest (28-day return, 2-day hold) had 1.35 there, then -0.67 on Nov 2025 to Dec 2026.
- **What does help is holding fewer trades at once.** At most 5 longs and 5 shorts, one per asset, cut the worst drop over the 14 months from 487R to 137R. It doesn't raise the average trade. Results shows this view next to the full total.
- **Losing streaks are normal here:** trades bunch up when the whole market moves, so about 1 in 9 four-day stretches lost 40R or more in total.
- Limits: the 83 markets were picked by today's volume, funding scores use a neutral rate before November 2026, and older periods resolve exits on 1h or 2h candles (stop first when one candle touches both).

HIP-4 outcome markets are left out: they settle at 0 or 1, so chart setups don't apply.

## Paper trades: Live and Results tabs

- **Opening:** when a setup graded C or better reaches its entry ("In zone"), a paper trade opens at that price, sized so the stop loses your risk per trade. It moves to **Live** and leaves the screener, so a different setup can form on the same market with its own grade.
- **No double counting:** each setup is taken once (identified by its FVG, swept level, breakout level, or the day for EMA pullbacks). A market gets one live trade per direction and setup type at a time, with a 4-hour cooldown after it closes.
- **Closing:** at the target, at the stop (at the worse of the stop and the price if it jumps through), or at market after 48 hours.
- **Live tab:** each trade's P&L in dollars and R every second, a stop-to-target bar, and total open P&L.
- **Results tab:** total closed P&L, win rate and average R, split by grade A, B and C, plus every closed trade. While trades are open it also shows the total with them counted, because stops get hit sooner than targets and closed trades alone read too low, and what the same trades would total holding at most 5 longs and 5 shorts, one per asset. An open trade whose exchange hasn't sent a price yet shows "no price yet" and is left out of the totals. **Copy results** puts every paper trade, open ones at the current price, on the clipboard as text, to paste to Claude or ChatGPT for a review (paper trades only, nothing from the Trade tab).
- **While the app is closed:** on reopen after 3+ minutes away, each scanned market's missed 4h candles are replayed one at a time, graded as the live app would have at each price along the way, and any setup that was in its zone and graded C or better becomes a trade (marked ↺). A market is replayed only for candles where its volume at the time was over the minimum, so one that got busy because it moved isn't added after the fact. Against a step-by-step simulation of the open app on 1,266 day-long absences that start and end mid-candle, the replay finds 89% of the trades it would have taken, 3% of what it adds is extra, and fills average the same price. 15-minute candles then pin the exact fill (price has to trade at the entry, not just be beyond it; inside the fill candle only the stop counts) and check the stop and target from there. Exits on trades that were already open are caught the same way; a candle that touched both the stop and the target counts as the stop. Replays cover up to 7 days.
- P&L is before fees and funding. Trades are stored on the phone (IndexedDB), not in the cloud.

## What each asset is

- **Lists:** each row has the market's logo (Hyperliquid's own icon, then CoinGecko or the company logo, then a monogram) and its full name after the ticker.
- **Crypto:** market cap and rank, fully diluted value, circulating and max supply, 24h volume across exchanges, all-time high and low, 7-day, 30-day and 1-year change, categories, a short description and website links, all from CoinGecko. k-prefixed markets (kPEPE) trade 1,000 tokens; the card says so.
- **Stocks:** what the company does, live market cap and P/E (shares and trailing EPS times the live Hyperliquid price), dividend yield, 52-week range, CEO, headquarters, employees and founding year. ETFs show fund size and yield. Non-US listings (SK hynix, Samsung, Tencent and others) show their home listing.
- **Indices, commodities, FX, rates and crypto indices:** what the market tracks and its unit (for example gold per troy ounce, USD/JPY in yen per dollar, the 10-year yield in percent).
- **Every market:** open interest, 24h volume, funding and max leverage on Hyperliquid, and which exchange lists it.

`assets.js` holds the HIP-3 profiles and the CoinGecko id of every crypto perp. Descriptions are written for this app. Company figures are a snapshot dated in `ASOF`; market cap, P/E and yield are recomputed from the live price. New crypto listings are matched to CoinGecko at runtime by symbol and price (within 10%); new HIP-3 listings show Hyperliquid stats until someone adds a profile.

## Trade tab: real orders

**Setup, once:** on [app.hyperliquid.xyz/API](https://app.hyperliquid.xyz/API) create and authorize an API wallet (a short validity is safer). In the Trade tab paste your account address and the API wallet's private key, and pick a PIN of 6+ digits. The app checks with Hyperliquid that the key is an API wallet of that account, and refuses a wallet key (one that could withdraw).

**How the key is kept:** encrypted on the phone twice, with your PIN (PBKDF2-SHA256, 600,000 rounds, AES-GCM) and with a device key the browser keeps and never reveals (non-extractable WebCrypto key in IndexedDB), so a copy of the stored data can't be guessed off the phone. Unlocking puts it in memory only. It locks after 15 minutes without trading or 2 minutes in the background, and 10 wrong PINs erase it. The key never leaves the phone; only signed orders do. An API wallet can trade but can't withdraw, and you can revoke it on Hyperliquid at any time.

**Executing a setup** (A and B only; C stays screen-only):
- *In zone:* a market order (IOC, fills within 1% or not at all), then a stop and a target on the whole position.
- *Not yet in zone:* a resting limit at the entry with the stop and target attached; they start working once it fills completely.
- Size: the stop loses your **risk per live trade** (separate from the paper-trade risk) plus about 0.09% fees. Margin is isolated, at your max leverage or lower, so liquidation sits beyond the stop. Stops and targets are market triggers with Hyperliquid's 10% slippage bound.
- The confirm screen shows size, leverage, margin, stop and target in dollars after fees, R:R and liquidation. It blocks the order if the setup is gone or no longer A/B, prices aren't live, you already have a position or orders on that market, the order is under Hyperliquid's $10 minimum, the risk is over 10% of the account, or the margin isn't free.
- Before signing, the app re-reads the market list to confirm the asset number still points at that market.

**Account view:** balance and free margin (unified accounts read the spot USDC balance, standard accounts each exchange's balance), positions with live P&L, liquidation price, stop and target, and open orders. Close a position or cancel an order with two taps. A position without a stop is flagged, with an Add stop button that restores the setup's stop and target. Market and paper-trade sheets also have an Execute button.

**Risks to know:** the encrypted key lives in Safari's storage for `nicklpr1.github.io`, which every GitHub Pages site on that account shares; only publish code you trust there. Anyone with your unlocked phone could trade (not withdraw). If the phone is lost, revoke the API wallet on Hyperliquid. HIP-3 markets can gap when their underlying market reopens, through a stop.

## Data and limits

- Market list, funding and volume: `metaAndAssetCtxs` per exchange, every 60 seconds.
- Live prices: the `fastAssetCtxs` WebSocket stream (one subscription for every market, about one compressed frame a second, ~7 MB an hour). Falls back to REST `allMids` polling every 2 seconds if the stream drops.
- Candles: `candleSnapshot` 4h, through a rate limiter capped at 800 weight a minute (Hyperliquid allows 1200 per IP, the rest is headroom for other Hyperliquid apps on the same connection). Cached in IndexedDB and refreshed after each 4h close.
- Paper-trade catch-up: one 15m `candleSnapshot` per market with an open or replayed trade, only after the app was away for more than 90 seconds. The replay itself reuses the 4h candles the app refreshes anyway.
- Trade tab: account data streams over the same WebSocket (`allDexsClearinghouseState`, `spotState`, `openOrders` per exchange, `orderUpdates`). REST is used when the tab opens with stale data, after each action, and as a fallback when the stream is quiet for 30 seconds (`spotClearinghouseState` and `clearinghouseState` 2 weight each, `frontendOpenOrders` 20). Each order costs one `meta` read (20) and one to three `/exchange` calls.
- Asset data: CoinGecko's public API, called from the phone. One `coins/markets` call covers every crypto perp every 10 minutes (paused for 2 minutes after a rate limit), plus one `coins/{id}` call per coin you open, cached for a week. Cached in localStorage so names and logos show instantly.

## Develop

No dependencies and no build step. GitHub Pages serves the repo root.

```
npm test        # engine tests (Node 18+)
npm run dev     # serves on http://localhost:8080
```

| File | What it does |
|---|---|
| `engine.js` | Pure grading engine: indicators, setups, scoring, thesis text |
| `trades.js` | Pure paper-trade rules: opening, dedupe, exits, fills, catch-up, stats |
| `replay.js` | Pure replay of missed time: finds the trades the app would have taken while closed |
| `app.js` | Data loading, rate limiter, cache, live stream, paper-trade wiring, all screens |
| `assets.js` | Pure data: HIP-3 profiles (name, kind, description, company figures) and CoinGecko ids |
| `info.js` | Pure helpers: asset names, logo sources and the About card's figures |
| `hl.js` | Pure Hyperliquid order signing (msgpack, action hash, EIP-712, secp256k1), sizes, prices and order builders |
| `vault.js` | The API wallet key encrypted on the device (PIN + device key) |
| `terminal.js` | Trade tab: account stream, confirm screen, execution, close, cancel |
| `vendor/noble.js` | @noble/curves and @noble/hashes (MIT), bundled once, not edited |
| `chart.js` | Canvas candle chart with zone, entry, stop and target |
| `index.html` | Layout and styles |
| `test/` | Engine tests on a live Hyperliquid snapshot (Dec 17, 2026), paper-trade, replay, asset-data and signing tests (vectors from Hyperliquid's Python SDK) |

See `AGENTS.md` for the rules Claude and ChatGPT both follow when changing this repo.
