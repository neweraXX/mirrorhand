/* CLEAN FULL GAME through the real web UI on Sepolia: wallet (TEST key PK_BROWSER) -> Play with Wick -> until Ended -> wallet-free Replay.
   Deterministic player (no LLM): alternates a rank-1 hint and a discard. Needs Wick online. Run in the Playwright image with --net. */
const { chromium } = require('/tmp/mirrorhand-tools/node_modules/playwright');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const ethersUmd = fs.readFileSync('/work/web/node_modules/ethers/dist/ethers.umd.min.js', 'utf8');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const dir = 'web/tests/shots/full'; fs.mkdirSync(dir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = { startedAt: new Date().toISOString(), actions: [], errors: [] };
(async () => {
  const bs = spawnSync('npm', ['--prefix', 'web', 'run', 'build'], { stdio: 'inherit' }); if (bs.status) process.exit(bs.status);
  const server = spawn(process.execPath, ['web/node_modules/vite/bin/vite.js', 'preview', 'web', '--host', '0.0.0.0', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch('http://127.0.0.1:4173'); break; } catch { await sleep(200); } }
  const browser = await chromium.launch({ headless: true });
  const t0 = Date.now(); const el = () => Math.round((Date.now() - t0) / 1000);
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    await ctx.addInitScript(({ umd, pk, rpc }) => {
      const ethers = new Function('window', umd + '\n;return window.ethers;')(window);
      const w = new ethers.Wallet(pk, new ethers.JsonRpcProvider(rpc, 11155111, { staticNetwork: true })); const rp = new ethers.JsonRpcProvider(rpc, 11155111, { staticNetwork: true });
      window.ethereum = { isMetaMask: true, on() {}, removeListener() {}, async request({ method, params = [] }) { switch (method) {
        case 'eth_requestAccounts': case 'eth_accounts': return [w.address]; case 'eth_chainId': return '0xaa36a7'; case 'net_version': return '11155111';
        case 'wallet_switchEthereumChain': case 'wallet_addEthereumChain': return null;
        case 'personal_sign': return w.signMessage(ethers.getBytes(params[0]));
        case 'eth_signTypedData_v4': { const t = JSON.parse(params[1]); const types = { ...t.types }; delete types.EIP712Domain; return w.signTypedData(t.domain, types, t.message); }
        case 'eth_sendTransaction': { const { from, gas, ...tx } = params[0]; return (await w.connect(rp).sendTransaction({ ...tx, ...(gas ? { gasLimit: gas } : {}) })).hash; }
        default: return rp.send(method, params); } } };
    }, { umd: ethersUmd, pk: process.env.PK_BROWSER, rpc: RPC });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => out.errors.push('pageerror: ' + String(e).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error') out.errors.push('console: ' + m.text().slice(0, 200)); });
    const snap = () => page.evaluate(() => ({ url: location.search, h1: [...document.querySelectorAll('h1')].map((e) => e.innerText).join(' | '), stats: (document.querySelector('.stats') || {}).innerText || '', btns: [...document.querySelectorAll('button')].filter((b) => !b.disabled && b.offsetParent).map((b) => b.innerText.replace(/\s+/g, ' ').trim()) }));
    const log = (a) => { out.actions.push({ t: el(), a }); console.log(`[${el()}s] ${a}`); };
    await page.goto('http://127.0.0.1:4173/'); await sleep(1500);
    await page.getByRole('button', { name: 'Connect wallet', exact: true }).click(); await sleep(2500); log('connected');
    await page.getByRole('button', { name: 'Play with Wick', exact: true }).click(); log('clicked Play with Wick (create game tx)');
    let gameId = null, k = 0, ended = false; const limit = Date.now() + 28 * 60 * 1000;
    while (Date.now() < limit) {
      await sleep(3500); const s = await snap();
      if (!gameId) { const m = s.url.match(/game=(\d+)/); if (m) { gameId = m[1]; out.gameId = gameId; log('game id ' + gameId); } }
      if (s.btns.includes('Play again')) { ended = true; log('ENDED: ' + s.h1 + ' | ' + s.stats.replace(/\s+/g, ' ')); await page.screenshot({ path: `${dir}/ended.png`, fullPage: true }); out.endedText = { h1: s.h1, stats: s.stats.replace(/\s+/g, ' ') }; break; }
      try {
        if (s.btns.includes('Reveal & resolve')) { await page.getByRole('button', { name: 'Reveal & resolve', exact: true }).click(); log('clicked Reveal & resolve'); await sleep(6000); continue; }
        if (s.btns.includes('Discard your card 1')) {
          const tokens = Number((s.stats.match(/(\d+)\s*tokens?/i) || [0, 0])[1]);
          if (k % 2 === 0 && tokens > 0 && s.btns.includes('Rank 1')) { await page.getByRole('button', { name: 'Rank 1', exact: true }).click(); await page.getByRole('button', { name: /^Give hint/ }).click(); log('hint rank 1'); }
          else { await page.getByRole('button', { name: 'Discard your card 1', exact: true }).click(); log('declare discard'); }
          k++; await sleep(4000);
        }
      } catch (e) { out.errors.push('act: ' + String(e.message).split('\n')[0].slice(0, 160)); }
    }
    out.ended = ended; out.totalSeconds = el();
    if (gameId) { const rp = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage(); await rp.goto(`http://127.0.0.1:4173/?replay=${gameId}`); await sleep(9000); out.replayText = (await rp.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 1500); await rp.screenshot({ path: `${dir}/replay-nowallet.png`, fullPage: true }); }
  } finally { await browser.close(); server.kill(); out.finishedAt = new Date().toISOString(); fs.writeFileSync('web/tests/e2e-full-game.json', JSON.stringify(out, null, 2)); }
})().catch((e) => { console.error('FATAL', String(e.message).slice(0, 300)); out.errors.push('fatal'); fs.writeFileSync('web/tests/e2e-full-game.json', JSON.stringify(out, null, 2)); process.exit(1); });
