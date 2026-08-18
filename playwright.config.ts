import { defineConfig, devices } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  reporter: [['line']],
  use: {
    baseURL: 'http://localhost:4173',
    trace: 'retain-on-failure',
    // A screenshot has to wait for a frame. Under SwiftShader with DOF + god rays
    // a frame is seconds, not milliseconds, so the default 10s aborts mid-capture.
    actionTimeout: 60_000,
  },
  webServer: {
    command: 'npm run build && npm run preview',
    url: 'http://localhost:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
