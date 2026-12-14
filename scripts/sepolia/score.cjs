// Read-only check for judges: recompute a finished game from its PUBLIC events and compare with the contract state.
// usage: node scripts/sepolia/score.cjs <gameId> [--json]     env: SEPOLIA_RPC_URL (optional), MIRRORHAND_ADDRESS (optional)
// No keys needed. It does not verify the KMS signatures itself (the contract did that on-chain in `resolve`).
const { JsonRpcProvider, Contract, Interface, toBeHex } = require("ethers");
const RPC = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const ADDR = process.env.MIRRORHAND_ADDRESS || "0xF3dB2969403e10aB9Fd1A56A152F7EA1769D2913";
const FROM = Number(process.env.MIRRORHAND_FROM_BLOCK || 12328217);
const ABI = [
  "function game(uint256) view returns (tuple(address creator,address partner,uint8 status,uint8 outcome,uint8 turn,uint8 lives,uint8 tokens,uint8 score,uint8[4] fireworks,uint64 deadline))",
  "function turns() view returns (uint8)", "function winScore() view returns (uint8)", "function maxTokens() view returns (uint8)",
  "event GameCreated(uint256 indexed id,address indexed creator,address indexed partner,uint64 deadline)",
  "event GameAccepted(uint256 indexed id,uint64 deadline)",
  "event Hinted(uint256 indexed id,address indexed giver,address indexed receiver,bool byColor,uint8 value,uint8 tokensLeft,uint8 turn)",
  "event Declared(uint256 indexed id,address indexed player,uint8 slot,uint8 action,bytes32 handle,uint64 deadline)",
  "event Resolved(uint256 indexed id,address indexed player,uint8 slot,uint8 action,uint8 card,bool success,uint8 score,uint8 lives,uint8 tokens,uint8 turn)",
  "event GameEnded(uint256 indexed id,uint8 outcome,uint8 score,uint8 lives)",
  "event Aborted(uint256 indexed id,address indexed by,uint8 from)",
];
(async () => {
  const id = BigInt(process.argv[2] ?? "");
  const p = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
  const c = new Contract(ADDR, ABI, p); const iface = new Interface(ABI);
  const head = await p.getBlockNumber(); const topics = [Object.values(iface.fragments).filter((f) => f.type === "event").map((f) => f.topicHash), toBeHex(id, 32)];
  const logs = [];
  const getLogs = async (q) => { for (let i = 0; ; i++) { try { return await p.getLogs(q); } catch (e) { if (i >= 4) throw e; await new Promise((r) => setTimeout(r, 2000)); } } }; // public RPC nodes can lag by a block
  for (let s = FROM; s <= head; s += 2000) logs.push(...(await getLogs({ address: ADDR, fromBlock: s, toBlock: Math.min(s + 1999, head - 1), topics })));
  logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
  const [turns, winScore, maxTokens] = (await Promise.all([c.turns(), c.winScore(), c.maxTokens()])).map(Number);
  // Recompute from public data only.
  let lives = 3, tokens = maxTokens, score = 0, turn = 0; const fw = [0, 0, 0, 0]; const problems = []; let ended = null, aborted = false;
  for (const l of logs) {
    const e = iface.parseLog(l); const a = e.args;
    if (e.name === "Hinted") { tokens -= 1; turn += 1; if (Number(a.tokensLeft) !== tokens) problems.push(`tokens after hint: event ${a.tokensLeft} vs recomputed ${tokens}`); if (Number(a.turn) !== turn) problems.push(`hint event turn ${a.turn} vs recomputed ${turn}`); }
    if (e.name === "Resolved") {
      const card = Number(a.card), color = card >> 1, rank = (card & 1) + 1;
      if (Number(a.action) === 0) { const ok = rank === fw[color] + 1; if (ok) { fw[color]++; score++; } else lives--; if (ok !== a.success) problems.push(`turn ${a.turn}: success flag ${a.success} vs recomputed ${ok}`); }
      else tokens = Math.min(tokens + 1, maxTokens);
      turn += 1;
      if (Number(a.turn) !== turn) problems.push(`resolve event turn ${a.turn} vs recomputed ${turn}`);
      if (Number(a.score) !== score || Number(a.lives) !== lives || Number(a.tokens) !== tokens) problems.push(`turn ${a.turn}: event (score ${a.score}, lives ${a.lives}, tokens ${a.tokens}) vs recomputed (${score}, ${lives}, ${tokens})`);
    }
    if (e.name === "GameEnded") ended = { outcome: Number(a.outcome), score: Number(a.score), lives: Number(a.lives) };
    if (e.name === "Aborted") aborted = true;
  }
  const g = await c.game(id);
  const expectOutcome = lives === 0 || turn >= turns ? (lives > 0 && score >= winScore ? 1 : 2) : 0;
  const chain = { status: Number(g.status), outcome: Number(g.outcome), turn: Number(g.turn), lives: Number(g.lives), tokens: Number(g.tokens), score: Number(g.score), fireworks: g.fireworks.map(Number) };
  if (chain.score !== score) problems.push(`chain score ${chain.score} vs recomputed ${score}`);
  if (chain.lives !== lives) problems.push(`chain lives ${chain.lives} vs recomputed ${lives}`);
  if (chain.tokens !== tokens) problems.push(`chain tokens ${chain.tokens} vs recomputed ${tokens}`);
  if (JSON.stringify(chain.fireworks) !== JSON.stringify(fw)) problems.push(`chain fireworks ${chain.fireworks} vs recomputed ${fw}`);
  if (chain.turn !== turn) problems.push(`chain turn ${chain.turn} vs recomputed ${turn}`);
  if (chain.status === 4) {
    if (chain.outcome !== expectOutcome) problems.push(`chain outcome ${chain.outcome} vs recomputed ${expectOutcome}`);
    if (!ended) problems.push("status Ended but no GameEnded event");
    else if (ended.outcome !== chain.outcome || ended.score !== chain.score || ended.lives !== chain.lives) problems.push(`GameEnded event (${JSON.stringify(ended)}) differs from chain state`);
    if (!(lives === 0 || turn === turns)) problems.push(`Ended but recomputed game is not over (turn ${turn}/${turns}, lives ${lives})`);
  }
  if (chain.status === 5 && !aborted) problems.push("status Aborted but no Aborted event");
  if (chain.status !== 4 && ended) problems.push("GameEnded event but chain status is not Ended");
  const result = { gameId: id.toString(), contract: ADDR, rules: { turns, winScore, maxTokens }, events: logs.length, status: ["None", "WaitAccept", "Active", "Pending", "Ended", "Aborted"][chain.status], outcome: ["None", "Win", "Lose"][chain.outcome], recomputed: { score, lives, tokens, turn, fireworks: fw }, chain, endedEvent: ended, aborted, problems, verdict: problems.length ? "FAIL" : "PASS" };
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else console.log(`game ${result.gameId}: ${result.status}/${result.outcome}  score ${score}/8  lives ${lives}  turn ${turn}/${turns}  events ${logs.length}  => ${result.verdict}${problems.length ? "\n  " + problems.join("\n  ") : ""}`);
  p.destroy(); process.exit(problems.length ? 1 : 0);
})().catch((e) => { console.error("score failed:", String(e.message).slice(0, 200)); process.exit(2); });
