import { toBeHex, zeroPadValue, type Log } from "ethers";
import { contractInterface } from "./contract";
import { action, integer, outcome, status } from "./values";
import type { GameEvent } from "./types";

export const EVENT_NAMES = ["GameCreated", "GameAccepted", "Hinted", "Declared", "Resolved", "GameEnded", "Aborted"] as const;
export function eventFilter(id: bigint): (string | string[])[] {
  return [EVENT_NAMES.map((name) => contractInterface.getEvent(name)!.topicHash), zeroPadValue(toBeHex(id), 32)];
}
export type PublicLog = Pick<Log, "topics" | "data" | "transactionHash" | "blockNumber" | "index">;
export function parseEvent(log: PublicLog): GameEvent | null {
  const parsed = contractInterface.parseLog({ topics: [...log.topics], data: log.data });
  if (!parsed) return null;
  const a = parsed.args;
  const base = { id: BigInt(a[0]), tx: log.transactionHash, block: log.blockNumber };
  switch (parsed.name) {
    case "GameCreated": return { ...base, kind: parsed.name, creator: a[1], partner: a[2] };
    case "GameAccepted": return { ...base, kind: parsed.name };
    case "Hinted": return { ...base, kind: parsed.name, giver: a[1], receiver: a[2], byColor: a[3], value: integer(a[4]), tokensLeft: integer(a[5]), turn: integer(a[6]) };
    case "Declared": return { ...base, kind: parsed.name, player: a[1], slot: integer(a[2]), action: action(a[3]) };
    case "Resolved": return { ...base, kind: parsed.name, player: a[1], slot: integer(a[2]), action: action(a[3]), card: integer(a[4]), success: a[5], score: integer(a[6]), lives: integer(a[7]), tokens: integer(a[8]), turn: integer(a[9]) };
    case "GameEnded": return { ...base, kind: parsed.name, outcome: outcome(a[1]), score: integer(a[2]), lives: integer(a[3]) };
    case "Aborted": return { ...base, kind: parsed.name, by: a[1], from: status(a[2]) };
    default: return null;
  }
}
export function orderedEvents(logs: readonly PublicLog[]): GameEvent[] {
  return [...logs].sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index)
    .flatMap((log) => { const event = parseEvent(log); return event ? [event] : []; });
}

/** Serial polls: failed reads keep the cursor, unsubscribe suppresses in-flight callbacks. */
export function pollEvents(
  fromBlock: number,
  head: () => Promise<number>,
  read: (from: number, to: number) => Promise<GameEvent[]>,
  receive: (event: GameEvent) => void,
  intervalMs = 4_000,
): () => void {
  let active = true;
  let next = fromBlock;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async (): Promise<void> => {
    try {
      const to = await head();
      if (!active) return;
      if (to >= next) {
        const events = await read(next, to);
        if (!active) return;
        next = to + 1;
        for (const event of events) {
          if (!active) break;
          // A consumer exception must not duplicate delivery or stop the poller.
          try { receive(event); } catch { /* Consumer owns its rendering errors. */ }
        }
      }
    } catch { /* Transient RPC failure: retry the same range on the next poll. */ }
    finally { if (active) timer = setTimeout(() => { void poll(); }, intervalMs); }
  };
  void poll();
  return () => { active = false; clearTimeout(timer); };
}
