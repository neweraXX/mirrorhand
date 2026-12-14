import {
  acceptGame, applyDiscard, applyHint, applyPlay, claimTimeout, newWaitingGame,
  playable, type GameState, type Player, type Slot,
} from '@engine/game';
import { finalTurnGuard, riskPolicy } from '@engine/policy';
const decide = (k: Parameters<typeof riskPolicy>[0], st: Parameters<typeof riskPolicy>[1]) => finalTurnGuard(riskPolicy(k, st), k, st); // Wick/Practice teammate plays a calculated risk (>=50%) so hints feel acknowledged
import type { ChainApi, GameEvent, GameView, PendingView, TxInfo } from '../../chain/types';
import { sameAddress } from '../rules';

export const MOCK_ME = '0x1111111111111111111111111111111111111111';
export const MOCK_PARTNER = '0x2222222222222222222222222222222222222222';
const now = () => Math.floor(Date.now() / 1000);
type EventInput = GameEvent extends infer E ? E extends GameEvent ? Omit<E, 'id' | 'tx' | 'block'> : never : never;
interface Entry { state: GameState; creator: string; partner: string; events: GameEvent[]; pending?: PendingView; before?: GameState }

export function createMockChain(options: { scenario?: string; offline?: boolean; seed?: number } = {}): ChainApi {
  const { scenario = 'Active', offline = false, seed = 41 } = options;
  let wallet: string | null = offline || scenario !== 'WalletError' ? MOCK_ME : null;
  let nonce = 0;
  let nextId = 2n;
  const listeners = new Map<bigint, Set<(e: GameEvent) => void>>();
  const entries = new Map<bigint, Entry>();
  const storageKey = `mirrorhand-mock-chain:${scenario}:${seed}`;
  let saved: string | null = null;
  try { if (!offline) saved = sessionStorage.getItem(storageKey); } catch { /* optional */ }
  function save() {
    if (offline) return;
    try { sessionStorage.setItem(storageKey, JSON.stringify({ nonce, nextId, entries: [...entries] }, (_, v) => typeof v === 'bigint' ? { bigint: String(v) } : v)); } catch { /* in-memory still works */ }
  }
  const tx = (seconds = 0): TxInfo => ({ hash: `0x${(++nonce).toString(16).padStart(64, '0')}`, seconds });
  const wait = async () => {
    const start = performance.now();
    if (!offline) await new Promise(r => setTimeout(r, 1000 + (nonce % 3) * 1000));
    return (performance.now() - start) / 1000;
  };
  const entry = (id: bigint) => { const e = entries.get(id); if (!e) throw new Error('Game not found. Check the game ID and try again.'); return e; };
  function emit(id: bigint, data: EventInput, hash?: string) {
    const e = { ...data, id, tx: hash ?? tx().hash, block: nonce } as GameEvent;
    entry(id).events.push(e);
    save();
    listeners.get(id)?.forEach(listener => listener(e));
  }
  function view(id: bigint): GameView {
    const { state: s, creator, partner } = entry(id);
    return { id, creator, partner, status: s.status, outcome: s.outcome, turn: s.turn, lives: s.lives, tokens: s.tokens, score: s.score, fireworks: [...s.fireworks], deadline: s.deadline };
  }
  function player(e: Entry): Player {
    if (!wallet) throw new Error('Connect your wallet to continue.');
    if (sameAddress(wallet, e.creator)) return 0;
    if (sameAddress(wallet, e.partner)) return 1;
    throw new Error('This wallet is a spectator. Connect a player wallet.');
  }
  function ended(id: bigint, hash: string) {
    const s = entry(id).state;
    if (s.status === 'Ended') emit(id, { kind: 'GameEnded', outcome: s.outcome, score: s.score, lives: s.lives }, hash);
  }
  function resolveMove(id: bigint, slot: Slot, action: 'Play' | 'Discard', hash: string) {
    const e = entry(id), s = e.state, p = (s.turn % 2) as Player, card = s.hands[p][slot];
    const success = action === 'Discard' || playable(card, s);
    e.state = action === 'Play' ? applyPlay(s, p, slot, now()) : applyDiscard(s, p, slot, now());
    emit(id, { kind: 'Resolved', player: p === 0 ? e.creator : e.partner, slot, action, card, success, score: e.state.score, lives: e.state.lives, tokens: e.state.tokens, turn: e.state.turn }, hash);
    ended(id, hash);
  }
  function bot(id: bigint) {
    const e = entry(id), s = e.state;
    const p = (s.turn % 2) as Player;
    const actor = p === 0 ? e.creator : e.partner;
    if (s.status !== 'Active' || sameAddress(actor, wallet) || !sameAddress(actor, MOCK_PARTNER)) return;
    const other = (1 - p) as Player;
    const decision = decide({ own: s.knowledge[p], partner: s.knowledge[other], partnerCards: s.hands[other] }, s);
    const hash = tx().hash;
    if (decision.type === 'Hint') {
      e.state = applyHint(s, p, decision, now());
      emit(id, { kind: 'Hinted', giver: actor, receiver: other === 0 ? e.creator : e.partner, byColor: decision.byColor, value: decision.value, tokensLeft: e.state.tokens, turn: e.state.turn }, hash);
      ended(id, hash);
    } else {
      emit(id, { kind: 'Declared', player: actor, slot: decision.slot, action: decision.type }, hash);
      resolveMove(id, decision.slot, decision.type, tx().hash);
    }
  }
  const scheduleBot = (id: bigint) => setTimeout(() => bot(id), offline ? 700 : 1800);
  function seedEntry() {
    const waiting = scenario === 'WaitAccept';
    const state = waiting ? newWaitingGame(seed, now()) : acceptGame(newWaitingGame(seed, now()), 1, now());
    entries.set(1n, { state, creator: waiting ? MOCK_PARTNER : MOCK_ME, partner: waiting ? MOCK_ME : MOCK_PARTNER, events: [] });
    emit(1n, { kind: 'GameCreated', creator: entry(1n).creator, partner: entry(1n).partner });
    if (!waiting) emit(1n, { kind: 'GameAccepted' });
    if (scenario === 'EndedWin' || scenario === 'EndedLose') {
      // Produce fixtures through legal engine moves, including the full log.
      const win = scenario === 'EndedWin';
      for (let attempts = 0; attempts < 500; attempts++) {
        entry(1n).state = acceptGame(newWaitingGame(attempts + 1, now()), 1, now());
        entry(1n).events = entry(1n).events.slice(0, 2);
        while (entry(1n).state.status === 'Active') {
          const s = entry(1n).state, p = (s.turn % 2) as Player;
          const slot = s.hands[p].findIndex(c => playable(c, s));
          resolveMove(1n, (slot >= 0 ? slot : 0) as Slot, slot >= 0 || !win ? 'Play' : 'Discard', tx().hash);
        }
        if ((entry(1n).state.outcome === 'Win') === win) break;
      }
    }
    if (scenario === 'Pending') {
      const e = entry(1n);
      e.before = structuredClone(e.state);
      e.pending = { owner: MOCK_ME, slot: 0, action: 'Play', handle: 'mock', slotVersion: 0 };
      e.state.status = 'Pending'; e.state.deadline = now() + e.state.windows.pending;
      emit(1n, { kind: 'Declared', player: MOCK_ME, slot: 0, action: 'Play' });
    }
    if (scenario === 'Aborted' || scenario === 'Expired') {
      const e = entry(1n); e.state.deadline = now() - 1;
      if (scenario === 'Aborted') { e.state = claimTimeout(e.state, now()); emit(1n, { kind: 'Aborted', by: MOCK_ME, from: 'Active' }); }
    }
  }
  seedEntry();
  if (!offline) {
    // A complete policy-vs-policy archive gives read-only Replay a real sequence
    // of legal mock moves, instead of an empty table with invented scores.
    const archive = 2n;
    entries.set(archive, { state: acceptGame(newWaitingGame(seed + 1, now()), 1, now()), creator: MOCK_ME, partner: MOCK_PARTNER, events: [] });
    emit(archive, { kind: 'GameCreated', creator: MOCK_ME, partner: MOCK_PARTNER });
    emit(archive, { kind: 'GameAccepted' });
    while (entry(archive).state.status === 'Active') {
      const e = entry(archive), s = e.state, p = (s.turn % 2) as Player, other = (1 - p) as Player;
      const decision = decide({ own: s.knowledge[p], partner: s.knowledge[other], partnerCards: s.hands[other] }, s);
      const actor = p === 0 ? e.creator : e.partner, hash = tx().hash;
      if (decision.type === 'Hint') {
        e.state = applyHint(s, p, decision, now());
        emit(archive, { kind: 'Hinted', giver: actor, receiver: other === 0 ? e.creator : e.partner, byColor: decision.byColor, value: decision.value, tokensLeft: e.state.tokens, turn: e.state.turn }, hash);
        ended(archive, hash);
      } else {
        emit(archive, { kind: 'Declared', player: actor, slot: decision.slot, action: decision.type }, hash);
        resolveMove(archive, decision.slot, decision.type, tx().hash);
      }
    }
    nextId = 3n;
    if (saved) {
      try {
        const parsed = JSON.parse(saved, (_, value) => value && typeof value === 'object' && typeof value.bigint === 'string' ? BigInt(value.bigint) : value);
        if (Array.isArray(parsed.entries) && typeof parsed.nextId === 'bigint') {
          entries.clear(); for (const [id, e] of parsed.entries) entries.set(id, e);
          nonce = parsed.nonce; nextId = parsed.nextId;
        }
      } catch { /* malformed local mock data is not a chain failure */ }
    }
    save();
    for (const [id, e] of entries) {
      if (e.state.status === 'Active') scheduleBot(id);
      if (e.state.status === 'WaitAccept' && sameAddress(e.partner, MOCK_PARTNER)) setTimeout(() => {
        if (e.state.status !== 'WaitAccept' || now() > e.state.deadline) return;
        e.state = acceptGame(e.state, 1, now()); emit(id, { kind: 'GameAccepted' });
      }, 2500);
    }
  }
  return {
    address: () => wallet,
    async connect() { await wait(); if (scenario === 'WalletError') throw new Error('Wallet request was rejected. Unlock your wallet and press Connect again, or try Practice.'); wallet = MOCK_ME; return wallet; },
    async getGame(id) { return structuredClone(view(id)); },
    async getEvents(id) { return structuredClone(entry(id).events); },
    async nextGameId() { return nextId; },
    async listRecentGames(limit) { return [...entries.keys()].reverse().slice(0, limit).map(view); },
    async createGame(partner) {
      if (!wallet) throw new Error('Connect your wallet first.');
      if (!/^0x[0-9a-fA-F]{40}$/.test(partner) || /^0x0{40}$/.test(partner) || sameAddress(wallet, partner)) throw new Error('Use a different, non-zero partner address.');
      const seconds = await wait(), id = nextId++, result = tx(seconds);
      entries.set(id, { state: newWaitingGame(seed + Number(id), now()), creator: wallet, partner, events: [] });
      emit(id, { kind: 'GameCreated', creator: wallet, partner }, result.hash);
      if (sameAddress(partner, MOCK_PARTNER)) setTimeout(async () => {
        const e = entry(id); if (e.state.status !== 'WaitAccept') return;
        e.state = acceptGame(e.state, 1, now()); emit(id, { kind: 'GameAccepted' });
      }, 2500);
      return { id, tx: result };
    },
    async acceptGame(id) { const e = entry(id); if (!sameAddress(wallet, e.partner)) throw new Error('Only the invited partner can accept.'); const seconds = await wait(); e.state = acceptGame(e.state, 1, now()); const result = tx(seconds); emit(id, { kind: 'GameAccepted' }, result.hash); scheduleBot(id); return result; },
    async hint(id, byColor, value) { const e = entry(id), p = player(e), seconds = await wait(); e.state = applyHint(e.state, p, { byColor, value }, now()); const result = tx(seconds); emit(id, { kind: 'Hinted', giver: wallet!, receiver: p === 0 ? e.partner : e.creator, byColor, value, tokensLeft: e.state.tokens, turn: e.state.turn }, result.hash); ended(id, result.hash); scheduleBot(id); return result; },
    async declare(id, slot, action) {
      const e = entry(id), p = player(e);
      if (e.state.status !== 'Active' || e.state.turn % 2 !== p || (slot !== 0 && slot !== 1)) throw new Error('Wait for your turn, then choose a card.');
      const seconds = await wait(); e.before = structuredClone(e.state); e.state.status = 'Pending'; e.state.deadline = now() + e.state.windows.pending;
      e.pending = { owner: wallet!, slot, action, handle: 'mock', slotVersion: e.state.slotVersions[p][slot] };
      const result = tx(seconds); emit(id, { kind: 'Declared', player: wallet!, slot, action }, result.hash); return result;
    },
    async resolve(id) {
      const e = entry(id); if (e.state.status !== 'Pending' || !e.before || !e.pending) throw new Error('Nothing to resolve. Refresh the board.');
      const decryptSeconds = await wait(), seconds = await wait(), result = tx(seconds);
      const { slot, action } = e.pending; e.state = e.before; e.before = undefined; e.pending = undefined;
      resolveMove(id, slot as Slot, action, result.hash); scheduleBot(id); return { ...result, decryptSeconds };
    },
    async claimTimeout(id) { const seconds = await wait(), e = entry(id), from = e.state.status; e.state = claimTimeout(e.state, now()); e.pending = undefined; const result = tx(seconds); emit(id, { kind: 'Aborted', by: wallet ?? MOCK_ME, from }, result.hash); return result; },
    async decryptPartnerHand(id) { const e = entry(id), p = player(e); await wait(); return { cards: e.state.status === 'WaitAccept' ? [null, null] : [...e.state.hands[(1 - p) as Player]] }; },
    async decryptMyHints(id) { const e = entry(id), p = player(e); await wait(); return { matches: e.state.hints[p].map(h => h?.matches ?? null) as [boolean | null, boolean | null] }; },
    async tryDecryptOwnCard(id) { player(entry(id)); await wait(); return { denied: true, message: offline ? 'Practice only: your cards are hidden by this browser. Live games enforce wallet permissions.' : 'Mock NotEntitled: this wallet has no permission to decrypt its own card. This is a simulated refusal.' }; },
    watch(id, cb) { const set = listeners.get(id) ?? new Set(); set.add(cb); listeners.set(id, set); return () => { set.delete(cb); }; },
  };
}
