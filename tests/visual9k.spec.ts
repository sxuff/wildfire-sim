import { test, expect } from '@playwright/test';

// Full-density (9000 trees) visual capture — realism judgment requires the real forest.
test('visual capture suite @full-density', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('/?testmode=1&trees=9000');
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 180_000 });

  // --- forest establishing shot BEFORE any fire spread (fresh ignite, green forest)
  await page.evaluate(() => (window as any).__app.api.setClean(true));
  await page.evaluate(() => { (window as any).__app.api.setCamera('free'); (window as any).__app.api.setTimeOfDay('afternoon'); });
  // skim just above the canopy, looking slightly down-across the forest
  await page.evaluate(() => {
    const app = (window as any).__app;
    const c = app.api.forestCentroid();
    const rig = app.api.freeRig();
    const groundY = app.api.terrainAt(c.x - 120, c.z - 120);
    rig.pos.set(c.x - 120, groundY + 17, c.z - 120); rig.yaw = 2.55; rig.pitch = -0.22;
  });
  await page.waitForTimeout(4200);
  await page.screenshot({ path: 'tests/shot-forest-afternoon.png', timeout: 45_000 });

  await page.evaluate(() => (window as any).__app.api.setSpeed(4));
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => (window as any).__app.api.fastForward(6));
    await page.waitForTimeout(900);
  }
  const sim = await page.evaluate(() => (window as any).__app.sim);
  console.log('MIDBURN', JSON.stringify(sim));
  expect(sim.burning).toBeGreaterThan(50);
  expect(sim.trees).toBeGreaterThanOrEqual(8000);
  await page.evaluate(() => (window as any).__app.api.setClean(true));

  const shots: Array<[string, string, string]> = [
    ['drone', 'sunset', 'shot-drone-sunset'],
    ['firefighter', 'night', 'shot-ground-night'],
    ['cinematic', 'sunset', 'shot-cine-sunset'],
    ['free', 'afternoon', 'shot-free-afternoon'],
  ];
  for (const [cam, tod, name] of shots) {
    await page.evaluate(([c, t]) => {
      const app = (window as any).__app;
      app.api.setCamera(c); app.api.setTimeOfDay(t);
    }, [cam, tod] as [string, string]);
    await page.waitForTimeout(4200);
    await page.screenshot({ path: `tests/${name}.png`, timeout: 45_000 });
  }

  // --- behind-the-front: satellite/tactical view shows burn scar + active perimeter + gradient
  await page.evaluate(() => {
    const app = (window as any).__app;
    app.api.setCamera('satellite'); app.api.setTimeOfDay('afternoon');
  });
  await page.waitForTimeout(4200);
  await page.screenshot({ path: 'tests/shot-behind-front.png', timeout: 45_000 });
  console.log('ERRORS', JSON.stringify(errors.slice(0, 5)));
  expect(errors).toEqual([]);
});
