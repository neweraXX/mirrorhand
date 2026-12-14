import { writeFileSync } from "node:fs";
import {
  applyDiscard,
  applyHint,
  applyPlay,
  isOver,
  mulberry32,
  newGame,
  publicState,
  resolveRules,
  type Player,
  type Rules,
} from "./game";
import { decide, riskPolicy, type Policy } from "./policy";

export type PolicyConfig = { type: "standard" } | { type: "risk"; riskThreshold: number };
export interface SimulationOptions {
  rules?: Partial<Rules>;
  policy?: PolicyConfig;
}

export function simulate(games = 10_000, seed = 0x1262026, options: SimulationOptions = {}) {
  if (!Number.isInteger(games) || games < 1) throw new Error("Invalid game count");
  const rules = resolveRules(options.rules);
  const policy = options.policy ?? { type: "standard" };
  const choose: Policy =
    policy.type === "standard"
      ? (knowledge, state) => decide(knowledge, state, rules)
      : (knowledge, state) => riskPolicy(knowledge, state, policy.riskThreshold, rules);
  const distribution = Array<number>(9).fill(0);
  let rng = seed >>> 0,
    scores = 0,
    atLeastThree = 0,
    atLeastWinScore = 0,
    wins = 0,
    lifeLosses = 0,
    discards = 0,
    hints = 0;
  for (let i = 0; i < games; i++) {
    // One master mulberry32 stream yields a deterministic independent seed per game.
    const next = mulberry32(rng);
    rng = next.state;
    let game = newGame(Math.floor(next.value * 4294967296), rules);
    while (!isOver(game)) {
      const actor = (game.turn % 2) as Player,
        partner = (1 - actor) as Player;
      const action = choose(
        { own: game.knowledge[actor], partner: game.knowledge[partner], partnerCards: game.hands[partner] },
        publicState(game),
      );
      if (action.type === "Hint") {
        game = applyHint(game, actor, action);
        hints++;
      } else if (action.type === "Play") game = applyPlay(game, actor, action.slot);
      else {
        game = applyDiscard(game, actor, action.slot);
        discards++;
      }
    }
    distribution[game.score]++;
    scores += game.score;
    if (game.score >= 3) atLeastThree++;
    if (game.score >= rules.winScore) atLeastWinScore++;
    if (game.outcome === "Win") wins++;
    if (game.lives === 0) lifeLosses++;
  }
  return {
    games,
    seed,
    seedHex: `0x${seed.toString(16)}`,
    rng: "mulberry32; master stream seeds each game",
    rules,
    policy,
    meanScore: scores / games,
    atLeastThreePercent: (atLeastThree * 100) / games,
    atLeastWinScorePercent: (atLeastWinScore * 100) / games,
    winPercent: (wins * 100) / games,
    scoreDistribution: Object.fromEntries(distribution.map((count, score) => [score, count])),
    lifeLossPercent: (lifeLosses * 100) / games,
    meanDiscards: discards / games,
    meanHints: hints / games,
    policyTies: "most newly certain playable slots, then unplayable slots, then color 0..3 / rank 1..2; slot 0",
    baselineUnverified: { meanScore: 2.75, atLeastThreePercent: 65.65 },
    baselineDifference: { meanScore: scores / games - 2.75, percentagePoints: (atLeastThree * 100) / games - 65.65 },
  };
}
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args[0] !== undefined && args[0] !== "--risk")) throw new Error("Usage: sim.ts [--risk]");
  const risk = args[0] === "--risk";
  const result = simulate(10_000, 0x1262026, risk ? { policy: { type: "risk", riskThreshold: 0.5 } } : {});
  writeFileSync(risk ? "evidence/sim-risk.json" : "evidence/sim.json", JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result, null, 2));
}
