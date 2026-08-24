import { readFileSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_USERNAME } from '@shared/types'
import {
  deleteUser,
  ensureDefaultAdmin,
  listUsers,
  resetUserMutationQueueForTests,
  resetUsersCacheForTests,
  sessionIsCurrent,
  setPassword
} from '../../../server/services/users'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * The accounts file is read, parsed and validated on the socket's hot path -
 * sessionIsCurrent() runs for every frame a browser sends and every batch of
 * events pushed back - so the parse is kept between calls. What it is keyed on
 * is the file's own identity, not a timer, because there is no password reset
 * flow by design: editing data/users/users.json on the host is a supported way
 * to fix an account, and the next call has to see it.
 */
describe.sequential('the accounts file cache', () => {
  let temp: TestTempDir

  function usersFile(): string {
    return join(temp.path, 'data', 'users', 'users.json')
  }

  /**
   * A timestamp set explicitly rather than one read back and restored: the
   * stamp is compared in nanoseconds, and a mtime that has been through a
   * millisecond-precision Date is not the one the filesystem recorded.
   */
  const PINNED = new Date(1_700_000_000_000)

  function pinMtime(): void {
    utimesSync(usersFile(), PINNED, PINNED)
  }

  /** Rewrite in place, leaving inode, length and timestamp exactly as they were. */
  function editInPlaceKeepingStamp(edit: (text: string) => string): void {
    const file = usersFile()
    const text = readFileSync(file, 'utf8')
    const next = edit(text)
    expect(next.length).toBe(text.length)
    writeFileSync(file, next)
    pinMtime()
  }

  beforeEach(async () => {
    temp = createTestTempDir('users-cache')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    resetUserMutationQueueForTests()
    resetUsersCacheForTests()
    ensureDefaultAdmin()
    // Two password changes leave sessionVersion at 3, so the digit can be
    // edited up or down below without changing the file's length.
    await setPassword(DEFAULT_USERNAME, 'first-password')
    await setPassword(DEFAULT_USERNAME, 'second-password')
  })

  afterEach(() => {
    resetUsersCacheForTests()
    resetUserMutationQueueForTests()
    resetStoreCacheForTests()
    temp.cleanup()
  })

  it('answers from the parse it already has', () => {
    pinMtime()
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(true)

    // Same inode, same length, same timestamp: as far as the filesystem is
    // concerned nothing happened, which is exactly when re-reading is waste.
    editInPlaceKeepingStamp((text) => text.replace('"sessionVersion": 3', '"sessionVersion": 5'))

    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(true)
    expect(sessionIsCurrent(DEFAULT_USERNAME, 5)).toBe(false)
  })

  it('re-reads as soon as the file has been written', () => {
    pinMtime()
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(true)
    editInPlaceKeepingStamp((text) => text.replace('"sessionVersion": 3', '"sessionVersion": 5'))

    const later = new Date(PINNED.getTime() + 60_000)
    utimesSync(usersFile(), later, later)

    expect(sessionIsCurrent(DEFAULT_USERNAME, 5)).toBe(true)
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(false)
  })

  /**
   * The app's own writes replace the file rather than editing it, so the stamp
   * changes anyway - but the cache is dropped explicitly too, because a write
   * that fails half way must not leave a cache describing the new file.
   */
  it('sees a password change made through the app at once', async () => {
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(true)

    await setPassword(DEFAULT_USERNAME, 'third-password')

    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(false)
    expect(sessionIsCurrent(DEFAULT_USERNAME, 4)).toBe(true)
  })

  /**
   * A mutation reads the accounts and only then writes, so the read path has
   * to survive a mutation that gives up in between. (What guarantees it is
   * write() dropping the cache before it touches the file, not the copy-on-read
   * in read() - no caller mutates without writing today, so that copy is
   * defence against the next one, and nothing here pins it.)
   */
  it('is unchanged by a mutation that was refused', async () => {
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(true)

    await expect(deleteUser('nobody')).rejects.toThrow(/does not exist/)
    await expect(setPassword('nobody', 'irrelevant')).rejects.toThrow(/does not exist/)

    expect(listUsers().map((user) => user.username)).toEqual([DEFAULT_USERNAME])
    expect(sessionIsCurrent(DEFAULT_USERNAME, 3)).toBe(true)
  })
})
