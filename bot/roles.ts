import type { GameView } from "./wick";
export const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
export function perspective(game: GameView, address: string): { role: 0 | 1; other: string } | undefined {
  if (sameAddress(game.creator, address)) return { role: 0, other: game.partner };
  if (sameAddress(game.partner, address)) return { role: 1, other: game.creator };
}
/** The adapter must ask only for the other player's two handles. */
export async function visibleCards(
  game: GameView,
  address: string,
  read: (owner: string, slot: 0 | 1) => Promise<string>,
): Promise<[string, string]> {
  const view = perspective(game, address);
  if (!view) throw new Error("Not a participant");
  return [await read(view.other, 0), await read(view.other, 1)];
}
