import { ALL_CARDS, applyDiscard, applyHint, color, newGame, newWaitingGame, rank } from '@engine/game';

// The engine currently exports no rule constants. Probe its pure transitions rather
// than duplicating contract numbers in the UI. Replace with exports when available.
const initial = newWaitingGame(1);
const hinted = applyHint(newGame(1), 0, { byColor: true, value: color(ALL_CARDS[0]) });
let last = newGame(1);
while (last.status === 'Active') last = applyDiscard(last, (last.turn % 2) as 0 | 1, 0);
let winScore = 0;
while (winScore <= ALL_CARDS.length) {
  const candidate = { ...newGame(1), turn: last.turn - 1, score: winScore };
  if (applyDiscard(candidate, (candidate.turn % 2) as 0 | 1, 0).outcome === 'Win') break;
  winScore++;
}
export const RULES = {
  turns: last.turn, winScore, lives: initial.lives, tokens: initial.tokens, maxTokens: last.tokens, hintCost: initial.tokens - hinted.tokens,
  maxScore: ALL_CARDS.length, ranks: [...new Set(ALL_CARDS.map(rank))],
  colors: [...new Set(ALL_CARDS.map(color))], slots: initial.hands[0].map((_, i) => i as 0 | 1),
};
export const SUITS = [
  { name: 'Coral', letter: 'C', shape: '◆', className: 'coral' },
  { name: 'Amber', letter: 'A', shape: '●', className: 'amber' },
  { name: 'Teal', letter: 'T', shape: '▲', className: 'teal' },
  { name: 'Blue', letter: 'B', shape: '■', className: 'blue' },
];
export const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
export const sameAddress = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
