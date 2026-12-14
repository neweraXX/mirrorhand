import assert from "node:assert/strict";
import { Interface } from "ethers";
import {
  acceptGame,
  applyDiscard,
  applyHint,
  applyPlay,
  claimTimeout,
  newWaitingGame,
  publicState,
  type GameState,
  type Hint,
  type Player,
  type Slot,
} from "../engine/game";
import { ABI } from "./abi";
import { createdGameId } from "./chain";
import { checkAbort } from "./async";
import { perspective, visibleCards } from "./roles";
import { Instrumentation, type Action, type Observer, type OperationContext, type TelemetryEvent } from "./telemetry";
import { redactor, runSelfPlay, selfPlayConfig, SelfPlayEvidence, type SelfPlayChain } from "./selfplay";
import type { HistoryEvent, Pending, Snapshot } from "./wick";

const A = "memory-wallet-a",
  B = "memory-wallet-b";
interface Entry {
  creator: string;
  partner: string;
  game: GameState;
  history: HistoryEvent[];
  pending?: Pending;
}
class MemoryWorld {
  time = 1_000_000;
  nextId = 1n;
  txs = 0;
  hints = new Map<string, { receiver: string; value: boolean }>();
  entries = new Map<bigint, Entry>();
  cardOwners: { wallet: string; owner: string }[] = [];
  maxActive = 0;
  forceExpiry = false;
  failWrites = false;
  failOnAction?: Action;
  now = () => this.time;
  pause = async (ms: number) => {
    this.time += ms;
  };
  track() {
    this.maxActive = Math.max(
      this.maxActive,
      [...this.entries.values()].filter((e) => ["WaitAccept", "Active", "Pending"].includes(e.game.status)).length,
    );
  }
}
class MemoryChain implements SelfPlayChain {
  #meter: Instrumentation;
  constructor(
    readonly address: string,
    readonly world: MemoryWorld,
    observer?: Observer,
  ) {
    this.#meter = new Instrumentation(address, observer, world.now, world.now);
  }
  async readRules() {
    return { turns: 14, winScore: 3, maxTokens: 4, lives: 3 };
  }
  async nextGameId() {
    return this.world.nextId;
  }
  async now() {
    return this.world.time / 1000;
  }
  #entry(id: bigint): Entry {
    const e = this.world.entries.get(id);
    assert.ok(e);
    return e;
  }
  async read(id: bigint, forDecision = false): Promise<Snapshot> {
    const e = this.#entry(id),
      game = { ...publicState(e.game), creator: e.creator, partner: e.partner, deadline: e.game.deadline };
    const view = perspective(game, this.address);
    const s: Snapshot = { game, history: structuredClone(e.history), pending: e.pending && { ...e.pending } };
    if (forDecision && view && e.game.status === "Active") {
      s.partnerHandles = await visibleCards(
        game,
        this.address,
        async (owner, slot) => `card/${id}/${owner}/${slot}/${e.game.slotVersions[view.role === 0 ? 1 : 0][slot]}`,
      );
    }
    return s;
  }
  async #write(action: Action, id: bigint | undefined, ctx: OperationContext | undefined, mutate: () => bigint) {
    return this.#meter.transaction(
      action,
      id,
      ctx,
      async () => {
        checkAbort(ctx?.signal);
        this.world.time += 5;
        const hash = `0x${(++this.world.txs).toString(16).padStart(64, "0")}`;
        return {
          hash,
          wait: async () => {
            checkAbort(ctx?.signal);
            this.world.time += 20;
            if (this.world.failWrites || this.world.failOnAction === action)
              throw new Error("PRIVATE_KEY_SENTINEL plaintext=7");
            const gameId = mutate();
            this.world.track();
            return { status: 1, gasUsed: 21_000n, blockNumber: this.world.txs, gameId };
          },
        };
      },
      action === "create" ? (r) => r.gameId : undefined,
    );
  }
  async createGame(partner: string, ctx?: OperationContext) {
    const receipt = await this.#write("create", undefined, ctx, () => {
      const id = this.world.nextId++;
      const game = newWaitingGame(Number(id), this.world.time / 1000);
      if (this.world.forceExpiry) game.deadline = this.world.time / 1000 - 1;
      this.world.entries.set(id, { creator: this.address, partner, game, history: [] });
      return id;
    });
    return receipt.gameId;
  }
  async accept(id: bigint, ctx?: OperationContext) {
    await this.#write("accept", id, ctx, () => {
      const e = this.#entry(id);
      assert.equal(e.partner, this.address);
      e.game = acceptGame(e.game, 1, this.world.time / 1000);
      return id;
    });
  }
  async hint(id: bigint, hint: Hint, ctx?: OperationContext) {
    await this.#write("hint", id, ctx, () => {
      const e = this.#entry(id),
        role = e.creator === this.address ? 0 : 1,
        receiver = (1 - role) as Player;
      e.game = applyHint(e.game, role, hint, this.world.time / 1000);
      const receiverAddress = receiver === 0 ? e.creator : e.partner;
      const handles = [0, 1].map((slot) => {
        const h = `hint/${id}/${this.world.hints.size}/${slot}`;
        this.world.hints.set(h, { receiver: receiverAddress, value: e.game.hints[receiver][slot]!.matches });
        return h;
      }) as [string, string];
      e.history.push({ type: "Hint", receiver: receiverAddress, byColor: hint.byColor, value: hint.value, handles });
      return id;
    });
  }
  async declare(id: bigint, slot: Slot, action: 0 | 1, ctx?: OperationContext) {
    await this.#write("declare", id, ctx, () => {
      const e = this.#entry(id),
        role = e.creator === this.address ? 0 : 1;
      assert.equal(e.game.status, "Active");
      assert.equal(e.game.turn % 2, role);
      e.pending = {
        owner: this.address,
        slot,
        action,
        handle: `public/${id}`,
        slotVersion: e.game.slotVersions[role][slot],
      };
      e.game = { ...e.game, status: "Pending", deadline: this.world.time / 1000 + 300 };
      return id;
    });
  }
  async resolve(id: bigint, card: number, proof: string, ctx?: OperationContext) {
    await this.#write("resolve", id, ctx, () => {
      const e = this.#entry(id),
        p = e.pending!;
      assert.ok(p);
      assert.equal(proof, "memory-proof");
      const role = p.owner === e.creator ? 0 : 1;
      assert.equal(e.game.hands[role][p.slot], card);
      const active: GameState = { ...e.game, status: "Active" };
      e.game =
        p.action === 0
          ? applyPlay(active, role, p.slot, this.world.time / 1000)
          : applyDiscard(active, role, p.slot, this.world.time / 1000);
      e.history.push({ type: "Replace", owner: p.owner, slot: p.slot });
      delete e.pending;
      return id;
    });
  }
  async claimTimeout(id: bigint, ctx?: OperationContext) {
    await this.#write("claimTimeout", id, ctx, () => {
      const e = this.#entry(id);
      e.game = claimTimeout(e.game, this.world.time / 1000);
      delete e.pending;
      return id;
    });
  }
  async decryptCard(handle: string, ctx?: OperationContext) {
    return this.#meter.decrypt("card", ctx, async () => {
      checkAbort(ctx?.signal);
      this.world.time += 10;
      const [, id, owner, rawSlot, version] = handle.split("/"),
        e = this.#entry(BigInt(id));
      assert.notEqual(owner, this.address, "Own cards must not be decrypted");
      assert.ok([e.creator, e.partner].includes(this.address));
      assert.ok([e.creator, e.partner].includes(owner));
      const role = owner === e.creator ? 0 : 1,
        slot = Number(rawSlot) as Slot;
      assert.equal(e.game.slotVersions[role][slot], Number(version));
      this.world.cardOwners.push({ wallet: this.address, owner });
      return e.game.hands[role][slot];
    });
  }
  async decryptHint(handle: string, ctx?: OperationContext) {
    return this.#meter.decrypt("hint", ctx, async () => {
      checkAbort(ctx?.signal);
      this.world.time += 10;
      const hint = this.world.hints.get(handle)!;
      assert.ok(hint);
      assert.equal(hint.receiver, this.address);
      return hint.value;
    });
  }
  async decryptPublic(handle: string, ctx?: OperationContext) {
    return this.#meter.decrypt("pending", ctx, async () => {
      checkAbort(ctx?.signal);
      this.world.time += 15;
      const e = this.#entry(BigInt(handle.split("/")[1])),
        p = e.pending!;
      assert.ok(p);
      return { card: e.game.hands[p.owner === e.creator ? 0 : 1][p.slot], proof: "memory-proof" };
    });
  }
}
function fixture(parallelGames = 2, games = 5, gameTimeoutMs = 100_000) {
  const world = new MemoryWorld();
  const logs: string[] = [];
  const evidence = new SelfPlayEvidence({ games, parallelGames, gameTimeoutMs }, world.now, undefined, (line) =>
    logs.push(line),
  );
  const a = new MemoryChain(A, world, evidence.observe),
    b = new MemoryChain(B, world, evidence.observe);
  return { world, evidence, a, b, logs };
}

describe("two-wallet selfplay, offline memory chain", () => {
  for (const parallel of [1, 2, 3])
    it(`completes five full games with ${parallel} concurrent games, correct ACL and evidence totals`, async () => {
      const { world, evidence, a, b } = fixture(parallel);
      const report = await runSelfPlay(a, b, evidence, { now: world.now, pause: world.pause, pollMs: 1 });
      assert.equal(report.status, "COMPLETE");
      assert.equal(report.summary.ended, 5);
      assert.equal(report.summary.aborted, 0);
      assert.equal(world.maxActive, parallel);
      assert.ok(world.maxActive <= 3);
      assert.equal(report.summary.totalTransactions, world.txs);
      assert.equal(report.summary.totalGas, (BigInt(world.txs) * 21_000n).toString());
      assert.equal(report.summary.unconfirmedTransactions, 0);
      assert.equal(report.unassignedTransactions.length, 0);
      assert.ok(world.cardOwners.some((r) => r.wallet === A && r.owner === B));
      assert.ok(world.cardOwners.some((r) => r.wallet === B && r.owner === A));
      assert.ok(world.cardOwners.every((r) => r.wallet !== r.owner));
      for (const game of report.games) {
        assert.equal(game.turn, 14);
        assert.equal(game.lives, 3);
        assert.equal(game.chainStatus, "Ended");
        assert.equal(game.txCount, 2 * 14 - game.steps.filter((s) => s.action === "hint").length + 2);
        assert.equal(game.steps.filter((s) => s.action === "create").length, 1);
        assert.ok(game.steps.every((s) => s.txHash && s.gasUsed && s.secondsSincePreviousStep >= 0));
        assert.ok(game.decryptions.some((d) => d.mode === "user"));
        assert.ok(game.decryptions.some((d) => d.mode === "public"));
        assert.ok(game.decryptionSummary.userSeconds > 0);
        assert.ok(game.decryptionSummary.publicSeconds > 0);
      }
      const wins = report.games.filter((g) => g.outcome === "Win").length;
      assert.equal(report.summary.winPercent, (wins * 100) / 5);
      assert.equal(report.summary.meanScore, report.games.reduce((n, g) => n + g.score!, 0) / 5);
      assert.equal(report.summary.meanGameSeconds, report.games.reduce((n, g) => n + g.durationSeconds, 0) / 5);
      assert.equal(JSON.stringify(report).includes("memory-proof"), false);
      assert.equal(JSON.stringify(report).includes("card/"), false);
    });
  it("reports actual chain Aborted separately from Ended", async () => {
    const { world, evidence, a, b } = fixture(2, 2);
    world.forceExpiry = true;
    const report = await runSelfPlay(a, b, evidence, { now: world.now, pause: world.pause });
    assert.equal(report.summary.aborted, 2);
    assert.equal(report.summary.ended, 0);
    assert.equal(report.summary.winPercent, 0);
    assert.ok(report.games.every((g) => g.result === "Aborted" && g.chainStatus === "Aborted"));
  });
  it("halts at a per-game deadline and never fabricates on-chain Aborted", async () => {
    const { world, evidence, a, b } = fixture(2, 5, 100);
    const report = await runSelfPlay(a, b, evidence, { now: world.now, pause: world.pause });
    assert.equal(report.status, "STOPPED");
    assert.equal(report.reason, "game_timeout");
    assert.equal(report.summary.timedOut, 1);
    assert.equal(report.summary.aborted, 0);
    assert.equal(report.summary.gamesCreated, 2);
    assert.equal(report.summary.notStarted, 3);
    assert.ok(report.games.every((g) => g.chainStatus !== "Aborted"));
  });
  it("bounds a hung RPC call and prevents any late writes", async () => {
    const { world, a, b } = fixture(1, 1);
    const evidence = new SelfPlayEvidence({ games: 1, parallelGames: 1, gameTimeoutMs: 30 });
    let calls = 0,
      release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    a.nextGameId = async () => {
      if (++calls > 1) await gate;
      return world.nextId;
    };
    const report = await runSelfPlay(a, b, evidence, { pollMs: 1 });
    assert.equal(report.summary.timedOut, 1);
    assert.equal(report.summary.aborted, 0);
    const txCount = world.txs;
    release();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(world.txs, txCount);
  });
  it("stops after a transaction failure, keeps its hash and never persists error plaintext", async () => {
    const { world, evidence, a, b, logs } = fixture();
    world.failWrites = true;
    const report = await runSelfPlay(a, b, evidence, { now: world.now, pause: world.pause });
    assert.equal(report.status, "STOPPED");
    assert.equal(world.txs, 1);
    assert.equal(report.unassignedTransactions.length, 1);
    assert.ok(report.unassignedTransactions[0].txHash);
    assert.equal(report.summary.unconfirmedTransactions, 1);
    assert.equal(JSON.stringify({ report, logs }).includes("PRIVATE_KEY_SENTINEL"), false);
    assert.equal(JSON.stringify({ report, logs }).includes("plaintext=7"), false);
  });
  it("refuses existing live games and duplicate wallets without creating more games", async () => {
    const { world, evidence, a, b } = fixture();
    await a.createGame(B);
    const before = world.txs;
    const report = await runSelfPlay(a, b, evidence, { now: world.now, pause: world.pause });
    assert.equal(report.reason, "existing_games");
    assert.equal(world.txs, before);
    const same = await runSelfPlay(a, a, new SelfPlayEvidence(evidence.config), {});
    assert.equal(same.reason, "same_players");
    assert.equal(world.txs, before);
  });
  it("does not retry an ambiguous write caught inside Wick or send the other wallet's next action", async () => {
    const { world, evidence, a, b } = fixture(2, 5);
    world.failOnAction = "hint";
    const report = await runSelfPlay(a, b, evidence, { now: world.now, pause: world.pause, pollMs: 1 });
    assert.equal(report.reason, "transaction_failed");
    assert.equal(report.summary.gamesCreated, 2);
    const failed = report.games.flatMap((g) => g.steps).filter((s) => s.phase === "failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0].action, "hint");
    assert.ok(failed[0].txHash);
    assert.equal(world.txs, 5);
    assert.equal(report.summary.unconfirmedTransactions, 1);
    assert.ok(report.games.every((g) => g.result === "Stopped"));
  });
  it("honors interruption without sending any transaction", async () => {
    const { world, evidence, a, b } = fixture();
    const controller = new AbortController();
    controller.abort();
    const report = await runSelfPlay(a, b, evidence, { signal: controller.signal });
    assert.equal(report.reason, "interrupted");
    assert.equal(world.txs, 0);
  });
});

describe("selfplay telemetry, creation ids and configuration", () => {
  it("uses GameCreated from its own receipt, never a raced nextGameId", () => {
    const iface = new Interface(ABI),
      contract = "0x" + "11".repeat(20),
      creator = "0x" + "22".repeat(20),
      partner = "0x" + "33".repeat(20);
    const encoded = iface.encodeEventLog(iface.getEvent("GameCreated")!, [7n, creator, partner, 1234]);
    assert.equal(createdGameId([{ ...encoded, address: contract }], contract, creator, partner), 7n);
    assert.throws(() => createdGameId([{ ...encoded, address: partner }], contract, creator, partner));
  });
  it("records user/public decryption duration and bounded ACL retries without recording values", async () => {
    let time = 1000;
    const events: TelemetryEvent[] = [];
    const meter = new Instrumentation(
      A,
      (e) => events.push(e),
      () => time,
      () => time,
      {
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
      },
    );
    for (const subject of ["card", "pending"] as const) {
      let attempts = 0;
      await meter.decrypt(subject, { gameId: 7n }, async () => {
        time += 1;
        if (++attempts < 3)
          throw { cause: { name: subject === "card" ? "AclUserDecryptionError" : "AclPublicDecryptionError" } };
        return { clearCard: 7, proof: "PRIVATE_PROOF" };
      });
      const last = events.at(-1)!;
      assert.equal(last.kind, "decryption");
      if (last.kind === "decryption") {
        assert.equal(last.attempts, 3);
        assert.equal(last.retries, 2);
        assert.equal(last.elapsedMs, 6003);
      }
    }
    assert.equal(JSON.stringify(events).includes("clearCard"), false);
    assert.equal(JSON.stringify(events).includes("PRIVATE_PROOF"), false);
  });
  it("preserves reverted receipt gas and reports failure without raw errors", async () => {
    const evidence = new SelfPlayEvidence({ games: 1, parallelGames: 1, gameTimeoutMs: 1000 });
    const meter = new Instrumentation(A, evidence.observe);
    const receipt = { gasUsed: 42n, blockNumber: 1, status: 0, hash: "receipt-hash" };
    await assert.rejects(
      meter.transaction("hint", 1n, undefined, async () => ({
        hash: "test-hash",
        wait: async () => {
          throw Object.assign(new Error("PRIVATE_KEY_SENTINEL"), { receipt });
        },
      })),
    );
    assert.equal(evidence.snapshot().summary.totalGas, "42");
    assert.equal(evidence.snapshot().unassignedTransactions[0].minedTxHash, "receipt-hash");
    assert.equal(JSON.stringify(evidence.snapshot()).includes("PRIVATE_KEY_SENTINEL"), false);
  });
  it("keeps submitted hashes if receipt waiting times out", async () => {
    const evidence = new SelfPlayEvidence({ games: 1, parallelGames: 1, gameTimeoutMs: 1000 });
    const meter = new Instrumentation(A, evidence.observe),
      controller = new AbortController();
    const sent = meter.transaction("declare", 1n, { signal: controller.signal }, async () => ({
      hash: "known-hash",
      wait: async () => {
        controller.abort();
        return new Promise<never>(() => {});
      },
    }));
    await assert.rejects(sent);
    assert.equal(evidence.snapshot().unassignedTransactions[0].txHash, "known-hash");
    assert.equal(evidence.snapshot().summary.unconfirmedTransactions, 1);
  });
  it("redacts prefixed, raw, uppercase key variants and RPC secrets", () => {
    const raw = "ab".repeat(32),
      redact = redactor([`0x${raw}`, "RPC_SECRET_SENTINEL"]);
    for (const value of [raw, `0x${raw}`, raw.toUpperCase(), `0X${raw.toUpperCase()}`, "RPC_SECRET_SENTINEL"]) {
      assert.equal(redact(value), "[REDACTED]");
    }
  });
  it("defaults to five games, two concurrent, twenty minutes and rejects invalid limits", () => {
    assert.deepEqual(selfPlayConfig({}), { games: 5, parallelGames: 2, gameTimeoutMs: 1_200_000 });
    for (const env of [
      { GAMES: "0" },
      { GAMES: "1.5" },
      { PARALLEL_GAMES: "4" },
      { PARALLEL_GAMES: "0" },
      { GAME_TIMEOUT_MIN: "0" },
      { GAME_TIMEOUT_MIN: "Infinity" },
    ])
      assert.throws(() => selfPlayConfig(env));
    assert.throws(() => new SelfPlayEvidence({ games: 1, parallelGames: 4, gameTimeoutMs: 1000 }));
  });
});
