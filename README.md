# HL Swing Screener

A phone-first web app that scans every liquid Hyperliquid perp, including HIP-3 markets (stocks, indices, commodities, FX), and grades the best 1 to 2 day swing setup on each one A, B or C. Prices update every second. Each setup comes with entry, stop, target, R:R, a dollar sizing calculator and a plain-English thesis.

It also paper-trades every setup graded C or better that reaches its entry, so the Live and Results tabs show how each grade actually performs.

Every market shows what it is: its logo and full name in the lists, and an About card in its detail sheet with the fundamentals behind it.

It is a screener only: no wallet, no keys, no real orders. Everything runs in your browser against Hyperliquid's public API.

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

Grades rank setup quality. They are not win rates. Log how A and B setups actually play out before sizing up.

HIP-4 outcome markets are left out: they settle at 0 or 1, so chart setups don't apply.

## Paper trades: Live and Results tabs

- **Opening:** when a setup graded C or better reaches its entry ("In zone"), a paper trade opens at that price, sized so the stop loses your risk per trade. It moves to **Live** and leaves the screener, so a different setup can form on the same market with its own grade.
- **No double counting:** each setup is taken once (identified by its FVG, swept level, breakout level, or the day for EMA pullbacks). A market gets one live trade per direction and setup type at a time, with a 4-hour cooldown after it closes.
- **Closing:** at the target, at the stop (at the worse of the stop and the price if it jumps through), or at market after 48 hours.
- **Live tab:** each trade's P&L in dollars and R every second, a stop-to-target bar, and total open P&L.
- **Results tab:** total closed P&L, win rate and average R, split by grade A, B and C, plus every closed trade.
- **While the app is closed:** nothing is missed. On reopen after 3+ minutes away, each scanned market's missed 4h candles are replayed one at a time, graded exactly as the live app would have at each moment, and any C-or-better setup whose entry was reached becomes a trade (marked ↺). 15-minute candles then pin the exact fill (inside the fill candle only the stop counts) and check the stop and target from there. Exits on trades that were already open are caught the same way; a candle that touched both the stop and the target counts as the stop. Replays cover up to 7 days.
- P&L is before fees and funding. Trades are stored on the phone (IndexedDB), not in the cloud.

## What each asset is

- **Lists:** each row has the market's logo (Hyperliquid's own icon, then CoinGecko or the company logo, then a monogram) and its full name after the ticker.
- **Crypto:** market cap and rank, fully diluted value, circulating and max supply, 24h volume across exchanges, all-time high and low, 7-day, 30-day and 1-year change, categories, a short description and website links, all from CoinGecko. k-prefixed markets (kPEPE) trade 1,000 tokens; the card says so.
- **Stocks:** what the company does, live market cap and P/E (shares and trailing EPS times the live Hyperliquid price), dividend yield, 52-week range, CEO, headquarters, employees and founding year. ETFs show fund size and yield. Non-US listings (SK hynix, Samsung, Tencent and others) show their home listing.
- **Indices, commodities, FX, rates and crypto indices:** what the market tracks and its unit (for example gold per troy ounce, USD/JPY in yen per dollar, the 10-year yield in percent).
- **Every market:** open interest, 24h volume, funding and max leverage on Hyperliquid, and which exchange lists it.

`assets.js` holds the HIP-3 profiles and the CoinGecko id of every crypto perp. Descriptions are written for this app. Company figures are a snapshot dated in `ASOF`; market cap, P/E and yield are recomputed from the live price. New crypto listings are matched to CoinGecko at runtime by symbol and price (within 10%); new HIP-3 listings show Hyperliquid stats until someone adds a profile.

## Data and limits

- Market list, funding and volume: `metaAndAssetCtxs` per exchange, every 60 seconds.
- Live prices: the `fastAssetCtxs` WebSocket stream (one subscription for every market, about one compressed frame a second, ~7 MB an hour). Falls back to REST `allMids` polling every 2 seconds if the stream drops.
- Candles: `candleSnapshot` 4h, through a rate limiter capped at 800 weight a minute (Hyperliquid allows 1200 per IP, the rest is headroom for other Hyperliquid apps on the same connection). Cached in IndexedDB and refreshed after each 4h close.
- Paper-trade catch-up: one 15m `candleSnapshot` per market with an open or replayed trade, only after the app was away for more than 90 seconds. The replay itself reuses the 4h candles the app refreshes anyway.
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
| `chart.js` | Canvas candle chart with zone, entry, stop and target |
| `index.html` | Layout and styles |
| `test/` | Engine tests on a live Hyperliquid snapshot (Dec 17, 2026), paper-trade, replay and asset-data tests |

See `AGENTS.md` for the rules Claude and ChatGPT both follow when changing this repo.
