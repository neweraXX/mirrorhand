// sRGB WCAG 2 contrast, using the actual shipped CSS values. Run in drun.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const css = fs.readFileSync('web/src/styles/app.css', 'utf8');
const tokens = Object.fromEntries([...css.matchAll(/--([a-z-]+):\s*(#[a-f\d]{3,6})/gi)].map(m => [m[1], m[2]]));
function luminance(value) {
  let hex = (tokens[value] || value).replace('#', '');
  if (hex.length === 3) hex = [...hex].map(c => c + c).join('');
  const rgb = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
}
const pairs = [];
function test(label, foreground, background, minimum = 4.5) {
  const a = luminance(foreground), b = luminance(background);
  const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  pairs.push({ label, foreground: tokens[foreground] || foreground, background: tokens[background] || background, ratio: Number(ratio.toFixed(3)), minimum, pass: ratio >= minimum });
}
for (const bg of ['canvas', 'surface', 'selected', '#e3e4eb', '#e2eee6', '#e6e7ed', '#ededf1', '#e2e4ee']) {
  test(`Text / ${bg}`, 'text', bg); test(`Secondary / ${bg}`, 'muted', bg);
}
test('Primary button', '#ffffff', 'brand'); test('Primary hover', '#ffffff', 'brand-hover');
test('Card back', '#ffffff', 'strong');
test('Link', '#30479f', 'canvas'); test('Link on white', '#30479f', 'surface');
test('Mock banner', '#343c69', '#e5e8f6'); test('Hint label', '#343c69', 'selected');
test('Error message', '#7f3030', '#fff1f0'); test('Error text', 'danger', 'canvas');
test('Win symbol', 'success', '#e2eee6', 3);
for (const bg of ['canvas', 'surface', 'selected']) {
  test(`Control boundary / ${bg}`, 'control', bg, 3); test(`Focus / ${bg}`, 'brand', bg, 3);
}
const backgrounds = ['#fcf0ef', '#fcf5e5', '#edf7f4', '#eef3fc'];
['coral', 'amber', 'teal', 'blue'].forEach((suit, i) => {
  for (const bg of ['surface', backgrounds[i], 'selected', '#e3e4eb']) test(`${suit} text and shape / ${bg}`, suit, bg);
  test(`${suit} raised firework`, '#ffffff', suit);
});
fs.writeFileSync('web/tests/contrast.json', JSON.stringify(pairs, null, 2));
for (const row of pairs) console.log(`${row.pass ? 'PASS' : 'FAIL'} ${row.label}: ${row.ratio}:1 (>=${row.minimum})`);
assert.ok(pairs.every(row => row.pass), 'Some contrast pairs failed');
console.log(`PASS: ${pairs.length} contrast pairs`);
