import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vitest/config'

/**
 * `@shared` points at the vendored copy of the app's shared/ folder - the same
 * thing the host resolves it to when it compiles the module. Nothing here needs
 * a DOM: a module's main half is plain Node, and its UI is JSON the app renders.
 */
export default defineConfig({
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./shared', import.meta.url))
    }
  },
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/**/*.test.ts'],
    /**
     * One worker unless the machine says otherwise: vitest reads
     * VITEST_MAX_WORKERS itself, and it overrides this value.
     */
    maxWorkers: 1,
    /**
     * A test that starts a child process - the packer, a check script over a
     * tree in a temp directory - loses vitest's default 5,000 ms on a loaded
     * machine, at random, in a different file each run, and a gate that reds
     * on a different test every time is a gate nobody reads. This is a bound
     * on starting a process, not on an assertion: nothing here should take a
     * minute, and anything that does has failed for a reason worth seeing
     * rather than "timed out".
     */
    testTimeout: 60_000,
    hookTimeout: 60_000,
    clearMocks: true,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true
  }
})
