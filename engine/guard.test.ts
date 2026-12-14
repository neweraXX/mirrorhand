import assert from "node:assert/strict";
import { finalTurnGuard, type Knowledge } from "./policy";
import { DEFAULT_RULES, freshKnowledge, newWaitingGame } from "./game";

describe("finalTurnGuard", () => {
  const knowledge = (): Knowledge => ({ own: freshKnowledge(), partner: freshKnowledge(), partnerCards: [0, 1] });
  const state = (turn: number, lives = 3) => ({ ...newWaitingGame(1), status: "Active" as const, turn, lives });
  it("replaces a hint on the very last turn and keeps it earlier", () => {
    const hint = { type: "Hint" as const, byColor: false, value: 1 };
    const last = finalTurnGuard(hint, knowledge(), state(DEFAULT_RULES.turns - 1) as never);
    assert.notEqual(last.type, "Hint");
    assert.deepEqual(finalTurnGuard(hint, knowledge(), state(DEFAULT_RULES.turns - 2) as never), hint);
  });
  it("never replaces a non-hint decision", () => {
    const play = { type: "Play" as const, slot: 0 as const };
    assert.deepEqual(finalTurnGuard(play, knowledge(), state(DEFAULT_RULES.turns - 1) as never), play);
  });
  it("discards instead of risking the last life", () => {
    const hint = { type: "Hint" as const, byColor: true, value: 0 };
    assert.equal(finalTurnGuard(hint, knowledge(), state(DEFAULT_RULES.turns - 1, 1) as never).type, "Discard");
  });
});
