import { test, expect, Page } from '@playwright/test';

// Deterministic wildfire smoke test. Runs against the built bundle in
// testmode (?testmode=1): compressed intro, forced spot fire, no audio.

const getApp = (page: Page, prop: string) =>
  page.evaluate((p) => {
    const app = (window as any).__app;
    if (!app) return null;
    if (p === 'sim') return app.sim ?? {};
    return app[p];
  }, prop);

test('intro → lightning → ignition → spread → spot fire', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/?testmode=1');
  await page.waitForFunction(() => (window as any).__app?.ready === true, null, { timeout: 90_000 });
  await expect.poll(() => getApp(page, 'scene'), { timeout: 120_000 }).toBe('sim');

  // fire must be burning after ignition
  await expect.poll(async () => ((await getApp(page, 'sim')) as any).burning ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);

  // let it spread a bit and fast-forward to exercise embers/spot fires
  await page.evaluate(() => (window as any).__app.api.fastForward(45));
  await expect.poll(async () => ((await getApp(page, 'sim')) as any).spots ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);

  // burned area grows
  const burnedBefore = ((await getApp(page, 'sim')) as any).burnedPct;
  await page.evaluate(() => (window as any).__app.api.fastForward(60));
  const burnedAfter = ((await getApp(page, 'sim')) as any).burnedPct;
  expect(burnedAfter).toBeGreaterThan(burnedBefore);

  // camera modes cycle without errors
  for (const mode of ['free', 'firefighter', 'drone', 'satellite', 'cinematic']) {
    await page.evaluate((m) => (window as any).__app.api.setCamera(m), mode);
    await page.waitForTimeout(250);
  }

  // time of day switches
  for (const tod of ['sunset', 'night', 'afternoon']) {
    await page.evaluate((t) => (window as any).__app.api.setTimeOfDay(t), tod);
    await page.waitForTimeout(250);
  }

  // view modes
  for (let v = 1; v <= 6; v++) {
    await page.evaluate((x) => (window as any).__app.api.setViewMode(x), v);
    await page.waitForTimeout(120);
  }
  await page.evaluate(() => (window as any).__app.api.setViewMode(0));

  // self test (wind asymmetry, moisture effect)
  const st = await page.evaluate(() => (window as any).__app.selfTest());
  expect(st.ok, st.details.join('\n')).toBe(true);

  // screenshots
  await page.evaluate(() => (window as any).__app.api.setCamera('drone'));
  await page.evaluate(() => (window as any).__app.api.setTimeOfDay('sunset'));
  await page.waitForTimeout(1200);
  await page.screenshot({ path: 'tests/shot-drone-sunset.png' });
  await page.evaluate(() => (window as any).__app.api.setTimeOfDay('night'));
  await page.waitForTimeout(1200);
  await page.screenshot({ path: 'tests/shot-night.png' });

  // no runtime errors (warnings allowed for SwiftShader noise, filter real ones)
  const realErrors = errors.filter((e) =>
    !/GPU stall|ReadPixels|perf|SwiftShader|GroupMarkerNotSet|Automatic fallback/i.test(e));
  expect(realErrors).toEqual([]);
});
