import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_USERNAME } from '@shared/types'
import {
  forgetLastMachine,
  readLastMachines,
  rememberLastMachine,
  resetStoreCacheForTests,
  userDataDir
} from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * gap-update#11: what reconnectOnStart (server/ipc.ts) redials at boot. Local
 * needs no secret; an SSH entry here only records enough to look its saved
 * password back up in connections.json, never a password of its own.
 */
describe('last-machines persistence', () => {
  let temp: TestTempDir

  beforeEach(() => {
    temp = createTestTempDir('last-machines')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
  })

  afterEach(() => {
    temp.cleanup()
    resetStoreCacheForTests()
  })

  it('starts empty for an account that never connected anything', () => {
    expect(readLastMachines(DEFAULT_USERNAME)).toEqual([])
  })

  it('remembers local and SSH targets, most recent first', () => {
    rememberLastMachine(DEFAULT_USERNAME, { mode: 'local' })
    rememberLastMachine(DEFAULT_USERNAME, {
      mode: 'ssh',
      host: 'example.test',
      port: 22,
      username: 'tester'
    })

    expect(readLastMachines(DEFAULT_USERNAME)).toEqual([
      { mode: 'ssh', host: 'example.test', port: 22, username: 'tester' },
      { mode: 'local' }
    ])
  })

  it('moves a re-connected target back to the front instead of duplicating it', () => {
    rememberLastMachine(DEFAULT_USERNAME, {
      mode: 'ssh',
      host: 'a.test',
      port: 22,
      username: 'tester'
    })
    rememberLastMachine(DEFAULT_USERNAME, { mode: 'local' })
    rememberLastMachine(DEFAULT_USERNAME, {
      mode: 'ssh',
      host: 'a.test',
      port: 22,
      username: 'tester'
    })

    expect(readLastMachines(DEFAULT_USERNAME)).toEqual([
      { mode: 'ssh', host: 'a.test', port: 22, username: 'tester' },
      { mode: 'local' }
    ])
  })

  it('forgets only the target that was actually disconnected', () => {
    rememberLastMachine(DEFAULT_USERNAME, { mode: 'local' })
    rememberLastMachine(DEFAULT_USERNAME, {
      mode: 'ssh',
      host: 'a.test',
      port: 22,
      username: 'tester'
    })

    forgetLastMachine(DEFAULT_USERNAME, { mode: 'local' })

    expect(readLastMachines(DEFAULT_USERNAME)).toEqual([
      { mode: 'ssh', host: 'a.test', port: 22, username: 'tester' }
    ])
  })

  it('keeps one account from ever reading another account\'s targets', () => {
    rememberLastMachine('bob', { mode: 'local' })
    expect(readLastMachines(DEFAULT_USERNAME)).toEqual([])
    expect(readLastMachines('bob')).toEqual([{ mode: 'local' }])
  })

  it('treats a saved-connections-shaped file as empty rather than throwing', () => {
    // Same defensive posture as connectionsDocument in store.ts: a file this
    // build did not write (or one somebody hand-edited into the wrong shape)
    // must not take reconnectOnStart down with it.
    const dir = userDataDir(DEFAULT_USERNAME)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'last-machines.json'), JSON.stringify({ not: 'an array' }), 'utf8')

    expect(readLastMachines(DEFAULT_USERNAME)).toEqual([])
  })

  it('drops an SSH entry missing the fields reconnectOnStart needs', () => {
    const dir = userDataDir(DEFAULT_USERNAME)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'last-machines.json'),
      JSON.stringify([{ mode: 'local' }, { mode: 'ssh', host: 'no-port.test' }]),
      'utf8'
    )

    expect(readLastMachines(DEFAULT_USERNAME)).toEqual([{ mode: 'local' }])
  })
})
