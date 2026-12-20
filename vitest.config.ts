import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The examples import the package by name; in unit tests that name is the source, not dist.
  resolve: { alias: { '@cool-payment/node': fileURLToPath(new URL('./src/index.ts', import.meta.url)) } },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    typecheck: { enabled: false },
  },
});
