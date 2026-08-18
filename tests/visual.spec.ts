import { test, expect } from '@playwright/test';

// Visual quality capture: mid-burn, all cameras, 3 ToDs. Requires built dist.
test('visual capture suite', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('/?testmode=1');
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 150_000 });

  // burn to a mid state: fastForward in chunks so particles/smoke spawn too
  await page.evaluate(() => (window as any).__app.api.setSpeed(4));
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => (window as any).__app.api.fastForward(6));
    await page.waitForTimeout(700);
  }
  const sim = await page.evaluate(() => (window as any).__app.sim);
  console.log('MIDBURN', JSON.stringify(sim));
  expect(sim.burning).toBeGreaterThan(50);
  // pristine captures: no panel, no hint, no stats text
  await page.evaluate(() => (window as any).__app.api.setClean(true));

  const shots: Array<[string, string, string]> = [
    ['drone', 'sunset', 'shot-drone-sunset'],
    ['drone', 'night', 'shot-drone-night'],
    ['cinematic', 'sunset', 'shot-cine-sunset'],
    ['firefighter', 'night', 'shot-ground-night'],
    ['satellite', 'afternoon', 'shot-sat-afternoon'],
    ['free', 'sunset', 'shot-free-sunset'],
  ];
  for (const [cam, tod, name] of shots) {
    await page.evaluate(([c, t]) => {
      const app = (window as any).__app;
      app.api.setCamera(c); app.api.setTimeOfDay(t);
    }, [cam, tod] as [string, string]);
    await page.waitForTimeout(3600); // settle + a few frames at 2-3fps
    await page.screenshot({ path: `tests/${name}.png`, timeout: 45_000 });
  }
  console.log('ERRORS', JSON.stringify(errors.slice(0, 5)));
  expect(errors).toEqual([]);
});
