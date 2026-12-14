import assert from "node:assert/strict";
import {
  ALL_CARDS,
  acceptGame,
  applyDiscard,
  applyHint,
  applyPlay,
  claimTimeout,
  color,
  isOver,
  mulberry32,
  newGame,
  newWaitingGame,
  publicState,
  rank,
  type GameState,
  type Player,
  type Slot,
} from "./game";
import { decide, type Knowledge } from "./policy";
import { simulate } from "./sim";

function fixture(): GameState {
  const game = newGame(42, { turns: 12, winScore: 3, maxTokens: 3, lives: 3 });
  game.hands = [
    [0, 1],
    [2, 7],
  ];
  return game;
}
const discard = (g: GameState) => applyDiscard(g, (g.turn % 2) as Player, 0);

describe("engine rules (SPEC 1–2)", () => {
  it("maps all eight card ids to four colors and ranks 1..2", () => {
    assert.deepEqual(
      ALL_CARDS.map((c) => [color(c), rank(c)]),
      [
        [0, 1],
        [0, 2],
        [1, 1],
        [1, 2],
        [2, 1],
        [2, 2],
        [3, 1],
        [3, 2],
      ],
    );
  });
  it("starts active, with two cards per player, three lives, four tokens and zero score", () => {
    const g = newGame(1);
    assert.deepEqual(publicState(g), {
      status: "Active",
      outcome: "None",
      turn: 0,
      lives: 3,
      tokens: 4,
      score: 0,
      fireworks: [0, 0, 0, 0],
    });
    assert.deepEqual(
      g.hands.map((h) => h.length),
      [2, 2],
    );
    assert.ok(g.hands.flat().every((c) => c >= 0 && c < 8));
  });
  it("implements mulberry32 reproducibly with explicit state", () => {
    assert.equal(mulberry32(1).value, 0.6270739405881613);
    assert.deepEqual(newGame(123), newGame(123));
    assert.notDeepEqual(newGame(123).hands, newGame(124).hands);
  });
  it("draws with replacement, permitting duplicate cards", () => {
    assert.ok(Array.from({ length: 100 }, (_, i) => newGame(i).hands.flat()).some((h) => new Set(h).size < 4));
  });
  it("keeps tokens capped at three on discard", () => {
    assert.equal(discard(fixture()).tokens, 3);
  });
  it("recovers one token on discard", () => {
    const g = fixture();
    g.tokens = 1;
    assert.equal(discard(g).tokens, 2);
  });
  for (const value of [0, 1, 2, 3])
    it(`accepts color hint ${value}`, () => {
      const g = applyHint(fixture(), 0, { byColor: true, value });
      assert.equal(g.tokens, 2);
      assert.equal(g.turn, 1);
    });
  for (const value of [1, 2])
    it(`accepts rank hint ${value}`, () => {
      assert.equal(applyHint(fixture(), 0, { byColor: false, value }).tokens, 2);
    });
  for (const [byColor, value] of [
    [true, -1],
    [true, 4],
    [false, 0],
    [false, 3],
    [false, 1.5],
    [true, NaN],
  ] as const) {
    it(`rejects invalid hint ${byColor}/${value}`, () => {
      assert.throws(() => applyHint(fixture(), 0, { byColor, value }), /Invalid hint/);
    });
  }
  it("rejects hint with zero tokens without changing state", () => {
    const g = fixture();
    g.tokens = 0;
    const before = structuredClone(g);
    assert.throws(() => applyHint(g, 0, { byColor: true, value: 0 }), /No hint tokens/);
    assert.deepEqual(g, before);
  });
  it("hints both matching and nonmatching slots, only to receiver", () => {
    const g = applyHint(fixture(), 0, { byColor: true, value: 1 });
    assert.equal(g.hints[1][0]?.matches, true);
    assert.equal(g.hints[1][1]?.matches, false);
    assert.deepEqual(g.knowledge[1], [
      [2, 3],
      [0, 1, 4, 5, 6, 7],
    ]);
    assert.deepEqual(g.knowledge[0], [ALL_CARDS, ALL_CARDS]);
  });
  it("overwrites latest hint but accumulates every observation", () => {
    let g = applyHint(fixture(), 0, { byColor: true, value: 1 });
    g = applyHint(g, 1, { byColor: false, value: 1 });
    g = applyHint(g, 0, { byColor: false, value: 1 });
    assert.deepEqual(g.knowledge[1], [[2], [1, 5, 7]]);
    assert.deepEqual(g.hints[1][0], { byColor: false, value: 1, matches: true });
  });
  it("scores exactly one for the next rank, including rank two", () => {
    let g = applyPlay(fixture(), 0, 0);
    assert.equal(g.score, 1);
    assert.equal(g.fireworks[0], 1);
    assert.equal(g.lives, 3);
    g = discard(g);
    g = applyPlay(g, 0, 1);
    assert.equal(g.score, 2);
    assert.equal(g.fireworks[0], 2);
  });
  it("loses one life for playing rank two before rank one", () => {
    const g = applyPlay(fixture(), 0, 1);
    assert.equal(g.lives, 2);
    assert.equal(g.score, 0);
    assert.equal(g.fireworks[0], 0);
  });
  it("loses one life for duplicate or completed color", () => {
    for (const stack of [1, 2]) {
      const g = fixture();
      g.fireworks[0] = stack;
      assert.equal(applyPlay(g, 0, 0).lives, 2);
    }
  });
  it("ends immediately on zero lives, even with score >=3", () => {
    const g = fixture();
    g.lives = 1;
    g.score = 3;
    const result = applyPlay(g, 0, 1);
    assert.equal(result.status, "Ended");
    assert.equal(result.outcome, "Lose");
    assert.equal(result.turn, 1);
    assert.ok(isOver(result));
  });
  it("does not end early on reaching score three", () => {
    const g = fixture();
    g.score = 2;
    assert.equal(applyPlay(g, 0, 0).status, "Active");
  });
  for (const score of [0, 2, 3, 8])
    it(`ends at turn 12: score ${score} yields ${score >= 3 ? "Win" : "Lose"}`, () => {
      const g = fixture();
      g.turn = 11;
      g.score = score;
      const result = applyDiscard(g, 1, 0);
      assert.equal(result.turn, 12);
      assert.equal(result.status, "Ended");
      assert.equal(result.outcome, score >= 3 ? "Win" : "Lose");
    });
  it("hint can be the twelfth and final action", () => {
    const g = fixture();
    g.turn = 11;
    g.score = 3;
    assert.equal(applyHint(g, 1, { byColor: true, value: 0 }).outcome, "Win");
  });
  it("plays all eight unique cards to max score eight", () => {
    let g = fixture();
    for (const id of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const actor = (g.turn % 2) as Player;
      g.hands[actor][0] = id;
      g = applyPlay(g, actor, 0);
    }
    assert.equal(g.score, 8);
    assert.deepEqual(g.fireworks, [2, 2, 2, 2]);
  });
  it("draws in the same slot, clears only that hint/knowledge and advances its version", () => {
    let g = applyHint(fixture(), 0, { byColor: false, value: 1 });
    const otherCard = g.hands[1][1],
      otherCandidates = g.knowledge[1][1];
    g = applyDiscard(g, 1, 0);
    assert.equal(g.hints[1][0], null);
    assert.deepEqual(g.knowledge[1][0], ALL_CARDS);
    assert.deepEqual(g.knowledge[1][1], otherCandidates);
    assert.equal(g.hands[1][1], otherCard);
    assert.deepEqual(g.slotVersions, [
      [0, 0],
      [1, 0],
    ]);
  });
  it("rejects wrong player, invalid slot and nonactive state", () => {
    assert.throws(() => applyPlay(fixture(), 1, 0));
    assert.throws(() => applyDiscard(fixture(), 0, 2 as Slot));
    for (const status of ["Pending", "Ended", "Aborted", "WaitAccept"] as const) {
      const g = fixture();
      g.status = status;
      assert.throws(() => applyPlay(g, 0, 0));
      assert.throws(() => applyDiscard(g, 0, 0));
      assert.throws(() => applyHint(g, 0, { byColor: true, value: 0 }));
    }
  });
  it("transitions are immutable and reveal no secrets in publicState", () => {
    const g = fixture(),
      before = structuredClone(g);
    applyPlay(g, 0, 0);
    applyDiscard(g, 0, 0);
    applyHint(g, 0, { byColor: true, value: 0 });
    assert.deepEqual(g, before);
    assert.equal("hands" in publicState(g), false);
    assert.equal("knowledge" in publicState(g), false);
  });
  it("only partner accepts, at deadline inclusive, once", () => {
    const g = newWaitingGame(1, 100);
    assert.equal(g.deadline, 1000);
    assert.throws(() => acceptGame(g, 0, 500));
    assert.throws(() => acceptGame(g, 1, 1001));
    const accepted = acceptGame(g, 1, 1000);
    assert.equal(accepted.deadline, 1600);
    assert.throws(() => acceptGame(accepted, 1, 1000));
  });
  for (const status of ["WaitAccept", "Active", "Pending"] as const)
    it(`aborts ${status} only strictly after deadline`, () => {
      const g = fixture();
      g.status = status;
      assert.throws(() => claimTimeout(g, g.deadline));
      const aborted = claimTimeout(g, g.deadline + 1);
      assert.equal(aborted.status, "Aborted");
      assert.ok(isOver(aborted));
      assert.throws(() => claimTimeout(aborted, g.deadline + 2));
    });
  it("ended games cannot be timed out", () => {
    const g = fixture();
    g.status = "Ended";
    assert.throws(() => claimTimeout(g, 100_000));
  });
  it("valid actions reset the turn deadline even after the old deadline (SPEC has no action-time guard)", () => {
    assert.equal(applyDiscard(fixture(), 0, 0, 700).deadline, 1300);
  });
  it("independent games never share mutable state", () => {
    const a = fixture(),
      b = fixture();
    const before = structuredClone(b);
    applyPlay(a, 0, 0);
    assert.deepEqual(b, before);
  });
});

describe("standard policy", () => {
  const state = () => publicState(fixture());
  const knowledge = (): Knowledge => ({
    own: [[...ALL_CARDS], [...ALL_CARDS]],
    partner: [[...ALL_CARDS], [...ALL_CARDS]],
    partnerCards: [0, 2],
  });
  it("plays the first certainly playable slot ahead of any hint", () => {
    const k = knowledge();
    k.own = [[0, 2, 4, 6], [0]];
    assert.deepEqual(decide(k, state()), { type: "Play", slot: 0 });
  });
  it("plays slot one if only that slot is certain", () => {
    const k = knowledge();
    k.own[1] = [0, 2];
    assert.deepEqual(decide(k, state()), { type: "Play", slot: 1 });
  });
  it("prioritizes hints revealing playable cards above unplayable cards", () => {
    assert.deepEqual(decide(knowledge(), state()), { type: "Hint", byColor: false, value: 1 });
  });
  it("may use a zero-match hint to establish unplayable slots", () => {
    const k = knowledge();
    k.partnerCards = [1, 3];
    assert.deepEqual(decide(k, state()), { type: "Hint", byColor: false, value: 1 });
  });
  it("does not waste a token repeating certainty the partner already has", () => {
    const k = knowledge();
    k.partner = [[0], [2]];
    assert.deepEqual(decide(k, state()), { type: "Discard", slot: 0 });
  });
  it("discards the lowest playable probability with no tokens", () => {
    const k = knowledge();
    k.own = [
      [0, 1],
      [1, 3, 5],
    ];
    const s = state();
    s.tokens = 0;
    assert.deepEqual(decide(k, s), { type: "Discard", slot: 1 });
  });
  it("breaks discard ties at slot zero", () => {
    const s = state();
    s.tokens = 0;
    assert.deepEqual(decide(knowledge(), s), { type: "Discard", slot: 0 });
  });
  it("rejects empty candidates rather than treating them as certainly playable", () => {
    const k = knowledge();
    k.own[0] = [];
    assert.throws(() => decide(k, state()));
  });
  it("changing the bot's actual cards cannot change its decision with identical hints", () => {
    for (let seed = 0; seed < 100; seed++) {
      const game = applyHint(newGame(seed), 0, { byColor: false, value: 1 });
      const choose = (g: GameState) =>
        decide({ own: g.knowledge[1], partner: g.knowledge[0], partnerCards: g.hands[0] }, publicState(g));
      const before = choose(game);
      for (let a = 0; a < 8; a++)
        for (let b = 0; b < 8; b++) {
          game.hands[1] = [a, b];
          assert.deepEqual(choose(game), before);
        }
    }
  });
  it("does not mutate knowledge or state", () => {
    const k = knowledge(),
      s = state(),
      before = structuredClone({ k, s });
    decide(k, s);
    assert.deepEqual({ k, s }, before);
  });
  it("rejects decisions outside Active", () => {
    assert.throws(() => decide(knowledge(), { ...state(), status: "Ended" }));
  });
});

describe("simulation", () => {
  it("is reproducible, accounts for every game and never gambles lives", () => {
    const result = simulate(100);
    assert.deepEqual(simulate(100), result);
    assert.equal(
      Object.values(result.scoreDistribution).reduce((a, b) => a + b),
      100,
    );
    assert.equal(result.lifeLossPercent, 0);
    assert.ok(result.meanScore >= 0 && result.meanScore <= 8);
    assert.equal(result.atLeastThreePercent, result.winPercent);
  });
});
