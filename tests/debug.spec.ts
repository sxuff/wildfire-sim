import { test } from '@playwright/test';

test('debug: ember landing probe v2', async ({ page }) => {
  await page.goto('/?testmode=1');
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 120_000 });
  await page.waitForTimeout(800);
  await page.evaluate(() => (window as any).__app.api.fastForward(45));
  await page.waitForTimeout(3000); // rAF refresh
  const r = await page.evaluate(() => (window as any).__app.sim);
  console.log('LANDINGS', JSON.stringify(r));
});
