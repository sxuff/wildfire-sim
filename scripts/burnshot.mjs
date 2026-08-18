// Burning-forest capture: frames the active fire front from ground level, where
// scorch/char/torching detail on individual trees is actually visible.
// usage: node scripts/burnshot.mjs <url> <label> <outdir>
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const [url, label, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(url + '?testmode=1&trees=9000');
await page.waitForFunction(() => window.__app?.ready === true, null, { timeout: 120000 });
await page.waitForFunction(() => window.__app?.scene === 'sim', null, { timeout: 120000 });
await page.evaluate(() => window.__app.api.setClean(true));

// burn a while so trees reach every stage: heated, smoking, torching, charred
await page.evaluate(() => window.__app.api.fastForward(40));
const s = await page.evaluate(() => {
  const t = window.__app.world.sim.trees;
  const c = [0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < window.__app.world.sim.treeCount; i++) c[t.state[i]]++;
  return { sim: window.__app.sim, treeStates: c };
});
console.log(`[${label}] states healthy=${s.treeStates[0]} heated=${s.treeStates[1]} smoking=${s.treeStates[2]} ground=${s.treeStates[3]} crown=${s.treeStates[4]} char=${s.treeStates[5]} smolder=${s.treeStates[6]}`);
console.log(`[${label}] sim`, JSON.stringify(s.sim));

// Use the built-in rigs: the firefighter camera already picks a stand-off point
// upwind with line of sight to the front and clear of trunks, which naive
// placement does not (it parks the lens inside a crown).
const shot = async (name, cam, tod) => {
  await page.evaluate(([c, t]) => {
    const app = window.__app;
    app.api.setTimeOfDay(t);
    app.api.setCamera(c);
  }, [cam, tod]);
  await page.waitForTimeout(3600);
  await page.screenshot({ path: `${outDir}/${label}-${name}.png`, timeout: 60000 });
  console.log(`[${label}] ${name}`);
};

await shot('ground-day', 'firefighter', 'afternoon');
await shot('ground-sunset', 'firefighter', 'sunset');
await shot('ground-night', 'firefighter', 'night');
await shot('drone-day', 'drone', 'afternoon');
await shot('cine-sunset', 'cinematic', 'sunset');

console.log(`[${label}] errors`, JSON.stringify(errors.slice(0, 4)));
await browser.close();
