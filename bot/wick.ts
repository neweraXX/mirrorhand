import {
  freshKnowledge,
  narrow,
  matchesHint,
  resolveRules,
  type Hand,
  type Hint,
  type PublicState,
  type Slot,
  type Rules,
} from "../engine/game";
import { finalTurnGuard, riskPolicy, type Knowledge } from "../engine/policy";
import { perspective, sameAddress } from "./roles";
import { checkAbort } from "./async";
import type { OperationContext } from "./telemetry";

export interface GameView extends Omit<PublicState, "status"> {
  status: PublicState["status"] | "None";
  creator: string;
  partner: string;
  deadline: number;
}
export interface Pending {
  owner: string;
  slot: Slot;
  action: 0 | 1;
  handle: string;
  slotVersion: number;
}
export type HistoryEvent =
  | ({ type: "Hint"; receiver: string; handles?: Hand<string> } & Hint)
  | { type: "Replace"; owner: string; slot: Slot };
export interface Snapshot {
  game: GameView;
  pending?: Pending;
  /** Ordered from creation, including hints from before this process started. */
  history: HistoryEvent[];
  /** The other participant's cards, in either role; never Wick's own card handles. */
  partnerHandles?: Hand<string>;
}
export interface Chain {
  readonly address: string;
  readRules(context?: OperationContext): Promise<Rules>;
  now(context?: OperationContext): Promise<number>;
  nextGameId(context?: OperationContext): Promise<bigint>;
  read(id: bigint, forDecision?: boolean, context?: OperationContext): Promise<Snapshot>;
  decryptCard(handle: string, context?: OperationContext): Promise<number>;
  decryptHint(handle: string, context?: OperationContext): Promise<boolean>;
  decryptPublic(handle: string, context?: OperationContext): Promise<{ card: number; proof: string }>;
  accept(id: bigint, context?: OperationContext): Promise<void>;
  hint(id: bigint, hint: Hint, context?: OperationContext): Promise<void>;
  declare(id: bigint, slot: Slot, action: 0 | 1, context?: OperationContext): Promise<void>;
  resolve(id: bigint, card: number, proof: string, context?: OperationContext): Promise<void>;
  claimTimeout(id: bigint, context?: OperationContext): Promise<void>;
}
const same = sameAddress;
const live = (g: GameView): boolean => g.status === "Active" || g.status === "Pending";
export interface Health {
  online: boolean;
  activeGames: number;
  address: string;
}
export class Wick {
  // Instance-private plaintext cache; no API or logger receives its values.
  #cards = new Map<string, number>();
  #hints = new Map<string, boolean>();
  #busy = false;
  #health: Health;
  #rules?: Rules;
  constructor(
    private readonly chain: Chain,
    private readonly maxGames = 3,
    private readonly log: (code: string) => void = () => {},
    /** 1 = standard (only certain plays); production Wick uses 0.5 so a hinted card is played when it is >=50% likely playable. */
    private readonly riskThreshold: number = 1,
  ) {
    if (!Number.isInteger(maxGames) || maxGames < 1 || maxGames > 3) throw new Error("Invalid Wick game limit");
    this.#health = { online: false, activeGames: 0, address: chain.address };
  }
  health(): Health {
    return { ...this.#health };
  }
  offline(): void {
    this.#health.online = false;
  }
  async #card(handle: string, context: OperationContext): Promise<number> {
    if (!this.#cards.has(handle)) this.#cards.set(handle, await this.chain.decryptCard(handle, context));
    return this.#cards.get(handle)!;
  }
  async #match(handle: string, context: OperationContext): Promise<boolean> {
    if (!this.#hints.has(handle)) this.#hints.set(handle, await this.chain.decryptHint(handle, context));
    return this.#hints.get(handle)!;
  }
  async #knowledge(snapshot: Snapshot, context: OperationContext): Promise<Knowledge> {
    if (!snapshot.partnerHandles) throw new Error("Missing partner handles");
    const partnerCards: Hand<number> = [
      await this.#card(snapshot.partnerHandles[0], context),
      await this.#card(snapshot.partnerHandles[1], context),
    ];
    const own = freshKnowledge(),
      partner = freshKnowledge();
    // Skip old hints for replaced cards, even if those old handles are no longer decryptable.
    const lastOwn: Hand<number> = [-1, -1],
      lastPartner: Hand<number> = [-1, -1];
    snapshot.history.forEach((event, i) => {
      if (event.type === "Replace") (same(event.owner, this.chain.address) ? lastOwn : lastPartner)[event.slot] = i;
    });
    for (let i = 0; i < snapshot.history.length; i++) {
      const event = snapshot.history[i];
      if (event.type !== "Hint") continue;
      const forUs = same(event.receiver, this.chain.address);
      for (const slot of [0, 1] as const) {
        if (i <= (forUs ? lastOwn : lastPartner)[slot]) continue;
        if (forUs) {
          // Missing historical handles are deliberately ignored, never guessed.
          if (event.handles) own[slot] = narrow(own[slot], event, await this.#match(event.handles[slot], context));
        } else partner[slot] = narrow(partner[slot], event, matchesHint(partnerCards[slot], event));
      }
    }
    return { own, partner, partnerCards };
  }
  /** Full chain recovery on every sweep; no disk checkpoint or plaintext persistence. */
  async tick(options: { gameIds?: readonly bigint[]; signal?: AbortSignal } = {}): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    try {
      checkAbort(options.signal);
      // One successful read per bot startup, before any scan or write; never guess chain parameters.
      this.#rules ??= Object.freeze(resolveRules(await this.chain.readRules({ signal: options.signal })));
      const nextId = await this.chain.nextGameId({ signal: options.signal });
      const entries: [bigint, Snapshot][] = [];
      for (let id = 1n; id < nextId; id++) {
        checkAbort(options.signal);
        entries.push([id, await this.chain.read(id, false, { gameId: id, signal: options.signal })]);
      }
      const engaged = (g: GameView) =>
        perspective(g, this.chain.address) &&
        (live(g) || (g.status === "WaitAccept" && same(g.creator, this.chain.address)));
      let activeGames = entries.filter(([, s]) => engaged(s.game)).length;
      let healthy = true;
      for (const [id, snapshot] of entries) {
        checkAbort(options.signal);
        if (options.gameIds && !options.gameIds.includes(id)) continue;
        const context: OperationContext = { gameId: id, signal: options.signal };
        const game = snapshot.game;
        const view = perspective(game, this.chain.address);
        try {
          // Any account may abort/resolve. Also help unrelated player games.
          const expired = (await this.chain.now(context)) > game.deadline;
          checkAbort(options.signal);
          if (expired && ["WaitAccept", "Active", "Pending"].includes(game.status)) {
            await this.chain.claimTimeout(id, context);
            if (engaged(game)) activeGames--;
          } else if (game.status === "Pending") {
            if (!snapshot.pending) throw new Error("Missing pending");
            const { card, proof } = await this.chain.decryptPublic(snapshot.pending.handle, context);
            const now = await this.chain.now(context);
            checkAbort(options.signal);
            if (now > game.deadline) await this.chain.claimTimeout(id, context);
            else await this.chain.resolve(id, card, proof, context);
          } else if (view) {
            if (game.status === "WaitAccept" && view.role === 1 && activeGames < this.maxGames) {
              await this.chain.accept(id, context);
              activeGames++;
            } else if (game.status === "Active" && game.turn % 2 === view.role) {
              const current = await this.chain.read(id, true, context);
              if (current.game.status !== "Active" || current.game.turn !== game.turn) continue;
              const knowledge = await this.#knowledge(current, context);
              // ACL propagation can consume time; check the deadline again before sending.
              const now = await this.chain.now(context);
              checkAbort(options.signal);
              if (now > current.game.deadline) await this.chain.claimTimeout(id, context);
              else {
                const state = { ...current.game, status: "Active" as const };
                const decision = finalTurnGuard(riskPolicy(knowledge, state, this.riskThreshold, this.#rules), knowledge, state, this.#rules);
                if (decision.type === "Hint") await this.chain.hint(id, decision, context);
                else await this.chain.declare(id, decision.slot, decision.type === "Play" ? 0 : 1, context);
              }
            }
          }
        } catch {
          healthy = false;
          // Never forward SDK/RPC errors: libraries can include keys, URLs or plaintext.
          this.log("wick_game_operation_failed");
        }
      }
      // Recount confirmed chain state: resolves and timeouts can end games in this tick.
      let count = 0;
      for (const [id] of entries) {
        checkAbort(options.signal);
        const { game } = await this.chain.read(id, false, { gameId: id, signal: options.signal });
        if (perspective(game, this.chain.address) && live(game)) count++;
      }
      this.#health = { ...this.#health, online: healthy, activeGames: count };
    } catch {
      this.#health.online = false;
      this.log("wick_scan_failed");
    } finally {
      // Bound private caches to the sweep lifetime, including failures.
      this.#cards.clear();
      this.#hints.clear();
      this.#busy = false;
    }
  }
}

if (require.main === module) {
  // Keep SDK/network imports outside the pure core and fake-chain unit tests.
  void import("./runtime")
    .then(({ run }) => run())
    .catch(() => {
      console.error("wick_start_failed");
      process.exitCode = 1;
    });
}
