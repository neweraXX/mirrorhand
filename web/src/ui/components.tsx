import type { CSSProperties } from 'react';
import { color, rank } from '@engine/game';
import type { GameEvent, GameView } from '../chain/types';
import { RULES, SUITS, shortAddress } from './rules';
import type { HintLabel } from './useGame';

export function TxLink({ hash, mock = false }: { hash: string; mock?: boolean }) {
  return mock ? <span className="tx-hash">Mock tx {shortAddress(hash)}</span> : <a className="tx-link" href={`https://sepolia.etherscan.io/tx/${hash}`} target="_blank" rel="noreferrer">{shortAddress(hash)} ↗</a>;
}
export function Card({ card, hidden = false, loading = false, slot, selected, onSelect, hints = [] }: { card?: number | null; hidden?: boolean; loading?: boolean; slot: number; selected?: boolean; onSelect?: () => void; hints?: HintLabel[] }) {
  const suit = card != null ? SUITS[color(card)] : undefined;
  const content = <>
    <div className={`playing-card ${hidden ? 'card-back' : suit?.className ?? 'card-loading'} ${selected ? 'selected' : ''}`}>
      <span className="card-corner">{hidden ? '◇' : suit ? `${suit.letter} ${rank(card!)}` : '…'}</span>
      <span className="card-symbol" aria-hidden="true">{hidden ? <span className="mirror-symbol">◇<span>◇</span></span> : suit?.shape ?? '◌'}</span>
      <span className="card-bottom">{hidden ? 'Only your partner knows' : suit ? `${suit.name} · ${rank(card!)}` : loading ? 'Decrypting…' : 'Not revealed'}</span>
    </div>
    <span className="slot-label">Card {slot + 1}{selected ? ' · selected' : ''}</span>
  </>;
  return <div className="card-unit">{onSelect ? <button className="card-select" onClick={onSelect} aria-pressed={selected} aria-label={`Select your card ${slot + 1}`}>{content}</button> : <div aria-label={hidden ? `Your card ${slot + 1}, face down` : card == null ? `Partner card ${slot + 1}, ${loading ? 'decrypting' : 'not revealed'}` : `${suit!.name} rank ${rank(card)}`}>{content}</div>}
    {hidden && <div className="hint-history">{hints.length ? hints.filter((h, i) => hints.findIndex(x => x.byColor === h.byColor && x.value === h.value && x.matches === h.matches) === i).map((h, i) => <span className="hint-label" key={`${h.tx}-${i}`}>{h.matches ? '' : 'Not '}{h.byColor ? `${SUITS[h.value].shape} ${SUITS[h.value].name}` : `rank ${h.value}`}</span>) : <span className="muted">No hints yet</span>}</div>}
  </div>;
}
export function Fireworks({ values }: { values: readonly number[] }) {
  return <section className="fireworks" aria-label="Firework stacks"><div className="section-line"><h2>Build the fireworks</h2><span>In rank order</span></div><div className="stacks">{RULES.colors.map(c => {
    const suit = SUITS[c]; return <div className={`stack ${suit.className}`} key={c}>
      <div className="stack-levels">{[...RULES.ranks].reverse().map(r => <div key={`${r}-${values[c]}`} className={`stack-step ${values[c] >= r ? 'lit' : ''}`}><span>{suit.shape}</span><span>{r}</span></div>)}</div>
      <strong>{suit.shape} {suit.letter}</strong><span>{values[c]} / {Math.max(...RULES.ranks)}</span>
    </div>;
  })}</div></section>;
}
export function Stats({ game, seconds }: { game: Pick<GameView, 'turn' | 'score' | 'tokens' | 'lives'>; seconds?: number }) {
  return <div className="stats"><span><strong>{game.turn}</strong> / {RULES.turns} turns</span><span title={`Reach ${RULES.winScore} points to win; ${RULES.maxScore} is the maximum`}><strong>{game.score}</strong> points <span className="muted">(win at {RULES.winScore})</span></span><span title="Hint tokens"><strong>◉ {game.tokens}</strong> {game.tokens === 1 ? 'token' : 'tokens'}</span><span className="lives" key={game.lives}><strong>♡ {game.lives}</strong> {game.lives === 1 ? 'life' : 'lives'}</span>{seconds !== undefined && <span className={seconds < 60 ? 'danger-text' : ''}>{seconds <= 0 ? 'Time expired' : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left for this step`}</span>}</div>;
}
export function eventDescription(event: GameEvent, wallet?: string | null): string {
  const actor = 'player' in event ? wallet ? event.player.toLowerCase() === wallet.toLowerCase() ? 'You' : 'Partner' : shortAddress(event.player) : '';
  switch (event.kind) {
    case 'GameCreated': return 'Game created. Waiting for a partner.';
    case 'GameAccepted': return 'Partner joined. Cards dealt.';
    case 'Hinted': return `${wallet ? event.giver.toLowerCase() === wallet.toLowerCase() ? 'You' : 'Partner' : shortAddress(event.giver)} hinted ${event.byColor ? SUITS[event.value].name : `rank ${event.value}`}.`;
    case 'Declared': return `${actor} chose to ${event.action.toLowerCase()} card ${event.slot + 1}.`;
    case 'Resolved': return `${actor} ${event.action === 'Play' ? 'played' : 'discarded'} ${SUITS[color(event.card)].name} ${rank(event.card)}. ${event.action === 'Discard' ? 'Token restored up to the cap.' : event.success ? 'Firework raised.' : 'One life lost.'}`;
    case 'GameEnded': return `Game over. ${event.outcome === 'Win' ? 'Won' : 'Lost'} with ${event.score} ${event.score === 1 ? 'point' : 'points'}.`;
    case 'Aborted': return 'Game closed after the deadline.';
  }
}
export function Log({ events, wallet, mock, offline = false }: { events: GameEvent[]; wallet?: string | null; mock: boolean; offline?: boolean }) {
  return <section className="move-log"><h2>At the table</h2>{!events.length && <p className="muted">Moves will appear here.</p>}<ol>{[...events].reverse().map((e, i) => <li key={`${e.tx}-${e.kind}-${i}`}><p>{eventDescription(e, wallet)}</p>{!offline && <TxLink hash={e.tx} mock={mock} />}</li>)}</ol></section>;
}
export function ErrorBox({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="error-box" role="alert"><strong>Couldn’t complete that.</strong><p>{message}</p><p>Check your wallet and Sepolia connection, then try again. Practice works offline.</p>{retry && <button onClick={retry}>Try again</button>}</div>;
}
export const suitStyle = (index: number): CSSProperties => ({ color: `var(--${SUITS[index].className})` });
