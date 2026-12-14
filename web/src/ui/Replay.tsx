import { useEffect, useRef, useState } from 'react';
import { color, newWaitingGame } from '@engine/game';
import type { ChainApi, GameEvent, GameView } from '../chain/types';
import { CONTRACT_ADDRESS } from '../config';
import { Card, ErrorBox, Fireworks, Stats, TxLink, eventDescription } from './components';
import { RULES } from './rules';

export function Replay({ api, mock }: { api: ChainApi | null; mock: boolean }) {
  const [recent, setRecent] = useState<GameView[]>([]);
  const [id, setId] = useState(new URLSearchParams(location.search).get('replay') ?? '');
  const [events, setEvents] = useState<GameEvent[]>([]);
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadedId, setLoadedId] = useState('');
  const request = useRef(0);
  async function load(value: string) {
    const token = ++request.current;
    if (!api) { setError('Read-only chain connection is unavailable in this build. Try the mock demo.'); return; }
    if (!/^[1-9]\d*$/.test(value)) { setError('Enter a positive whole-number game ID.'); return; }
    setLoading(true); setError('');
    try {
      const log = await api.getEvents(BigInt(value)); if (token !== request.current) return;
      setEvents(log); setCursor(Math.max(0, log.length - 1)); setLoaded(true); setLoadedId(value);
      const url = new URL(location.href); url.searchParams.delete('screen'); url.searchParams.set('replay', value); history.replaceState(null, '', url);
    }
    catch (e) { if (token === request.current) setError(e instanceof Error ? e.message : 'Could not load events. Try again.'); }
    finally { if (token === request.current) setLoading(false); }
  }
  useEffect(() => {
    let alive = true;
    if (api) {
      api.listRecentGames(12).then(games => {
        if (!alive) return;
        setRecent(games);
        if (!id && games.length) { const chosen = games.find(g => g.status === 'Ended') ?? games[0]; setId(String(chosen.id)); void load(String(chosen.id)); }
        if (!games.length && !id) setLoaded(true);
      }).catch(e => { if (alive) setError(e.message); });
      if (id) void load(id);
    }
    return () => { alive = false; request.current++; };
  }, [api]);
  const state = newWaitingGame(1);
  for (const e of events.slice(0, cursor + 1)) {
    if (e.kind === 'GameAccepted') state.status = 'Active';
    if (e.kind === 'Declared') state.status = 'Pending';
    if (e.kind === 'Hinted') { state.tokens = e.tokensLeft; state.turn = e.turn; }
    if (e.kind === 'Resolved') { state.status = 'Active'; state.score = e.score; state.lives = e.lives; state.tokens = e.tokens; state.turn = e.turn; if (e.action === 'Play' && e.success) state.fireworks[color(e.card)]++; }
    if (e.kind === 'GameEnded') { state.status = 'Ended'; state.outcome = e.outcome; }
    if (e.kind === 'Aborted') state.status = 'Aborted';
  }
  const event = events[cursor];
  return <>
    <div className="page-heading"><div><p className="eyebrow">{mock ? 'Mock replay · synthetic game events' : 'Replay & Judge · no wallet needed'}</p><h1>Every move leaves a trail.</h1></div></div>
    <div className="replay-layout"><section className="replay-main"><form className="replay-form" onSubmit={e => { e.preventDefault(); void load(id); }}><label htmlFor="game-id">Game ID<input id="game-id" inputMode="numeric" value={id} onChange={e => setId(e.target.value)} required /></label><button className="primary" disabled={loading}>{loading ? 'Loading events…' : 'Load replay'}</button></form>
      {recent.length > 0 && <div className="recent-games"><span>Recent games</span>{recent.map(g => <button key={String(g.id)} onClick={() => { setId(String(g.id)); void load(String(g.id)); }}>#{String(g.id)} · {g.status}</button>)}</div>}
      {error && <ErrorBox message={error} retry={() => void load(id)} />}
      {loaded && !events.length && <p className="notice">No public moves were found. Try another game ID or a recent game.</p>}
      {events.length > 0 && <><p className="eyebrow">Showing game #{loadedId}</p><Stats game={state} /><Fireworks values={state.fireworks} /></>}
      <section className="replay-stage" aria-live="polite"><p className="eyebrow">{event ? `Public event ${cursor + 1} / ${events.length} · Block ${event.block}` : 'Choose a game to begin'}</p><h2>{event ? eventDescription(event) : 'No move selected'}</h2>{event?.kind === 'Resolved' && <div className="revealed-card"><Card card={event.card} slot={event.slot} /><p>{event.action === 'Play' ? 'Played' : 'Discarded'} publicly</p></div>}{event && <TxLink hash={event.tx} mock={mock} />}</section>
      <div className="replay-controls"><button aria-label="Previous event" disabled={!events.length || cursor === 0} onClick={() => setCursor(c => c - 1)}>‹</button><label htmlFor="replay-progress" className="sr-only">Replay event</label><input id="replay-progress" type="range" min={0} max={Math.max(0, events.length - 1)} value={cursor} disabled={!events.length} onChange={e => setCursor(Number(e.target.value))} /><button aria-label="Next event" disabled={!events.length || cursor >= events.length - 1} onClick={() => setCursor(c => c + 1)}>›</button></div>
      <p className="muted">Time between moves is unavailable: this chain interface supplies block numbers, without timestamps. Transaction pages contain block times.</p>
    </section><aside className="judge-panel"><h2>For the curious. And the judges.</h2><p>Replay is built from public game events. Unplayed hands stay hidden.</p><h3>Contract on Sepolia</h3><a className="contract-address" href={`https://sepolia.etherscan.io/address/${CONTRACT_ADDRESS}#code`} target="_blank" rel="noreferrer">{CONTRACT_ADDRESS} ↗</a>{mock && <p className="muted">The contract above is configured for Live. Mock events do not come from this contract.</p>}<h3>The trust boundary</h3><p>Your wallet cannot directly decrypt your own hand with an independent partner. Hints can help you deduce it.</p><p>Two wallets owned by one person, shared keys, or a teammate revealing cards are outside this model.</p><p>If you play with Wick, Wick’s operator can technically read your cards. Wick runs outside your browser.</p><p>Transaction timing and order reveal public intentions.</p><h3>Recheck the score</h3><code>npm run score -- {/^\d+$/.test(id) ? id : '<id>'}</code><p className="muted">Read-only, no keys: it recounts score, lives, tokens and fireworks from the public events and compares them with the contract. It checks the arithmetic of the game, not the randomness.</p><h3>How to win</h3><p>{RULES.winScore} points, lives left, {RULES.turns} shared turns. Up to {RULES.maxScore} points in all.</p></aside></div>
  </>;
}
