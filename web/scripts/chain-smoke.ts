// Live Sepolia only. Do not run without two funded test wallets supplied through env.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, Wallet } from "ethers";
import { node } from "@zama-fhe/sdk/node";
import { createChainApi, type ChainClient } from "../src/chain/index";
import { CONTRACT_ADDRESS, RPC_URL, CHAIN_ID } from "../src/config";
import type { TxInfo } from "../src/chain/types";

const destination = fileURLToPath(new URL("../../evidence/chain-smoke.json", import.meta.url));
type Step = { name: string; status: "RUNNING" | "PASS" | "FAIL"; seconds?: number; tx?: TxInfo; txHash?: string; decryptSeconds?: number; error?: unknown };
const evidence = {
  startedAt: new Date().toISOString(), finishedAt: "", status: "FAIL", chainId: CHAIN_ID,
  contract: CONTRACT_ADDRESS, gameId: "", eventKinds: [] as string[], steps: [] as Step[],
};
function redact(message: string): string {
  for (const value of [process.env.PK_A, process.env.PK_B, process.env.SEPOLIA_RPC_URL]) {
    if (!value) continue;
    for (const variant of [value, value.toLowerCase(), value.toUpperCase(), value.replace(/^0x/i, "")]) {
      if (variant) message = message.split(variant).join("[REDACTED]");
    }
  }
  // Error messages may include wallet keys, transport credentials or permit signatures.
  return message.replace(/(?:0x)?[\da-f]{64,}/gi, "[REDACTED_HEX]");
}
function errorInfo(error: unknown, seen = new Set<unknown>()): unknown {
  if (seen.has(error)) return { message: "Circular cause" };
  seen.add(error);
  if (!(error instanceof Error)) return { message: "Unknown error" };
  return { name: error.name, message: redact(error.message), ...(error.cause === undefined ? {} : { cause: errorInfo(error.cause, seen) }) };
}
function save(): void {
  mkdirSync(resolve(destination, ".."), { recursive: true });
  writeFileSync(destination, JSON.stringify(evidence, null, 2) + "\n");
}
async function step<T>(name: string, work: () => Promise<T>): Promise<T> {
  const entry: Step = { name, status: "RUNNING" };
  evidence.steps.push(entry);
  save();
  const started = performance.now();
  try {
    const result = await work();
    if (result && typeof result === "object") {
      if ("hash" in result) entry.tx = result as T & TxInfo;
      else if ("tx" in result) entry.tx = (result as T & { tx: TxInfo }).tx;
      if ("decryptSeconds" in result) entry.decryptSeconds = Number(result.decryptSeconds);
    }
    entry.status = "PASS";
    return result;
  } catch (error) {
    entry.status = "FAIL";
    entry.error = errorInfo(error);
    const seen = new Set<unknown>();
    for (let cause: unknown = error; cause && typeof cause === "object" && !seen.has(cause); cause = (cause as Error).cause) {
      seen.add(cause);
      const hash = (cause as { transactionHash?: unknown }).transactionHash;
      if (typeof hash === "string" && /^0x[\da-f]{64}$/i.test(hash)) { entry.txHash = hash; break; }
    }
    throw error;
  } finally {
    entry.seconds = (performance.now() - started) / 1_000;
    save();
    console.log(`${entry.status} ${name}: ${entry.seconds.toFixed(3)}s`);
  }
}

async function main(): Promise<void> {
  let provider: JsonRpcProvider | undefined;
  const apis: ChainClient[] = [];
  try {
    const { a, b } = await step("connect two Sepolia wallets", async () => {
      assert(process.env.PK_A && process.env.PK_B, "PK_A and PK_B are required");
      const rpcUrl = process.env.SEPOLIA_RPC_URL ?? RPC_URL;
      provider = new JsonRpcProvider(rpcUrl);
      assert.equal((await provider.getNetwork()).chainId, BigInt(CHAIN_ID));
      const wa = new Wallet(process.env.PK_A, provider);
      const wb = new Wallet(process.env.PK_B, provider);
      assert.notEqual(wa.address, wb.address, "Use different wallets");
      const a = createChainApi({ signer: wa, rpcUrl, relayer: node({ debug: false }) });
      const b = createChainApi({ signer: wb, rpcUrl, relayer: node({ debug: false }) });
      apis.push(a, b);
      await a.connect();
      await b.connect();
      return { a, b };
    });
    const created = await step("createGame A", () => a.createGame(b.address()!));
    const id = created.id;
    evidence.gameId = id.toString();
    await step("acceptGame B", () => b.acceptGame(id));
    const handB = await step("A decryptPartnerHand", () => a.decryptPartnerHand(id));
    const handA = await step("B decryptPartnerHand", () => b.decryptPartnerHand(id));
    assert(handA.cards.every((c) => c !== null) && handB.cards.every((c) => c !== null), "Both hands must be dealt");
    for (const [who, api] of [["A", a], ["B", b]] as const) {
      for (const slot of [0, 1]) await step(`${who} own card ${slot} denied`, async () => {
        assert.equal((await api.tryDecryptOwnCard(id, slot)).denied, true, "ACL leak: own card decrypted");
      });
    }
    const color = handB.cards[0]! >> 1;
    await step("hint A to B", () => a.hint(id, true, color));
    await step("B decryptMyHints", async () => {
      const bits = await b.decryptMyHints(id);
      assert.deepEqual(bits.matches, handB.cards.map((c) => (c! >> 1) === color));
    });
    await step("declare B discard slot 0", () => b.declare(id, 0, "Discard"));
    await step("resolve A", () => a.resolve(id));
    await step("check replacement and cleared hint", async () => {
      assert.equal((await b.tryDecryptOwnCard(id, 0)).denied, true);
      assert.equal((await b.decryptMyHints(id)).matches[0], null);
      const game = await a.getGame(id);
      assert.equal(game.turn, 2);
      assert.equal(game.status, "Active");
    });
    await step("getEvents", async () => {
      // Public RPC can lag the wallet provider briefly after the receipt.
      for (let attempt = 0; ; attempt++) {
        const events = await a.getEvents(id);
        if (events.some((e) => e.kind === "Resolved")) {
          evidence.eventKinds = events.map((e) => e.kind);
          assert.deepEqual(evidence.eventKinds, ["GameCreated", "GameAccepted", "Hinted", "Declared", "Resolved"]);
          assert(events.every((e) => e.id === id));
          break;
        }
        assert(attempt < 10, "Read RPC did not observe Resolved");
        await new Promise((r) => setTimeout(r, 3_000));
      }
    });
    evidence.status = "PASS";
  } catch (error) {
    if (!evidence.steps.some((s) => s.status === "FAIL")) evidence.steps.push({ name: "assertions", status: "FAIL", error: errorInfo(error) });
    process.exitCode = 1;
  } finally {
    for (const api of apis) api.dispose();
    provider?.destroy();
    evidence.finishedAt = new Date().toISOString();
    save();
    console.log(`${evidence.status}; evidence/chain-smoke.json`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => { console.error("Could not save smoke evidence."); process.exitCode = 1; });
}
