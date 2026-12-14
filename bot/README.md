# Wick and Sepolia self-play

`bot/wick.ts` plays Mirrorhand as a teammate: it watches the contract, joins games where it is the invited partner (or plays either role in self-play), decrypts only the partner's cards with its own key, and decides with `engine/policy.ts`. It exposes no API with card data (only a loopback `/health`), keeps decrypted values in memory and logs short codes only.

Environment (never commit keys; use throw-away testnet wallets):

```
WICK_PK, SEPOLIA_RPC_URL, MIRRORHAND_ADDRESS, MIRRORHAND_FROM_BLOCK   # for npm run wick
PK_A, PK_B, GAMES, PARALLEL_GAMES, GAME_TIMEOUT_MIN                    # for npm run wick:selfplay
```

Set `MIRRORHAND_FROM_BLOCK` to the deployment block, otherwise history scans start at block 0. Do not run Wick on the same wallets as a self-play run: Wick also resolves pending moves of any game (by design anyone may call `resolve`), which races with the self-play sender.

Tests (no network): `npm run l2:test`.
