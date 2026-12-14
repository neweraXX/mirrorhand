// CONTRACT between the chain layer (src/chain/*) and the UI (src/ui/*). Keep stable.
// UI imports ONLY from "./chain/types" and the exported factory "createChainApi" in ./chain/index.
export type Status = "None" | "WaitAccept" | "Active" | "Pending" | "Ended" | "Aborted";
export type Outcome = "None" | "Win" | "Lose";
export type ActionKind = "Play" | "Discard";

export interface GameView {
  id: bigint; creator: string; partner: string; status: Status; outcome: Outcome;
  turn: number; lives: number; tokens: number; score: number; fireworks: [number, number, number, number];
  deadline: number; // unix seconds
}
export interface PendingView { owner: string; slot: number; action: ActionKind; handle: string; slotVersion: number }

/** One public event in a game, in chain order (used for Replay and logs). */
export type GameEvent =
  | { kind: "GameCreated"; id: bigint; creator: string; partner: string; tx: string; block: number }
  | { kind: "GameAccepted"; id: bigint; tx: string; block: number }
  | { kind: "Hinted"; id: bigint; giver: string; receiver: string; byColor: boolean; value: number; tokensLeft: number; turn: number; tx: string; block: number }
  | { kind: "Declared"; id: bigint; player: string; slot: number; action: ActionKind; tx: string; block: number }
  | { kind: "Resolved"; id: bigint; player: string; slot: number; action: ActionKind; card: number; success: boolean; score: number; lives: number; tokens: number; turn: number; tx: string; block: number }
  | { kind: "GameEnded"; id: bigint; outcome: Outcome; score: number; lives: number; tx: string; block: number }
  | { kind: "Aborted"; id: bigint; by: string; from: Status; tx: string; block: number };

export interface DecryptedHand { cards: [number | null, number | null] } // card id 0..7 (color = id>>1, rank = (id&1)+1); null = not decryptable yet
export interface HintBits { matches: [boolean | null, boolean | null] } // null = no hint for this slot (handle zero)

export interface TxInfo { hash: string; gasUsed?: string; seconds: number }

export interface ChainApi {
  /** Read-only, works WITHOUT a wallet (Replay + Judge). */
  getGame(id: bigint): Promise<GameView>;
  getEvents(id: bigint): Promise<GameEvent[]>;
  nextGameId(): Promise<bigint>;
  listRecentGames(limit: number): Promise<GameView[]>;
  /** Wallet. */
  connect(): Promise<string>; // returns address; switches/asks for Sepolia
  address(): string | null;
  createGame(partner: string): Promise<{ id: bigint; tx: TxInfo }>;
  acceptGame(id: bigint): Promise<TxInfo>;
  hint(id: bigint, byColor: boolean, value: number): Promise<TxInfo>;
  declare(id: bigint, slot: number, action: ActionKind): Promise<TxInfo>;
  /** Fetch public decryption + proof then call resolve(); anyone may call it. Includes bounded ACL retry. */
  resolve(id: bigint): Promise<TxInfo & { decryptSeconds: number }>;
  claimTimeout(id: bigint): Promise<TxInfo>;
  /** Private decrypts for the connected wallet. partner hand = the OTHER player's cards. NEVER decrypt own cards: it must fail with NotEntitled. */
  decryptPartnerHand(id: bigint): Promise<DecryptedHand>;
  decryptMyHints(id: bigint): Promise<HintBits>;
  /** Demonstration for the "who sees what" panel: try to decrypt MY OWN card; resolves to the denial message (never to a value). */
  tryDecryptOwnCard(id: bigint, slot: number): Promise<{ denied: true; message: string } | { denied: false }>;
  /** Subscribe to events of a game; returns unsubscribe. */
  watch(id: bigint, onEvent: (e: GameEvent) => void): () => void;
}
export declare function createChainApi(opts?: import("./options").ChainOptions): ChainApi;
