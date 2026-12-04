import { resolve } from 'path'
import { defineConfig } from 'vitest/config'

// Generation flow tests against the built server bundle (tests/*.e2e.ts). They start the server
// as a child process in Electron's Node mode, so the tests themselves run on plain Node.
// `pnpm run test:server` builds the bundle first.
export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  test: {
    include: ['tests/**/*.e2e.ts'],
    pool: 'forks',
    testTimeout: 30_000,
    hookTimeout: 60_000
  }
})
