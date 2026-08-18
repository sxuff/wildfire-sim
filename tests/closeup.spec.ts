import { test, expect } from '@playwright/test';

// Close-up flame capture: free camera placed at set distances from the burning centroid.
test('closeup flame capture', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('/?testmode=1');
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 150_000 });

  await page.evaluate(() => (window as any).__app.api.setSpeed(4));
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => (window as any).__app.api.fastForward(6));
    await page.waitForTimeout(650);
  }
  const sim = await page.evaluate(() => (window as any).__app.sim);
  console.log('MIDBURN', JSON.stringify(sim));
  expect(sim.burning).toBeGreaterThan(50);

  const place = async (dist: number, hgt: number, tod: string, name: string) => {
    const placed = await page.evaluate(([ds, hg, t]) => {
      const app = (window as any).__app;
      app.api.setTimeOfDay(t);
      app.api.setCamera('free');
      const rig = app.api.freeRig();
      const c = app.api.burningCentroid();
      const tgt = c || { x: 0, y: 8, z: 0 };
      // stand on the -X side looking +X toward fire (wind pushes fire +X in TEST preset)
      rig.pos.set(tgt.x - ds, Math.max(2, tgt.y + hg), tgt.z);
      rig.yaw = Math.atan2(tgt.x - rig.pos.x, tgt.z - rig.pos.z);
      rig.pitch = -0.04;
      return { pos: { x: rig.pos.x, y: rig.pos.y, z: rig.pos.z }, tgt };
    }, [dist, hgt, tod] as [number, number, string]);
    console.log('PLACED', name, JSON.stringify(placed));
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `tests/${name}.png` });
  };

  await place(9, 1.9, 'night', 'close-night-9m');
  await place(14, 2.2, 'sunset', 'close-sunset-14m');
  await place(30, 5.0, 'sunset', 'close-sunset-30m');

  console.log('ERRORS', JSON.stringify(errors.slice(0, 5)));
  expect(errors).toEqual([]);
});
