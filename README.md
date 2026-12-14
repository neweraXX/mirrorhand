# Mirrorhand

**A two-player co-op card game where you can see your teammate's cards but not your own, and the contract grants your own wallet no permission to decrypt them.**

> This project is not audited, endorsed or operated by Zama. Use at your own risk.

You and a teammate share one table. You each hold 2 cards. **You see your partner's cards; you cannot see yours.** Give hints, play or discard, and build four fireworks together (colours Coral, Amber, Teal, Blue; ranks 1 then 2). On a normal website the server knows every card, so "don't peek" is a promise. Here your hand is stored **encrypted on-chain** and only your partner's wallet has permission to decrypt it.

- **Network:** Ethereum Sepolia testnet
- **Contract:** [`0xF3dB2969403e10aB9Fd1A56A152F7EA1769D2913`](https://sepolia.etherscan.io/address/0xF3dB2969403e10aB9Fd1A56A152F7EA1769D2913) (rules 14 turns, win with 3 points, 4 hint tokens, 3 lives)
- **Live demo:** https://neweraxx.github.io/mirrorhand/ · works without a wallet for the lesson, Practice and Replay
- **Code:** https://github.com/neweraXX/mirrorhand
- **Wick:** a bot teammate run by this project, so you can play alone (see *Trust model*)

## Judge quickstart (5 minutes)

1. **Learn in 60 s** (no wallet): the lesson teaches the rules by doing.
2. **Replay & Judge** (no wallet): pick a finished game and step through every public event with transaction links.
3. **Play with Wick** (wallet with a little Sepolia ETH): create a game; Wick joins when it is online (measured about 13 s once; Wick runs on the author's computer, so it can be offline: PvP, Practice and Replay always work). Use **Try to read my own card**: your wallet is refused.
4. Re-check any finished game from public chain data, no keys needed: `node scripts/sepolia/score.cjs 11` recomputes score, lives, tokens and fireworks from the contract's events and compares them with the contract state (games 10–14 are complete 14-turn games: 3 wins, 2 losses, all verified).

## How it works

| Step | What happens | Who can read what |
|---|---|---|
| Create / accept | Creator invites a partner; partner accepts | public |
| Deal | The contract draws 4 random cards with the on-chain encrypted RNG (`FHE.randEuint8(8)`) | each card is ciphertext; **only the other player** (and the contract) may decrypt it |
| Hint | A player hints a colour or rank. The contract computes, on ciphertext, which of the receiver's 2 cards match | the match bits are readable only by the receiver; the hint itself (colour/rank) is public |
| Play / discard | The owner declares a card; **from that moment it is publicly decryptable (this cannot be undone, even if the game is later aborted)** and anyone can finish the move with a signed proof | the card becomes public (it has to be), then a fresh card is dealt |
| End | After 14 shared turns or 0 lives; win with at least 3 points | public |

Why this needs confidentiality (**"would the game break if the state were public?" Yes**): with a transparent chain every card is readable from storage, so the core rule "you cannot see your own hand" cannot be enforced. A commit-reveal scheme could hide a hand from the world but not from its *owner*, and it needs a dealer who knows the deck; here the deployer and the site have no decryption permission, and only the other player's wallet can read a hand.

**Fairness.** Cards come from the protocol's on-chain encrypted randomness (no player or operator chooses them). Every played or discarded card is revealed together with a KMS signature that the contract verifies (`FHE.checkSignatures`); `resolve` can be called by anyone who pays the gas, so a player cannot stall just by refusing to reveal (it still needs the decryption service to be up; if nobody finishes a move, `claimTimeout` ends the game). Limits: the randomness is the protocol's, and we neither prove its distribution nor stop a player from abandoning a game they dislike, and deals are with replacement (the same card can appear twice).

## Rules (as deployed)

4 colours × ranks 1–2, 2 cards each, 14 shared turns (alternating), 3 lives, hint tokens start at 4 (max 4). Each turn exactly one of: **Hint** (costs 1 token, hints about your partner's cards, may match nothing), **Play** (correct next rank of that colour = +1 point, wrong = lose a life), **Discard** (get a token back). Win with at least 3 points and a life left. Timeouts: 15 min to accept, 10 min per turn, 5 min to reveal; anyone may then call `claimTimeout`. These are **soft** deadlines: after a deadline a valid move is still accepted until someone calls `claimTimeout` (if both transactions race, the first one mined wins).

The difficulty was chosen with a simulation (720,000 games, `evidence/sweep.json`): a cautious bot that only plays certain cards wins about **39%** of games; a bot that also plays cards that are at least 50% likely playable wins about **65%**. Real players were **not** measured.

## Trust model and limits (please read)

- **Two players (PvP):** each wallet can decrypt only the partner's cards. Two wallets controlled by the same person, or a teammate who tells you your cards, defeat this: not defended.
- **Playing with Wick:** Wick is a Node bot run by this project (outside the browser, key not on your machine). Your wallet still cannot read your own hand, but **the person running Wick can technically read your cards**, like any teammate would. The bot only uses information a teammate would have.
- Public data still leaks intent: which colour/rank was hinted, which slot was played, transaction order and timing.
- The contract is a hackathon prototype, **unaudited**. Testnet only. Dependencies: `@fhevm/solidity` 0.11.1, `@zama-fhe/sdk` 3.9.2.

## Evidence (all from real Sepolia unless marked)

| File | What it shows |
|---|---|
| `evidence/deploy-sepolia.json` | deployment (address, tx, block, rules read back from chain) |
| `evidence/spike-sepolia*.json` | first live check: other wallet decrypts, owner and strangers refused, hint, public reveal, replacement card ACL |
| `evidence/chain-smoke.json` | create → accept → decrypt partner hand → 4 refused own-card reads → hint → declare → resolve by the teammate (a third wallet resolving is covered by the contract tests, not by a live run) |
| `evidence/e2e-browser-live.json` | in the **real web UI in a headless browser** (SDK, WASM, relayer): accept, decrypt the partner's hand, own-card read refused, hint received. The creator side was driven from Node |
| `evidence/e2e-browser-full-game.json` | **one complete game (id 15) played end to end through the web UI** against Wick: 14 turns, 4 points, still 3 lives, 15.5 minutes of wall-clock time, 0 browser errors, then wallet-free Replay of the same game; `score.cjs 15` PASS |
| `evidence/e2e-browser-replay.json` | wallet-free Replay on real chain data |
| `evidence/games-sepolia.json` | **five complete 14-turn games on Sepolia** (ids 10–14, played by two Wick bot wallets): 3 wins, 2 losses, mean score 3.0, each re-verified by `scripts/sepolia/score.cjs` |
| `evidence/selfplay-sepolia.json` | the self-play runner's log for its last run (it stopped at turn 9 of two games, which Wick daemons then finished) |
| `evidence/sim.json`, `sim-risk.json`, `sweep.json` | off-chain simulations (not chain data) |
| `evidence/playtest/*` | agent playtests: AI agents (not humans) played through the UI; useful for UX findings only |

## Repo layout

`contracts/Mirrorhand.sol` game contract · `test/Mirrorhand.ts` contract tests (mock FHE, 45 Mirrorhand cases (54 tests with the spike and template ones) incl. ACL, proofs, timeouts, interleaved games) · `engine/` pure TypeScript rules, bot policies, simulation · `bot/` Wick and self-play · `web/` React app (`web/src/chain` chain layer, `web/src/ui` interface, `web/tests` browser checks) · `scripts/sepolia/` deploy and live checks · `SPEC.md` contract/rules specification.

## Run it

All commands are meant for a container or CI; nothing needs your keys except live scripts.

```bash
npm ci
npx hardhat test                       # contract tests on the FHEVM mock
npm run l2:test                        # engine + Wick tests
npm run l2:sim                         # 10,000-game simulation (seed 0x1262026)
cd web && npm ci && npm run build      # web app (static)
```

Live scripts read keys only from environment variables (`PK_A`, `PK_B`, `WICK_PK`) and never print them; use throw-away testnet wallets. See `bot/README.md`.

## Known gaps

Found by an independent adversarial review (static, 14 Dec): no blocking flaw in the contract, but (1) a hint is information: your partner can infer cards from the hints you ask for, and a hint carries two result bits (one per card); (2) Wick's `tick` scans all game ids every sweep and could be made to spend gas by someone spamming games, so Wick is a demo bot with no spend budget; (3) deadlines are soft and the constructor does not validate windows (deployed values are 900/600/300 s); (4) ACL/handle behaviour for several moves in the same block was not tested on Sepolia. No human playtest yet (only AI-agent playtests that ran about 12 real steps each before the agent provider's usage limit ended them). The five verified games were played by bots, not humans. Two Wick bots racing to `resolve` the same move print transient `wick_game_operation_failed` codes (the later call reverts harmlessly). Every move is a Sepolia transaction plus a decryption round trip (measured: transactions 10–20 s, decryption 4–8 s), so a full 14-turn game takes minutes: about 7 minutes bot against bot and 15.5 minutes through the web UI against Wick in the recorded run (a human thinks slower). Replay shows no timestamps between moves. No ERC-7984 token: the game is co-operative and has no stakes.
