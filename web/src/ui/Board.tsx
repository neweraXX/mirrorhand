import { useEffect, useState } from 'react';
import { matchesHint } from '@engine/game';
import { HINTS } from '@engine/policy';
import type { ChainApi } from '../chain/types';
import { CONTRACT_ADDRESS, WICK_ADDRESS } from '../config';
import { Card, ErrorBox, Fireworks, Log, Stats, TxLink } from './components';
import { RULES, SUITS, sameAddress } from './rules';
import { useGame } from './useGame';

export function Board({ api, id, wallet, mode, session, onConnect, onAgain }: { api: ChainApi | null; id: bigint; wallet: string | null; mode: 'live' | 'mock' | 'practice'; session?: string; onConnect: () => void; onAgain: () => void }) {
  const { game, events, cards, decrypting, hints, error, busy, transactions, run, refresh } = useGame(api, id, wallet, session ?? `${mode}:${CONTRACT_ADDRESS.toLowerCase()}`);
  const [slot, setSlot] = useState<0 | 1>(0);
  const [hint, setHint] = useState(HINTS[0]);
  const [denial, setDenial] = useState('');
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(Date.now() / 1000);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now() / 1000), 1000); return () => clearInterval(timer); }, []);
  const mock = mode !== 'live', practice = mode === 'practice';
  if (!api) return <ErrorBox message="Live connection is unavailable in this build. Open Practice to play offline." />;
  if (!game) return <section className="loading-board" aria-live="polite"><h1>Opening the table…</h1>{error && <ErrorBox message={error} retry={refresh} />}</section>;
  if (game.status === 'None') return <ErrorBox message="This game does not exist. Check the invitation link or create a new game from Home." />;
  const creator = sameAddress(wallet, game.creator), participant = creator || sameAddress(wallet, game.partner);
  const myTurn = participant && (game.turn % 2 === 0 ? creator : !creator);
  const active = game.status === 'Active', finished = ['Ended', 'Aborted'].includes(game.status);
  const expired = !finished && now > game.deadline;
  const locked = !active || !myTurn || !!busy || expired;
  const reason = expired ? 'The deadline passed. Close this game below.' : game.status === 'Pending' ? 'Anyone can finish this move by revealing and resolving it.' : !wallet ? 'Connect a player wallet to take a turn.' : !participant ? 'You are watching. Only the two players can take turns.' : !active ? 'Actions unlock after your partner accepts.' : !myTurn ? 'Your partner is thinking. Your cards stay hidden.' : busy ? `${busy}… Keep this tab open.` : 'Choose a hint, or select one of your face-down cards.';
  const title = game.status === 'WaitAccept' ? 'A seat is waiting for you.' : game.status === 'Pending' ? 'One card. Time to turn it over.' : game.status === 'Aborted' ? 'This table is closed.' : game.status === 'Ended' ? game.outcome === 'Win' ? 'You made a little magic.' : 'A spark for the next game.' : expired ? 'Time is up.' : myTurn ? 'Your turn. Trust your teammate.' : 'Your partner’s turn.';
  const checkOwn = async () => {
    setChecking(true); setDenial('');
    try { const result = await api.tryDecryptOwnCard(id, slot); setDenial(result.denied ? result.message : 'Unexpected access: own-card decryption was not denied. Stop this game and report the permission issue.'); }
    catch (e) { setDenial(`Request failed: ${e instanceof Error ? e.message : 'try again'}. This is not evidence of a permission denial.`); }
    finally { setChecking(false); }
  };
  return <>
    <div className="page-heading"><div><p className={`eyebrow ${practice ? 'practice-label' : ''}`}>{practice ? 'Practice: not on-chain' : mode === 'mock' ? 'Mock live game · simulated transactions' : `Live on Sepolia · Game ${id}`}</p><h1 aria-live="polite">{title}</h1></div>{practice && <button onClick={onAgain}>Start over</button>}</div>
    {!finished && <a className="move-jump" href="#your-move">{expired ? 'Close expired game' : game.status === 'Pending' ? 'Reveal & resolve' : 'Choose your move'} <span aria-hidden="true">↓</span></a>}
    <Stats game={game} seconds={practice || finished ? undefined : Math.max(0, Math.ceil(game.deadline - now))} />
    <div className="game-layout">
      <div className="table-area">
        {game.status === 'WaitAccept' && <section className="notice"><h2>Join the same table</h2><p>{sameAddress(game.partner, WICK_ADDRESS) ? 'Waiting for Wick, the AI teammate, to join. Wick is a bot run by this project and usually joins within a minute.' : 'Waiting for the invited partner to accept. Send them the invitation link below. Cards are dealt after they join.'}</p>{sameAddress(wallet, game.partner) && <button className="primary" disabled={!!busy || expired} onClick={() => run('Accepting game', () => api.acceptGame(id))}>Accept invitation</button>}<label htmlFor="invite">Invitation link</label><input id="invite" readOnly value={`${location.origin}${location.pathname}?${mode === 'mock' ? 'mock=1&' : ''}game=${id}`} onFocus={e => e.target.select()} />{!wallet && <button onClick={onConnect}>Connect to accept</button>}</section>}
        {finished && <section className={`outcome ${game.outcome === 'Win' ? 'won' : ''}`}><span className="outcome-symbol" aria-hidden="true">{game.outcome === 'Win' ? '✦' : '◇'}</span><div><h2>{game.status === 'Aborted' ? 'Closed after a timeout' : `${game.outcome === 'Win' ? 'Together, you won' : 'The fireworks went quiet'} · ${game.score} / ${RULES.maxScore}`}</h2><p>{game.status === 'Aborted' ? 'No more moves can be made in this game.' : `Reach ${RULES.winScore} points with lives left after ${RULES.turns} shared turns to win.`}</p><button className="primary" onClick={onAgain}>Play again</button></div></section>}
        <section className="hand-row partner-hand"><div className="section-line"><h2>{practice ? 'Wick’s' : 'Partner’s'} cards</h2><span>{game.status === 'WaitAccept' ? 'Not dealt yet' : decrypting ? 'Decrypting…' : participant ? 'You can see these' : 'Players only'}</span></div><div className="hand">{RULES.slots.map(s => <Card key={s} slot={s} card={cards[s]} loading={decrypting} />)}</div></section>
        <Fireworks values={game.fireworks} />
        <section className="hand-row own-hand"><div className="section-line"><h2>Your cards</h2><span>Your partner can see these</span></div><div className="hand">{RULES.slots.map(s => <Card key={s} slot={s} hidden selected={slot === s} onSelect={() => setSlot(s)} hints={hints.slots[s]} />)}</div>{hints.incomplete && <p className="muted">Some older hints were missed while you were away. Only the latest hint can be recovered from the game.</p>}</section>
      </div>
      <aside className="table-sidebar"><section className="visibility"><h2>Who sees what</h2><table><tbody><tr><th scope="row">Partner’s hand</th><td>You can read it</td></tr><tr><th scope="row">Your hand</th><td>Only your partner, until you play or discard a card: then that card is revealed to everyone</td></tr></tbody></table><p>{practice ? 'In Practice, cards are hidden by this browser. It is an offline lesson, with no wallet protection.' : 'Your wallet has no permission to decrypt your own hand (with an independent partner)'}</p><button disabled={!participant || checking || game.status === 'WaitAccept'} onClick={checkOwn}>{checking ? 'Checking permission…' : 'Try to read my own card'}</button><p className="denial" aria-live="polite">{denial}</p>{mode === 'mock' && <p className="muted">Mock mode simulates permissions and delays. No transaction is sent.</p>}</section>
        {!practice && transactions.length > 0 && <section className="receipts"><h2>Transaction receipts</h2>{transactions.map(tx => <div key={tx.hash}><TxLink hash={tx.hash} mock={mock} /><p>{tx.seconds.toFixed(2)} s transaction{tx.decryptSeconds !== undefined && ` · ${tx.decryptSeconds.toFixed(2)} s decryption`}</p></div>)}</section>}
        <Log events={events} wallet={wallet} mock={mock} offline={practice} />
      </aside>
        {!finished && <section id="your-move" className="actions" aria-label="Your move" tabIndex={-1}><div className="section-line"><h2>Your move</h2><span>Card {slot + 1} selected</span></div><p id="action-reason" aria-live="polite">{reason}</p>
          {game.status === 'Pending' ? <div><p>The declared card will become public. Anyone can finish this move.</p><button className="primary" disabled={!!busy || expired || !wallet} onClick={() => run('Revealing and resolving', () => api.resolve(id))}>Reveal &amp; resolve</button>{!wallet && <button onClick={onConnect}>Connect to resolve</button>}</div> : !finished && <>
            <fieldset disabled={locked || game.tokens < RULES.hintCost} aria-describedby="action-reason"><legend>Hint your partner{game.tokens < RULES.hintCost ? ' · not enough tokens' : ''}</legend><div className="hint-options">{HINTS.map(h => <button key={`${h.byColor}-${h.value}`} className={h.byColor ? SUITS[h.value].className : ''} aria-pressed={hint.byColor === h.byColor && hint.value === h.value} onClick={() => setHint(h)}>{h.byColor ? `${SUITS[h.value].shape} ${SUITS[h.value].letter}` : `Rank ${h.value}`}</button>)}</div></fieldset>
            <p className="hint-preview">You are hinting about <strong>{practice ? 'Wick’s' : 'their'}</strong> {RULES.slots.length} cards: <strong>{hint.byColor ? SUITS[hint.value].name : `rank ${hint.value}`}</strong>. {cards.every(c => c !== null) && <>{practice ? 'Wick’s' : 'Their'} cards: {cards.map((c, i) => `card ${i + 1} ${matchesHint(c!, hint) ? 'matches' : 'does not match'}`).join('; ')}.</>}</p>
            <div className="action-buttons"><button className="primary" disabled={locked || game.tokens < RULES.hintCost} onClick={() => run('Sending hint', () => api.hint(id, hint.byColor, hint.value))}>Give hint · {RULES.hintCost} {RULES.hintCost === 1 ? 'token' : 'tokens'}</button><button disabled={locked} onClick={() => run('Declaring play', () => api.declare(id, slot, 'Play'))}>Play your card {slot + 1}</button><button disabled={locked} onClick={() => run('Declaring discard', () => api.declare(id, slot, 'Discard'))}>Discard your card {slot + 1}</button></div>
            <p className="muted">Play the next rank to score. Discard to restore a token, up to {RULES.maxTokens}.</p>
          </>}
          {expired && <div className="notice"><p>The deadline passed. Anyone can close this game.</p><button disabled={!!busy || !wallet} onClick={() => run('Claiming timeout', () => api.claimTimeout(id))}>Claim timeout</button>{!wallet && <button onClick={onConnect}>Connect to close game</button>}</div>}
          {busy && <p className="pending-message" role="status">{busy}… {practice ? '' : 'Confirm in your wallet if asked. Waiting for the result.'}</p>}
          {error && <ErrorBox message={error} retry={refresh} />}
        </section>}
    </div>
  </>;
}
