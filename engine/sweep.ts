import { writeFileSync } from "node:fs";
import { DEFAULT_RULES, type Rules } from "./game";
import { simulate, type PolicyConfig } from "./sim";

export const SWEEP_SEED = 0x1262026;
export const SWEEP_GAMES = 10_000;
export const SWEEP_TURNS = [12, 14, 16, 18] as const;
export const SWEEP_WIN_SCORES = [2, 3, 4] as const;
export const SWEEP_MAX_TOKENS = [3, 4] as const;
export const SWEEP_POLICIES: readonly PolicyConfig[] = [
  { type: "standard" },
  { type: "risk", riskThreshold: 0.5 },
  { type: "risk", riskThreshold: 0.4 },
];
export interface SweepCell {
  rules: Rules;
  policy: PolicyConfig;
  meanScore: number;
  atLeastWinScorePercent: number;
  winPercent: number;
  lifeLossPercent: number;
  meanDiscards: number;
  meanHints: number;
  scoreDistribution: Record<string, number>;
}
export interface Recommendation {
  rules: Rules;
  standardWinPercent: number;
  risk05WinPercent: number;
  risk04WinPercent: number;
  thresholdsMeetingTarget: number[];
  meetsTarget: boolean;
}
export interface SweepResult {
  seed: number;
  seedHex: string;
  gamesPerCell: number;
  totalCells: number;
  totalGames: number;
  defaults: Rules;
  methodology: string;
  cells: SweepCell[];
  recommendations: Recommendation[];
}
function hasPolicy(cell: SweepCell, policy: PolicyConfig): boolean {
  return (
    cell.policy.type === policy.type &&
    (cell.policy.type === "standard" || (policy.type === "risk" && cell.policy.riskThreshold === policy.riskThreshold))
  );
}
export function recommend(cells: readonly SweepCell[]): Recommendation[] {
  const candidates = cells
    .filter((c) => c.policy.type === "standard")
    .map((standard) => {
      const risks = [0.5, 0.4].map((riskThreshold) => {
        const cell = cells.find(
          (c) =>
            c.rules.turns === standard.rules.turns &&
            c.rules.winScore === standard.rules.winScore &&
            c.rules.maxTokens === standard.rules.maxTokens &&
            c.rules.lives === standard.rules.lives &&
            hasPolicy(c, { type: "risk", riskThreshold }),
        );
        if (!cell) throw new Error("Incomplete policy comparison");
        return cell;
      });
      const thresholdsMeetingTarget = risks
        .filter((c) => c.winPercent >= 55 && c.winPercent <= 75)
        .map((c) => (c.policy as Extract<PolicyConfig, { type: "risk" }>).riskThreshold);
      return {
        rules: standard.rules,
        standardWinPercent: standard.winPercent,
        risk05WinPercent: risks[0].winPercent,
        risk04WinPercent: risks[1].winPercent,
        thresholdsMeetingTarget,
        meetsTarget: standard.winPercent >= 35 && standard.winPercent <= 55 && thresholdsMeetingTarget.length > 0,
      };
    });
  const qualified = candidates.filter((c) => c.meetsTarget);
  const pool = qualified.length ? qualified : candidates;
  const distance = (c: Recommendation) =>
    Math.abs(c.standardWinPercent - 45) + Math.abs(c.risk05WinPercent - 65) + Math.abs(c.risk04WinPercent - 65);
  // Prefer <=16 turns; then both risk variants in range; then shortest and closest to band centers.
  return [...pool]
    .sort(
      (a, b) =>
        Number(a.rules.turns > 16) - Number(b.rules.turns > 16) ||
        b.thresholdsMeetingTarget.length - a.thresholdsMeetingTarget.length ||
        a.rules.turns - b.rules.turns ||
        distance(a) - distance(b) ||
        a.rules.maxTokens - b.rules.maxTokens,
    )
    .slice(0, 2);
}
export function sweep(
  gamesPerCell = SWEEP_GAMES,
  seed = SWEEP_SEED,
  onCell?: (completed: number, cell: SweepCell) => void,
): SweepResult {
  const cells: SweepCell[] = [];
  for (const turns of SWEEP_TURNS)
    for (const maxTokens of SWEEP_MAX_TOKENS) {
      for (const winScore of SWEEP_WIN_SCORES)
        for (const policy of SWEEP_POLICIES) {
          const result = simulate(gamesPerCell, seed, { rules: { turns, winScore, maxTokens }, policy });
          const cell: SweepCell = {
            rules: result.rules,
            policy,
            meanScore: result.meanScore,
            atLeastWinScorePercent: result.atLeastWinScorePercent,
            winPercent: result.winPercent,
            lifeLossPercent: result.lifeLossPercent,
            meanDiscards: result.meanDiscards,
            meanHints: result.meanHints,
            scoreDistribution: result.scoreDistribution,
          };
          cells.push(cell);
          onCell?.(cells.length, cell);
        }
    }
  return {
    seed,
    seedHex: `0x${seed.toString(16)}`,
    gamesPerCell,
    totalCells: cells.length,
    totalGames: cells.length * gamesPerCell,
    defaults: DEFAULT_RULES,
    methodology:
      "Each cell resets the same master mulberry32 stream; both players use the named policy. " +
      "Win requires lives>0 and score>=winScore at the turn limit; zero lives loses immediately. " +
      "Risk replaces only fallback Discard; highest playable probability, ties slot 0, lives>=2. " +
      "Score, hints, discards and life loss are invariant across winScore; no early score-based stop.",
    cells,
    recommendations: recommend(cells),
  };
}
/** Eight rows summarize all 72 cells. Only winPercent depends on winScore. */
export function compactTable(result: SweepResult): string {
  const lines = ["| T | K | Chuẩn | Risk .5 | Risk .4 |", "| --- | --- | --- | --- | --- |"];
  for (const turns of SWEEP_TURNS)
    for (const maxTokens of SWEEP_MAX_TOKENS) {
      const entries = SWEEP_POLICIES.map((policy) => {
        const cells = SWEEP_WIN_SCORES.map((winScore) => {
          const cell = result.cells.find(
            (c) =>
              c.rules.turns === turns &&
              c.rules.maxTokens === maxTokens &&
              c.rules.winScore === winScore &&
              hasPolicy(c, policy),
          );
          if (!cell) throw new Error("Incomplete sweep table");
          return cell;
        });
        const [base] = cells;
        if (
          cells.some(
            (c) =>
              c.meanScore !== base.meanScore ||
              c.lifeLossPercent !== base.lifeLossPercent ||
              c.meanDiscards !== base.meanDiscards,
          )
        )
          throw new Error("Cannot collapse non-identical simulations");
        return `${base.meanScore.toFixed(2)};${cells.map((c) => c.winPercent.toFixed(2)).join("/")};${base.lifeLossPercent.toFixed(2)};${base.meanDiscards.toFixed(2)}`;
      });
      lines.push(`| ${turns} | ${maxTokens} | ${entries.join(" | ")} |`);
    }
  return lines.join("\n");
}
if (require.main === module) {
  const result = sweep(SWEEP_GAMES, SWEEP_SEED, (completed, cell) => {
    if (completed % 9 === 0)
      console.log(`Completed ${completed}/72 cells (turns=${cell.rules.turns}, maxTokens=${cell.rules.maxTokens})`);
  });
  writeFileSync("evidence/sweep.json", JSON.stringify(result, null, 2) + "\n");
  console.log(compactTable(result));
  console.log(JSON.stringify(result.recommendations, null, 2));
}
