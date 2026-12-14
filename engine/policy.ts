import {
  type Candidates,
  type Hand,
  type Hint,
  type PublicState,
  type Rules,
  type Slot,
  matchesHint,
  narrow,
  playable,
  validateHint,
  DEFAULT_RULES,
} from "./game";

/** Only own candidates and visible partner cards enter the policy. Never own cards. */
export interface Knowledge {
  own: Hand<Candidates>;
  partner: Hand<Candidates>;
  partnerCards: Hand<number>;
}
export type Decision = { type: "Play" | "Discard"; slot: Slot } | ({ type: "Hint" } & Hint);
export type Policy = (knowledge: Knowledge, state: PublicState, rules?: Rules) => Decision;
/** Uniform candidates, with replacement: no finite-deck card counting. */
export const playableProbability = (cards: Candidates, state: PublicState): number =>
  cards.filter((c) => playable(c, state)).length / cards.length;
export const HINTS: readonly Hint[] = [
  { byColor: true, value: 0 },
  { byColor: true, value: 1 },
  { byColor: true, value: 2 },
  { byColor: true, value: 3 },
  { byColor: false, value: 1 },
  { byColor: false, value: 2 },
];
function certainty(cards: Candidates, state: PublicState): "play" | "dead" | "unknown" {
  if (cards.length === 0) throw new Error("Empty candidates");
  if (cards.every((c) => playable(c, state))) return "play";
  if (cards.every((c) => !playable(c, state))) return "dead";
  return "unknown";
}
export function decide(knowledge: Knowledge, state: PublicState, rules: Rules = DEFAULT_RULES): Decision {
  if (state.status !== "Active") throw new Error("Policy requires Active state");
  if (
    !Number.isInteger(state.turn) ||
    state.turn < 0 ||
    state.turn >= rules.turns ||
    !Number.isInteger(state.tokens) ||
    state.tokens < 0 ||
    state.tokens > rules.maxTokens
  ) {
    throw new Error("State outside configured rules");
  }
  // winScore changes the outcome at the turn limit, never the standard action priority.
  for (const cards of [...knowledge.own, ...knowledge.partner]) {
    if (!cards.length || cards.some((c) => !Number.isInteger(c) || c < 0 || c > 7))
      throw new Error("Invalid candidates");
  }
  for (const slot of [0, 1] as const) {
    if (certainty(knowledge.own[slot], state) === "play") return { type: "Play", slot };
  }
  if (state.tokens > 0) {
    // Deterministic ties: maximize newly certain playable slots, then unplayable slots,
    // then HINTS order (colors 0..3, ranks 1..2). Negative/zero-match hints are legal.
    let best: { hint: Hint; plays: number; dead: number } | undefined;
    for (const hint of HINTS) {
      validateHint(hint);
      let plays = 0,
        dead = 0;
      for (const slot of [0, 1] as const) {
        const before = certainty(knowledge.partner[slot], state);
        const after = certainty(
          narrow(knowledge.partner[slot], hint, matchesHint(knowledge.partnerCards[slot], hint)),
          state,
        );
        if (before === "unknown" && after === "play") plays++;
        if (before === "unknown" && after === "dead") dead++;
      }
      if ((plays || dead) && (!best || plays > best.plays || (plays === best.plays && dead > best.dead))) {
        best = { hint, plays, dead };
      }
    }
    if (best) return { type: "Hint", ...best.hint };
  }
  return {
    type: "Discard",
    slot: playableProbability(knowledge.own[1], state) < playableProbability(knowledge.own[0], state) ? 1 : 0,
  };
}

/** Preserve standard Play/Hint priority. Only replace a fallback Discard with a calculated risk. */
export function riskPolicy(
  knowledge: Knowledge,
  state: PublicState,
  riskThreshold = 0.5,
  rules: Rules = DEFAULT_RULES,
): Decision {
  if (!Number.isFinite(riskThreshold) || riskThreshold < 0 || riskThreshold > 1)
    throw new Error("Invalid risk threshold");
  const standard = decide(knowledge, state, rules);
  if (standard.type !== "Discard" || state.lives < 2) return standard;
  const probabilities = knowledge.own.map((cards) => playableProbability(cards, state));
  const slot: Slot = probabilities[1] > probabilities[0] ? 1 : 0;
  return probabilities[slot] >= riskThreshold ? { type: "Play", slot } : standard;
}

/**
 * On the last shared turn a hint can never be used by anyone, so it only wastes the move. Play the likeliest card if a life can be
 * spared, otherwise discard. Used by Wick and the Practice teammate (an agent playtest saw Wick hint on the final turn).
 */
export function finalTurnGuard(
  decision: Decision,
  knowledge: Knowledge,
  state: PublicState,
  rules: Rules = DEFAULT_RULES,
): Decision {
  if (decision.type !== "Hint" || state.turn !== rules.turns - 1) return decision;
  const p = knowledge.own.map((cards) => playableProbability(cards, state));
  const slot: Slot = p[1] > p[0] ? 1 : 0;
  return state.lives >= 2 && p[slot] > 0 ? { type: "Play", slot } : { type: "Discard", slot };
}
