// Measures how much the image churns while the SIM IS PAUSED. With the sim
// frozen, anything that still moves is shader-time animation: heat haze,
// flicker, sway. Captures N frames a fixed wall-time apart for offline diffing.
// usage: node scripts/shimmer.mjs <url> <label> <outdir>
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const [url, label, outDir] = process.argv.slice(2);
fs.mkdirSync(outDir, { recursive: true });
const b = await chromium.launch({ headless: true });
const page = await b.newPage({ viewport: { width: 900, height: 600 } });
page.on('pageerror', (e) => console.log('PAGEERROR', String(e)));
await page.goto(url + '?testmode=1&trees=9000');
await page.waitForFunction(() => window.__app?.ready === true, null, { timeout: 120000 });
await page.waitForFunction(() => window.__app?.scene === 'sim', null, { timeout: 120000 });
await page.evaluate(() => window.__app.api.setClean(true));
await page.evaluate(() => window.__app.api.fastForward(40));
// stand at the fire, then freeze the simulation entirely
await page.evaluate(() => { window.__app.api.setCamera('firefighter'); window.__app.api.setTimeOfDay('afternoon'); });
await page.waitForTimeout(3500);
await page.evaluate(() => window.__app.api.setPaused(true));
await page.waitForTimeout(1500);
for (let i = 0; i < 3; i++) {
  await page.screenshot({ path: `${outDir}/${label}-${i}.png` });
  await page.waitForTimeout(1100);
}
console.log(`[${label}] captured 3 frames, sim paused`);
await b.close();
