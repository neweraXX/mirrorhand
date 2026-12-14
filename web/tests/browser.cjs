/* Run only through drun with the Playwright Docker image. No real wallets. */
const { chromium } = require('/tmp/mirrorhand-tools/node_modules/playwright');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const assert = require('node:assert/strict');

async function main() {
  const round = process.argv[2] || 'final';
  const build = spawnSync('npm', ['--prefix', 'web', 'run', 'build'], { stdio: 'inherit' });
  if (build.status !== 0) process.exit(build.status || 1);
  const server = spawn(process.execPath, ['web/node_modules/vite/bin/vite.js', 'preview', 'web', '--host', '0.0.0.0', '--port', '4173', '--strictPort'], { stdio: 'inherit' });
  const browser = await chromium.launch({ headless: true });
  let checks = 0;
  const errors = [];
  const check = (condition, message) => { assert.ok(condition, message); checks++; };
  async function keyboardActivate(page, target) {
    for (let attempt = 0; attempt < 70; attempt++) {
      if (await target.evaluate(el => el === document.activeElement)) { await page.keyboard.press('Enter'); return; }
      await page.keyboard.press('Tab');
    }
    throw new Error('Could not reach control with Tab');
  }
  try {
    for (let retry = 0; retry < 50; retry++) { try { await fetch('http://127.0.0.1:4173'); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
    const scenarios = [
      ['home', '?mock=1'], ['tutorial', '?mock=1&screen=tutorial'], ['practice', '?mock=1&screen=practice'],
      ['wait-accept', '?mock=1&game=1&state=WaitAccept'], ['active', '?mock=1&game=1'],
      ['pending', '?mock=1&game=1&state=Pending'], ['ended-win', '?mock=1&game=1&state=EndedWin'],
      ['ended-lose', '?mock=1&game=1&state=EndedLose'], ['aborted', '?mock=1&game=1&state=Aborted'],
      ['wallet-error', '?mock=1&game=1&state=WalletError'], ['replay', '?mock=1&replay=2'],
    ];
    const dir = `web/tests/shots/${round}`;
    fs.mkdirSync(dir, { recursive: true });
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.on('pageerror', e => errors.push(String(e)));
      for (const [name, url] of scenarios) {
        await page.goto(`http://127.0.0.1:4173/${url}`);
        if (name === 'wallet-error') { await page.getByRole('button', { name: 'Connect wallet', exact: true }).click(); await page.getByRole('alert').first().waitFor(); }
        if (name === 'practice') {
          await page.getByRole('button', { name: 'Give hint · 1 token' }).click();
          await page.waitForTimeout(1200);
        }
        if (['active', 'pending', 'ended-win', 'ended-lose', 'aborted'].includes(name)) {
          await page.locator('.partner-hand').waitFor();
          await page.waitForFunction(() => document.querySelectorAll('.partner-hand .card-loading').length === 0, { timeout: 12000 });
        }
        else await page.waitForTimeout(150);
        const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
        check(overflow.scroll <= overflow.client, `${name} ${viewport.width}: horizontal overflow ${JSON.stringify(overflow)}`);
        if (viewport.width === 390 && ['active', 'practice', 'pending'].includes(name)) check(await page.evaluate(() => document.querySelector('.actions').getBoundingClientRect().top > document.querySelector('.table-sidebar').getBoundingClientRect().top), `${name}: actions follow sidebar on mobile`);
        check(await page.getByText('This project is not audited, endorsed or operated by Zama. Use at your own risk.', { exact: true }).count() === 1, `${name}: disclaimer`);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: `${dir}/${name}-${viewport.width}.png`, fullPage: true });
      }
      await context.close();
    }
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(String(e)));
    // Keyboard tutorial and the full offline engine/bot loop.
    await page.goto('http://127.0.0.1:4173/?mock=1&screen=tutorial');
    await keyboardActivate(page, page.getByRole('button', { name: 'Ask Wick for a hint' }));
    check(await page.getByText('A hint is something you can trust.', { exact: true }).count() > 0, 'keyboard tutorial hint');
    const matching = page.locator('.card-unit').filter({ has: page.getByText('rank 1', { exact: true }) }).getByRole('button');
    await keyboardActivate(page, matching); await keyboardActivate(page, page.getByRole('button', { name: /^Play card/ }));
    check(await page.getByText('Sometimes the best move is to let go.', { exact: true }).count() > 0, 'tutorial engine play');
    await keyboardActivate(page, page.getByRole('button', { name: /^Discard card/ }));
    await keyboardActivate(page, page.getByRole('button', { name: 'Try a full practice game' }));
    await page.getByRole('heading', { name: 'Your turn. Trust your teammate.' }).waitFor();
    await keyboardActivate(page, page.getByRole('button', { name: 'Discard your card 1', exact: true }));
    await keyboardActivate(page, page.getByRole('button', { name: 'Reveal & resolve', exact: true }));
    await page.waitForTimeout(1100);
    check((await page.locator('.move-log').innerText()).includes('discarded'), 'practice declare/resolve/bot');
    await page.getByRole('button', { name: 'Start over', exact: true }).click();
    await page.waitForTimeout(200);
    check((await page.locator('.stats').innerText()).includes('0 / 14'), 'practice reset');
    check(await page.locator('.own-hand .hint-label').count() === 0, 'practice reset clears hint history');
    // Genuine mock refusal returned by the adapter; reload hint history.
    await page.goto('http://127.0.0.1:4173/?mock=1&game=1');
    await page.getByRole('button', { name: 'Try to read my own card' }).click();
    await page.getByText(/Mock NotEntitled/).waitFor(); checks++;
    // Create, invite, bot accept, submit and resolve, keeping tx receipts.
    await page.goto('http://127.0.0.1:4173/?mock=1');
    await page.getByRole('button', { name: 'Play with Wick', exact: true }).click();
    await page.getByRole('heading', { name: 'Your turn. Trust your teammate.' }).waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'Play your card 1', exact: true }).click();
    await page.getByRole('button', { name: 'Reveal & resolve', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Reveal & resolve', exact: true }).click();
    await page.getByRole('heading', { name: 'Transaction receipts', exact: true }).waitFor();
    await page.getByText(/s decryption/).waitFor({ timeout: 15000 }); checks++;
    // Wallet errors retain input; read-only Replay requires no wallet.
    await page.goto('http://127.0.0.1:4173/?mock=1&state=WalletError');
    await page.getByRole('textbox', { name: 'Partner wallet address' }).fill('0x3333333333333333333333333333333333333333');
    await page.getByRole('button', { name: 'Create game', exact: true }).click();
    await page.getByRole('alert').waitFor();
    check(await page.getByRole('textbox', { name: 'Partner wallet address' }).inputValue() === '0x3333333333333333333333333333333333333333', 'form survives wallet error');
    await page.getByRole('button', { name: 'Replay & Judge', exact: true }).click();
    await page.getByRole('heading', { name: 'Every move leaves a trail.' }).waitFor();
    await page.locator('#replay-progress:not([disabled])').waitFor();
    const previousCursor = Number(await page.locator('#replay-progress').inputValue());
    await page.getByRole('button', { name: 'Previous event' }).click();
    check(Number(await page.locator('#replay-progress').inputValue()) === previousCursor - 1, 'replay backwards');
    // Recovery from a missing game and expired game closure.
    await page.getByRole('textbox', { name: 'Game ID' }).fill('999999');
    await page.getByRole('button', { name: 'Load replay', exact: true }).click();
    await page.getByRole('alert').waitFor();
    await page.getByRole('textbox', { name: 'Game ID' }).fill('1');
    await page.getByRole('button', { name: 'Load replay', exact: true }).click();
    await page.waitForTimeout(100);
    check(await page.getByRole('alert').count() === 0, 'replay recovery');
    await page.goto('http://127.0.0.1:4173/?mock=1&game=1&state=Expired');
    await page.getByRole('button', { name: 'Claim timeout', exact: true }).click();
    await page.getByRole('heading', { name: 'This table is closed.' }).waitFor(); checks++;
    await page.goto('http://127.0.0.1:4173/?mock=1&game=1&state=EndedWin');
    await page.getByRole('button', { name: 'Play again', exact: true }).click();
    await page.getByRole('heading', { name: "Your teammate sees your cards. You can't, and neither can your wallet." }).waitFor(); checks++;
    // Narrow viewport, 200% zoom equivalent layout and focus.
    for (const width of [320, 389, 760, 761, 1100]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('http://127.0.0.1:4173/?mock=1&game=1');
      check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `width ${width}`);
    }
    await page.setViewportSize({ width: 720, height: 450 });
    await page.getByRole('button', { name: 'Practice', exact: true }).focus();
    check(await page.getByRole('button', { name: 'Practice', exact: true }).evaluate(el => getComputedStyle(el).outlineStyle !== 'none'), 'visible keyboard focus');
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'Your turn. Trust your teammate.' }).waitFor();
    check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '200% layout');
    check(await page.locator('.playing-card').first().evaluate(el => getComputedStyle(el).animationName === 'none'), 'reduced motion disables card animation');
    await context.close();
    check(errors.length === 0, `browser errors: ${errors.join('\n')}`);
    fs.writeFileSync(`${dir}/checks.json`, JSON.stringify({ checks, errors, screenshots: scenarios.length * 2, viewports: ['1440x900', '390x844'], round }, null, 2));
    console.log(`PASS: ${checks} checks; ${scenarios.length * 2} screenshots; zero browser errors.`);
  } finally { await browser.close(); server.kill('SIGTERM'); }
}
main().catch(e => { console.error(e); process.exit(1); });
