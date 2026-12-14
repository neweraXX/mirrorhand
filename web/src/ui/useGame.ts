import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChainApi, GameEvent, GameView, TxInfo } from '../chain/types';
import { sameAddress } from './rules';

export interface HintLabel { byColor: boolean; value: number; matches: boolean; tx: string }
interface Memory { seen: string[]; slots: [HintLabel[], HintLabel[]]; incomplete: boolean }
export const eventKey = (e: GameEvent) => `${e.tx}:${e.kind}:${e.block}`;
export function readMemory(key: string): Memory {
  try { const raw = JSON.parse(sessionStorage.getItem(key) ?? 'null'); if (raw && Array.isArray(raw.seen) && Array.isArray(raw.slots) && raw.slots.length === 2) return raw; } catch { /* storage is optional */ }
  return { seen: [], slots: [[], []], incomplete: false };
}
export function remember(key: string, memory: Memory) { try { sessionStorage.setItem(key, JSON.stringify(memory)); } catch { /* in-memory history still works */ } }
export function useGame(api: ChainApi | null, id: bigint, wallet: string | null, scope: string) {
  const [game, setGame] = useState<GameView>();
  const [events, setEvents] = useState<GameEvent[]>([]);
  const [cards, setCards] = useState<[number | null, number | null]>([null, null]);
  const [decrypting, setDecrypting] = useState(false);
  const [hints, setHints] = useState<Memory>({ seen: [], slots: [[], []], incomplete: false });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [transactions, setTransactions] = useState<(TxInfo & { decryptSeconds?: number })[]>([]);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const generation = useRef(0);
  const operation = useRef(false);
  useEffect(() => {
    generation.current++; operation.current = false; setBusy('');
    if (!api) return;
    let alive = true, running = false, again = false, fingerprint = '';
    const key = `mirrorhand:${scope}:${id}:${wallet?.toLowerCase() ?? 'spectator'}`;
    let memory = readMemory(key);
    setGame(undefined); setCards([null, null]); setHints(memory); setEvents([]); setError(''); setTransactions([]);
    const refresh = async () => {
      if (running) { again = true; return; }
      running = true;
      try {
        do {
          again = false;
          const [next, log] = await Promise.all([api.getGame(id), api.getEvents(id)]);
          if (!alive) return;
          setGame(next); setEvents(log);
          const participant = sameAddress(wallet, next.creator) || sameAddress(wallet, next.partner);
          const currentFingerprint = `${log.map(eventKey).join(',')}:${next.status}`;
          if (participant && next.status !== 'WaitAccept' && currentFingerprint !== fingerprint) {
            fingerprint = currentFingerprint; setDecrypting(true); setCards([null, null]);
            const received = log.filter((e): e is Extract<GameEvent, { kind: 'Hinted' }> => e.kind === 'Hinted' && sameAddress(e.receiver, wallet));
            const latest = received.at(-1);
            const unseen = log.filter(e => !memory.seen.includes(eventKey(e)));
            // The contract retains only the latest hint; never assign its bits to
            // an older event. Earlier hints missed while away cannot be recovered.
            let bits: Awaited<ReturnType<ChainApi['decryptMyHints']>> | undefined;
            if (latest && unseen.includes(latest)) {
              bits = await api.decryptMyHints(id);
              const freshLog = await api.getEvents(id);
              // A slow private decrypt must never attach newer bits to an older
              // hint, or keep hints belonging to a card that was just replaced.
              if (freshLog.map(eventKey).join(',') !== log.map(eventKey).join(',')) {
                again = true; fingerprint = ''; continue;
              }
            }
            if (!alive) return;
            for (const event of unseen) {
              if (event.kind === 'Resolved' && sameAddress(event.player, wallet)) memory.slots[event.slot as 0 | 1] = [];
              if (event.kind === 'Hinted' && sameAddress(event.receiver, wallet)) {
                if (event !== latest) memory.incomplete = true;
                else bits?.matches.forEach((matches, slot) => {
                  if (matches !== null) memory.slots[slot as 0 | 1].push({ byColor: event.byColor, value: event.value, matches, tx: event.tx });
                });
              }
              memory.seen.push(eventKey(event));
            }
            memory = structuredClone(memory); remember(key, memory); setHints(memory);
            const hand = await api.decryptPartnerHand(id);
            if (!alive) return;
            setCards(hand.cards); setDecrypting(false);
          }
        } while (again && alive);
      } catch (e) { fingerprint = ''; if (alive) { setError(e instanceof Error ? e.message : 'Could not refresh. Try again.'); setDecrypting(false); } }
      finally { running = false; }
    };
    refreshRef.current = refresh;
    void refresh();
    const unsubscribe = api.watch(id, () => { void refresh(); });
    const timer = setInterval(() => { void refresh(); }, 5000);
    return () => { alive = false; generation.current++; unsubscribe(); clearInterval(timer); };
  }, [api, id, wallet, scope]);
  const run = useCallback(async (label: string, action: () => Promise<TxInfo & { decryptSeconds?: number }>) => {
    if (operation.current) return;
    const token = generation.current;
    operation.current = true;
    setBusy(label); setError('');
    try { const tx = await action(); if (token !== generation.current) return; setTransactions(prev => [tx, ...prev]); await refreshRef.current(); }
    catch (e) {
      if (token === generation.current) {
        // Anyone may finish a pending move (Wick usually does it within seconds). If our reveal lost that race the
        // move is already done, so a revert is not an error: refresh instead of scaring the player.
        let benign = false;
        if (api && /resolv|reveal/i.test(label)) { try { benign = (await api.getGame(id)).status !== 'Pending'; } catch { benign = false; } }
        if (benign) await refreshRef.current();
        else setError(e instanceof Error ? e.message : 'Action failed. Refresh and try again.');
      }
    }
    finally { if (token === generation.current) { operation.current = false; setBusy(''); } }
  }, [api, id]);
  return { game, events, cards, decrypting, hints, error, busy, transactions, run, refresh: () => refreshRef.current() };
}
