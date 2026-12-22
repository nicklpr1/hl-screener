# Shared project instructions

This repo is worked on by both Claude and ChatGPT (Codex). Start from the latest main, use a separate branch per task, and open a pull request. Record the change, the tests you ran and any remaining work in the pull request so the other assistant can continue.

Read README.md first.

## Rules

- The site is static with no build step. GitHub Pages serves main from the repo root, so a merge to main deploys.
- Run `npm test` before committing. Test UI changes in a phone-size browser (393 x 852) against live data, and check the console for errors.
- Keep `engine.js`, `trades.js` and `replay.js` pure: no DOM, no network, no storage. Longs and shorts must use the same rules (shorts run the long logic on mirrored prices); the symmetry test enforces this.
- Paper-trade rules live in `trades.js` (open at entry when C or better, one take per setup, stop, target or 48h exit). Changing them changes what Results means, so call it out in the PR.
- `replay.js` must take exactly the trades the live app would have taken: same engine call, same take rules, fill at the first price where the setup is in zone and graded C or better (never at a candle's extreme, never at a price the market didn't trade at), and only while the market's volume at that time was over the user's minimum. Check changes with absences that start and end mid-candle; starting on a 4h boundary hides fill bugs. Each setup's `trigger` (in `engine.js`) must stay in step with its in-zone test.
- Before changing scoring or setup rules, read "What the backtests say" in the README. Set the pass mark first, then test on a period you did not tune on. A change that only improves the months it was tuned on doesn't ship. Every period up to Dec 20, 2026 has now been looked at, so new ideas need newer data.
- Grade cutoffs in `engine.js` were calibrated on 90 live markets. If you change scoring, re-check the grade mix (about 5% A, 25% B, 25% C) and say so in the PR.
- Respect Hyperliquid's REST limit of 1200 weight per minute per IP. The app budgets 800. `candleSnapshot` and `metaAndAssetCtxs` cost 20 each (candles add weight per 60 bars). Never add per-coin REST polling.
- Live prices come from the `fastAssetCtxs` WebSocket (base64 + raw DEFLATE, snapshot then partial updates). `allMids` is throttled to about 12 seconds and is only a fallback.
- Asset data: `assets.js` and `info.js` stay pure. Write descriptions in your own words (never paste text from another site). Company figures are a dated snapshot: when you refresh them, update `ASOF`. Keep CoinGecko to one `coins/markets` call per 10 minutes plus one `coins/{id}` call per opened coin per week; it is a free public API.
- Preserve the storage keys: localStorage `hlswing.settings.v1`, `hlswing.watch.v1` (when the app last watched, for the replay), `hlswing.cg.v1`, `hlswing.cginfo.v1` and `hlswing.cgmap.v1` (CoinGecko caches), `hlswing.vault.v1` (the encrypted API wallet key and account address) and `hlswing.exec.v1` (executed orders, for Add stop), IndexedDB database `hlswing` (version 2), stores `candles` and `trades`, and IndexedDB database `hlswing-vault` (the device key). The trades store holds the user's paper-trade history: never clear it or change a stored trade's fields in a way old records can't load.
- Order signing lives in `hl.js` and must keep matching Hyperliquid's Python SDK byte for byte (`test/hl-vectors.json`, made with the throwaway keys 1 and 2). Regenerate the vectors with the SDK if you change an action's shape.
- Execution rules live in `terminal.js` and are the user's choices: A and B only, always Execute then Confirm, stop and target on every order, one position per market, isolated margin with liquidation beyond the stop, at most 10% of the account at risk, asset number re-checked against a fresh `meta` before signing. Don't loosen them without the user asking.
- Assistants never send real orders or handle the user's key. Test the Trade tab with `/exchange` mocked (Playwright `route`), and check signatures against the live server only with a fresh random key that is not an account (the server answers "User or API Wallet 0x... does not exist" with the address it recovered).
- If the user pastes a results export (Copy results), use it for the review only. It is a personal trade log: never commit it. Read the minimum volume from its header rather than assuming the default, and count open trades: closed trades alone read too low.
- This repo is public. Never commit API keys, private keys (other than the throwaway test keys 1 and 2), wallet addresses, personal trade logs or account data. The user enters the account address and API wallet key in the app; they stay on the device.
