import { useEffect, useMemo, useState } from 'react';
import type { ChainApi, TxInfo } from '../chain/types';
import { DISCLAIMER, WICK_ADDRESS } from '../config';
import { loadChainApi } from './api';
import { Board } from './Board';
import { Card, ErrorBox, TxLink } from './components';
import { createMockChain, MOCK_PARTNER } from './dev/mockChain';
import { Replay } from './Replay';
import { RULES, shortAddress } from './rules';
import { Tutorial } from './Tutorial';

type Screen = 'home' | 'live' | 'practice' | 'tutorial' | 'replay';
function route(): Screen {
  const p = new URLSearchParams(location.search);
  if (p.has('game')) return 'live';
  if (p.has('replay')) return 'replay';
  const screen = p.get('screen');
  return screen === 'live' || screen === 'practice' || screen === 'tutorial' || screen === 'replay' ? screen : 'home';
}
export default function App() {
  const query = new URLSearchParams(location.search);
  const mock = query.get('mock') === '1';
  const scenario = query.get('state') ?? 'Active';
  const rawId = query.get('game') ?? '1';
  const id = /^[1-9]\d*$/.test(rawId) ? BigInt(rawId) : 1n;
  const [screen, setScreen] = useState<Screen>(route);
  const [api, setApi] = useState<ChainApi | null>(() => mock ? createMockChain({ scenario }) : null);
  const [wallet, setWallet] = useState<string | null>(() => api?.address() ?? null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [partner, setPartner] = useState('');
  const [receipt, setReceipt] = useState<TxInfo>();
  const [practiceSeed, setPracticeSeed] = useState(41);
  const [practiceSession] = useState(() => String(Date.now()));
  const practiceApi = useMemo(() => createMockChain({ offline: true, seed: practiceSeed }), [practiceSeed]);
  const wick = mock ? MOCK_PARTNER : WICK_ADDRESS;
  useEffect(() => {
    if (mock) return;
    let alive = true;
    loadChainApi().then(connection => { if (alive) { setApi(connection); setWallet(connection.address()); } }).catch(e => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [mock]);
  useEffect(() => { const pop = () => setScreen(route()); addEventListener('popstate', pop); return () => removeEventListener('popstate', pop); }, []);
  function navigate(next: Screen, gameId?: bigint) {
    const p = new URLSearchParams(); if (mock) p.set('mock', '1');
    if (next === 'live') p.set('game', String(gameId ?? id)); else if (next === 'replay' && gameId) p.set('replay', String(gameId)); else if (next !== 'home') p.set('screen', next);
    history.pushState(null, '', `${location.pathname}${p.size ? `?${p}` : ''}`); setScreen(next); setError('');
    requestAnimationFrame(() => { document.getElementById('main')?.focus(); window.scrollTo(0, 0); });
  }
  async function connect() {
    if (!api) { setError('Live connection is unavailable in this build. Practice works offline; use ?mock=1 to preview Live.'); return; }
    setBusy('Connecting'); setError('');
    try { setWallet(await api.connect()); } catch (e) { setError(e instanceof Error ? e.message : 'Unlock your wallet and try Connect again.'); } finally { setBusy(''); }
  }
  async function create(address: string) {
    if (!api) { setError('Live connection is unavailable. Try Practice.'); return; }
    setBusy('Creating game'); setError('');
    try {
      if (!wallet) setWallet(await api.connect());
      const result = await api.createGame(address); setReceipt(result.tx); navigate('live', result.id);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not create the game. Check your wallet and try again.'); } finally { setBusy(''); }
  }
  function again() { if (screen === 'practice') setPracticeSeed(s => s + 1); else { navigate('home'); setReceipt(undefined); } }
  return <div className="app-shell"><a className="skip-link" href="#main">Skip to game</a><header className="app-header"><a className="wordmark" href={mock ? '?mock=1' : './'} onClick={e => { e.preventDefault(); navigate('home'); }}><span className="brand-mark" aria-hidden="true">◇<span>◇</span></span>Mirrorhand</a><nav aria-label="Main navigation"><button aria-current={screen === 'tutorial' ? 'page' : undefined} onClick={() => navigate('tutorial')}>How to play</button><button aria-current={screen === 'practice' ? 'page' : undefined} onClick={() => navigate('practice')}>Practice</button><button aria-current={screen === 'replay' ? 'page' : undefined} onClick={() => navigate('replay')}>Replay &amp; Judge</button></nav><div className="wallet-status"><span>{mock ? 'Mock · no network' : wallet ? 'Sepolia · connected' : 'Sepolia · wallet offline'}</span><button disabled={!!busy} onClick={connect}>{busy === 'Connecting' ? 'Connecting…' : wallet ? shortAddress(wallet) : 'Connect wallet'}</button></div></header>
    {mock && <div className="mock-banner">Mock demo · synthetic cards, permissions and transactions. No network needed.</div>}
    <main id="main" tabIndex={-1}>
      {error && screen !== 'practice' && screen !== 'tutorial' && <ErrorBox message={error} retry={api ? connect : undefined} />}
      {busy === 'Creating game' && <p role="status">Creating game… Confirm in your wallet. Waiting for the transaction.</p>}
      {screen === 'home' && <div className="home-layout"><section className="home-intro"><p className="eyebrow">A game of trust, for two.</p><h1>Your teammate sees your cards. You can't, and neither can your wallet.</h1><p className="home-copy">Two hands. One shared score. Give a clue, take a chance, and build something neither of you could build alone.</p><div className="home-entry"><button className="primary" onClick={() => navigate('tutorial')}>Learn in 60 s <span aria-hidden="true">↗</span></button><button disabled={!wick || !!busy} onClick={() => create(wick)}>Play with Wick</button></div>{!wick && <p className="muted">Wick isn’t configured for this build. Try Practice or invite a friend.</p>}<p className="muted">No wallet for the lesson or Practice. Live plays on Sepolia.</p>
        <div className="entry-list"><form onSubmit={e => { e.preventDefault(); void create(partner); }}><label htmlFor="partner">Create PvP game</label><p>Invite someone whose hand you can trust.</p><div className="pvp-input"><input id="partner" aria-label="Partner wallet address" placeholder="Partner’s wallet address · 0x…" value={partner} onChange={e => setPartner(e.target.value)} required pattern="0x[0-9a-fA-F]{40}" /><button disabled={!!busy}>Create game</button></div></form><button className="watch-entry" onClick={() => navigate('replay')}>Watch a played game <span>No wallet needed ↗</span></button></div>
      </section><section className="home-table" aria-label="Illustration of how hands work"><div className="table-caption"><span>Across the table</span><strong>Their hand. Your eyes.</strong></div><div className="hand illustration-hand"><Card card={0} slot={0} /><Card card={5} slot={1} /></div><div className="table-thread"><span>◆</span><span>●</span><p>Clues go both ways.</p><span>▲</span><span>■</span></div><div className="hand illustration-hand"><Card hidden slot={0} /><Card hidden slot={1} /></div><div className="table-caption"><strong>Your hand. Their eyes.</strong><span>Illustration · cards shown are examples</span></div></section><div className="home-rule"><span>✦</span><p>Make {RULES.winScore} points in {RULES.turns} shared turns.<br /><strong>The trick is seeing through each other.</strong></p><button onClick={() => navigate('practice')}>Try Practice</button></div><div className="why-chain"><h2>Why a blockchain?</h2><p>On a normal website the server knows every card, so someone could peek or cheat. Here a smart contract deals random cards and keeps them encrypted: only your partner’s wallet can unlock your hand, and nobody can read it, including the people who built this. One honest exception: in a game with Wick, the person running Wick can read your cards, like any teammate would.</p></div></div>}
      {screen === 'tutorial' && <Tutorial onPractice={() => navigate('practice')} onLive={() => navigate('home')} />}
      {screen === 'practice' && <Board key={practiceSeed} api={practiceApi} id={1n} wallet={practiceApi.address()} mode="practice" session={`practice:${practiceSession}:${practiceSeed}`} onConnect={() => {}} onAgain={again} />}
      {screen === 'live' && <>{receipt && <div className="creation-receipt"><TxLink hash={receipt.hash} mock={mock} /><span>{receipt.seconds.toFixed(2)} s transaction</span></div>}{/^[1-9]\d*$/.test(rawId) ? <Board api={api} id={id} wallet={wallet} mode={mock ? 'mock' : 'live'} session={mock ? `mock:${scenario}` : undefined} onConnect={connect} onAgain={again} /> : <ErrorBox message="The invitation contains an invalid game ID. Ask your partner for the full link, or create a new game." />}</>}
      {screen === 'replay' && <Replay api={api} mock={mock} />}
    </main><footer><span>Mirrorhand · Built on trust.</span><p>{DISCLAIMER}</p></footer></div>;
}
