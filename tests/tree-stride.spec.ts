import { test, expect } from '@playwright/test';

test('tree simulation cells use stride-4 vegetation positions', async ({ page }) => {
  test.setTimeout(240_000);
  await page.goto('/?testmode=1&trees=120', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 180_000 });

  const result = await page.evaluate(() => {
    const world = (window as any).__app.world;
    const p: Float32Array = world.veg.treePos;
    const cells: Int32Array = world.sim.treeCell;
    const n: number = world.cfg.gridN;
    const size: number = world.cfg.worldSize;
    let mismatches = 0;
    const examples: Array<{ tree: number; expected: number; actual: number }> = [];
    for (let i = 0; i < world.sim.treeCount; i++) {
      const x = p[i * 4];
      const z = p[i * 4 + 2];
      const gx = Math.max(0, Math.min(n - 1, Math.floor((x / size + 0.5) * n)));
      const gz = Math.max(0, Math.min(n - 1, Math.floor((z / size + 0.5) * n)));
      const expected = gz * n + gx;
      if (cells[i] !== expected) {
        mismatches++;
        if (examples.length < 5) examples.push({ tree: i, expected, actual: cells[i] });
      }
    }
    return { count: world.sim.treeCount, mismatches, examples };
  });

  expect(result.count).toBe(120);
  expect(result.mismatches, JSON.stringify(result.examples)).toBe(0);
});
