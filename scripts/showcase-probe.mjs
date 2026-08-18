// Fast still-frame probe of the showcase timeline: seeks to key beats and grabs
// one frame each. Far cheaper than rendering the whole clip when all you need is
// "does the composition still work after a merge".
// usage: node scripts/showcase-probe.mjs <url> <outdir> [t1,t2,...]
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const [url, outDir, tlist] = process.argv.slice(2);
const times = (tlist || '2,8,11,15,17,21').split(',').map(Number);
fs.mkdirSync(outDir, { recursive: true });
const b = await chromium.launch({ headless: true });
const page = await b.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
await page.goto(url + '?testmode=1&trees=9000');
await page.waitForFunction(() => window.__app?.ready === true, null, { timeout: 180000 });
await page.evaluate(() => window.__app.api.setManualStepping(true));
await page.evaluate(() => window.__app.api.startShowcase());
console.log('showcase started:', JSON.stringify(await page.evaluate(() => window.__app.api.showcaseInfo())));
for (const t of times) {
  await page.evaluate((tt) => window.__app.api.showcaseSeek(tt), t);
  for (let i = 0; i < 3; i++) await page.evaluate(() => window.__app.api.stepFrame(1 / 30));
  await page.screenshot({ path: `${outDir}/t${String(t).padStart(2, '0')}.png`, timeout: 120000 });
  console.log('captured t=' + t);
}
console.log('errors', JSON.stringify(errors.slice(0, 4)));
await b.close();
