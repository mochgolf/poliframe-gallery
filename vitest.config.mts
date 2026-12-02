import path from 'node:path'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue()],
  resolve: { alias: { '@': path.resolve('src/renderer'), '~': path.resolve('src') } },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    pool: 'forks',
    // Native image jobs already use libvips threads; bounded file concurrency
    // avoids multiplying large raster allocations and starving timed checks.
    maxWorkers: 2,
    env: { PANGOCAIRO_BACKEND: 'fontconfig' },
    testTimeout: 15000,
    hookTimeout: 30000,
  },
})
