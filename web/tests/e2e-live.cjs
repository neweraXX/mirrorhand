/* LIVE browser test on Sepolia with TEST wallets only. Run in the Playwright image with --net.
   PK_BROWSER = player in the browser (invited partner), PK_NODE = creator driven from Node. */
const { chromium } = require('/tmp/mirrorhand-tools/node_modules/playwright');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { Wallet, JsonRpcProvider, Contract } = require('/work/node_modules/ethers');
const ethersUmd = fs.readFileSync('/work/web/node_modules/ethers/dist/ethers.umd.min.js', 'utf8');
const RPC = 'https://ethereum-sepolia-rpc.publicnode.com';
const CONTRACT = process.env.CONTRACT || '0xF3dB2969403e10aB9Fd1A56A152F7EA1769D2913';
const ABI = ['function createGame(address partner) returns (uint256)', 'function hint(uint256 id,bool byColor,uint8 value)',
  'function game(uint256 id) view returns (tuple(address creator,address partner,uint8 status,uint8 outcome,uint8 turn,uint8 lives,uint8 tokens,uint8 score,uint8[4] fireworks,uint64 deadline))',
  'event GameCreated(uint256 indexed id,address indexed creator,address indexed partner,uint64 deadline)'];
const out = { steps: [], errors: [] };
const dir = 'web/tests/shots/live'; fs.mkdirSync(dir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function main() {
  const provider = new JsonRpcProvider(RPC, 11155111, { staticNetwork: true });
  const node = new Wallet(process.env.PK_NODE, provider), browserWallet = new Wallet(process.env.PK_BROWSER);
  const c = new Contract(CONTRACT, ABI, node);
  let t0 = Date.now(); const log = (name, extra) => { out.steps.push({ name, seconds: (Date.now() - t0) / 1000, ...extra }); console.log('STEP', name, JSON.stringify(extra || {})); t0 = Date.now(); };
  const tx = await c.createGame(browserWallet.address); const rc = await tx.wait(1);
  const id = c.interface.parseLog(rc.logs.find((l) => l.topics[0] === c.interface.getEvent('GameCreated').topicHash)).args.id;
  out.gameId = id.toString(); log('node createGame', { id: out.gameId, tx: tx.hash });
  const bs = spawnSync('npm', ['--prefix', 'web', 'run', 'build'], { stdio: 'inherit' }); if (bs.status) process.exit(bs.status);
  const server = spawn(process.execPath, ['web/node_modules/vite/bin/vite.js', 'preview', 'web', '--host', '0.0.0.0', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch('http://127.0.0.1:4173'); break; } catch { await sleep(200); } }
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    await context.addInitScript(({ umd, pk, rpc }) => {
      const run = new Function('window', umd + '\n;return window.ethers;');
      const ethers = run(window);
      const w = new ethers.Wallet(pk, new ethers.JsonRpcProvider(rpc, 11155111, { staticNetwork: true }));
      const rpcp = new ethers.JsonRpcProvider(rpc, 11155111, { staticNetwork: true });
      window.__reqs = [];
      window.ethereum = { isMetaMask: true, on() {}, removeListener() {},
        async request({ method, params = [] }) {
          window.__reqs.push(method);
          switch (method) {
            case 'eth_requestAccounts': case 'eth_accounts': return [w.address];
            case 'eth_chainId': return '0xaa36a7';
            case 'net_version': return '11155111';
            case 'wallet_switchEthereumChain': case 'wallet_addEthereumChain': return null;
            case 'personal_sign': return w.signMessage(ethers.getBytes(params[0]));
            case 'eth_signTypedData_v4': { const t = JSON.parse(params[1]); const types = { ...t.types }; delete types.EIP712Domain; return w.signTypedData(t.domain, types, t.message); }
            case 'eth_sendTransaction': { const { from, gas, ...tx } = params[0]; const r = await w.connect(rpcp).sendTransaction({ ...tx, ...(gas ? { gasLimit: gas } : {}) }); return r.hash; }
            default: return rpcp.send(method, params);
          }
        } };
    }, { umd: ethersUmd, pk: process.env.PK_BROWSER, rpc: RPC });
    const page = await context.newPage();
    page.on('pageerror', (e) => out.errors.push('pageerror: ' + String(e).slice(0, 300)));
    page.on('console', (m) => { if (m.type() === 'error') out.errors.push('console: ' + m.text().slice(0, 300)); });
    const text = async () => (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 1800);
    await page.goto(`http://127.0.0.1:4173/?game=${id}`); await sleep(2500);
    await page.screenshot({ path: `${dir}/1-opened.png`, fullPage: true }); log('opened', { text: await text() });
    const connect = page.getByRole('button', { name: /connect wallet/i }).first();
    if (await connect.count()) { await connect.click(); await sleep(3000); }
    await page.screenshot({ path: `${dir}/2-connected.png`, fullPage: true }); log('connected', { text: await text() });
    const accept = page.getByRole('button', { name: /accept|join/i }).first();
    if (await accept.count()) { await accept.click(); log('clicked accept'); }
    let seen = false; const dl = Date.now() + 150000;
    while (Date.now() < dl) { const tx = await text(); if (/Active|Your turn|Partner’s cards|Partner's cards/i.test(tx) && !/Join the same table/.test(tx)) { seen = true; } await sleep(4000); if (seen && Date.now() - dl > -120000) break; }
    await sleep(15000);
    await page.screenshot({ path: `${dir}/3-after-accept.png`, fullPage: true }); log('after accept', { seen, text: await text() });
    const own = page.getByRole('button', { name: /read my own card/i }).first();
    if (await own.count()) { await own.click(); await sleep(8000); }
    await page.screenshot({ path: `${dir}/4-own-denied.png`, fullPage: true }); log('own-card click', { text: await text() });
    const g = await c.game(id); log('chain state', { status: Number(g.status), turn: Number(g.turn) });
    if (Number(g.status) === 2 && Number(g.turn) % 2 === 0) { const h = await c.hint(id, true, 0); await h.wait(1); log('node hint sent', { tx: h.hash }); await sleep(30000); }
    await page.screenshot({ path: `${dir}/5-after-hint.png`, fullPage: true }); log('after hint', { text: await text(), reqs: await page.evaluate(() => window.__reqs.slice(-12)) });
  } finally { await browser.close(); server.kill(); fs.writeFileSync('web/tests/e2e-live.json', JSON.stringify(out, null, 2)); }
}
main().catch((e) => { out.errors.push('fatal: ' + String(e.message).replace(/0x[0-9a-fA-F]{64}/g, '[hex]').slice(0, 400)); fs.writeFileSync('web/tests/e2e-live.json', JSON.stringify(out, null, 2)); console.error('FATAL', out.errors.at(-1)); process.exit(1); });
