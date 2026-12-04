import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['packages/contracts/src/**/*.ts', 'server/src/**/*.ts', 'desktop/src/**/*.ts'],
      exclude: ['server/src/index.ts'],
      thresholds: {
        lines: 75,
        functions: 75,
        branches: 70,
      },
    },
  },
});
