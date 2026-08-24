import { readFileSync as realReadFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_USERNAME } from '@shared/types'

/**
 * What happens when data/users/users.json is rewritten *while* it is being
 * read - an admin saving the file (the documented way to fix an account, there
 * being no reset flow), `cp -a` from an update, a second instance sharing the
 * same data directory.
 *
 * The cache is keyed on the file's identity, so the dangerous case is pairing
 * one file's identity with another file's contents: that pairing never expires
 * on its own, and the edit would be ignored for as long as the process runs.
 * The read is bracketed by two stats and the entry is only kept when they
 * agree, so a file that moved under the read is simply not cached.
 *
 * `fs` is mocked here rather than raced for real: an interleaving measured in
 * microseconds cannot be produced reliably, and a test that only sometimes
 * exercises the window is not a test.
 */

let interpose: (() => void) | null = null

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof realReadFileSync>) => {
      const content = actual.readFileSync(...args)
      const fire = interpose
      if (fire && String(args[0]).endsWith('users.json')) {
        interpose = null
        fire()
      }
      return content
    }
  }
})

const {
  ensureDefaultAdmin,
  resetUserMutationQueueForTests,
  resetUsersCacheForTests,
  sessionIsCurrent,
  setPassword
} = await import('../../../server/services/users')
const { resetStoreCacheForTests } = await import('../../../server/services/store')
const { createTestTempDir } = await import('../../helpers/temp-dir')

describe.sequential('the accounts file being rewritten during a read', () => {
  let temp: Awaited<ReturnType<typeof createTestTempDir>>

  beforeEach(async () => {
    temp = createTestTempDir('users-race')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    resetUserMutationQueueForTests()
    resetUsersCacheForTests()
    ensureDefaultAdmin()
    await setPassword(DEFAULT_USERNAME, 'first-password')
    await setPassword(DEFAULT_USERNAME, 'second-password')
    resetUsersCacheForTests()
  })

  afterEach(() => {
    interpose = null
    resetUsersCacheForTests()
    resetUserMutationQueueForTests()
    resetStoreCacheForTests()
    temp.cleanup()
  })

  it('is never masked by an entry pairing the new file with the old accounts', () => {
    const file = join(temp.path, 'data', 'users', 'users.json')
    // The admin's save lands after the bytes have been read but before the
    // file's identity is taken again - the window the second stat exists for.
    interpose = () => {
      writeFileSync(
        file,
        realReadFileSync(file, 'utf8').replace('"sessionVersion": 3', '"sessionVersion": 9')
      )
    }

    // This read returns the pre-edit accounts, which is correct: they are what
    // was on disk when it started.
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(true)

    // Every read after it must see the edit. Caching the old accounts under the
    // new file's identity would hide it until the process restarts.
    expect(sessionIsCurrent(DEFAULT_USERNAME, 9)).toBe(true)
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(false)
  })
})
