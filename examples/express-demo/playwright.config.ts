import { defineConfig, devices } from '@playwright/test';

// Live end-to-end test against a CoolPay dev or sandbox stack. Needs COOLPAY_ENV_FILE (see README) and starts the
// demo server itself when nothing listens on PORT yet.
const port = Number(process.env.PORT ?? 8085);

export default defineConfig({
  testDir: './e2e',
  timeout: 240_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: 'test-results/output',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 800 },
    headless: true,
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
  webServer: {
    command: 'node src/server.ts',
    url: `http://localhost:${port}/`,
    reuseExistingServer: true,
    timeout: 30_000,
    stdout: 'pipe',
  },
});
