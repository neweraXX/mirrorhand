/** Mirrorhand rules. No chain, SDK, clock, or ambient randomness. */
export type Player = 0 | 1;
export type Slot = 0 | 1;
export type Hand<T> = [T, T];
export type Candidates = readonly number[];
export type Status = "WaitAccept" | "Active" | "Pending" | "Ended" | "Aborted";
export type Outcome = "None" | "Win" | "Lose";
export interface PublicState {
  status: Status;
  outcome: Outcome;
  turn: number;
  lives: number;
  tokens: number;
  score: number;
  fireworks: [number, number, number, number];
}
export interface Hint {
  byColor: boolean;
  value: number;
}
export interface SlotHint extends Hint {
  matches: boolean;
}
export interface Rules {
  readonly turns: number;
  readonly winScore: number;
  readonly maxTokens: number;
  readonly lives: number;
}
export const DEFAULT_RULES: Rules = Object.freeze({ turns: 14, winScore: 3, maxTokens: 4, lives: 3 });
export function resolveRules(overrides: Partial<Rules> = {}): Rules {
  const rules = { ...DEFAULT_RULES, ...overrides };
  if (
    !Number.isSafeInteger(rules.turns) ||
    rules.turns < 1 ||
    !Number.isSafeInteger(rules.winScore) ||
    rules.winScore < 1 ||
    rules.winScore > 8 ||
    !Number.isSafeInteger(rules.maxTokens) ||
    rules.maxTokens < 0 ||
    !Number.isSafeInteger(rules.lives) ||
    rules.lives < 1
  )
    throw new Error("Invalid rules");
  return rules;
}
export interface GameState extends PublicState {
  readonly rules: Rules;
  hands: [Hand<number>, Hand<number>];
  knowledge: [Hand<Candidates>, Hand<Candidates>];
  hints: [Hand<SlotHint | null>, Hand<SlotHint | null>];
  slotVersions: [Hand<number>, Hand<number>];
  rng: number;
  deadline: number;
  windows: { accept: number; turn: number; pending: number };
}
export const ALL_CARDS: Candidates = Object.freeze(Array.from({ length: 8 }, (_, i) => i));
export const freshKnowledge = (): Hand<Candidates> => [[...ALL_CARDS], [...ALL_CARDS]];
export const color = (card: number): number => card >> 1;
export const rank = (card: number): number => (card & 1) + 1;
export const playable = (card: number, state: Pick<PublicState, "fireworks">): boolean =>
  rank(card) === state.fireworks[color(card)] + 1;
export const matchesHint = (card: number, hint: Hint): boolean =>
  (hint.byColor ? color(card) : rank(card)) === hint.value;
export function validateHint(hint: Hint): void {
  if (
    typeof hint.byColor !== "boolean" ||
    !Number.isInteger(hint.value) ||
    hint.value < (hint.byColor ? 0 : 1) ||
    hint.value > (hint.byColor ? 3 : 2)
  ) {
    throw new Error("Invalid hint");
  }
}
export function narrow(candidates: Candidates, hint: Hint, matches: boolean): Candidates {
  validateHint(hint);
  return candidates.filter((card) => matchesHint(card, hint) === matches);
}
/** One mulberry32 step; explicit state makes transitions reproducible and immutable. */
export function mulberry32(state: number): { state: number; value: number } {
  const next = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(next ^ (next >>> 15), next | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { state: next, value: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
}
function draw(state: GameState): number {
  const next = mulberry32(state.rng);
  state.rng = next.state;
  return Math.floor(next.value * 8);
}
export function newWaitingGame(seed: number, now = 0, overrides: Partial<Rules> = {}): GameState {
  const rules = resolveRules(overrides);
  return {
    rules,
    status: "WaitAccept",
    outcome: "None",
    turn: 0,
    lives: rules.lives,
    tokens: rules.maxTokens,
    score: 0,
    fireworks: [0, 0, 0, 0],
    hands: [
      [0, 0],
      [0, 0],
    ],
    knowledge: [freshKnowledge(), freshKnowledge()],
    hints: [
      [null, null],
      [null, null],
    ],
    slotVersions: [
      [0, 0],
      [0, 0],
    ],
    rng: seed >>> 0,
    deadline: now + 900,
    windows: { accept: 900, turn: 600, pending: 300 },
  };
}
export function acceptGame(game: GameState, player: Player, now = 0): GameState {
  if (game.status !== "WaitAccept" || player !== 1 || now > game.deadline) throw new Error("Cannot accept");
  const next = structuredClone(game);
  next.status = "Active";
  next.hands = [
    [draw(next), draw(next)],
    [draw(next), draw(next)],
  ];
  next.deadline = now + next.windows.turn;
  return next;
}
export const newGame = (seed: number, rules: Partial<Rules> = {}): GameState =>
  acceptGame(newWaitingGame(seed, 0, rules), 1);
export const isOver = (game: PublicState): boolean => game.status === "Ended" || game.status === "Aborted";
export function publicState(game: PublicState): PublicState {
  const { status, outcome, turn, lives, tokens, score, fireworks } = game;
  return { status, outcome, turn, lives, tokens, score, fireworks: [...fireworks] };
}
function active(game: GameState, player: Player): void {
  if (game.status !== "Active" || player !== game.turn % 2) throw new Error("Not active player's turn");
}
function finish(next: GameState, now: number): GameState {
  next.turn++;
  next.deadline = now + next.windows.turn;
  if (next.lives === 0 || next.turn === next.rules.turns) {
    next.status = "Ended";
    next.outcome = next.lives > 0 && next.score >= next.rules.winScore ? "Win" : "Lose";
  }
  return next;
}
export function applyHint(game: GameState, player: Player, hint: Hint, now = 0): GameState {
  active(game, player);
  validateHint(hint);
  if (game.tokens === 0) throw new Error("No hint tokens");
  const next = structuredClone(game);
  const receiver = (1 - player) as Player;
  for (const slot of [0, 1] as const) {
    const matches = matchesHint(game.hands[receiver][slot], hint);
    next.hints[receiver][slot] = { ...hint, matches };
    next.knowledge[receiver][slot] = narrow(game.knowledge[receiver][slot], hint, matches);
  }
  next.tokens--;
  return finish(next, now);
}
function replace(game: GameState, player: Player, slot: Slot, play: boolean, now: number): GameState {
  active(game, player);
  if (slot !== 0 && slot !== 1) throw new Error("Invalid slot");
  const next = structuredClone(game);
  const card = game.hands[player][slot];
  if (play) {
    if (playable(card, game)) {
      next.fireworks[color(card)]++;
      next.score++;
    } else next.lives--;
  } else next.tokens = Math.min(next.rules.maxTokens, next.tokens + 1);
  next.hands[player][slot] = draw(next);
  next.knowledge[player][slot] = [...ALL_CARDS];
  next.hints[player][slot] = null;
  next.slotVersions[player][slot]++;
  return finish(next, now);
}
/** Atomic declare+resolve; pending proof mechanics belong to the chain adapter. */
export const applyPlay = (game: GameState, player: Player, slot: Slot, now = 0): GameState =>
  replace(game, player, slot, true, now);
export const applyDiscard = (game: GameState, player: Player, slot: Slot, now = 0): GameState =>
  replace(game, player, slot, false, now);
export function claimTimeout(game: GameState, now: number): GameState {
  if (!["WaitAccept", "Active", "Pending"].includes(game.status) || now <= game.deadline) {
    throw new Error("Timeout unavailable");
  }
  return { ...structuredClone(game), status: "Aborted" };
}
