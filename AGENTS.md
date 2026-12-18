# Shared project instructions

This repo is worked on by both Claude and ChatGPT (Codex). Start from the latest main, use a separate branch per task, and open a pull request. Record the change, the tests you ran and any remaining work in the pull request so the other assistant can continue.

Read README.md first.

## Rules

- The site is static with no build step. GitHub Pages serves main from the repo root, so a merge to main deploys.
- Run `npm test` before committing. Test UI changes in a phone-size browser (393 x 852) against live data, and check the console for errors.
- Keep `engine.js` pure: no DOM and no network. Longs and shorts must use the same rules (shorts run the long logic on mirrored prices); the symmetry test enforces this.
- Grade cutoffs in `engine.js` were calibrated on 90 live markets. If you change scoring, re-check the grade mix (about 5% A, 25% B, 25% C) and say so in the PR.
- Respect Hyperliquid's REST limit of 1200 weight per minute per IP. The app budgets 800. `candleSnapshot` and `metaAndAssetCtxs` cost 20 each (candles add weight per 60 bars). Never add per-coin REST polling.
- Live prices come from the `fastAssetCtxs` WebSocket (base64 + raw DEFLATE, snapshot then partial updates). `allMids` is throttled to about 12 seconds and is only a fallback.
- Preserve the storage keys: localStorage `hlswing.settings.v1` and IndexedDB database `hlswing`, store `candles`.
- This repo is public. No API keys, private keys, wallet addresses, personal trade logs or account data, ever. This app is a screener only; order execution belongs in a separate private project.
