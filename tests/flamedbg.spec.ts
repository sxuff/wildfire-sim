import { test, expect } from '@playwright/test';

// Isolated flame-shape test: 5 fixed 2.2 m flames at map center, camera 12 m away.
test('debug flame shape', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto('/?testmode=1');
  await page.waitForFunction(() => (window as any).__app?.scene === 'sim', null, { timeout: 150_000 });

  await page.evaluate(() => {
    const app = (window as any).__app;
    (app.world).__dbgFlames = 1;            // fixed test flames only
    app.api.setPaused(true);                 // freeze smoke/embers noise
    app.api.setCamera('free');
    const rig = app.api.freeRig();
    rig.pos.set(-20, 6, 16);
    rig.yaw = Math.atan2(0 - (-20), 4 - 16); // face map center flames at (-6..6, 4)
    rig.pitch = -0.12;
  });
  await page.waitForTimeout(2500);
  await page.screenshot({ path: 'tests/flamedbg-12m.png' });

  // closer: 6 m
  await page.evaluate(() => {
    const rig = (window as any).__app.api.freeRig();
    rig.pos.set(-12, 4.5, 10);
    rig.pitch = -0.05;
  });
  await page.waitForTimeout(2000);
  await page.screenshot({ path: 'tests/flamedbg-6m.png' });

  console.log('ERRORS', JSON.stringify(errors.slice(0, 5)));
  expect(errors).toEqual([]);
});
