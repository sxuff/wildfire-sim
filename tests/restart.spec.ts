import { test, expect } from '@playwright/test';

test('restart replaces the world and resumes animation at requested density', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto('/?testmode=1&trees=1000');
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 180_000 });

  const before = await page.evaluate(() => {
    const a = (window as any).__app;
    return { children: a.world.scene.children.length, trees: a.world.veg.treeCount };
  });
  expect(before.trees).toBe(1000);

  const restartedAt = await page.evaluate(() => {
    const a = (window as any).__app;
    a.api.restart({ density: 0.5, seed: 424242 });
    return a.world.sim.time;
  });
  await page.waitForTimeout(1800);

  const after = await page.evaluate(() => {
    const a = (window as any).__app;
    return {
      children: a.world.scene.children.length,
      trees: a.world.veg.treeCount,
      time: a.world.sim.time,
    };
  });
  expect(after.time).toBeGreaterThan(restartedAt + 0.02);
  expect(after.trees).toBeGreaterThan(350);
  expect(after.trees).toBeLessThan(650);
  expect(after.children).toBeLessThanOrEqual(before.children + 2);
  expect(errors).toEqual([]);

  const texturesAfterOne = await page.evaluate(() => (window as any).__app.world.renderer.info.memory.textures);
  for (const seed of [424243, 424244]) {
    await page.evaluate((s) => (window as any).__app.api.restart({ density: 0.5, seed: s }), seed);
    await page.waitForTimeout(1200);
  }
  const memoryAfterThree = await page.evaluate(() => {
    const a = (window as any).__app;
    return {
      textures: a.world.renderer.info.memory.textures,
      children: a.world.scene.children.length,
      time: a.world.sim.time,
    };
  });
  expect(memoryAfterThree.time).toBeGreaterThan(0.02);
  expect(memoryAfterThree.children).toBeLessThanOrEqual(before.children + 2);
  expect(memoryAfterThree.textures).toBeLessThanOrEqual(texturesAfterOne + 2);
});
