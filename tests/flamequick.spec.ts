import { test, expect } from '@playwright/test';

test('focused flame and night-camera visual QA', async ({ page }) => {
  const errors: string[] = [];
  const warnings: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'warning') warnings.push(m.text()); });
  await page.goto('/?testmode=1&trees=6000');
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 300_000 });
  await page.evaluate(() => {
    const a = (window as any).__app;
    a.api.setClean(true);
    a.api.setCamera('free');
    a.api.setTimeOfDay('afternoon');
    const c = a.api.forestCentroid();
    const rig = a.api.freeRig();
    const groundY = a.api.terrainAt(c.x - 120, c.z - 120);
    rig.pos.set(c.x - 120, groundY + 17, c.z - 120);
    rig.yaw = 2.55;
    rig.pitch = -0.22;
  });
  await page.waitForTimeout(3200);
  await page.screenshot({ path: 'tests/shot-forest-focused.png', timeout: 45_000 });
  await page.evaluate(() => (window as any).__app.api.setSpeed(4));
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => (window as any).__app.api.fastForward(6));
    await page.waitForTimeout(700);
  }
  const sim = await page.evaluate(() => {
    const a = (window as any).__app;
    a.api.setSpeed(1);
    return a.sim;
  });
  expect(sim.burning).toBeGreaterThan(50);

  for (const [cam, tod, name] of [
    ['drone', 'sunset', 'shot-drone-sunset'],
    ['firefighter', 'night', 'shot-ground-night'],
    ['satellite', 'afternoon', 'shot-tactical-focused'],
  ] as const) {
    await page.evaluate(([c, t]) => {
      const a = (window as any).__app;
      a.api.setCamera(c); a.api.setTimeOfDay(t);
    }, [cam, tod]);
    await page.waitForTimeout(4200);
    await page.screenshot({ path: `tests/${name}.png`, timeout: 45_000 });
    if (cam === 'satellite') {
      const tactical = await page.evaluate(() => (window as any).__app.api.tacticalStats());
      expect(tactical.visible).toBe(true);
      expect(tactical.perimeterVertices).toBeGreaterThan(60);
      expect(tactical.windVertices).toBe(729);
    }
    if (cam === 'drone') {
      await page.evaluate(() => {
        const a = (window as any).__app;
        const c = a.api.forestCentroid();
        const x = c.x - 125, z = c.z - 125;
        const y = a.api.terrainAt(x, z) + 62;
        a.api.cutFree(x, y, z, 0.78, -0.34);
      });
      await page.waitForTimeout(1800);
      const poseA = await page.evaluate(() => (window as any).__app.api.cameraPos());
      await page.screenshot({ path: 'tests/shot-smoke-temporal-a.png', timeout: 45_000 });
      await page.waitForTimeout(5000);
      const poseB = await page.evaluate(() => (window as any).__app.api.cameraPos());
      expect(Math.hypot(poseB.x - poseA.x, poseB.y - poseA.y, poseB.z - poseA.z)).toBeLessThan(0.01);
      await page.screenshot({ path: 'tests/shot-smoke-temporal-b.png', timeout: 45_000 });
    }
  }
  console.log('FOCUSED', JSON.stringify(sim));
  console.log('WARNINGS', JSON.stringify(warnings.filter(w => !w.includes('ReadPixels')).slice(0, 8)));
  expect(errors).toEqual([]);
});
