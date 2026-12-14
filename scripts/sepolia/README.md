# Live Sepolia scripts

- `deploy.cjs`: deploy `Mirrorhand` (`PK_A`; rules and windows via `WINDOWS`, `MIRRORHAND_TURNS`, `MIRRORHAND_WIN_SCORE`, `MIRRORHAND_MAX_TOKENS`). Writes `evidence/deploy-sepolia.json`.
- `spike.ts`: first live check of reversed ACL and public reveal (`PK_A`, optional `PK_B`) against a spike contract.

Run only with throw-away testnet keys supplied through the environment. The scripts never print keys.
