import type { ActionKind, GameView, Outcome, PendingView, Status } from "./types";

export function integer(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "bigint") throw new Error("Invalid numeric response");
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid numeric response");
  return n;
}
function enumeration<T extends string>(value: unknown, choices: readonly T[]): T {
  const result = choices[integer(value)];
  if (result === undefined) throw new Error("Unknown contract enum");
  return result;
}
export const status = (v: unknown): Status => enumeration(v, ["None", "WaitAccept", "Active", "Pending", "Ended", "Aborted"]);
export const outcome = (v: unknown): Outcome => enumeration(v, ["None", "Win", "Lose"]);
export const action = (v: unknown): ActionKind => enumeration(v, ["Play", "Discard"]);

// Ethers Result tuples are array-like; positional fields avoid collisions such as `from`.
export function mapGame(id: bigint, row: readonly unknown[]): GameView {
  const fireworks = row[8];
  if (!Array.isArray(fireworks) || fireworks.length !== 4) throw new Error("Invalid fireworks response");
  return {
    id, creator: String(row[0]), partner: String(row[1]), status: status(row[2]), outcome: outcome(row[3]),
    turn: integer(row[4]), lives: integer(row[5]), tokens: integer(row[6]), score: integer(row[7]),
    fireworks: fireworks.map(integer) as GameView["fireworks"], deadline: integer(row[9]),
  };
}
export function mapPending(row: readonly unknown[]): PendingView {
  return { owner: String(row[0]), slot: integer(row[1]), action: action(row[2]), handle: String(row[3]), slotVersion: integer(row[4]) };
}
export function card(value: unknown): number {
  const n = integer(value);
  if (n > 7) throw new Error("Invalid card response");
  return n;
}
export function hintBit(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (value === 0n || value === 0) return false;
  if (value === 1n || value === 1) return true;
  throw new Error("Invalid hint response");
}
export function handle(value: unknown): `0x${string}` {
  if (typeof value !== "string" || !/^0x[\da-f]{64}$/i.test(value)) throw new Error("Invalid encrypted handle");
  return value as `0x${string}`;
}
export const isZeroHandle = (value: string): boolean => BigInt(handle(value)) === 0n;
export function slot(value: number): void {
  if (value !== 0 && value !== 1) throw new Error("Slot must be 0 or 1");
}
export function actionCode(value: ActionKind): number {
  if (value !== "Play" && value !== "Discard") throw new Error("Invalid action");
  return value === "Play" ? 0 : 1;
}
