import { useState } from 'react';
import { applyDiscard, applyHint, applyPlay, newGame, rank, type GameState, type Slot } from '@engine/game';
import { Card, Fireworks, Stats } from './components';
import { RULES } from './rules';

function lessonGame(): GameState {
  for (let seed = 1; ; seed++) {
    const game = newGame(seed);
    if (game.hands[0].some(c => rank(c) === Math.min(...RULES.ranks))) return game;
  }
}
const stages = [
  { time: '0–15 s', title: 'A different kind of card game.', copy: 'You see Wick’s cards. Wick sees yours. Work together without turning your hand around.' },
  { time: '15–35 s', title: 'A hint is something you can trust.', copy: 'Wick says which of your cards are rank 1. Choose a matching card and play it to start a firework.' },
  { time: '35–50 s', title: 'Sometimes the best move is to let go.', copy: 'Select a card and discard it. You get a hint token back, and a fresh card takes its place. Playing or discarding has two steps: you choose, then the card is revealed and checked. Anyone can do the second step, and Wick usually does it for you within seconds.' },
  { time: '50–60 s', title: 'Small hints. Shared fireworks.', copy: `Reach ${RULES.winScore} points with lives left at the end of ${RULES.turns} shared turns. A wrong play costs a life. You have ${RULES.lives}.` },
];
export function Tutorial({ onPractice, onLive }: { onPractice: () => void; onLive: () => void }) {
  const [game, setGame] = useState(lessonGame);
  const [stage, setStage] = useState(0);
  const [slot, setSlot] = useState<Slot>(0);
  const [feedback, setFeedback] = useState('');
  const current = stages[stage];
  const next = () => {
    if (stage === 0) {
      setGame(applyHint(applyHint(game, 0, { byColor: false, value: Math.min(...RULES.ranks) }), 1, { byColor: false, value: Math.min(...RULES.ranks) }));
      setStage(1);
    } else if (stage === 1) {
      if (!game.hints[0][slot]?.matches) { setFeedback('That card was marked “Not rank 1”. Select the card Wick said matches.'); return; }
      const played = applyPlay(game, 0, slot);
      setGame(applyDiscard(played, 1, 0)); setStage(2);
    } else if (stage === 2) { setGame(applyDiscard(game, 0, slot)); setStage(3); }
    setFeedback('');
  };
  return <>
    <div className="page-heading"><div><p className="eyebrow">Learn in 60 s · offline lesson</p><h1>{current.title}</h1></div><button onClick={() => { setGame(lessonGame()); setStage(0); setFeedback(''); }}>Restart lesson</button></div>
    <div className="lesson-layout"><section className="lesson-guide"><div className="lesson-progress" aria-label={`Lesson step ${stage + 1} of ${stages.length}`}>{stages.map((s, i) => <span key={s.time} className={i <= stage ? 'done' : ''} />)}</div><p className="eyebrow">{current.time} · at your pace</p><h2>{current.title}</h2><p>{current.copy}</p><div className="lesson-note">{stage === 0 ? 'The face-down cards are yours. There is no peek button.' : stage === 1 ? 'Hints tell you both what matches and what does not. Keep both clues.' : stage === 2 ? 'A new card clears the old hints for that slot.' : 'Cards are drawn with replacement. Duplicates are possible. Hints cost a token; discards restore one.'}</div>{feedback && <p role="alert" className="danger-text">{feedback}</p>}
      {stage < stages.length - 1 ? <button className={`primary ${stage > 0 ? 'lesson-confirm' : ''}`} onClick={next}>{stage === 0 ? 'Ask Wick for a hint' : stage === 1 ? `Play card ${slot + 1}` : `Discard card ${slot + 1}`}</button> : <div className="button-row"><button className="primary" onClick={onPractice}>Try a full practice game</button><button onClick={onLive}>Ready for Live</button></div>}
      <p className="muted">This lesson runs in your browser. Live games enforce wallet permissions.</p></section>
      <div className="tutorial-table"><Stats game={game} /><section className="hand-row"><div className="section-line"><h2>Wick’s cards</h2><span>You see these</span></div><div className="hand">{RULES.slots.map(s => <Card key={s} slot={s} card={game.hands[1][s]} />)}</div></section><Fireworks values={game.fireworks} /><section className="hand-row"><div className="section-line"><h2>Your cards</h2><span>Wick sees these</span></div><div className="hand">{RULES.slots.map(s => <Card key={s} slot={s} hidden selected={slot === s} onSelect={() => setSlot(s)} hints={game.hints[0][s] ? [{ ...game.hints[0][s]!, tx: 'lesson' }] : []} />)}</div></section>{stage > 0 && stage < stages.length - 1 && <div className="mobile-lesson-action"><p>{stage === 1 ? 'Select a card marked “rank 1”, then play it.' : 'Select any card, then discard it to get a token back.'}</p>{feedback && <p role="alert" className="danger-text">{feedback}</p>}<button className="primary" onClick={next}>{stage === 1 ? `Play card ${slot + 1}` : `Discard card ${slot + 1}`}</button></div>}</div>
    </div>
  </>;
}
