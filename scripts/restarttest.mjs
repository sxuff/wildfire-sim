// Regression test for World.restart(): it used to leave `disposed = true`, so the
// frame loop returned immediately and the app froze; it also only ever ADDED to
// the scene, leaking the previous terrain/forest/particles on every restart.
// usage: node scripts/restarttest.mjs <url>
import { chromium } from 'playwright-core';
const [url] = process.argv.slice(2);
const b = await chromium.launch({ headless: true });
const page = await b.newPage({ viewport: { width: 800, height: 500 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
await page.goto(url + '?testmode=1');
await page.waitForFunction(() => window.__app?.ready === true, null, { timeout: 120000 });
await page.waitForFunction(() => window.__app?.scene === 'sim', null, { timeout: 120000 });

const before = await page.evaluate(() => ({
  children: window.__app.world.scene.children.length,
  seed: window.__app.world.cfg.seed,
}));

await page.evaluate(() => window.__app.api.restart({ density: 1, seed: 4242 }));
await page.waitForTimeout(2500);

const after = await page.evaluate(() => {
  const w = window.__app.world;
  return { children: w.scene.children.length, seed: w.cfg.seed, disposed: w.disposed, simTime: w.sim.time };
});

// the loop must still be alive: advance the sim and confirm fire develops
await page.evaluate(() => window.__app.api.fastForward(30));
const burning = await page.evaluate(() => window.__app.sim.burning ?? 0);
const t0 = await page.evaluate(() => window.__app.world.time);
await page.waitForTimeout(2500);
const t1 = await page.evaluate(() => window.__app.world.time);

console.log('scene children  before/after :', before.children, '/', after.children);
console.log('seed            before/after :', before.seed, '/', after.seed);
console.log('disposed flag after restart  :', after.disposed);
console.log('burning cells after restart  :', burning);
console.log('frame loop alive (time grew) :', t1 > t0, `(${t0.toFixed(2)} -> ${t1.toFixed(2)})`);
console.log('pageerrors                   :', JSON.stringify(errors.slice(0, 3)));
const ok = after.disposed === false && burning > 0 && t1 > t0 && after.children <= before.children + 2 && errors.length === 0;
console.log(ok ? 'RESTART OK' : 'RESTART FAILED');
await b.close();
process.exit(ok ? 0 : 1);
