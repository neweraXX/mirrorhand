// Deploy Mirrorhand to Sepolia. Key via env PK_A only (never printed). Defaults: windows 900/600/300 s, rules 14/3/4.
const { ContractFactory, JsonRpcProvider, Wallet } = require("ethers");
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
(async () => {
  const rpc = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
  const p = new JsonRpcProvider(rpc);
  if ((await p.getNetwork()).chainId !== 11155111n) throw new Error("not Sepolia");
  const w = new Wallet(process.env.PK_A, p);
  const art = JSON.parse(readFileSync("artifacts/contracts/Mirrorhand.sol/Mirrorhand.json", "utf8"));
  const [a, t, pe] = (process.env.WINDOWS || "900,600,300").split(",").map(BigInt);
  const turns = BigInt(process.env.MIRRORHAND_TURNS ?? "14");
  const winScore = BigInt(process.env.MIRRORHAND_WIN_SCORE ?? "3");
  const maxTokens = BigInt(process.env.MIRRORHAND_MAX_TOKENS ?? "4");
  const c = await new ContractFactory(art.abi, art.bytecode, w).deploy(a, t, pe, turns, winScore, maxTokens);
  const tx = c.deploymentTransaction();
  const r = await tx.wait(1);
  const address = await c.getAddress();
  const code = await p.getCode(address);
  if (code.length < 100) throw new Error("no code at address"); // immutables make on-chain code differ from artifact: no exact compare
  mkdirSync("evidence", { recursive: true });
  const ev = { network: "sepolia", chainId: 11155111, contract: address, deployer: w.address, txHash: tx.hash, block: r.blockNumber, gasUsed: r.gasUsed.toString(), windows: { accept: a.toString(), turn: t.toString(), pending: pe.toString() }, rules: { turns: turns.toString(), winScore: winScore.toString(), maxTokens: maxTokens.toString() }, at: new Date().toISOString() };
  writeFileSync("evidence/deploy-sepolia.json", JSON.stringify(ev, null, 2) + "\n");
  console.log("DEPLOYED", JSON.stringify(ev));
  p.destroy();
})().catch((e) => { console.error("DEPLOY-ERR", String(e.message).slice(0, 300)); process.exit(1); });
