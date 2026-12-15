import { defineConfig } from 'vitest/config';

// Live tests against a CoolPay dev or sandbox API. Not part of `npm test`: run `npm run test:live` with
// COOLPAY_ENV_FILE pointing at a sandbox merchant's KEY=VALUE file.
export default defineConfig({
  test: {
    include: ['test/live/**/*.live.ts'],
    environment: 'node',
    testTimeout: 60_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
