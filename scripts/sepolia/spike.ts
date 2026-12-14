// Live Sepolia only. Review before running in Docker with funded test wallets.
// API source: @zama-fhe/sdk@3.9.2 README + shipped .d.ts files (not relayer-sdk).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  AbiCoder,
  Contract,
  ContractFactory,
  FetchRequest,
  JsonRpcProvider,
  Wallet,
  ZeroAddress,
  isError,
  parseEther,
  type InterfaceAbi,
  type TransactionReceipt,
  type TransactionResponse,
} from "ethers";
import { NotEntitledError, ZamaSDK, type ClearValue, type GenericStorage, type Hex } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { node } from "@zama-fhe/sdk/node";
import { sepolia } from "@zama-fhe/sdk/chains";

const ROOT = resolve(__dirname, "../..");
const EVIDENCE = resolve(ROOT, "evidence/spike-sepolia.json");
const REQUEST_MS = 300_000;
const RECEIPT_MS = 300_000;
const sdkInstances: ZamaSDK[] = [];
// Also redact unprefixed/uppercase variants if a library includes bad input in an error.
const secrets = new Set<string>();
function secret(value: string | undefined): void {
  if (value) secrets.add(value);
  if (value && /^(0x)?[a-f\d]{64}$/i.test(value)) {
    const raw = value.replace(/^0x/i, "");
    for (const variant of [raw, raw.toLowerCase(), raw.toUpperCase()]) secrets.add(variant);
  }
}
secret(process.env.PK_A);
secret(process.env.PK_B);
secret(process.env.SEPOLIA_RPC_URL);

type Check = "S1" | "S2" | "S3" | "S4";
type Kind = "setup" | "tx" | "user-decrypt" | "public-decrypt" | "assert";
type Step = {
  name: string;
  kind: Kind;
  startedAt: string;
  status: "RUNNING" | "PASS" | "FAIL";
  durationMs?: number;
  durationSeconds?: number;
  txHash?: string;
  gasUsed?: string;
  blockNumber?: number;
  data?: unknown;
  error?: unknown;
};
type Outcome<T> = { ok: true; value: T } | { ok: false; name: string };
const evidence = {
  startedAt: new Date().toISOString(),
  finishedAt: "",
  chainId: sepolia.id,
  sdkVersion: "3.9.2",
  hcu: "không đo",
  notes: [
    "No encrypted client input: contract uses FHE.randEuint8(16).",
    "Separate in-memory SDK stores per wallet; no shared cleartext cache.",
    "User timings include SDK ACL checks and signing if needed; initial permits measured separately.",
    "NotEntitledError is an SDK on-chain ACL precheck denial, not a relayer round-trip.",
    "First successful decrypt may include WASM/key initialization; no manual retry or warm-up.",
    "Errors retain original messages/causes except exact known secrets are redacted.",
  ],
  addresses: {} as Record<string, string>,
  artifact: {} as Record<string, string>,
  steps: [] as Step[],
  checks: Object.fromEntries(
    ["S1", "S2", "S3", "S4"].map((id) => [id, { status: "FAIL", detail: "Not reached" }]),
  ) as Record<Check, { status: "PASS" | "FAIL"; detail: string }>,
  overall: "FAIL" as "PASS" | "FAIL",
};

function redact(value: string): string {
  for (const item of secrets) value = value.split(item).join("[REDACTED]");
  return value;
}
function errorInfo(error: unknown, seen = new Set<unknown>()): unknown {
  if (seen.has(error)) return "[circular cause]";
  seen.add(error);
  if (!(error instanceof Error)) return { message: redact(String(error)) };
  const extra = error as Error & { code?: unknown; reason?: unknown; shortMessage?: unknown };
  return {
    name: error.name,
    message: redact(error.message),
    code: extra.code,
    reason: extra.reason,
    shortMessage: extra.shortMessage,
    ...(error.cause === undefined ? {} : { cause: errorInfo(error.cause, seen) }),
  };
}
function save(): void {
  mkdirSync(resolve(ROOT, "evidence"), { recursive: true });
  // Bigints can occur in SDK errors; redact before writing anything to disk.
  writeFileSync(
    EVIDENCE,
    redact(JSON.stringify(evidence, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2)) + "\n",
  );
}
function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function step<T>(name: string, kind: Kind, action: (entry: Step) => Promise<T>): Promise<Outcome<T>> {
  const entry: Step = { name, kind, startedAt: new Date().toISOString(), status: "RUNNING" };
  evidence.steps.push(entry);
  console.log(`[START] ${name}`);
  save();
  const started = performance.now();
  try {
    const value = await action(entry);
    entry.status = "PASS";
    return { ok: true, value };
  } catch (error) {
    entry.status = "FAIL";
    entry.error = errorInfo(error);
    console.error(`[FAIL] ${name}: ${redact(JSON.stringify(entry.error))}`);
    return { ok: false, name };
  } finally {
    entry.durationMs = Math.round((performance.now() - started) * 1000) / 1000;
    entry.durationSeconds = entry.durationMs / 1000;
    console.log(`[${entry.status}] ${name}: ${entry.durationSeconds}s${entry.gasUsed ? ` gas=${entry.gasUsed}` : ""}`);
    save();
  }
}
function required<T>(result: Outcome<T>): T {
  if (!result.ok) throw new Error(`Required step failed: ${result.name}; see its original error in steps.`);
  return result.value;
}
async function check(id: Check, action: () => Promise<void>): Promise<void> {
  const result = await step(`Q-${id}`, "assert", async () => action());
  evidence.checks[id] = result.ok
    ? { status: "PASS", detail: "All assertions passed" }
    : { status: "FAIL", detail: `See Q-${id} and child steps` };
  save();
}
async function receipt(entry: Step, tx: TransactionResponse): Promise<TransactionReceipt> {
  entry.txHash = tx.hash;
  console.log(`[TX] ${entry.name}: ${tx.hash}`);
  save(); // Preserve broadcast hash even if waiting fails or the process is interrupted.
  const record = (r: TransactionReceipt): void => {
    entry.gasUsed = r.gasUsed.toString();
    entry.blockNumber = r.blockNumber;
  };
  try {
    const r = await tx.wait(1, RECEIPT_MS);
    ensure(r, "Missing transaction receipt");
    record(r);
    ensure(r.status === 1, "Transaction reverted");
    return r;
  } catch (error) {
    if (isError(error, "CALL_EXCEPTION") && error.receipt) record(error.receipt);
    // Never retry writes: replacement/timeouts remain failures requiring review.
    throw error;
  }
}
async function send(name: string, action: () => Promise<TransactionResponse>): Promise<Outcome<TransactionReceipt>> {
  return step(name, "tx", async (entry) => receipt(entry, await action()));
}
// Do not coerce undefined/false/strings into a valid card (Number(undefined), etc.).
function card(value: ClearValue): number {
  ensure(typeof value === "number" || typeof value === "bigint", "SDK returned a non-numeric card");
  const n = Number(value);
  ensure(Number.isInteger(n) && n >= 0 && n < 16, `Card outside [0,15]: ${n}`);
  return n;
}
function match(value: ClearValue): boolean {
  if (typeof value === "boolean") return value;
  ensure(value === 0n || value === 1n || value === 0 || value === 1, "SDK returned a non-ebool value");
  return value === 1n || value === 1;
}
function handle(value: unknown): Hex {
  ensure(
    typeof value === "string" && /^0x[\da-f]{64}$/i.test(value) && BigInt(value) !== 0n,
    "Invalid/zero FHE handle",
  );
  return value as Hex;
}
// Each SDK gets its own store: success under B cannot populate A's negative test.
function memoryStorage(): GenericStorage {
  const values = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return (values.get(key) as T | undefined) ?? null;
    },
    async set<T>(key: string, value: T) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  };
}
async function client(wallet: Wallet | ReturnType<typeof Wallet.createRandom>, rpc: string): Promise<ZamaSDK> {
  const config = createConfig({
    chains: [{ ...sepolia, network: rpc }],
    signer: wallet,
    relayers: { [sepolia.id]: node({ timeout: REQUEST_MS, debug: false }) },
    storage: memoryStorage(),
    telemetry: "off",
  });
  await config.signer?.refreshWalletAccount?.();
  const sdk = new ZamaSDK(config);
  sdkInstances.push(sdk);
  return sdk;
}

// ACL propagation: the relayer may not have seen a fresh handle's ACL right after the tx confirms.
// Retry ONLY these two SDK errors (3 s apart, max 90 s) and record attempts + wait, so the delay is measured, not hidden.
async function retryAcl<T>(entry: Step, action: () => Promise<T>): Promise<T> {
  const started = performance.now();
  for (let attempt = 1; ; attempt++) {
    try {
      const value = await action();
      entry.data = { ...(entry.data as object | undefined), attempts: attempt, waitedSeconds: Math.round(performance.now() - started) / 1000 };
      return value;
    } catch (error) {
      const cause = (error as { cause?: { name?: string } }).cause?.name;
      const retriable = cause === "AclUserDecryptionError" || cause === "AclPublicDecryptionError";
      if (!retriable || performance.now() - started > 90_000) throw error;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}
async function user(name: string, sdk: ZamaSDK, contract: Hex, encryptedValue: Hex): Promise<Outcome<ClearValue>> {
  return step(name, "user-decrypt", async (entry) => {
    entry.data = { encryptedValue, contract };
    const values = await retryAcl(entry, () =>
      sdk.decryption.decryptValues([{ encryptedValue, contractAddress: contract }], { timeout: REQUEST_MS }),
    );
    const value = values[encryptedValue];
    ensure(value !== undefined, "SDK result missing requested handle");
    entry.data = { ...(entry.data as object), encryptedValue, value };
    return value;
  });
}
async function denied(name: string, sdk: ZamaSDK, contract: Hex, encryptedValue: Hex): Promise<Outcome<void>> {
  return step(name, "user-decrypt", async (entry) => {
    entry.data = { encryptedValue, contract };
    try {
      await sdk.decryption.decryptValues([{ encryptedValue, contractAddress: contract }], { timeout: REQUEST_MS });
    } catch (error) {
      entry.error = errorInfo(error); // Expected error, original SDK message + causes.
      console.log(`[DENIED] ${name}: ${redact(JSON.stringify(entry.error))}`);
      // RPC/auth/timeouts/permit failures must never make a negative ACL test pass.
      if (error instanceof NotEntitledError) return;
      throw error;
    }
    throw new Error("ACL leak: SDK decrypted a handle that should be forbidden");
  });
}

let provider: JsonRpcProvider | undefined;
async function main(): Promise<void> {
  const context = required(
    await step("setup", "setup", async (entry) => {
      ensure(process.env.PK_A, "PK_A is required (funded Sepolia deployer/player A)");
      const rpc = process.env.SEPOLIA_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
      const request = new FetchRequest(rpc);
      request.timeout = 60_000;
      provider = new JsonRpcProvider(request);
      ensure((await provider.getNetwork()).chainId === BigInt(sepolia.id), "RPC must be Ethereum Sepolia (11155111)");
      const a = new Wallet(process.env.PK_A, provider);
      const generatedB = !process.env.PK_B;
      const b = generatedB ? Wallet.createRandom().connect(provider) : new Wallet(process.env.PK_B!, provider);
      const outsider = Wallet.createRandom().connect(provider);
      secret(b.privateKey);
      secret(outsider.privateKey);
      ensure(a.address !== b.address, "PK_A and PK_B must be different wallets");
      evidence.addresses = { A: a.address, B: b.address, outsider: outsider.address };
      entry.data = { ...evidence.addresses, generatedB };
      if (generatedB) {
        const local = resolve(ROOT, ".drun-local");
        mkdirSync(local, { recursive: true, mode: 0o700 });
        // This worktree does not ignore .drun-local yet. Ignore first, write key second.
        writeFileSync(resolve(local, ".gitignore"), "*\n", { mode: 0o600 });
        writeFileSync(resolve(local, "pkb.txt"), b.privateKey + "\n", { mode: 0o600, flag: "wx" });
        // Existing pkb.txt is never read/overwritten. Supply PK_B via env on subsequent runs.
      }
      return { a, b, outsider, rpc, generatedB };
    }),
  );
  const { a, b, outsider, rpc, generatedB } = context;
  if (generatedB)
    required(await send("fund B: 0.03 ETH", () => a.sendTransaction({ to: b.address, value: parseEther("0.03") })));

  const artifact = required(
    await step("load artifact", "setup", async (entry) => {
      const path = "artifacts/contracts/spike/MirrorhandSpike.sol/MirrorhandSpike.json";
      const raw = readFileSync(resolve(ROOT, path), "utf8");
      const artifact = JSON.parse(raw) as {
        contractName: string;
        abi: InterfaceAbi;
        bytecode: string;
        deployedBytecode: string;
      };
      ensure(
        artifact.contractName === "MirrorhandSpike" && /^0x[\da-f]+$/i.test(artifact.bytecode),
        "Invalid spike artifact; run npm run compile in Docker",
      );
      evidence.artifact = { path, sha256: createHash("sha256").update(raw).digest("hex") };
      entry.data = evidence.artifact;
      return artifact;
    }),
  );
  const address = required(
    await step("deploy MirrorhandSpike", "tx", async (entry) => {
      const game = await new ContractFactory(artifact.abi, artifact.bytecode, a).deploy();
      const address = await game.getAddress();
      evidence.addresses.contract = address;
      const tx = game.deploymentTransaction();
      ensure(tx, "Missing deployment transaction");
      await receipt(entry, tx);
      ensure(
        (await provider!.getCode(address)).toLowerCase() === artifact.deployedBytecode.toLowerCase(),
        "Deployed code differs from artifact",
      );
      return address as Hex;
    }),
  );
  const gameA = new Contract(address, artifact.abi, a);
  const gameB = new Contract(address, artifact.abi, b);
  required(await send("start(A,B) by A", () => gameA.start(a.address, b.address)));
  const clients = required(
    await step("initialize SDK clients", "setup", async () => ({
      A: await client(a, rpc),
      B: await client(b, rpc),
      outsider: await client(outsider, rpc),
    })),
  );
  // grantPermit signs an EIP-712 decryption permit via the ethers wallet adapter.
  // No permit signature, transport private key, or SDK storage is serialized to evidence.
  const permits: Record<string, Outcome<void>> = {};
  for (const [who, sdk] of Object.entries(clients)) {
    permits[who] = await step(`EIP-712 permit ${who}`, "setup", async (entry) => {
      await sdk.permits.grantPermit([address]);
      entry.data = { signer: evidence.addresses[who], contract: address, api: "permits.grantPermit" };
    });
  }
  const handles = required(
    await step("read A card handles", "assert", async (entry) => {
      const result = [handle(await gameA.cardOf(a.address, 0)), handle(await gameA.cardOf(a.address, 1))];
      entry.data = result;
      return result;
    }),
  );
  const cards: (number | undefined)[] = [];
  await check("S1", async () => {
    const results = [];
    for (let slot = 0; slot < 2; slot++) {
      const result = await step(`S1 B reads A[${slot}] card`, "assert", async (entry) => {
        const value = card(required(await user(`S1 B userDecrypt A[${slot}]`, clients.B, address, handles[slot])));
        cards[slot] = value;
        entry.data = { slot, card: value, color: Math.floor(value / 4), rank: value % 4 };
        console.log(`[CARD] A[${slot}] color=${Math.floor(value / 4)} rank=${value % 4}`);
      });
      results.push(result);
    }
    results.forEach(required);
    required(permits.B);
  });
  await check("S2", async () => {
    const results = [];
    for (let slot = 0; slot < 2; slot++) {
      results.push(await denied(`S2 A denied A[${slot}]`, clients.A, address, handles[slot]));
      results.push(await denied(`S2 outsider denied A[${slot}]`, clients.outsider, address, handles[slot]));
    }
    results.forEach(required);
    required(permits.A);
    required(permits.outsider);
  });
  await check("S3", async () => {
    ensure(cards[0] !== undefined && cards[1] !== undefined, "S3 requires both S1 clear cards");
    const color = Math.floor(cards[0] / 4);
    required(await send("S3 B hint color", () => gameB.hint(b.address, true, color)));
    const results = [];
    for (let slot = 0; slot < 2; slot++) {
      results.push(
        await step(`S3 validate hint[${slot}]`, "assert", async (entry) => {
          const encrypted = handle(await gameA.hintOf(a.address, slot));
          const actual = match(required(await user(`S3 A userDecrypt hint[${slot}]`, clients.A, address, encrypted)));
          const expected = Math.floor(cards[slot]! / 4) === color;
          entry.data = { slot, color, actual, expected };
          ensure(actual === expected, `Hint mismatch at slot ${slot}`);
        }),
      );
    }
    results.forEach(required);
    required(permits.A);
  });
  await check("S4", async () => {
    required(await send("S4 A play(0)", () => gameA.play(0)));
    required(
      await step("S4 verify pending handle", "assert", async () => {
        ensure(handle(await gameA.pendingHandle()) === handles[0], "Pending handle is not A[0]");
      }),
    );
    const publicResult = required(
      await step("S4 publicDecrypt", "public-decrypt", async (entry) => {
        const result = await retryAcl(entry, () => clients.A.decryption.decryptPublicValues([handles[0]], { timeout: REQUEST_MS }));
        entry.data = { ...(entry.data as object), ...result }; // Includes authentic KMS proof and ABI-encoded clear values.
        const clear = card(result.clearValues[handles[0]]);
        ensure(
          result.abiEncodedClearValues.toLowerCase() ===
            AbiCoder.defaultAbiCoder().encode(["uint8"], [clear]).toLowerCase(),
          "Public cleartext ABI mismatch",
        );
        if (cards[0] !== undefined) ensure(clear === cards[0], "Public cleartext differs from B userDecrypt");
        ensure(/^0x[\da-f]+$/i.test(result.decryptionProof), "Empty/invalid KMS proof");
        return { ...result, clear };
      }),
    );
    const finalized = required(
      await send("S4 finalizePlay", () => gameA.finalizePlay(0, publicResult.clear, publicResult.decryptionProof)),
    );
    const eventCheck = await step("S4 PlayFinalized and state", "assert", async (entry) => {
      const events = finalized.logs.flatMap((log) => {
        if (log.address.toLowerCase() !== address.toLowerCase()) return [];
        try {
          const parsed = gameA.interface.parseLog(log);
          return parsed?.name === "PlayFinalized" ? [parsed] : [];
        } catch {
          return [];
        }
      });
      ensure(events.length === 1, "Expected exactly one PlayFinalized event from spike");
      const args = events[0].args;
      const color = Math.floor(publicResult.clear / 4);
      const success = publicResult.clear % 4 === 0; // First play: all fireworks start at zero.
      entry.data = { owner: args.owner, slot: args.slot, card: args.card, success: args.success };
      ensure(
        args.owner === a.address &&
          args.slot === 0n &&
          args.card === BigInt(publicResult.clear) &&
          args.success === success,
        "PlayFinalized fields mismatch",
      );
      ensure((await gameA.pendingOwner()) === ZeroAddress, "Pending play was not cleared");
      ensure((await gameA.lives()) === (success ? 3n : 2n), "Lives mismatch");
      ensure((await gameA.fireworks(color)) === (success ? 1n : 0n), "Fireworks mismatch");
    });
    const replayCheck = await step("S4 duplicate finalize reverts (eth_call)", "assert", async (entry) => {
      // staticCall executes the same EVM guards without spending gas on an expected revert.
      try {
        await gameA.finalizePlay.staticCall(0, publicResult.clear, publicResult.decryptionProof);
      } catch (error) {
        entry.error = errorInfo(error);
        if (isError(error, "CALL_EXCEPTION") && error.reason === "no pending play") return;
        throw error;
      }
      throw new Error("Duplicate finalizePlay unexpectedly succeeded");
    });
    const replacement = required(
      await step("S4 replacement handle", "assert", async (entry) => {
        const fresh = handle(await gameA.cardOf(a.address, 0));
        entry.data = { oldHandle: handles[0], newHandle: fresh };
        ensure(fresh !== handles[0], "Replacement reused old publicly decryptable handle");
        return fresh;
      }),
    );
    const bCheck = await step("S4 replacement card is valid", "assert", async (entry) => {
      const clear = card(required(await user("S4 B userDecrypt replacement", clients.B, address, replacement)));
      entry.data = { card: clear, color: Math.floor(clear / 4), rank: clear % 4 };
    });
    const aCheck = await denied("S4 A denied replacement", clients.A, address, replacement);
    [eventCheck, replayCheck, bCheck, aCheck].forEach(required);
  });
}

// No execution when imported. All live activity is behind this entry point.
if (require.main === module) {
  main()
    .catch((error: unknown) => {
      const detail = errorInfo(error);
      evidence.steps.push({
        name: "fatal prerequisite",
        kind: "setup",
        startedAt: new Date().toISOString(),
        status: "FAIL",
        error: detail,
      });
      console.error(`[FATAL] ${redact(JSON.stringify(detail))}`);
    })
    .finally(() => {
      for (const sdk of sdkInstances) sdk.dispose();
      provider?.destroy();
      evidence.finishedAt = new Date().toISOString();
      evidence.overall = Object.values(evidence.checks).every((c) => c.status === "PASS") ? "PASS" : "FAIL";
      save();
      console.table(evidence.checks);
      console.log(`Overall: ${evidence.overall}; HCU: không đo; evidence/spike-sepolia.json`);
      process.exitCode = evidence.overall === "PASS" ? 0 : 1;
    })
    .catch((error: unknown) => {
      console.error(`[EVIDENCE/CLEANUP FAILURE] ${redact(JSON.stringify(errorInfo(error)))}`);
      process.exitCode = 1;
    });
}
