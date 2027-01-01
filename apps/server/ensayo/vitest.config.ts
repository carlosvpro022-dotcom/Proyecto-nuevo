import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['ensayo/**/*.test.ts'], testTimeout: 180_000, hookTimeout: 180_000 },
});
