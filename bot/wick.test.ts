import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { DEFAULT_RULES, newGame, publicState, type Hint, type Slot, type Rules } from "../engine/game";
import { Wick, type Chain, type Snapshot, type GameView } from "./wick";
import { healthServer } from "./health";
import { retryAcl, type RetryClock } from "./retry";
import { Interface } from "ethers";
import { ABI } from "./abi";
import { EthersChain, readContractRules } from "./chain";
import { visibleCards } from "./roles";

const WICK = "wick-test-address",
  CREATOR = "creator-test-address";
type Call = { type: string; id?: bigint; slot?: Slot; action?: number; hint?: Hint; card?: number; proof?: string };
class FakeChain implements Chain {
  readonly address = WICK;
  ruleReads = 0;
  constructor(readonly rules: Rules = DEFAULT_RULES) {}
  async readRules(): Promise<Rules> {
    this.ruleReads++;
    return this.rules;
  }
  time = 100;
  games = new Map<bigint, Snapshot>();
  calls: Call[] = [];
  cardReads: string[] = [];
  hintReads: string[] = [];
  cards = new Map<string, number>([
    ["partner-0", 0],
    ["partner-1", 2],
  ]);
  matches = new Map<string, boolean>();
  failDecrypt?: Error;
  beforeAccept?: () => Promise<void>;
  add(id: bigint, status: GameView["status"] = "WaitAccept", overrides: Partial<GameView> = {}): Snapshot {
    const snapshot: Snapshot = {
      game: {
        ...publicState(newGame(1, this.rules)),
        creator: CREATOR,
        partner: WICK,
        deadline: 1000,
        status,
        ...overrides,
      },
      history: [],
      partnerHandles: ["partner-0", "partner-1"],
    };
    if (status === "Pending")
      snapshot.pending = { owner: CREATOR, slot: 0, action: 0, handle: "public-handle", slotVersion: 1 };
    this.games.set(id, snapshot);
    return snapshot;
  }
  async now() {
    return this.time;
  }
  async nextGameId() {
    return BigInt(this.games.size + 1);
  }
  async read(id: bigint) {
    return structuredClone(this.games.get(id)!);
  }
  async decryptCard(handle: string) {
    this.cardReads.push(handle);
    if (this.failDecrypt) throw this.failDecrypt;
    assert.ok(this.cards.has(handle), "attempted to decrypt an invisible card");
    return this.cards.get(handle)!;
  }
  async decryptHint(handle: string) {
    this.hintReads.push(handle);
    assert.ok(this.matches.has(handle));
    return this.matches.get(handle)!;
  }
  async decryptPublic() {
    this.calls.push({ type: "public-decrypt" });
    if (this.failDecrypt) throw this.failDecrypt;
    return { card: 2, proof: "test-proof" };
  }
  async accept(id: bigint) {
    await this.beforeAccept?.();
    this.calls.push({ type: "accept", id });
    this.games.get(id)!.game.status = "Active";
  }
  async hint(id: bigint, hint: Hint) {
    this.calls.push({ type: "hint", id, hint });
    this.games.get(id)!.game.turn++;
  }
  async declare(id: bigint, slot: Slot, action: 0 | 1) {
    this.calls.push({ type: "declare", id, slot, action });
    const s = this.games.get(id)!;
    s.game.status = "Pending";
    s.pending = { owner: WICK, slot, action, handle: "public-handle", slotVersion: 0 };
  }
  async resolve(id: bigint, card: number, proof: string) {
    this.calls.push({ type: "resolve", id, card, proof });
    const s = this.games.get(id)!;
    s.game.status = s.game.turn === this.rules.turns - 1 ? "Ended" : "Active";
    s.game.turn++;
    delete s.pending;
  }
  async claimTimeout(id: bigint) {
    this.calls.push({ type: "timeout", id });
    this.games.get(id)!.game.status = "Aborted";
    delete this.games.get(id)!.pending;
  }
}

describe("Wick I/O with an in-memory chain", () => {
  it("plays the creator's even turn and decrypts only visible partner handles", async () => {
    const chain = new FakeChain();
    const s = chain.add(1n, "Active", { creator: WICK, partner: CREATOR, turn: 0 });
    s.partnerHandles = ["visible-partner-0", "visible-partner-1"];
    chain.cards.set("visible-partner-0", 0);
    chain.cards.set("visible-partner-1", 2);
    const bot = new Wick(chain);
    await bot.tick();
    assert.deepEqual(chain.cardReads, ["visible-partner-0", "visible-partner-1"]);
    assert.equal(chain.calls[0].type, "hint");
    assert.equal(bot.health().activeGames, 1);
    await bot.tick();
    assert.equal(chain.calls.length, 1);
  });
  it("accumulates creator hints after restart, including nonmatches", async () => {
    const chain = new FakeChain();
    const s = chain.add(1n, "Active", { creator: WICK, partner: CREATOR, turn: 4, fireworks: [0, 1, 0, 0] });
    s.history = [
      { type: "Hint", receiver: WICK, byColor: false, value: 1, handles: ["r0", "r1"] },
      { type: "Hint", receiver: WICK, byColor: true, value: 0, handles: ["c0", "c1"] },
    ];
    chain.matches = new Map([
      ["r0", true],
      ["r1", false],
      ["c0", true],
      ["c1", false],
    ]);
    await new Wick(chain).tick();
    assert.deepEqual(chain.hintReads, ["r0", "r1", "c0", "c1"]);
    assert.deepEqual(chain.calls, [{ type: "declare", id: 1n, slot: 0, action: 0 }]);
  });
  it("counts creator games and pending invitations against the three-game limit", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active", { creator: WICK, partner: CREATOR, turn: 1 });
    chain.add(2n, "Active");
    chain.add(3n, "WaitAccept", { creator: WICK, partner: CREATOR });
    chain.add(4n);
    const bot = new Wick(chain);
    await bot.tick();
    assert.deepEqual(chain.calls, []);
    assert.equal(bot.health().activeGames, 2);
  });
  it("scopes selfplay ticks to specified games without accepting unrelated invitations", async () => {
    const chain = new FakeChain();
    chain.add(1n);
    chain.add(2n);
    await new Wick(chain).tick({ gameIds: [2n] });
    assert.deepEqual(chain.calls, [{ type: "accept", id: 2n }]);
  });
  it("cannot send a late action after cancellation during decryption", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active", { creator: WICK, partner: CREATOR });
    const controller = new AbortController();
    chain.decryptCard = async () => {
      controller.abort();
      return 0;
    };
    await new Wick(chain).tick({ signal: controller.signal });
    assert.deepEqual(chain.calls, []);
  });
  it("reads different chain rules once, passes them to policy and reloads only after restart", async () => {
    const rules: Rules = { turns: 18, winScore: 4, maxTokens: 5, lives: 3 };
    const chain = new FakeChain(rules);
    chain.add(1n, "Active", { turn: 15, tokens: 5, score: 4 });
    const bot = new Wick(chain);
    await bot.tick();
    await bot.tick();
    assert.equal(chain.ruleReads, 1);
    assert.equal(bot.health().online, true);
    assert.deepEqual(chain.calls, [{ type: "hint", id: 1n, hint: { type: "Hint", byColor: false, value: 1 } }]);
    await new Wick(chain).tick();
    assert.equal(chain.ruleReads, 2);
  });
  it("uses a smaller on-chain token cap instead of accepting the engine default", async () => {
    const chain = new FakeChain({ turns: 12, winScore: 2, maxTokens: 3, lives: 3 });
    chain.add(1n, "Active", { turn: 1, tokens: 4 });
    const bot = new Wick(chain);
    await bot.tick();
    assert.deepEqual(chain.calls, []);
    assert.equal(bot.health().online, false);
  });
  it("does not accept or act if rule initialization fails", async () => {
    const chain = new FakeChain();
    chain.add(1n);
    chain.readRules = async () => {
      throw new Error("Getter unavailable PRIVATE_KEY_SENTINEL");
    };
    const logs: string[] = [];
    const bot = new Wick(chain, 3, (code) => logs.push(code));
    await bot.tick();
    assert.deepEqual(chain.calls, []);
    assert.equal(bot.health().online, false);
    assert.deepEqual(logs, ["wick_scan_failed"]);
  });
  it("automatically accepts invitations only for Wick", async () => {
    const chain = new FakeChain();
    chain.add(1n);
    chain.add(2n, "WaitAccept", { partner: "someone-else" });
    const bot = new Wick(chain);
    await bot.tick();
    assert.deepEqual(chain.calls, [{ type: "accept", id: 1n }]);
    assert.deepEqual(bot.health(), { online: true, activeGames: 1, address: WICK });
  });
  it("accepts at most three concurrently active/pending games", async () => {
    const chain = new FakeChain();
    for (let id = 1n; id <= 5n; id++) chain.add(id);
    await new Wick(chain).tick();
    assert.equal(chain.calls.filter((c) => c.type === "accept").length, 3);
    assert.equal(chain.games.get(4n)!.game.status, "WaitAccept");
  });
  it("counts recovered Active and Pending games towards the cap", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active");
    chain.add(2n, "Pending");
    chain.add(3n);
    chain.add(4n);
    await new Wick(chain).tick();
    assert.deepEqual(
      chain.calls.filter((c) => c.type === "accept"),
      [{ type: "accept", id: 3n }],
    );
  });
  it("recovers invitations after restart without a local checkpoint or repeated accept", async () => {
    const chain = new FakeChain();
    chain.add(1n);
    await new Wick(chain).tick();
    chain.add(2n);
    const restarted = new Wick(chain);
    await restarted.tick();
    assert.deepEqual(
      chain.calls.filter((c) => c.type === "accept").map((c) => c.id),
      [1n, 2n],
    );
    assert.equal(restarted.health().activeGames, 2);
  });
  it("restores cumulative hint knowledge after restart and uses the shared policy", async () => {
    const chain = new FakeChain();
    const s = chain.add(1n, "Active", { turn: 5, fireworks: [0, 1, 0, 0] });
    s.history = [
      { type: "Hint", receiver: WICK, byColor: false, value: 1, handles: ["r0", "r1"] },
      { type: "Hint", receiver: WICK, byColor: true, value: 0, handles: ["c0", "c1"] },
    ];
    chain.matches = new Map([
      ["r0", true],
      ["r1", false],
      ["c0", true],
      ["c1", false],
    ]);
    await new Wick(chain).tick();
    assert.deepEqual(chain.calls, [{ type: "declare", id: 1n, slot: 0, action: 0 }]);
    assert.deepEqual(chain.cardReads, ["partner-0", "partner-1"]);
    assert.deepEqual(chain.hintReads, ["r0", "r1", "c0", "c1"]);
  });
  it("does not decrypt hints for an already replaced own slot", async () => {
    const chain = new FakeChain();
    const s = chain.add(1n, "Active", { turn: 3, tokens: 0 });
    s.history = [
      { type: "Hint", receiver: WICK, byColor: false, value: 1, handles: ["stale", "valid"] },
      { type: "Replace", owner: WICK, slot: 0 },
    ];
    chain.matches.set("valid", false);
    await new Wick(chain).tick();
    assert.deepEqual(chain.hintReads, ["valid"]);
    assert.deepEqual(chain.calls, [{ type: "declare", id: 1n, slot: 1, action: 1 }]);
  });
  it("ignores unrecoverable same-block hints conservatively", async () => {
    const chain = new FakeChain();
    const s = chain.add(1n, "Active", { turn: 3, tokens: 0 });
    s.history = [{ type: "Hint", receiver: WICK, byColor: false, value: 1 }];
    await new Wick(chain).tick();
    assert.deepEqual(chain.calls, [{ type: "declare", id: 1n, slot: 0, action: 1 }]);
  });
  for (const status of ["WaitAccept", "Active", "Pending"] as const)
    it(`claims expired ${status} timeouts`, async () => {
      const chain = new FakeChain();
      chain.add(1n, status, { deadline: 99 });
      await new Wick(chain).tick();
      assert.deepEqual(chain.calls, [{ type: "timeout", id: 1n }]);
      assert.equal(chain.games.get(1n)!.game.status, "Aborted");
      assert.equal(chain.games.get(1n)!.pending, undefined);
    });
  it("accepts exactly at the deadline instead of claiming timeout", async () => {
    const chain = new FakeChain();
    chain.add(1n, "WaitAccept", { deadline: 100 });
    await new Wick(chain).tick();
    assert.equal(chain.calls[0].type, "accept");
  });
  it("resolves a stuck pending, including games unrelated to Wick", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Pending", { partner: "someone-else" });
    await new Wick(chain).tick();
    assert.deepEqual(chain.calls, [
      { type: "public-decrypt" },
      { type: "resolve", id: 1n, card: 2, proof: "test-proof" },
    ]);
    assert.deepEqual(chain.cardReads, []);
  });
  it("rechecks deadline after public decryption", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Pending");
    const decrypt = chain.decryptPublic.bind(chain);
    chain.decryptPublic = async () => {
      const result = await decrypt();
      chain.time = 1001;
      return result;
    };
    await new Wick(chain).tick();
    assert.deepEqual(chain.calls, [{ type: "public-decrypt" }, { type: "timeout", id: 1n }]);
  });
  it("rechecks deadline after user decryption", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active", { turn: 1 });
    const decrypt = chain.decryptCard.bind(chain);
    chain.decryptCard = async (h) => {
      const result = await decrypt(h);
      chain.time = 1001;
      return result;
    };
    await new Wick(chain).tick();
    assert.deepEqual(chain.calls, [{ type: "timeout", id: 1n }]);
  });
  it("does nothing on creator's turn or on immutable terminal games", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active");
    chain.add(2n, "Ended", { deadline: 1 });
    chain.add(3n, "Aborted");
    await new Wick(chain).tick();
    assert.deepEqual(chain.calls, []);
    assert.deepEqual(chain.cardReads, []);
  });
  it("never logs errors containing key/RPC/plaintext data, and keeps other games progressing", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active", { turn: 1 });
    chain.add(2n);
    chain.failDecrypt = new Error("PRIVATE_KEY_SENTINEL RPC_SECRET_SENTINEL plaintext=7");
    const logs: string[] = [];
    const bot = new Wick(chain, 3, (code) => logs.push(code));
    await bot.tick();
    assert.deepEqual(logs, ["wick_game_operation_failed"]);
    assert.equal(bot.health().online, false);
    assert.ok(chain.calls.some((c) => c.type === "accept" && c.id === 2n));
    assert.equal(JSON.stringify(bot.health()).includes("SENTINEL"), false);
  });
  it("serializes overlapping event/poll sweeps so accept is never duplicated", async () => {
    const chain = new FakeChain();
    chain.add(1n);
    let release!: () => void, arrived!: () => void;
    const started = new Promise<void>((r) => {
      arrived = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    chain.beforeAccept = async () => {
      arrived();
      await gate;
    };
    const bot = new Wick(chain),
      first = bot.tick();
    await started;
    await bot.tick();
    release();
    await first;
    assert.equal(chain.calls.filter((c) => c.type === "accept").length, 1);
  });
  it("reports scan failure without logging raw errors", async () => {
    const chain = new FakeChain();
    chain.nextGameId = async () => {
      throw new Error("PRIVATE_KEY_SENTINEL");
    };
    const logs: string[] = [];
    const bot = new Wick(chain, 3, (code) => logs.push(code));
    await bot.tick();
    assert.equal(bot.health().online, false);
    assert.deepEqual(logs, ["wick_scan_failed"]);
  });
  it("keeps accepting other games when historical reads fail for one game", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active", { turn: 1 });
    chain.add(2n);
    const read = chain.read.bind(chain);
    const io: Chain = Object.assign(chain, {
      async read(id: bigint, forDecision?: boolean) {
        if (forDecision) throw new Error("Historical state unavailable");
        return read(id);
      },
    });
    await new Wick(io).tick();
    assert.ok(chain.calls.some((c) => c.type === "accept" && c.id === 2n));
    assert.equal(
      chain.calls.some((c) => c.type === "declare" || c.type === "hint"),
      false,
    );
  });
  it("skips a stale turn if the chain changes while loading its decision snapshot", async () => {
    const chain = new FakeChain();
    chain.add(1n, "Active", { turn: 1 });
    const read = chain.read.bind(chain);
    const io: Chain = Object.assign(chain, {
      async read(id: bigint, forDecision?: boolean) {
        const s = await read(id);
        if (forDecision) s.game.turn = 2;
        return s;
      },
    });
    await new Wick(io).tick();
    assert.deepEqual(chain.calls, []);
  });
  it("rejects a concurrency limit above three", () => {
    assert.throws(() => new Wick(new FakeChain(), 4));
  });
});

describe("bounded ACL retries", () => {
  const fakeClock = () => {
    let now = 0;
    const sleeps: number[] = [];
    const clock: RetryClock = {
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    };
    return { clock, sleeps, elapsed: () => now };
  };
  for (const name of ["AclUserDecryptionError", "AclPublicDecryptionError"])
    it(`retries ${name} and returns success`, async () => {
      const { clock, sleeps } = fakeClock();
      let attempts = 0;
      const result = await retryAcl(async () => {
        if (++attempts < 3) throw { cause: { name } };
        return 42;
      }, clock);
      assert.equal(result, 42);
      assert.equal(attempts, 3);
      assert.deepEqual(sleeps, [3000, 3000]);
    });
  it("stops at 90 seconds / 30 attempts for persistent ACL errors", async () => {
    const timer = fakeClock();
    let attempts = 0;
    await assert.rejects(
      retryAcl(async () => {
        attempts++;
        throw { name: "AclUserDecryptionError" };
      }, timer.clock),
    );
    assert.equal(attempts, 30);
    assert.equal(timer.elapsed(), 90_000);
    assert.ok(timer.sleeps.every((ms) => ms === 3000));
  });
  it("never retries unrelated errors", async () => {
    const timer = fakeClock();
    let attempts = 0;
    await assert.rejects(
      retryAcl(async () => {
        attempts++;
        throw new Error("RPC error");
      }, timer.clock),
    );
    assert.equal(attempts, 1);
    assert.deepEqual(timer.sleeps, []);
  });
  it("passes each SDK request its remaining time budget", async () => {
    const timer = fakeClock();
    const budgets: number[] = [];
    await retryAcl(async (budget) => {
      budgets.push(budget);
      if (budgets.length < 2) throw { name: "AclPublicDecryptionError" };
      return true;
    }, timer.clock);
    assert.deepEqual(budgets, [90_000, 87_000]);
  });
  it("rounds fractional clock readings to integer SDK/AbortSignal timeouts", async () => {
    let calls = 0;
    await retryAcl(
      async (budget) => {
        assert.equal(Number.isInteger(budget), true);
        assert.ok(budget > 0 && budget <= 90_000);
        AbortSignal.timeout(budget);
        return true;
      },
      { now: () => ++calls * 0.125, sleep: async () => {} },
    );
  });
});

describe("health and ABI", () => {
  it("the real adapter selects the other owner's handles for either role and rejects outsiders", async () => {
    const game = new FakeChain().add(1n).game;
    for (const [address, expected] of [
      [WICK, CREATOR],
      [CREATOR, WICK],
    ]) {
      const owners: string[] = [];
      const handles = await visibleCards(game, address, async (owner, slot) => {
        owners.push(owner);
        return `${owner}/${slot}`;
      });
      assert.deepEqual(owners, [expected, expected]);
      assert.deepEqual(handles, [`${expected}/0`, `${expected}/1`]);
    }
    await assert.rejects(
      visibleCards(game, "outsider", async () => {
        throw new Error("Should not read");
      }),
    );
  });
  it("reads each rule getter exactly once and validates uint8/domain limits", async () => {
    const calls = { turns: 0, winScore: 0, maxTokens: 0 };
    const rules = await readContractRules({
      turns: async () => {
        calls.turns++;
        return 18n;
      },
      winScore: async () => {
        calls.winScore++;
        return 4n;
      },
      maxTokens: async () => {
        calls.maxTokens++;
        return 5n;
      },
    });
    assert.deepEqual(calls, { turns: 1, winScore: 1, maxTokens: 1 });
    assert.deepEqual(rules, { turns: 18, winScore: 4, maxTokens: 5, lives: 3 });
    assert.ok(Object.isFrozen(rules));
    for (const [turns, winScore, maxTokens] of [
      [0n, 3n, 4n],
      [14n, 9n, 4n],
      [256n, 3n, 4n],
      [14n, 3n, -1n],
    ]) {
      await assert.rejects(
        readContractRules({
          turns: async () => turns,
          winScore: async () => winScore,
          maxTokens: async () => maxTokens,
        }),
      );
    }
  });
  it("loads the real SDK adapter and rejects missing configuration without network activity", async () => {
    await assert.rejects(EthersChain.connect({}), /Missing Wick configuration/);
  });
  it("exposes exactly health metadata and no other HTTP endpoint", async () => {
    let online = true;
    const server = healthServer(() => ({ online, activeGames: 2, address: WICK }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const response = await fetch(`${url}/health`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { online: true, activeGames: 2, address: WICK });
      for (const path of ["/", "/cards", "/health?cards=1"]) assert.equal((await fetch(url + path)).status, 404);
      assert.equal((await fetch(`${url}/health`, { method: "POST" })).status, 404);
      online = false;
      assert.equal((await fetch(`${url}/health`)).status, 503);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
  it("parses SPEC tuples, all functions, and enum/event types without artifacts", () => {
    const abi = new Interface(ABI);
    for (const name of [
      "createGame",
      "acceptGame",
      "hint",
      "declare",
      "resolve",
      "claimTimeout",
      "game",
      "pending",
      "cardOf",
      "hintOf",
      "nextGameId",
      "turns",
      "winScore",
      "maxTokens",
    ])
      assert.ok(abi.getFunction(name));
    const encoded = abi.encodeFunctionResult("game", [
      ["0x" + "11".repeat(20), "0x" + "22".repeat(20), 2, 0, 1, 3, 2, 1, [1, 0, 0, 0], 1234],
    ]);
    const [game] = abi.decodeFunctionResult("game", encoded);
    assert.equal(game.turn, 1n);
    assert.equal(game.status, 2n);
    assert.equal(game.fireworks[0], 1n);
    assert.equal(abi.getEvent("Hinted")!.inputs.filter((i) => i.indexed).length, 3);
    assert.equal(abi.getFunction("cardOf")!.outputs[0].type, "bytes32");
    assert.deepEqual(
      abi.deploy.inputs.map((i) => i.type),
      ["uint64", "uint64", "uint64", "uint8", "uint8", "uint8"],
    );
    for (const name of ["turns", "winScore", "maxTokens"])
      assert.equal(abi.getFunction(name)!.outputs[0].type, "uint8");
  });
});
