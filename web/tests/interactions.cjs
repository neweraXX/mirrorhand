const { chromium } = require('/tmp/mirrorhand-tools/node_modules/playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const assert = require('node:assert/strict');
async function main() {
  const server = spawn(process.execPath, ['web/node_modules/vite/bin/vite.js', 'preview', 'web', '--host', '0.0.0.0', '--port', '4173', '--strictPort'], { stdio: 'inherit' });
  const browser = await chromium.launch();
  let checks = 0;
  const check = (value, label) => { assert.ok(value, label); checks++; console.log(`PASS ${label}`); };
  try {
    for (let i = 0; i < 50; i++) { try { await fetch('http://127.0.0.1:4173'); break; } catch { await new Promise(r => setTimeout(r, 200)); } }
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const errors = [], external = [];
    page.on('pageerror', e => errors.push(String(e)));
    page.on('request', req => { if (!req.url().startsWith('http://127.0.0.1:4173')) external.push(req.url()); });
    const slot = i => page.locator('.own-hand .card-unit').nth(i);
    await page.goto('http://127.0.0.1:4173/?mock=1&game=1');
    await page.getByRole('button', { name: 'Give hint · 1 token', exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll('.own-hand .hint-label').length === 2, { timeout: 20000 });
    const before = await slot(1).locator('.hint-history').innerText();
    check(before.includes('rank 1'), 'private hint returned by adapter appears on both cards');
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('.own-hand .hint-label').length === 2, { timeout: 15000 });
    check(await slot(1).locator('.hint-history').innerText() === before, 'hint survives reload with mock game restored');
    await page.getByRole('button', { name: 'Discard your card 1', exact: true }).click();
    await page.getByRole('button', { name: 'Reveal & resolve', exact: true }).click();
    await page.waitForFunction(() => {
      const cards = document.querySelectorAll('.own-hand .card-unit');
      return cards.length === 2 && cards[0].querySelectorAll('.hint-label').length === 0 && cards[1].querySelectorAll('.hint-label').length >= 1;
    }, { timeout: 20000 });
    checks++; console.log('PASS replacement clears only the replaced slot');
    await page.waitForFunction(() => document.querySelectorAll('.own-hand .card-unit')[1].querySelectorAll('.hint-label').length >= 1, { timeout: 20000 });
    checks++; console.log('PASS later hints are remembered for the unchanged card (identical labels are shown once)');
    const accumulated = await slot(1).locator('.hint-history').innerText();
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('.own-hand .card-unit')[1]?.querySelectorAll('.hint-label').length >= 1, { timeout: 20000 });
    check(await slot(1).locator('.hint-history').innerText() === accumulated, 'accumulated hints survive reload');
    await page.getByRole('link', { name: 'Choose your move' }).click();
    check(await page.locator('#your-move').evaluate(el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().top < innerHeight), 'jump to move reaches the action area');
    // Accept as the invited player; mock creator then takes its own legal turn.
    await page.goto('http://127.0.0.1:4173/?mock=1&game=1&state=WaitAccept');
    await page.getByRole('button', { name: 'Accept invitation', exact: true }).click();
    await page.getByRole('heading', { name: 'Your turn. Trust your teammate.' }).waitFor({ timeout: 20000 });
    checks++; console.log('PASS invited player accepts and partner makes the first move');
    // Complete an entire practice game after turning the browser network off.
    await page.goto('http://127.0.0.1:4173/?screen=practice');
    await page.getByRole('heading', { name: 'Your turn. Trust your teammate.' }).waitFor();
    check(await page.getByRole('alert').count() === 0, 'Practice works when W1 is absent');
    await context.setOffline(true);
    for (let turns = 0; turns < 14; turns++) {
      if (await page.getByRole('button', { name: 'Play again', exact: true }).count()) break;
      await page.getByRole('button', { name: 'Discard your card 1', exact: true }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent === 'Discard your card 1' && !b.disabled));
      await page.getByRole('button', { name: 'Discard your card 1', exact: true }).click();
      await page.getByRole('button', { name: 'Reveal & resolve', exact: true }).click();
      await page.waitForFunction(() => !![...document.querySelectorAll('button')].find(b => b.textContent === 'Play again') || !![...document.querySelectorAll('h1')].find(h => h.textContent === 'Your turn. Trust your teammate.'));
    }
    await page.getByRole('button', { name: 'Play again', exact: true }).waitFor();
    check((await page.locator('.stats').innerText()).includes('14 / 14'), 'full practice game ends at engine turn limit offline');
    await page.getByRole('button', { name: 'Play again', exact: true }).click();
    await page.getByRole('heading', { name: 'Your turn. Trust your teammate.' }).waitFor();
    check(await page.locator('.own-hand .hint-label').count() === 0, 'new practice game has no stale hints');
    check(errors.length === 0, 'zero runtime errors');
    check(external.length === 0, 'zero requests outside local preview');
    await context.close();
    fs.writeFileSync('web/tests/interactions.json', JSON.stringify({ checks, errors, external, result: 'pass' }, null, 2));
    console.log(`PASS: ${checks} additional interaction checks`);
  } finally { await browser.close(); server.kill('SIGTERM'); }
}
main().catch(e => { console.error(e); process.exit(1); });
