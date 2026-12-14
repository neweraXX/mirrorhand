import { expect } from "chai";
import hre, { ethers, fhevm, deployments } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { dirname, join } from "node:path";
import type { ContractTransactionResponse } from "ethers";
import type { Mirrorhand } from "../types";
import deployMirrorhand from "../deploy/Mirrorhand";

const Status = { None: 0, WaitAccept: 1, Active: 2, Pending: 3, Ended: 4, Aborted: 5 };
const Action = { Play: 0, Discard: 1 };
const Outcome = { None: 0, Win: 1, Lose: 2 };
const ACCEPT = 90;
const TURN = 60;
const PENDING = 30;
const hcu: Record<string, { globalHCU: number; maxHCUDepth: number }> = {};

// Control only the mock coprocessor's random plaintexts for deterministic branch
// coverage. No contract storage/code, handles, ACLs, signatures or files are mocked.
// This internal hook is specific to @fhevm/mock-utils 0.4.2; restored after each test.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockMath = require(join(dirname(require.resolve("@fhevm/mock-utils")), "utils/math.js")) as {
  getRandomBigInt(bits: number): bigint;
};
const originalRandom = mockMath.getRandomBigInt;
let draws: number[] = [];

async function denied(operation: Promise<unknown>) {
  try {
    await operation;
  } catch (error) {
    expect((error as Error).message).match(/not.*allow|permission|authorized|public.*decrypt/i);
    return;
  }
  expect.fail("Decryption unexpectedly permitted");
}

async function measured(name: string, transaction: Promise<ContractTransactionResponse>) {
  const receipt = await (await transaction).wait();
  if (!receipt) throw new Error("Missing receipt");
  const info = fhevm.computeTransactionHCU(receipt);
  hcu[name] = { globalHCU: info.globalHCU, maxHCUDepth: info.maxHCUDepth };
  expect(info.globalHCU).lessThan(20_000_000);
  expect(info.maxHCUDepth).lessThan(5_000_000);
  return receipt;
}

async function fixture(accept = true, cards?: number[], rules: readonly [number, number, number] = [12, 3, 3]) {
  const [a, b, stranger, fourth] = await ethers.getSigners();
  const c = (await (
    await ethers.getContractFactory("Mirrorhand")
  ).deploy(ACCEPT, TURN, PENDING, ...rules)) as Mirrorhand;
  await c.waitForDeployment();
  const address = await c.getAddress();
  await measured("createGame", c.connect(a).createGame(b.address));
  const f = { c, address, a, b, stranger, fourth, id: 1n };
  if (accept) await acceptDeal(f, cards);
  return f;
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function acceptDeal(f: Fixture, cards?: number[]) {
  if (cards) draws = [...cards]; // order: creator[0], partner[0], creator[1], partner[1]
  const receipt = await measured("acceptGame", f.c.connect(f.b).acceptGame(f.id));
  // Flush the mock's shared, lazy event cursor before changing the random source.
  for (const [owner, viewer] of [
    [f.a, f.b],
    [f.b, f.a],
  ]) {
    for (let slot = 0; slot < 2; slot++) {
      const card = await fhevm.userDecryptEuint(
        FhevmType.euint8,
        await f.c.cardOf(f.id, owner.address, slot),
        f.address,
        viewer,
      );
      expect(card).gte(0n).and.lt(8n);
      if (cards) expect(card).eq(cards[slot * 2 + (owner === f.a ? 0 : 1)]);
    }
  }
  expect(draws).deep.eq([]);
  return receipt;
}

async function reveal(f: Fixture, slot = 0, action = Action.Discard) {
  const g = await f.c.game(f.id);
  const owner = g.turn % 2n === 0n ? f.a : f.b;
  await measured("declare", f.c.connect(owner).declare(f.id, slot, action));
  const p = await f.c.pending(f.id);
  const handle = p.handle as `0x${string}`;
  const result = await fhevm.publicDecrypt([handle]);
  return { p, card: Number(result.clearValues[handle]), proof: result.decryptionProof, owner };
}

async function settle(f: Fixture, slot = 0, action = Action.Discard, replacement?: number) {
  const r = await reveal(f, slot, action);
  if (replacement !== undefined) draws = [replacement];
  const receipt = await measured(
    action === Action.Play ? "resolve.play" : "resolve.discard",
    f.c.connect(f.stranger).resolve(f.id, r.card, r.proof),
  );
  const handle = await f.c.cardOf(f.id, r.owner.address, slot);
  const viewer = r.owner.address === f.a.address ? f.b : f.a;
  const fresh = await fhevm.userDecryptEuint(FhevmType.euint8, handle, f.address, viewer);
  if (replacement !== undefined) expect(fresh).eq(replacement);
  expect(draws).deep.eq([]);
  return { ...r, handle, receipt };
}

async function assertFrozen(f: Fixture) {
  const before = await f.c.game(f.id);
  await expect(f.c.connect(f.b).acceptGame(f.id)).revertedWith("not waiting");
  await expect(f.c.connect(f.a).hint(f.id, true, 0)).revertedWith("not active");
  await expect(f.c.connect(f.a).declare(f.id, 0, Action.Play)).revertedWith("not active");
  await expect(f.c.connect(f.stranger).resolve(f.id, 0, "0x")).revertedWith("not pending");
  await expect(f.c.connect(f.stranger).claimTimeout(f.id)).revertedWith("not expirable");
  expect(await f.c.game(f.id)).deep.eq(before);
}

describe("Mirrorhand (mock)", function () {
  this.timeout(120_000);

  before(function () {
    if (!fhevm.isMock) throw new Error("Mirrorhand tests require the local mock");
  });
  beforeEach(function () {
    draws = [];
    mockMath.getRandomBigInt = (bits: number) => {
      if (bits === 3 && draws.length > 0) return BigInt(draws.shift()!);
      return originalRandom(bits);
    };
  });
  afterEach(function () {
    mockMath.getRandomBigInt = originalRandom;
    draws = [];
  });
  after(function () {
    console.log(`MIRRORHAND_HCU ${JSON.stringify(hcu)}`);
  });

  it("deploy script uses constructor defaults on hardhat", async function () {
    await deployments.fixture(["Mirrorhand"]);
    const deployed = await deployments.get("Mirrorhand");
    const c = await ethers.getContractAt("Mirrorhand", deployed.address);
    expect(await c.acceptWindow()).eq(900);
    expect(await c.turnWindow()).eq(600);
    expect(await c.pendingWindow()).eq(300);
    expect(await c.turns()).eq(14);
    expect(await c.winScore()).eq(3);
    expect(await c.maxTokens()).eq(4);
    expect(await c.nextGameId()).eq(1);
  });

  it("deploy script accepts environment overrides for all six constructor parameters", async function () {
    const overrides = {
      MIRRORHAND_ACCEPT_WINDOW: "45",
      MIRRORHAND_TURN_WINDOW: "40",
      MIRRORHAND_PENDING_WINDOW: "20",
      MIRRORHAND_TURNS: "10",
      MIRRORHAND_WIN_SCORE: "2",
      MIRRORHAND_MAX_TOKENS: "5",
    };
    const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
    try {
      Object.assign(process.env, overrides);
      await deployMirrorhand(hre);
      const deployed = await deployments.get("Mirrorhand");
      const c = await ethers.getContractAt("Mirrorhand", deployed.address);
      expect(await c.acceptWindow()).eq(45);
      expect(await c.turnWindow()).eq(40);
      expect(await c.pendingWindow()).eq(20);
      expect(await c.turns()).eq(10);
      expect(await c.winScore()).eq(2);
      expect(await c.maxTokens()).eq(5);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  for (const [turns, winScore, maxTokens, reason] of [
    [0, 3, 4, "bad turns"],
    [1, 3, 4, "bad turns"],
    [3, 3, 4, "bad turns"],
    [255, 3, 4, "bad turns"],
    [14, 0, 4, "bad win score"],
    [14, 9, 4, "bad win score"],
    [14, 255, 4, "bad win score"],
    [14, 3, 0, "bad max tokens"],
    [14, 3, 9, "bad max tokens"],
    [14, 3, 255, "bad max tokens"],
  ] as const) {
    it(`constructor rejects invalid rules ${turns}/${winScore}/${maxTokens}`, async function () {
      const factory = await ethers.getContractFactory("Mirrorhand");
      await expect(factory.deploy(ACCEPT, TURN, PENDING, turns, winScore, maxTokens)).revertedWith(reason);
    });
  }

  for (const [turns, winScore, maxTokens] of [
    [2, 1, 1],
    [254, 8, 8],
  ] as const) {
    it(`constructor accepts boundary rules ${turns}/${winScore}/${maxTokens}; getters and initial tokens agree`, async function () {
      const f = await fixture(false, undefined, [turns, winScore, maxTokens]);
      expect(await f.c.turns()).eq(turns);
      expect(await f.c.winScore()).eq(winScore);
      expect(await f.c.maxTokens()).eq(maxTokens);
      expect((await f.c.game(1)).tokens).eq(maxTokens);
      expect((await f.c.game(1)).lives).eq(3);
    });
  }

  it("14/3/4: starts with four tokens, spends all four, restores and caps Discard at four", async function () {
    const f = await fixture(false, undefined, [14, 3, 4]);
    expect((await f.c.game(1)).tokens).eq(4);
    await acceptDeal(f);
    expect((await f.c.game(1)).tokens).eq(4);
    await settle(f);
    expect((await f.c.game(1)).tokens).eq(4);
    for (let spent = 1; spent <= 4; spent++) {
      const owner = (await f.c.game(1)).turn % 2n === 0n ? f.a : f.b;
      await measured("hint.color", f.c.connect(owner).hint(1, true, 0));
      expect((await f.c.game(1)).tokens).eq(4 - spent);
    }
    const before = await f.c.game(1);
    await expect(f.c.connect(f.b).hint(1, true, 0)).revertedWith("no tokens");
    expect(await f.c.game(1)).deep.eq(before);
    for (let tokens = 1; tokens <= 5; tokens++) {
      await settle(f);
      expect((await f.c.game(1)).tokens).eq(Math.min(tokens, 4));
    }
  });

  for (const [winScore, score] of [
    [2, 1],
    [2, 2],
    [3, 2],
    [3, 3],
  ] as const) {
    it(`14/${winScore}/4: completes fourteen turns with score ${score}, ${score >= winScore ? "Win" : "Lose"}`, async function () {
      const f = await fixture(true, [0, 2, 4, 6], [14, winScore, 4]);
      expect(await f.c.turns()).eq(14);
      expect(await f.c.winScore()).eq(winScore);
      expect(await f.c.maxTokens()).eq(4);
      const outcome = score >= winScore ? Outcome.Win : Outcome.Lose;
      for (let turn = 0; turn < 14; turn++) {
        const last = await settle(f, turn === 2 ? 1 : 0, turn < score ? Action.Play : Action.Discard, 0);
        const g = await f.c.game(1);
        expect(g.turn).eq(turn + 1);
        expect(g.score).eq(Math.min(turn + 1, score));
        expect(g.tokens).eq(4);
        expect(g.lives).eq(3);
        expect(g.status).eq(turn === 13 ? Status.Ended : Status.Active);
        expect(g.outcome).eq(turn === 13 ? outcome : Outcome.None);
        if (turn === 13) {
          await expect(Promise.resolve(last.receipt)).emit(f.c, "GameEnded").withArgs(1, outcome, score, 3);
        }
      }
      await assertFrozen(f);
    });
  }

  it("ABI: view tuple order/types and event indexing match SPEC for engine/web consumers", async function () {
    const { interface: abi } = await ethers.getContractFactory("Mirrorhand");
    expect(abi.deploy.inputs.map((input) => input.type)).deep.eq([
      "uint64",
      "uint64",
      "uint64",
      "uint8",
      "uint8",
      "uint8",
    ]);
    for (const getter of ["turns", "winScore", "maxTokens"]) {
      expect(abi.getFunction(getter)!.inputs).length(0);
      expect(abi.getFunction(getter)!.outputs[0].type).eq("uint8");
      expect(abi.getFunction(getter)!.stateMutability).eq("view");
    }
    expect(abi.getFunction("game")!.outputs[0].components!.map((field) => `${field.type} ${field.name}`)).deep.eq([
      "address creator",
      "address partner",
      "uint8 status",
      "uint8 outcome",
      "uint8 turn",
      "uint8 lives",
      "uint8 tokens",
      "uint8 score",
      "uint8[4] fireworks",
      "uint64 deadline",
    ]);
    expect(abi.getFunction("pending")!.outputs[0].components!.map((field) => `${field.type} ${field.name}`)).deep.eq([
      "address owner",
      "uint8 slot",
      "uint8 action",
      "bytes32 handle",
      "uint32 slotVersion",
    ]);
    expect(abi.getFunction("cardOf")!.outputs[0].type).eq("bytes32");
    expect(abi.getFunction("hintOf")!.outputs[0].type).eq("bytes32");
    const events = [
      ["GameCreated(uint256,address,address,uint64)", [true, true, true, false]],
      ["GameAccepted(uint256,uint64)", [true, false]],
      ["Hinted(uint256,address,address,bool,uint8,uint8,uint8)", [true, true, true, false, false, false, false]],
      ["Declared(uint256,address,uint8,uint8,bytes32,uint64)", [true, true, false, false, false, false]],
      [
        "Resolved(uint256,address,uint8,uint8,uint8,bool,uint8,uint8,uint8,uint8)",
        [true, true, false, false, false, false, false, false, false, false],
      ],
      ["GameEnded(uint256,uint8,uint8,uint8)", [true, false, false, false]],
      ["Aborted(uint256,address,uint8)", [true, true, false]],
    ] as const;
    for (const [signature, indexed] of events) {
      expect(abi.getEvent(signature)!.inputs.map((field) => field.indexed)).deep.eq(indexed);
    }
  });

  it("createGame: anybody creates sequential ids; rejects zero/self without consuming ids", async function () {
    const f = await fixture(false);
    const { c, a, b, stranger } = f;
    expect(await c.acceptWindow()).eq(ACCEPT);
    expect(await c.turnWindow()).eq(TURN);
    expect(await c.pendingWindow()).eq(PENDING);
    expect(await c.turns()).eq(12);
    expect(await c.winScore()).eq(3);
    expect(await c.maxTokens()).eq(3);
    const g = await c.game(1);
    expect(g.creator).eq(a.address);
    expect(g.partner).eq(b.address);
    expect(g.status).eq(Status.WaitAccept);
    expect(g.outcome).eq(Outcome.None);
    expect(g.turn).eq(0);
    expect(g.lives).eq(3);
    expect(g.tokens).eq(3);
    expect(g.score).eq(0);
    expect(g.fireworks).deep.eq([0n, 0n, 0n, 0n]);
    expect(g.deadline).eq((await time.latest()) + ACCEPT);
    expect(await c.cardOf(1, a.address, 0)).eq(ethers.ZeroHash);
    await expect(c.createGame(ethers.ZeroAddress)).revertedWith("bad partner");
    await expect(c.createGame(a.address)).revertedWith("bad partner");
    expect(await c.nextGameId()).eq(2);
    expect(await c.connect(stranger).createGame.staticCall(a.address)).eq(2);
    const deadline = (await time.latest()) + 1 + ACCEPT;
    await expect(c.connect(stranger).createGame(a.address))
      .emit(c, "GameCreated")
      .withArgs(2, stranger.address, a.address, deadline);
    expect(await c.nextGameId()).eq(3);
  });

  it("acceptGame: only partner, once, initializes Active and four fresh bounded random cards", async function () {
    const f = await fixture(false);
    const { c, a, stranger } = f;
    const before = await c.game(1);
    await expect(c.connect(a).acceptGame(1)).revertedWith("not partner");
    await expect(c.connect(stranger).acceptGame(1)).revertedWith("not partner");
    expect(await c.game(1)).deep.eq(before);
    const receipt = await acceptDeal(f);
    const g = await c.game(1);
    const block = await ethers.provider.getBlock(receipt.blockNumber);
    expect(g.status).eq(Status.Active);
    expect(g.deadline).eq(block!.timestamp + TURN);
    await expect(Promise.resolve(receipt)).emit(c, "GameAccepted").withArgs(1, g.deadline);
    const random = fhevm.parseCoprocessorEvents(receipt.logs).filter((e) => e.eventName === "FheRandBounded");
    expect(random).length(4);
    // Inspect the protocol's bounded-random event, rather than guessing from samples.
    const iface = new ethers.Interface([
      "event FheRandBounded(address indexed caller, uint256 upperBound, uint8 randType, bytes16 seed, bytes32 result)",
    ]);
    const events = receipt.logs.flatMap((log) => {
      try {
        const e = iface.parseLog(log);
        return e ? [e] : [];
      } catch {
        return [];
      }
    });
    expect(events).length(4);
    expect(new Set(events.map((e) => e.args.result)).size).eq(4);
    expect(new Set(events.map((e) => e.args.seed)).size).eq(4);
    for (const e of events) {
      expect(e.args.upperBound).eq(8);
      expect(e.args.caller).eq(f.address);
    }
    await expect(c.connect(f.b).acceptGame(1)).revertedWith("not waiting");
  });

  it("acceptGame: succeeds exactly at deadline", async function () {
    const f = await fixture(false);
    await time.setNextBlockTimestamp((await f.c.game(1)).deadline);
    await acceptDeal(f);
    expect((await f.c.game(1)).status).eq(Status.Active);
  });

  it("acceptGame: rejects after deadline without extending it", async function () {
    const f = await fixture(false);
    const before = await f.c.game(1);
    await time.increase(ACCEPT + 1);
    await expect(f.c.connect(f.b).acceptGame(1)).revertedWith("accept expired");
    expect(await f.c.game(1)).deep.eq(before);
  });

  it("unknown ids and invalid view slots/owners cannot mutate state", async function () {
    const f = await fixture(false);
    expect((await f.c.game(999)).status).eq(Status.None);
    expect((await f.c.pending(999)).handle).eq(ethers.ZeroHash);
    await expect(f.c.acceptGame(999)).revertedWith("not waiting");
    await expect(f.c.hint(999, true, 0)).revertedWith("not active");
    await expect(f.c.declare(999, 0, Action.Play)).revertedWith("not active");
    await expect(f.c.resolve(999, 0, "0x")).revertedWith("not pending");
    await expect(f.c.claimTimeout(999)).revertedWith("not expirable");
    for (const method of [f.c.cardOf, f.c.hintOf]) {
      await expect(method(1, f.a.address, 2)).revertedWith("bad slot");
      await expect(method(1, f.stranger.address, 0)).revertedWith("bad owner");
      await expect(method(999, ethers.ZeroAddress, 0)).revertedWith("bad owner");
    }
  });

  it("ACL: each original card is decryptable by partner+contract, denied to owner/stranger/public", async function () {
    const f = await fixture();
    for (const [owner, viewer] of [
      [f.a, f.b],
      [f.b, f.a],
    ]) {
      for (let slot = 0; slot < 2; slot++) {
        const handle = await f.c.cardOf(1, owner.address, slot);
        const clear = await fhevm.userDecryptEuint(FhevmType.euint8, handle, f.address, viewer);
        expect(clear).gte(0n).and.lt(8n);
        await denied(fhevm.userDecryptEuint(FhevmType.euint8, handle, f.address, owner));
        await denied(fhevm.userDecryptEuint(FhevmType.euint8, handle, f.address, f.stranger));
        await denied(fhevm.publicDecrypt([handle]));
        expect(await f.c.hintOf(1, owner.address, slot)).eq(ethers.ZeroHash);
      }
    }
  });

  for (const byColor of [true, false]) {
    it(`hint ${byColor ? "color" : "rank"}: both slots, matching/nonmatching, overwrite and receiver-only ACL`, async function () {
      // Partner's cards 2 and 7 have distinct colors and ranks.
      const f = await fixture(true, [0, 2, 4, 7]);
      const first = 1;
      const second = byColor ? 3 : 2;
      await expect(f.c.connect(f.a).hint(1, byColor, first))
        .emit(f.c, "Hinted")
        .withArgs(1, f.a.address, f.b.address, byColor, first, 2, 1);
      const old: string[] = [];
      for (let slot = 0; slot < 2; slot++) {
        const handle = await f.c.hintOf(1, f.b.address, slot);
        old.push(handle);
        expect(await fhevm.userDecryptEbool(handle, f.address, f.b)).eq(slot === 0);
        await denied(fhevm.userDecryptEbool(handle, f.address, f.a));
        await denied(fhevm.userDecryptEbool(handle, f.address, f.stranger));
        await denied(fhevm.publicDecrypt([handle]));
      }
      await measured(byColor ? "hint.color" : "hint.rank", f.c.connect(f.b).hint(1, byColor, first));
      await measured(byColor ? "hint.color" : "hint.rank", f.c.connect(f.a).hint(1, byColor, second));
      for (let slot = 0; slot < 2; slot++) {
        const handle = await f.c.hintOf(1, f.b.address, slot);
        expect(handle).not.eq(old[slot]);
        expect(await fhevm.userDecryptEbool(handle, f.address, f.b)).eq(slot === 1);
      }
      expect((await f.c.game(1)).tokens).eq(0);
      expect((await f.c.game(1)).turn).eq(3);
      expect((await f.c.game(1)).deadline).eq((await time.latest()) + TURN);
    });
  }

  it("hint: rejects wrong turn/player, invalid values, no tokens and wrong states without extending deadline", async function () {
    const f = await fixture(false);
    await expect(f.c.hint(1, true, 0)).revertedWith("not active");
    await acceptDeal(f);
    const before = await f.c.game(1);
    await expect(f.c.connect(f.b).hint(1, true, 0)).revertedWith("not turn");
    await expect(f.c.connect(f.stranger).hint(1, true, 0)).revertedWith("not turn");
    for (const [byColor, value] of [
      [true, 4],
      [true, 255],
      [false, 0],
      [false, 3],
    ] as const) {
      await expect(f.c.hint(1, byColor, value)).revertedWith("bad hint");
    }
    expect(await f.c.game(1)).deep.eq(before);
    await f.c.connect(f.a).hint(1, true, 0);
    await f.c.connect(f.b).hint(1, false, 2);
    await f.c.connect(f.a).hint(1, true, 3);
    const empty = await f.c.game(1);
    await expect(f.c.connect(f.b).hint(1, true, 0)).revertedWith("no tokens");
    expect(await f.c.game(1)).deep.eq(empty);
  });

  for (const action of [Action.Play, Action.Discard]) {
    it(`declare ${action}: validates player/turn/slot/state and freezes exact pending card/version`, async function () {
      const f = await fixture(false);
      await expect(f.c.declare(1, 0, action)).revertedWith("not active");
      await acceptDeal(f);
      const g = await f.c.game(1);
      const handle = await f.c.cardOf(1, f.a.address, 1);
      const otherHandle = await f.c.cardOf(1, f.b.address, 1);
      await expect(f.c.connect(f.b).declare(1, 1, action)).revertedWith("not turn");
      await expect(f.c.connect(f.stranger).declare(1, 1, action)).revertedWith("not turn");
      await expect(f.c.declare(1, 2, action)).revertedWith("bad slot");
      await expect(f.c.declare(1, 0, 2)).reverted;
      expect(await f.c.game(1)).deep.eq(g);
      const deadline = (await time.latest()) + 1 + PENDING;
      await expect(f.c.declare(1, 1, action))
        .emit(f.c, "Declared")
        .withArgs(1, f.a.address, 1, action, handle, deadline);
      const p = await f.c.pending(1);
      expect(p).deep.eq([f.a.address, 1n, BigInt(action), handle, 0n]);
      const pendingGame = await f.c.game(1);
      expect(pendingGame.status).eq(Status.Pending);
      expect(pendingGame.turn).eq(0);
      expect(pendingGame.lives).eq(g.lives);
      expect(pendingGame.tokens).eq(g.tokens);
      await fhevm.publicDecrypt([handle]);
      await denied(fhevm.publicDecrypt([otherHandle]));
      await expect(f.c.declare(1, 0, action)).revertedWith("not active");
      await expect(f.c.connect(f.b).declare(1, 0, action)).revertedWith("not active");
      await expect(f.c.hint(1, true, 0)).revertedWith("not active");
      await expect(f.c.connect(f.b).acceptGame(1)).revertedWith("not waiting");
      await expect(f.c.claimTimeout(1)).revertedWith("not expired");
      expect(await f.c.pending(1)).deep.eq(p);
      expect(await f.c.game(1)).deep.eq(pendingGame);
    });
  }

  it("resolve: invalid proof/clear/range do not alter pending/deadline; outsider resolves exactly once", async function () {
    const f = await fixture();
    await expect(f.c.resolve(1, 0, "0x")).revertedWith("not pending");
    const r = await reveal(f);
    const before = await f.c.game(1);
    await time.increase(3);
    await expect(f.c.connect(f.stranger).resolve(1, r.card, "0x00")).reverted;
    await expect(f.c.resolve(1, (r.card + 1) % 8, r.proof)).reverted;
    await expect(f.c.resolve(1, 8, r.proof)).revertedWith("bad card");
    await expect(f.c.resolve(1, 255, r.proof)).revertedWith("bad card");
    expect(await f.c.game(1)).deep.eq(before);
    expect(await f.c.pending(1)).deep.eq(r.p);
    await expect(f.c.connect(f.stranger).resolve(1, r.card, r.proof))
      .emit(f.c, "Resolved")
      .withArgs(1, f.a.address, 0, Action.Discard, r.card, false, 0, 3, 3, 1);
    expect((await f.c.game(1)).status).eq(Status.Active);
    expect((await f.c.game(1)).deadline).eq((await time.latest()) + TURN);
    expect(await f.c.pending(1)).deep.eq([ethers.ZeroAddress, 0n, 0n, ethers.ZeroHash, 0n]);
    await expect(f.c.resolve(1, r.card, r.proof)).revertedWith("not pending");
    const replacement = await f.c.cardOf(1, f.a.address, 0);
    expect(replacement).not.eq(r.p.handle);
    await fhevm.userDecryptEuint(FhevmType.euint8, replacement, f.address, f.b);
    await denied(fhevm.userDecryptEuint(FhevmType.euint8, replacement, f.address, f.a));
    await denied(fhevm.userDecryptEuint(FhevmType.euint8, replacement, f.address, f.stranger));
    await denied(fhevm.publicDecrypt([replacement]));
    await settle(f);
    const fresh = await reveal(f);
    expect(fresh.p.slotVersion).eq(1);
    expect(fresh.p.handle).eq(replacement);
    await expect(f.c.resolve(1, r.card, r.proof)).reverted;
    expect(await f.c.pending(1)).deep.eq(fresh.p);
    await f.c.resolve(1, fresh.card, fresh.proof);
    await fhevm.userDecryptEuint(FhevmType.euint8, await f.c.cardOf(1, f.a.address, 0), f.address, f.b);
  });

  it("resolve: replacement clears only that slot's hint; discard restores tokens up to three", async function () {
    const f = await fixture();
    await f.c.connect(f.a).hint(1, true, 0);
    const untouched = await f.c.hintOf(1, f.b.address, 1);
    expect(await f.c.hintOf(1, f.b.address, 0)).not.eq(ethers.ZeroHash);
    await settle(f, 0);
    expect(await f.c.hintOf(1, f.b.address, 0)).eq(ethers.ZeroHash);
    expect(await f.c.hintOf(1, f.b.address, 1)).eq(untouched);
    expect((await f.c.game(1)).tokens).eq(3);
    await settle(f, 1);
    expect((await f.c.game(1)).tokens).eq(3);
    await settle(f, 1);
    expect(await f.c.hintOf(1, f.b.address, 1)).eq(ethers.ZeroHash);
    expect((await f.c.game(1)).tokens).eq(3);
  });

  it("Play: rank 1 then rank 2 succeed; duplicate completed color fails; tokens are unchanged", async function () {
    const f = await fixture(true, [0, 1, 2, 3]);
    const one = await settle(f, 0, Action.Play, 0);
    await expect(Promise.resolve(one.receipt))
      .emit(f.c, "Resolved")
      .withArgs(1, f.a.address, 0, Action.Play, 0, true, 1, 3, 3, 1);
    await settle(f, 0, Action.Play, 0);
    expect((await f.c.game(1)).fireworks).deep.eq([2n, 0n, 0n, 0n]);
    const duplicate = await settle(f, 0, Action.Play);
    await expect(Promise.resolve(duplicate.receipt))
      .emit(f.c, "Resolved")
      .withArgs(1, f.a.address, 0, Action.Play, 0, false, 2, 2, 3, 3);
    expect((await f.c.game(1)).tokens).eq(3);
    expect((await f.c.game(1)).fireworks).deep.eq([2n, 0n, 0n, 0n]);
  });

  it("Lose immediately at zero lives; terminal state rejects every mutation", async function () {
    const f = await fixture(true, [1, 3, 5, 7]);
    await settle(f, 0, Action.Play, 1);
    await settle(f, 0, Action.Play, 3);
    const last = await settle(f, 0, Action.Play);
    await expect(Promise.resolve(last.receipt)).emit(f.c, "GameEnded").withArgs(1, Outcome.Lose, 0, 0);
    const g = await f.c.game(1);
    expect(g.status).eq(Status.Ended);
    expect(g.outcome).eq(Outcome.Lose);
    expect(g.turn).eq(3);
    expect(g.lives).eq(0);
    expect((await f.c.pending(1)).handle).eq(ethers.ZeroHash);
    await time.increase(TURN + 1);
    await assertFrozen(f);
  });

  it("12 complete interleaved player turns: Lose below three points, every step matches public state", async function () {
    const f = await fixture(true, [0, 2, 4, 6]);
    for (let turn = 0; turn < 12; turn++) {
      const play = turn < 2;
      await settle(f, 0, play ? Action.Play : Action.Discard, 0);
      const g = await f.c.game(1);
      expect(g.turn).eq(turn + 1);
      expect(g.score).eq(Math.min(turn + 1, 2));
      expect(g.lives).eq(3);
      expect(g.tokens).eq(3);
      expect(g.fireworks).deep.eq([1n, turn >= 1 ? 1n : 0n, 0n, 0n]);
      expect(g.status).eq(turn === 11 ? Status.Ended : Status.Active);
      expect(g.outcome).eq(turn === 11 ? Outcome.Lose : Outcome.None);
      expect((await f.c.pending(1)).handle).eq(ethers.ZeroHash);
    }
    await assertFrozen(f);
  });

  it("Win at turn twelve with exactly three points; final hint also ends the game", async function () {
    const f = await fixture(true, [0, 2, 4, 6]);
    await settle(f, 0, Action.Play, 1);
    await settle(f, 0, Action.Play, 3);
    await settle(f, 0, Action.Play, 7);
    for (let turn = 3; turn < 11; turn++) await settle(f);
    await expect(f.c.connect(f.b).hint(1, false, 1))
      .emit(f.c, "GameEnded")
      .withArgs(1, Outcome.Win, 3, 3);
    const g = await f.c.game(1);
    expect(g.turn).eq(12);
    expect(g.status).eq(Status.Ended);
    expect(g.outcome).eq(Outcome.Win);
    expect(g.score).eq(3);
    await assertFrozen(f);
  });

  for (const loseLastLife of [false, true]) {
    it(`three points with one life: final turn ${loseLastLife ? "failed Play loses" : "Discard wins"}`, async function () {
      const f = await fixture(true, [0, 2, 4, 6]);
      await settle(f, 0, Action.Play, 7);
      await settle(f, 0, Action.Play, 7);
      await settle(f, 1, Action.Play, 7);
      await settle(f, 0, Action.Play, 7);
      await settle(f, 0, Action.Play, 7);
      expect((await f.c.game(1)).lives).eq(1);
      expect((await f.c.game(1)).score).eq(3);
      for (let turn = 5; turn < 11; turn++) await settle(f, 1);
      const last = await settle(f, 0, loseLastLife ? Action.Play : Action.Discard);
      const outcome = loseLastLife ? Outcome.Lose : Outcome.Win;
      await expect(Promise.resolve(last.receipt))
        .emit(f.c, "GameEnded")
        .withArgs(1, outcome, 3, loseLastLife ? 0 : 1);
      expect((await f.c.game(1)).turn).eq(12);
      expect((await f.c.game(1)).outcome).eq(outcome);
      await assertFrozen(f);
    });
  }

  it("all four colors cap at rank two, score reaches eight, resolve at turn twelve wins", async function () {
    const f = await fixture(true, [0, 1, 4, 5]);
    // Alternate rank 1/rank 2 of each color, keeping slot 0 controlled by mock RNG.
    const replacements = [2, 3, 4, 5, 6, 7, 0, 0];
    for (let turn = 0; turn < 8; turn++) await settle(f, 0, Action.Play, replacements[turn]);
    expect((await f.c.game(1)).score).eq(8);
    expect((await f.c.game(1)).fireworks).deep.eq([2n, 2n, 2n, 2n]);
    for (let turn = 8; turn < 11; turn++) await settle(f);
    const last = await settle(f);
    await expect(Promise.resolve(last.receipt)).emit(f.c, "GameEnded").withArgs(1, Outcome.Win, 8, 3);
    expect((await f.c.game(1)).turn).eq(12);
    expect((await f.c.game(1)).outcome).eq(Outcome.Win);
  });

  for (const state of [Status.WaitAccept, Status.Active, Status.Pending]) {
    it(`claimTimeout from ${state}: anybody, strictly after deadline, clears pending and freezes`, async function () {
      const f = await fixture(state !== Status.WaitAccept);
      const r = state === Status.Pending ? await reveal(f) : undefined;
      const g = await f.c.game(1);
      await expect(f.c.connect(f.stranger).claimTimeout(1)).revertedWith("not expired");
      await time.setNextBlockTimestamp(g.deadline);
      await expect(f.c.connect(f.stranger).claimTimeout(1)).revertedWith("not expired");
      await time.increase(1);
      await expect(f.c.connect(f.stranger).claimTimeout(1)).emit(f.c, "Aborted").withArgs(1, f.stranger.address, state);
      const aborted = await f.c.game(1);
      expect(aborted.status).eq(Status.Aborted);
      expect(aborted.deadline).eq(g.deadline);
      expect(aborted.turn).eq(g.turn);
      expect(aborted.lives).eq(g.lives);
      expect(aborted.score).eq(g.score);
      expect(aborted.tokens).eq(g.tokens);
      expect(aborted.outcome).eq(Outcome.None);
      expect(await f.c.pending(1)).deep.eq([ethers.ZeroAddress, 0n, 0n, ethers.ZeroHash, 0n]);
      if (r) await expect(f.c.resolve(1, r.card, r.proof)).revertedWith("not pending");
      await assertFrozen(f);
    });
  }

  it("deadline policy follows table: late hint/declare/resolve remain legal until timeout is claimed", async function () {
    const f = await fixture();
    await time.increase(TURN + 1);
    await f.c.connect(f.a).hint(1, true, 0);
    expect((await f.c.game(1)).deadline).eq((await time.latest()) + TURN);
    await time.increase(TURN + 1);
    const r = await reveal(f);
    expect((await f.c.game(1)).deadline).eq((await time.latest()) + PENDING);
    await time.increase(PENDING + 1);
    await f.c.connect(f.stranger).resolve(1, r.card, r.proof);
    expect((await f.c.game(1)).deadline).eq((await time.latest()) + TURN);
    await fhevm.userDecryptEuint(FhevmType.euint8, await f.c.cardOf(1, f.b.address, 0), f.address, f.a);
  });

  it("two interleaved games isolate players, hands, hints, tokens, pending proofs, deadlines and abort", async function () {
    const f = await fixture(true, [0, 2, 4, 6]);
    await f.c.connect(f.stranger).createGame(f.fourth.address);
    const second: Fixture = { ...f, a: f.stranger, b: f.fourth, stranger: f.a, id: 2n };
    await acceptDeal(second, [1, 3, 5, 7]);
    const firstState = await f.c.game(1);
    const firstCard = await f.c.cardOf(1, f.a.address, 0);
    await second.c.connect(second.a).hint(2, false, 2);
    expect(await f.c.game(1)).deep.eq(firstState);
    expect(await f.c.hintOf(1, f.a.address, 0)).eq(ethers.ZeroHash);
    const a = await reveal(f, 0, Action.Play);
    const b = await reveal(second);
    expect(a.p.owner).eq(f.a.address);
    expect(b.p.owner).eq(f.fourth.address);
    expect(a.p.handle).not.eq(b.p.handle);
    await expect(f.c.resolve(1, b.card, b.proof)).reverted;
    await expect(f.c.resolve(2, a.card, a.proof)).reverted;
    await f.c.connect(f.stranger).resolve(1, a.card, a.proof);
    await fhevm.userDecryptEuint(FhevmType.euint8, await f.c.cardOf(1, f.a.address, 0), f.address, f.b);
    expect((await f.c.game(1)).score).eq(1);
    expect((await f.c.game(2)).score).eq(0);
    expect(await f.c.pending(2)).deep.eq(b.p);
    const active = await f.c.game(1);
    const newCard = await f.c.cardOf(1, f.a.address, 0);
    expect(newCard).not.eq(firstCard);
    await time.increase(PENDING + 1);
    await f.c.connect(f.a).claimTimeout(2);
    expect((await f.c.game(2)).status).eq(Status.Aborted);
    expect(await f.c.game(1)).deep.eq(active);
    expect(await f.c.cardOf(1, f.a.address, 0)).eq(newCard);
    await settle(f);
    expect((await f.c.game(1)).turn).eq(2);
    await expect(f.c.resolve(2, b.card, b.proof)).revertedWith("not pending");
    await denied(fhevm.userDecryptEuint(FhevmType.euint8, newCard, f.address, second.a));
  });
});
