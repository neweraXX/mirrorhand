import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ZeroHash } from "ethers";
import { NotEntitledError } from "@zama-fhe/sdk";
import { ABI, contractInterface } from "../src/chain/contract";
import { checkOwnAccess, memoryStorage } from "../src/chain/decrypt";
import { friendly, retryAcl } from "../src/chain/errors";
import { eventFilter, orderedEvents, parseEvent, pollEvents, type PublicLog } from "../src/chain/events";
import { card, hintBit, mapGame, mapPending } from "../src/chain/values";
import type { GameEvent } from "../src/chain/types";

const a = "0x0000000000000000000000000000000000000001";
const b = "0x0000000000000000000000000000000000000002";
function log(name: string, values: unknown[], blockNumber = 100, index = 0): PublicLog {
  const encoded = contractInterface.encodeEventLog(contractInterface.getEvent(name)!, values);
  return { ...encoded, transactionHash: ZeroHash, blockNumber, index };
}
const base = { id: 3n, tx: ZeroHash, block: 100 };
const acl = (name: string) => new Error("decrypt failed", { cause: Object.assign(new Error("propagating"), { name }) });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("contract mapping", () => {
  it("matches the shared SPEC ABI", () => {
    // Root bot package is CommonJS; compare its literal ABI without loading its runtime.
    const source = readFileSync(new URL("../../bot/abi.ts", import.meta.url), "utf8");
    const sharedAbi = [...source.matchAll(/^\s*"([^"]+)",?$/gm)].map((match) => match[1]).filter((line) => !line.startsWith("constructor"));
    assert.deepEqual(ABI, sharedAbi);
  });
  it("maps all tuple fields, every status/outcome and pending action", () => {
    const row = [a, b, 3n, 0n, 11n, 2n, 1n, 4n, [0n, 1n, 2n, 1n], 1_900_000_000n];
    assert.deepEqual(mapGame(3n, row), { id: 3n, creator: a, partner: b, status: "Pending", outcome: "None", turn: 11, lives: 2, tokens: 1, score: 4, fireworks: [0, 1, 2, 1], deadline: 1_900_000_000 });
    for (const [n, status] of ["None", "WaitAccept", "Active", "Pending", "Ended", "Aborted"].entries()) assert.equal(mapGame(1n, [a, b, n, 0, 0, 0, 0, 0, [0, 0, 0, 0], 0]).status, status);
    for (const [n, outcome] of ["None", "Win", "Lose"].entries()) assert.equal(mapGame(1n, [a, b, 4, n, 0, 0, 0, 0, [0, 0, 0, 0], 0]).outcome, outcome);
    assert.deepEqual(mapPending([a, 1n, 1n, ZeroHash, 7n]), { owner: a, slot: 1, action: "Discard", handle: ZeroHash, slotVersion: 7 });
    assert.throws(() => mapGame(1n, [a, b, 9n, 0n, 0, 0, 0, 0, [0, 0, 0, 0], 0]), /enum/);
  });
  it("accepts only actual card and ebool values", () => {
    assert.equal(card(7n), 7);
    for (const value of [undefined, null, false, "1", 8n, -1, NaN]) assert.throws(() => card(value));
    for (const value of [true, 1n, 1]) assert.equal(hintBit(value), true);
    for (const value of [false, 0n, 0]) assert.equal(hintBit(value), false);
    for (const value of [undefined, "false", 2n]) assert.throws(() => hintBit(value));
  });
});

describe("public events", () => {
  const cases: [string, unknown[], GameEvent][] = [
    ["GameCreated", [3n, a, b, 900n], { ...base, kind: "GameCreated", creator: a, partner: b }],
    ["GameAccepted", [3n, 900n], { ...base, kind: "GameAccepted" }],
    ["Hinted", [3n, a, b, false, 2, 1, 5], { ...base, kind: "Hinted", giver: a, receiver: b, byColor: false, value: 2, tokensLeft: 1, turn: 5 }],
    ["Declared", [3n, b, 1, 0, ZeroHash, 900n], { ...base, kind: "Declared", player: b, slot: 1, action: "Play" }],
    ["Resolved", [3n, b, 0, 1, 7, false, 4, 2, 3, 6], { ...base, kind: "Resolved", player: b, slot: 0, action: "Discard", card: 7, success: false, score: 4, lives: 2, tokens: 3, turn: 6 }],
    ["GameEnded", [3n, 2, 4, 0], { ...base, kind: "GameEnded", outcome: "Lose", score: 4, lives: 0 }],
    ["Aborted", [3n, a, 3], { ...base, kind: "Aborted", by: a, from: "Pending" }],
  ];
  for (const [name, args, expected] of cases) it(`decodes ${name} into the exact UI contract`, () => assert.deepEqual(parseEvent(log(name, args)), expected));
  it("filters indexed game ID and sorts by block then log index", () => {
    assert.equal(eventFilter(3n)[1], `0x${"0".repeat(63)}3`);
    assert.equal(eventFilter(3n)[0].length, 7);
    const logs = [log("GameAccepted", [3n, 1], 101, 0), log("GameEnded", [3n, 1, 3, 2], 100, 7), log("GameCreated", [3n, a, b, 1], 100, 2)];
    assert.deepEqual(orderedEvents(logs).map((e) => e.kind), ["GameCreated", "GameEnded", "GameAccepted"]);
    assert.equal(logs[0].blockNumber, 101);
  });
});

describe("bounded ACL retry", () => {
  it("waits 3 seconds between allowed propagation errors", async () => {
    let now = 0, calls = 0;
    const delays: number[] = [];
    const result = await retryAcl(async ({ timeout }) => {
      assert.equal(timeout, 90_000 - now);
      if (++calls < 3) throw acl("AclPublicDecryptionError");
      return "proof";
    }, ["AclPublicDecryptionError"], { now: () => now, sleep: async (ms) => { delays.push(ms); now += ms; } });
    assert.equal(result, "proof");
    assert.deepEqual(delays, [3_000, 3_000]);
  });
  it("stops within 90 seconds and preserves the last ACL error", async () => {
    let now = 0, calls = 0;
    const error = acl("AclUserDecryptionError");
    await assert.rejects(retryAcl(async () => { calls++; throw error; }, ["AclUserDecryptionError"], { now: () => now, sleep: async (ms) => { now += ms; } }), (e) => e === error);
    assert.equal(calls, 30);
    assert.equal(now, 87_000);
  });
  for (const error of [acl("AclUserDecryptionError"), new Error("RPC unavailable"), Object.assign(new Error("denied"), { name: "NotEntitledError" })]) {
    it(`public decrypt does not retry ${error.cause ? "user ACL" : error.name}`, async () => {
      let calls = 0;
      await assert.rejects(retryAcl(async () => { calls++; throw error; }, ["AclPublicDecryptionError"]), (e) => e === error);
      assert.equal(calls, 1);
    });
  }
  it("bounds an unresponsive SDK init and aborts its request", async () => {
    let signal: AbortSignal | undefined;
    await assert.rejects(retryAcl(async (options) => { signal = options.signal; return new Promise<never>(() => {}); }, [], undefined, 10), /timed out/);
    assert.equal(signal?.aborted, true);
  });
  it("keeps the original error as cause under a short message", async () => {
    const cause = new Error("original RPC error");
    await assert.rejects(friendly("Could not load.", async () => { throw cause; }), (e) => e instanceof Error && e.message === "Could not load." && e.cause === cause);
  });
});

describe("private decryption boundaries", () => {
  it("reports only a real SDK NotEntitled denial", async () => {
    const error = new NotEntitledError({ encryptedValue: ZeroHash, contractAddress: a, account: b });
    const result = await checkOwnAccess(async () => { throw error; });
    assert.equal(result.denied, true);
    for (const error of [new Error("RPC failure"), Object.assign(new Error("fake"), { name: "NotEntitledError" })]) {
      await assert.rejects(checkOwnAccess(async () => { throw error; }), (e) => e === error);
    }
  });
  it("never returns an unexpectedly decrypted own value", async () => {
    assert.deepEqual(await checkOwnAccess(async () => ({ [ZeroHash]: 7n })), { denied: false });
  });
  it("isolates stores by wallet, supports deletion, and never persists", async () => {
    const first = memoryStorage(), second = memoryStorage();
    await first.set("permit", "ephemeral");
    assert.equal(await second.get("permit"), null);
    assert.equal(await first.get("permit"), "ephemeral");
    await first.delete("permit");
    assert.equal(await first.get("permit"), null);
  });
});

describe("event polling lifecycle", () => {
  it("keeps its range after RPC failure, advances across empty blocks, and isolates callback errors", async () => {
    const ranges: number[][] = [];
    let head = 10;
    let deliveries = 0;
    const stop = pollEvents(10, async () => head++, async (from, to) => {
      ranges.push([from, to]);
      if (ranges.length === 1) throw new Error("RPC failed");
      if (ranges.length === 2) return [];
      return [{ ...base, kind: "GameAccepted" }];
    }, () => { deliveries++; throw new Error("render failed"); }, 3);
    try {
      for (let i = 0; i < 100 && ranges.length < 4; i++) await wait(2);
      assert.deepEqual(ranges.slice(0, 4), [[10, 10], [10, 11], [12, 12], [13, 13]]);
      assert(deliveries >= 1);
    } finally { stop(); }
    const count = ranges.length;
    await wait(10);
    assert.equal(ranges.length, count);
  });
  it("unsubscribe suppresses an in-flight response and schedules no further poll", async () => {
    let release!: (events: GameEvent[]) => void;
    let reads = 0, deliveries = 0;
    const stop = pollEvents(1, async () => 10, async () => { reads++; return new Promise((r) => { release = r; }); }, () => { deliveries++; }, 3);
    await wait(0);
    stop(); stop();
    release([{ ...base, kind: "GameAccepted" }]);
    await wait(10);
    assert.equal(deliveries, 0);
    assert.equal(reads, 1);
  });
});

// Added by Claude after the 13/12 Sepolia smoke: NotEntitledError wrapping an Acl* error must not be retried and must count as denied.
import { retryAcl as __retryAcl, hasErrorName as __has } from "../src/chain/errors";
describe("denial classification (Sepolia regression)", () => {
  it("does not retry a NotEntitledError that wraps AclUserDecryptionError", async () => {
    let calls = 0;
    const wrapped = Object.assign(new Error("not entitled"), { name: "NotEntitledError", cause: Object.assign(new Error("acl"), { name: "AclUserDecryptionError" }) });
    await __retryAcl(async () => { calls++; throw wrapped; }, ["AclUserDecryptionError"]).then(() => { throw new Error("should fail"); }, () => {});
    if (calls !== 1) throw new Error(`expected 1 call, got ${calls}`);
    if (!__has(new Error("x", { cause: wrapped }), ["NotEntitledError"])) throw new Error("cause chain not walked");
  });
});
