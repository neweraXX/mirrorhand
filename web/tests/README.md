# Browser checks

Playwright checks drive the built web app (`npm run build` in `web/`, then `vite preview`):

- `browser.cjs`, `interactions.cjs`, `contrast.cjs`: mock-mode checks (states, keyboard, offline Practice, contrast). No wallet or network.
- `e2e-live.cjs`: live Sepolia flow with throw-away test wallets injected as `window.ethereum` (needs `PK_BROWSER`, `PK_NODE`).
- `e2e-replay.cjs`: wallet-free Replay on real chain data.
- `agent-harness.cjs`: HTTP harness used for the AI-agent playtests.

Install Playwright 1.58 in a container (`npm i playwright@1.58.0`) and run them with Node.
