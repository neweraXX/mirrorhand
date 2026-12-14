/* Replay + Judge on REAL Sepolia data, NO wallet. Playwright image with --net. */
const { chromium } = require('/tmp/mirrorhand-tools/node_modules/playwright');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const bs = spawnSync('npm', ['--prefix', 'web', 'run', 'build'], { stdio: 'inherit' }); if (bs.status) process.exit(bs.status);
  const server = spawn(process.execPath, ['web/node_modules/vite/bin/vite.js', 'preview', 'web', '--host', '0.0.0.0', '--port', '4173', '--strictPort'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch('http://127.0.0.1:4173'); break; } catch { await sleep(200); } }
  const browser = await chromium.launch({ headless: true }); const out = { errors: [], pages: {} };
  const dir = 'web/tests/shots/live'; fs.mkdirSync(dir, { recursive: true });
  try {
    for (const vp of [{ width: 1440, height: 1000, tag: '1440' }, { width: 390, height: 844, tag: '390' }]) {
      const page = await (await browser.newContext({ viewport: { width: vp.width, height: vp.height } })).newPage();
      page.on('pageerror', (e) => out.errors.push(String(e).slice(0, 200)));
      page.on('console', (m) => { if (m.type() === 'error') out.errors.push('console: ' + m.text().slice(0, 200)); });
      for (const [name, url] of [['replay', '/?replay=3'], ['judge', '/?screen=replay']]) {
        await page.goto('http://127.0.0.1:4173' + url); await sleep(9000);
        await page.screenshot({ path: `${dir}/${name}-${vp.tag}.png`, fullPage: true });
        out.pages[`${name}-${vp.tag}`] = (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 1400);
      }
    }
  } finally { await browser.close(); server.kill(); fs.writeFileSync('web/tests/e2e-replay.json', JSON.stringify(out, null, 2)); }
})().catch((e) => { console.error('FATAL', String(e).slice(0, 300)); process.exit(1); });
