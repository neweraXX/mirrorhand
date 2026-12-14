/* Playtest harness: drives the REAL built web app in Chromium and exposes a tiny HTTP API to an external "player".
   The player (a Codex agent) sees only what a human sees: visible text, numbered controls, a screenshot.
   MODE=live injects a TEST wallet (PK_BROWSER) as window.ethereum; MODE=practice needs no key. Run in the Playwright image with --net. */
const { chromium } = require('/tmp/mirrorhand-tools/node_modules/playwright');
const { spawn } = require('node:child_process');
const http = require('node:http'); const fs = require('node:fs');
const NAME = process.env.TESTER || 'tester', MODE = process.env.MODE || 'practice', RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const BASE = (process.env.BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, ''); // BASE_URL = test the PUBLIC site instead of a local preview
const OUT = `web/tests/agent/${NAME}`; fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let step = 0;
(async () => {
  const preview = process.env.BASE_URL ? { kill() {} } : spawn(process.execPath, ['web/node_modules/vite/bin/vite.js', 'preview', 'web', '--host', '0.0.0.0', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/'); break; } catch { await sleep(250); } }
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (MODE === 'live') {
    const umd = fs.readFileSync('/work/web/node_modules/ethers/dist/ethers.umd.min.js', 'utf8');
    await context.addInitScript(({ umd, pk, rpc }) => {
      const ethers = new Function('window', umd + '\n;return window.ethers;')(window);
      const w = new ethers.Wallet(pk, new ethers.JsonRpcProvider(rpc, 11155111, { staticNetwork: true }));
      const rp = new ethers.JsonRpcProvider(rpc, 11155111, { staticNetwork: true });
      window.ethereum = { isMetaMask: true, on() {}, removeListener() {}, async request({ method, params = [] }) {
        switch (method) {
          case 'eth_requestAccounts': case 'eth_accounts': return [w.address];
          case 'eth_chainId': return '0xaa36a7'; case 'net_version': return '11155111';
          case 'wallet_switchEthereumChain': case 'wallet_addEthereumChain': return null;
          case 'personal_sign': return w.signMessage(ethers.getBytes(params[0]));
          case 'eth_signTypedData_v4': { const t = JSON.parse(params[1]); const types = { ...t.types }; delete types.EIP712Domain; return w.signTypedData(t.domain, types, t.message); }
          case 'eth_sendTransaction': { const { from, gas, ...tx } = params[0]; return (await w.connect(rp).sendTransaction({ ...tx, ...(gas ? { gasLimit: gas } : {}) })).hash; }
          default: return rp.send(method, params);
        } } };
    }, { umd, pk: process.env.PK_BROWSER, rpc: RPC });
  }
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));
  await page.goto(BASE + '/'); await sleep(1500);
  async function observe() {
    step++;
    const info = await page.evaluate(() => {
      document.querySelectorAll('[data-agent-id]').forEach((e) => e.removeAttribute('data-agent-id'));
      const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const els = [...document.querySelectorAll('button, a[href], input, select, textarea, [role="button"], summary')].filter(vis);
      const controls = els.map((e, i) => { e.setAttribute('data-agent-id', String(i)); const name = (e.getAttribute('aria-label') || e.innerText || e.value || e.placeholder || e.getAttribute('title') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        return { i, tag: e.tagName.toLowerCase(), name, disabled: !!e.disabled || e.getAttribute('aria-disabled') === 'true', ...(e.tagName === 'INPUT' ? { placeholder: e.placeholder || '' } : {}) }; });
      return { url: location.pathname + location.search, text: document.body.innerText.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, 3200), controls };
    });
    const shot = `${OUT}/step-${String(step).padStart(3, '0')}.png`; await page.screenshot({ path: shot });
    return { step, ...info, screenshot: shot, errors: errors.slice(-3) };
  }
  async function act(a) {
    const loc = page.locator(`[data-agent-id="${a.index}"]`);
    if (a.action === 'click') await loc.click({ timeout: 8000 });
    else if (a.action === 'type') { await loc.fill(String(a.text ?? ''), { timeout: 8000 }); }
    else if (a.action === 'wait') await sleep(Math.min(Number(a.ms) || 3000, 20000));
    else if (a.action === 'goto') await page.goto(BASE + String(a.path || '/'));
    await sleep(a.action === 'wait' ? 200 : 1200);
  }
  const server = http.createServer(async (req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', async () => {
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      try {
        if (req.url === '/observe') return send(200, await observe());
        if (req.url === '/act') { const a = JSON.parse(body || '{}'); let err = null; try { await act(a); } catch (e) { err = String(e.message).split('\n')[0].slice(0, 160); } return send(200, { error: err, ...(await observe()) }); }
        if (req.url === '/quit') { send(200, { ok: true }); setTimeout(async () => { await browser.close(); preview.kill(); process.exit(0); }, 200); return; }
        send(404, { error: 'unknown' });
      } catch (e) { send(500, { error: String(e.message).slice(0, 200) }); }
    });
  });
  server.listen(8080, '0.0.0.0', () => console.log('HARNESS_READY', NAME, MODE));
})().catch((e) => { console.error('HARNESS_FATAL', String(e).slice(0, 300)); process.exit(1); });
