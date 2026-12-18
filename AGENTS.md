# Shared project instructions

This repo is worked on by both Claude and ChatGPT (Codex). Start from the latest main, use a separate branch per task, and open a pull request. Record the change, the tests you ran and any remaining work in the pull request so the other assistant can continue.

Read README.md first.

## Rules

- The site is static with no build step. GitHub Pages serves main from the repo root, so a merge to main deploys.
- Run `npm test` before committing. Test UI changes in a phone-size browser (393 x 852) against live data, and check the console for errors.
- Keep `engine.js`, `trades.js` and `replay.js` pure: no DOM, no network, no storage. Longs and shorts must use the same rules (shorts run the long logic on mirrored prices); the symmetry test enforces this.
- Paper-trade rules live in `trades.js` (open at entry when C or better, one take per setup, stop, target or 48h exit). Changing them changes what Results means, so call it out in the PR.
- `replay.js` must take exactly the trades the live app would have taken: same engine call, same take rules, fill at the first price where the setup is in zone. Each setup's `trigger` (in `engine.js`) must stay in step with its in-zone test.
- Grade cutoffs in `engine.js` were calibrated on 90 live markets. If you change scoring, re-check the grade mix (about 5% A, 25% B, 25% C) and say so in the PR.
- Respect Hyperliquid's REST limit of 1200 weight per minute per IP. The app budgets 800. `candleSnapshot` and `metaAndAssetCtxs` cost 20 each (candles add weight per 60 bars). Never add per-coin REST polling.
- Live prices come from the `fastAssetCtxs` WebSocket (base64 + raw DEFLATE, snapshot then partial updates). `allMids` is throttled to about 12 seconds and is only a fallback.
- Asset data: `assets.js` and `info.js` stay pure. Write descriptions in your own words (never paste text from another site). Company figures are a dated snapshot: when you refresh them, update `ASOF`. Keep CoinGecko to one `coins/markets` call per 10 minutes plus one `coins/{id}` call per opened coin per week; it is a free public API.
- Preserve the storage keys: localStorage `hlswing.settings.v1`, `hlswing.watch.v1` (when the app last watched, for the replay), `hlswing.cg.v1`, `hlswing.cginfo.v1` and `hlswing.cgmap.v1` (CoinGecko caches), and IndexedDB database `hlswing` (version 2), stores `candles` and `trades`. The trades store holds the user's paper-trade history: never clear it or change a stored trade's fields in a way old records can't load.
- This repo is public. No API keys, private keys, wallet addresses, personal trade logs or account data, ever. This app is a screener only; order execution belongs in a separate private project.
