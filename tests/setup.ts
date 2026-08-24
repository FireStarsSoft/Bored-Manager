import '@testing-library/jest-dom/vitest'
import { afterEach, vi } from 'vitest'
import { createTestTempDir, type TestTempDir } from './helpers/temp-dir'

/**
 * No test may write into the checkout. Without BM_APP_ROOT, server/services/
 * store.ts finds the app root by walking up to package.json - the repo itself -
 * so anything that merely logs appends to the real data/app.log.
 *
 * The root is pointed at a per-worker temp folder here, before the test file
 * (and with it any server module) is imported. Tests that want a root of their
 * own still set BM_APP_ROOT themselves; they save and restore this value, which
 * now exists instead of being undefined.
 */
const globals = globalThis as typeof globalThis & { __bmTestAppRoot__?: TestTempDir }
if (!globals.__bmTestAppRoot__) {
  const dir = createTestTempDir(`app-root-${process.pid}`)
  globals.__bmTestAppRoot__ = dir
  process.once('exit', () => dir.cleanup())
}
// A plain assignment, not vi.stubEnv: `unstubEnvs` would undo a stub after the
// first test in the file and hand the rest of them the repo again.
process.env['BM_APP_ROOT'] = globals.__bmTestAppRoot__.path

afterEach(() => {
  vi.useRealTimers()
})
