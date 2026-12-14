import assert from "node:assert/strict";
import priorEvidence from "../evidence/sim.json";
import riskEvidence from "../evidence/sim-risk.json";
import sweepEvidence from "../evidence/sweep.json";
import {
  ALL_CARDS,
  DEFAULT_RULES,
  applyDiscard,
  applyHint,
  applyPlay,
  newGame,
  newWaitingGame,
  publicState,
  type Player,
  type Rules,
} from "./game";
import { decide, playableProbability, riskPolicy, type Knowledge } from "./policy";
import { simulate } from "./sim";
import { compactTable, recommend, sweep, type SweepCell, type SweepResult } from "./sweep";

function assertMatchesArchivedSweep(measured: ReturnType<typeof simulate>): void {
  const expected = sweepEvidence.cells.find(
    (c) =>
      c.rules.turns === measured.rules.turns &&
      c.rules.winScore === measured.rules.winScore &&
      c.rules.maxTokens === measured.rules.maxTokens &&
      c.rules.lives === measured.rules.lives &&
      c.policy.type === measured.policy.type &&
      (c.policy.type === "standard" ||
        (measured.policy.type === "risk" && c.policy.riskThreshold === measured.policy.riskThreshold)),
  );
  assert.ok(expected, "Missing historical sweep cell");
  for (const [key, value] of Object.entries(expected))
    assert.deepEqual(measured[key as keyof typeof measured], value, key);
}

describe("configurable rules", () => {
  it("keeps all four production defaults", () => {
    assert.deepEqual(newGame(1).rules, { turns: 14, winScore: 3, maxTokens: 4, lives: 3 });
    assert.deepEqual(newGame(1), newGame(1, DEFAULT_RULES));
  });
  it("starts with configured lives and maxTokens, including before acceptance", () => {
    const rules = { turns: 14, winScore: 2, maxTokens: 4, lives: 5 };
    for (const game of [newGame(1, rules), newWaitingGame(1, 100, rules)]) {
      assert.deepEqual(game.rules, rules);
      assert.equal(game.tokens, 4);
      assert.equal(game.lives, 5);
      assert.deepEqual(
        game.hands.map((h) => h.length),
        [2, 2],
      );
    }
  });
  it("caps refilled tokens at the configured maximum", () => {
    let g = newGame(1, { maxTokens: 4 });
    g = applyHint(g, 0, { byColor: false, value: 1 });
    assert.equal(g.tokens, 3);
    g = applyDiscard(g, 1, 0);
    assert.equal(g.tokens, 4);
    g = applyDiscard(g, 0, 0);
    assert.equal(g.tokens, 4);
  });
  it("allows zero hint tokens without creating tokens on discard", () => {
    const g = newGame(1, { maxTokens: 0 });
    assert.equal(applyDiscard(g, 0, 0).tokens, 0);
    assert.throws(() => applyHint(g, 0, { byColor: false, value: 1 }), /No hint tokens/);
  });
  it("ends at the configured turn limit, not the old twelve", () => {
    let g = newGame(1, { turns: 14 });
    for (let turn = 0; turn < 14; turn++) {
      g = applyDiscard(g, (turn % 2) as Player, 0);
      assert.equal(g.status, turn === 13 ? "Ended" : "Active");
    }
    assert.equal(g.turn, 14);
    assert.equal(g.outcome, "Lose");
  });
  it("uses winScore at the final turn without ending early on reaching it", () => {
    for (const winScore of [2, 3]) {
      const g = newGame(1, { turns: 1, winScore });
      g.hands[0][0] = 0;
      g.score = 1;
      assert.equal(applyPlay(g, 0, 0).outcome, winScore === 2 ? "Win" : "Lose");
    }
    const g = newGame(1, { turns: 14, winScore: 2 });
    g.hands[0][0] = 0;
    g.score = 1;
    assert.equal(applyPlay(g, 0, 0).status, "Active");
  });
  it("ends immediately after losing the configured number of lives", () => {
    let g = newGame(1, { lives: 2, winScore: 2 });
    g.hands = [
      [1, 1],
      [1, 1],
    ];
    g.score = 2;
    g = applyPlay(g, 0, 0);
    assert.equal(g.lives, 1);
    assert.equal(g.status, "Active");
    g = applyPlay(g, 1, 0);
    assert.equal(g.lives, 0);
    assert.equal(g.outcome, "Lose");
  });
  it("copies overrides and keeps games independent", () => {
    const rules = { turns: 16, winScore: 4, maxTokens: 4, lives: 2 };
    const g = newGame(1, rules);
    rules.maxTokens = 99;
    assert.equal(g.rules.maxTokens, 4);
    assert.equal(newGame(1).rules.maxTokens, 4);
    assert.deepEqual(DEFAULT_RULES, { turns: 14, winScore: 3, maxTokens: 4, lives: 3 });
  });
  for (const rules of [
    { turns: 0 },
    { turns: 1.5 },
    { turns: Infinity },
    { winScore: 0 },
    { winScore: 9 },
    { maxTokens: -1 },
    { maxTokens: NaN },
    { lives: 0 },
    { lives: -1 },
    { lives: 1.5 },
  ]) {
    it(`rejects invalid rules ${JSON.stringify(rules)}`, () => {
      assert.throws(() => newGame(1, rules), /Invalid rules/);
    });
  }
  it("reproduces the new 10,000-game default standard evidence exactly", function () {
    this.timeout(15_000);
    const measured = simulate();
    for (const [key, expected] of Object.entries(priorEvidence)) {
      assert.deepEqual(measured[key as keyof typeof measured], expected, key);
    }
    assert.deepEqual(measured.rules, DEFAULT_RULES);
    assert.deepEqual(measured.policy, { type: "standard" });
    assert.equal(measured.atLeastWinScorePercent, priorEvidence.winPercent);
    assertMatchesArchivedSweep(measured);
  });
  it("reproduces the new 10,000-game default risk(0.5) evidence exactly", function () {
    this.timeout(15_000);
    const measured = simulate(10_000, 0x1262026, { policy: { type: "risk", riskThreshold: 0.5 } });
    assert.deepEqual(measured, riskEvidence);
    assertMatchesArchivedSweep(measured);
  });
  it("still reproduces the historical 12/3/3 rules explicitly", function () {
    this.timeout(15_000);
    const measured = simulate(10_000, 0x1262026, { rules: { turns: 12, winScore: 3, maxTokens: 3, lives: 3 } });
    assertMatchesArchivedSweep(measured);
    assert.equal(measured.meanScore, 2.1057);
    assert.equal(measured.winPercent, 31.53);
  });
});

describe("calculated risk policy", () => {
  const state = () => publicState(newGame(1));
  const knowledge = (): Knowledge => ({
    own: [
      [0, 1],
      [1, 3],
    ],
    partner: [[0], [2]],
    partnerCards: [0, 2],
  });
  it("plays at exactly the threshold, when tokens exist but no hint helps", () => {
    const k = knowledge();
    const s = state();
    s.lives = 2;
    assert.deepEqual(decide(k, s), { type: "Discard", slot: 1 });
    assert.deepEqual(riskPolicy(k, s, 0.5), { type: "Play", slot: 0 });
  });
  it("distinguishes the 0.4 and 0.5 thresholds", () => {
    const k = knowledge();
    k.own[0] = [0, 2, 1, 3, 5];
    assert.deepEqual(riskPolicy(k, state(), 0.4), { type: "Play", slot: 0 });
    assert.deepEqual(riskPolicy(k, state(), 0.5), { type: "Discard", slot: 1 });
  });
  it("chooses the highest probability slot, unlike fallback discard", () => {
    const k = knowledge();
    k.own[1] = [0, 2, 4, 1, 3];
    assert.deepEqual(riskPolicy(k, state()), { type: "Play", slot: 1 });
  });
  it("breaks equal risk probabilities at slot zero", () => {
    const k = knowledge();
    k.own[1] = [2, 3];
    assert.deepEqual(riskPolicy(k, state()), { type: "Play", slot: 0 });
  });
  it("keeps certainly playable actions ahead of risky actions", () => {
    const k = knowledge();
    k.own[1] = [0, 2];
    assert.deepEqual(riskPolicy(k, state()), { type: "Play", slot: 1 });
  });
  it("keeps useful hints ahead of risk", () => {
    const k = knowledge();
    k.partner = [[...ALL_CARDS], [...ALL_CARDS]];
    const standard = decide(k, state());
    assert.equal(standard.type, "Hint");
    assert.deepEqual(riskPolicy(k, state()), standard);
  });
  it("can take a risk when tokens are unavailable", () => {
    const k = knowledge();
    k.partner = [[...ALL_CARDS], [...ALL_CARDS]];
    const s = state();
    s.tokens = 0;
    assert.deepEqual(riskPolicy(k, s), { type: "Play", slot: 0 });
  });
  it("preserves the final life even with a high playable probability", () => {
    const k = knowledge();
    k.own[0] = [0, 2, 4, 6, 1];
    const s = state();
    s.lives = 1;
    assert.deepEqual(riskPolicy(k, s, 0.4), { type: "Discard", slot: 1 });
  });
  it("uses current fireworks when counting playable candidates", () => {
    const k = knowledge();
    k.own = [
      [0, 2],
      [1, 3],
    ];
    const s = state();
    s.fireworks = [1, 1, 0, 0];
    assert.deepEqual(riskPolicy(k, s), { type: "Play", slot: 1 });
  });
  it("discards when neither slot reaches the threshold", () => {
    const k = knowledge();
    k.own = [
      [0, 1, 3],
      [1, 3],
    ];
    assert.deepEqual(riskPolicy(k, state(), 0.4), { type: "Discard", slot: 1 });
  });
  it("does not mutate inputs or use own true cards", () => {
    const game = newGame(1);
    game.tokens = 0;
    const k = { own: game.knowledge[0], partner: game.knowledge[1], partnerCards: game.hands[1] };
    const s = publicState(game),
      before = structuredClone({ k, s });
    for (const threshold of [0.5, 0.4]) {
      const original = riskPolicy(k, s, threshold);
      for (let a = 0; a < 8; a++)
        for (let b = 0; b < 8; b++) {
          game.hands[0] = [a, b];
          assert.deepEqual(riskPolicy(k, s, threshold), original);
        }
    }
    assert.deepEqual({ k, s }, before);
  });
  it("has identical 0.4/0.5 risk gates for every candidate set reachable from color/rank hints", () => {
    // Hints only intersect the color set or rank set: candidates always equal colors × ranks.
    const s = state();
    for (let colors = 1; colors < 16; colors++)
      for (let ranks = 1; ranks < 4; ranks++) {
        const cards = ALL_CARDS.filter((c) => colors & (1 << (c >> 1)) && ranks & (1 << (c & 1)));
        for (let stacks = 0; stacks < 81; stacks++) {
          let encoded = stacks;
          for (let color = 0; color < 4; color++) {
            s.fireworks[color] = encoded % 3;
            encoded = Math.floor(encoded / 3);
          }
          const p = playableProbability(cards, s);
          assert.equal(p >= 0.4, p >= 0.5, `colors=${colors}, ranks=${ranks}, stacks=${stacks}, p=${p}`);
        }
      }
  });
  for (const threshold of [-0.1, 1.1, NaN, Infinity])
    it(`rejects invalid threshold ${threshold}`, () => {
      assert.throws(() => riskPolicy(knowledge(), state(), threshold), /Invalid risk threshold/);
    });
});

describe("sweep reproducibility and accounting", () => {
  let result: SweepResult;
  before(function () {
    this.timeout(10_000);
    result = sweep(12);
  });
  it("covers every one of the 72 configurations and the requested number of games", () => {
    assert.equal(result.totalCells, 72);
    assert.equal(result.totalGames, 864);
    assert.equal(result.gamesPerCell, 12);
    assert.equal(new Set(result.cells.map((c) => JSON.stringify([c.rules, c.policy]))).size, 72);
    assert.equal(result.seedHex, "0x1262026");
    assert.ok(result.cells.every((c) => c.rules.lives === 3));
  });
  it("counts scores, threshold attainment, wins and zero life-loss correctly for each cell", () => {
    for (const c of result.cells) {
      const counts = Object.entries(c.scoreDistribution);
      assert.equal(
        counts.reduce((n, [, count]) => n + count, 0),
        12,
      );
      assert.equal(c.meanScore, counts.reduce((n, [score, count]) => n + Number(score) * count, 0) / 12);
      const atLeast =
        (counts.filter(([score]) => Number(score) >= c.rules.winScore).reduce((n, [, count]) => n + count, 0) * 100) /
        12;
      assert.equal(c.atLeastWinScorePercent, atLeast);
      assert.equal(c.winPercent, atLeast);
      assert.equal(c.lifeLossPercent, 0);
      assert.ok(c.meanDiscards >= 0 && c.meanDiscards <= c.rules.turns);
    }
  });
  it("changes only the outcome when winScore changes, not decisions or scores", () => {
    for (const c of result.cells) {
      const peers = result.cells.filter(
        (p) =>
          p.rules.turns === c.rules.turns &&
          p.rules.maxTokens === c.rules.maxTokens &&
          JSON.stringify(p.policy) === JSON.stringify(c.policy),
      );
      assert.equal(peers.length, 3);
      for (const peer of peers) {
        assert.deepEqual(peer.scoreDistribution, c.scoreDistribution);
        assert.equal(peer.meanDiscards, c.meanDiscards);
        assert.equal(peer.meanHints, c.meanHints);
      }
    }
  });
  it("reproduces the entire sweep, including recommendation order", function () {
    this.timeout(10_000);
    assert.deepEqual(sweep(12), result);
  });
  it("renders all threshold rates in an eight-row compact table", () => {
    assert.equal(compactTable(result).split("\n").length, 10);
    const missing = { ...result, cells: result.cells.slice(1) };
    assert.throws(() => compactTable(missing), /Incomplete sweep/);
  });
  it("prefers short configurations satisfying both risk targets and flags a missing match", () => {
    const cells: SweepCell[] = [];
    for (const turns of [14, 16, 18])
      for (const policy of [
        { type: "standard" as const },
        { type: "risk" as const, riskThreshold: 0.5 },
        { type: "risk" as const, riskThreshold: 0.4 },
      ]) {
        const rules: Rules = { turns, winScore: 3, maxTokens: 4, lives: 3 };
        cells.push({
          rules,
          policy,
          meanScore: 3,
          atLeastWinScorePercent: 60,
          winPercent: policy.type === "standard" ? 45 : 65,
          lifeLossPercent: 0,
          meanDiscards: 4,
          meanHints: 4,
          scoreDistribution: {},
        });
      }
    const selected = recommend(cells);
    assert.deepEqual(
      selected.map((c) => c.rules.turns),
      [14, 16],
    );
    assert.ok(selected.every((c) => c.meetsTarget));
    const unmatched = recommend(cells.map((c) => ({ ...c, winPercent: 1 })));
    assert.ok(unmatched.every((c) => !c.meetsTarget));
  });
});
