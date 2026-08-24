import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, DEFAULT_USERNAME } from '@shared/types'
import {
  loadSettings,
  getSavedConnectionConfig,
  listConnections,
  readModuleRegistry,
  rememberConnection,
  resetStoreCacheForTests,
  saveSettings,
  writeModuleRegistry
} from '../../../server/services/store'
import {
  ensureDefaultAdmin,
  hasPassword,
  listUsers,
  resetUserMutationQueueForTests,
  setPassword
} from '../../../server/services/users'
import {
  checkHostKey,
  HostKeyError,
  resetHostKeyChallengesForTests
} from '../../../server/services/known-hosts'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

describe.sequential('security-sensitive persistence recovery', () => {
  let temp: TestTempDir

  beforeEach(() => {
    temp = createTestTempDir('persistence')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    resetUserMutationQueueForTests()
    resetHostKeyChallengesForTests()
  })

  afterEach(() => {
    temp.cleanup()
    resetStoreCacheForTests()
    resetUserMutationQueueForTests()
    resetHostKeyChallengesForTests()
  })

  it('rejects corrupt settings without falling back to permissive defaults', () => {
    const file = join(temp.path, 'data', 'user-settings', 'settings.json')
    mkdirSync(join(temp.path, 'data', 'user-settings'), { recursive: true })
    writeFileSync(file, '{"settingsVersion":6,"auth":', 'utf8')

    expect(() => loadSettings()).toThrow(/Cannot load settings/)
    expect(readFileSync(file, 'utf8')).toBe('{"settingsVersion":6,"auth":')
  })

  it('loads the v0.3.4 installer stub and rewrites it to the current schema', () => {
    const file = join(temp.path, 'data', 'user-settings', 'settings.json')
    mkdirSync(join(temp.path, 'data', 'user-settings'), { recursive: true })
    writeFileSync(
      file,
      '{"settingsVersion":6,"server":{"port":8686,"host":"0.0.0.0"}}',
      'utf8'
    )

    const loaded = loadSettings()
    expect(loaded.auth).toEqual(DEFAULT_SETTINGS.auth)
    expect(loaded.server).toMatchObject({
      port: 8686,
      host: '0.0.0.0',
      allowedHosts: [],
      trustProxy: false
    })
    expect(loaded.settingsVersion).toBe(DEFAULT_SETTINGS.settingsVersion)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      settingsVersion: DEFAULT_SETTINGS.settingsVersion,
      auth: DEFAULT_SETTINGS.auth,
      server: {
        port: 8686,
        host: '0.0.0.0'
      }
    })
  })

  it('still rejects a present but malformed auth object', () => {
    const file = join(temp.path, 'data', 'user-settings', 'settings.json')
    mkdirSync(join(temp.path, 'data', 'user-settings'), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        settingsVersion: 6,
        server: { port: 8686, host: '0.0.0.0' },
        auth: { enabled: true }
      }),
      'utf8'
    )

    expect(() => loadSettings()).toThrow(/auth\.maxFailures is invalid/)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      auth: { enabled: true }
    })
  })

  it('recovers settings from a valid backup and keeps security fields', () => {
    saveSettings({
      ...structuredClone(DEFAULT_SETTINGS),
      server: {
        port: 9443,
        host: '127.0.0.1',
        allowedHosts: ['manager.example.test'],
        trustProxy: true,
        reconnectOnStart: false
      },
      auth: {
        ...DEFAULT_SETTINGS.auth,
        enabled: true
      }
    })
    const file = join(temp.path, 'data', 'user-settings', 'settings.json')
    writeFileSync(file, '{"settingsVersion":6', 'utf8')

    const loaded = loadSettings()
    expect(loaded.auth.enabled).toBe(true)
    expect(loaded.server).toEqual({
      port: 9443,
      host: '127.0.0.1',
      allowedHosts: ['manager.example.test'],
      trustProxy: true,
      reconnectOnStart: false
    })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      auth: { enabled: true },
      server: {
        port: 9443,
        host: '127.0.0.1',
        allowedHosts: ['manager.example.test'],
        trustProxy: true
      }
    })
  })

  it('bootstraps users only when users.json is genuinely absent', () => {
    ensureDefaultAdmin()
    expect(listUsers()).toEqual([
      expect.objectContaining({
        username: DEFAULT_USERNAME,
        hasPassword: false
      })
    ])
  })

  it('never overwrites a corrupt users file with an empty-password admin', () => {
    const file = join(temp.path, 'data', 'users', 'users.json')
    mkdirSync(join(temp.path, 'data', 'users'), { recursive: true })
    writeFileSync(file, '{"version":2,"users":[', 'utf8')

    expect(() => ensureDefaultAdmin()).toThrow(/Cannot load users database/)
    expect(readFileSync(file, 'utf8')).toBe('{"version":2,"users":[')
  })

  it('recovers a valid users backup instead of bootstrapping', async () => {
    ensureDefaultAdmin()
    await setPassword(DEFAULT_USERNAME, 'correct horse battery staple')
    const file = join(temp.path, 'data', 'users', 'users.json')
    writeFileSync(file, '{"version":2', 'utf8')

    expect(() => ensureDefaultAdmin()).not.toThrow()
    expect(hasPassword(DEFAULT_USERNAME)).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      version: 2,
      users: [expect.objectContaining({ username: DEFAULT_USERNAME })]
    })
  })

  it('fails closed for a corrupt module registry', () => {
    const file = join(temp.path, 'data', 'user-settings', 'modules.json')
    mkdirSync(join(temp.path, 'data', 'user-settings'), { recursive: true })
    writeFileSync(file, '{"version":1,"modules":', 'utf8')

    expect(() => readModuleRegistry()).toThrow(/Cannot load module registry|application data/)
  })

  it('carries a module repository across a write and a read', () => {
    writeModuleRegistry({
      thing: {
        id: 'thing',
        enabled: true,
        version: '1.0.0',
        hash: 'h',
        source: 'url',
        repo: 'someone/thing',
        installedAt: 1,
        updatedAt: 2
      }
    })

    // Without the round trip the field is silently dropped on the next start,
    // and the Update button quietly forgets where to ask.
    expect(readModuleRegistry()['thing']).toMatchObject({ repo: 'someone/thing' })
  })

  it('drops a malformed module repository rather than refusing to start', () => {
    const file = join(temp.path, 'data', 'user-settings', 'modules.json')
    mkdirSync(join(temp.path, 'data', 'user-settings'), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        modules: {
          thing: {
            id: 'thing',
            enabled: true,
            version: '1.0.0',
            hash: 'h',
            source: 'url',
            repo: 'not a repository name',
            installedAt: 1,
            updatedAt: 2
          }
        }
      }),
      'utf8'
    )

    // This document is read inside ModulesHost.init(), which has nothing
    // catching for it: throwing over one optional convenience field would not
    // lose the field, it would stop the app from starting.
    const modules = readModuleRegistry()
    expect(modules['thing']).toMatchObject({ id: 'thing', version: '1.0.0' })
    expect(modules['thing']?.repo).toBeUndefined()
  })

  it('recovers known hosts only from a valid backup', () => {
    const fingerprint = 'a'.repeat(64)
    let challenge!: HostKeyError
    try {
      checkHostKey('example.test', 22, fingerprint)
    } catch (error) {
      challenge = error as HostKeyError
    }
    checkHostKey('example.test', 22, fingerprint, {
      fingerprint,
      token: challenge.hostKey.token
    })
    const file = join(temp.path, 'data', 'known-hosts.json')
    writeFileSync(file, '{"version":1', 'utf8')

    expect(() => checkHostKey('example.test', 22, fingerprint)).not.toThrow()

    writeModuleRegistry({})
    const modules = join(temp.path, 'data', 'user-settings', 'modules.json')
    writeFileSync(modules, '{"version":1', 'utf8')
    expect(readModuleRegistry()).toEqual({})
  })

  /**
   * The saved-connections file is JSON on disk that survives upgrades (the
   * Electron build wrote one too) and that somebody can edit. Every function
   * in that part of the store maps over it, so a document that is not a list
   * of connections used to surface as "list.map is not a function" out of
   * conn:list, conn:save and connect itself: the Connect screen blank, with
   * nothing anywhere saying which file was wrong.
   */
  it('refuses a saved-connections file that is not a list of connections', () => {
    const dir = join(temp.path, 'data', 'users', DEFAULT_USERNAME)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'connections.json')
    writeFileSync(file, '{"connections":[]}', 'utf8')

    expect(() => listConnections(DEFAULT_USERNAME)).toThrow(/must be a JSON array/)

    // An entry missing what it takes to reconnect is refused just as loudly.
    writeFileSync(file, '[{"host":"example.test","port":22}]', 'utf8')
    expect(() => listConnections(DEFAULT_USERNAME)).toThrow(/connection 1 has no id/)

    writeFileSync(
      file,
      '[{"id":"tester@example.test:22","host":"example.test","username":"tester","port":"22"}]',
      'utf8'
    )
    expect(() => listConnections(DEFAULT_USERNAME)).toThrow(/connection 1 has an invalid port/)
  })

  it('recovers the saved connections from the backup copy the last write left', () => {
    rememberConnection(DEFAULT_USERNAME, {
      host: 'example.test',
      port: 22,
      username: 'tester',
      password: 'ssh-password',
      rememberPassword: true
    })
    const file = join(temp.path, 'data', 'users', DEFAULT_USERNAME, 'connections.json')
    // Parseable JSON, so only a check on its shape can catch it - what an
    // interrupted write or a hand edit actually tends to leave behind.
    writeFileSync(file, '{"connections":[]}', 'utf8')

    const saved = listConnections(DEFAULT_USERNAME)

    expect(saved.map((entry) => entry.id)).toEqual(['tester@example.test:22'])
    // Recovered in place, so the next read does not depend on the backup.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toHaveLength(1)
    // And the entry still carries the credential it was saved with.
    expect(getSavedConnectionConfig(DEFAULT_USERNAME, 'tester@example.test:22')).toMatchObject({
      password: 'ssh-password'
    })
  })

  it('removes a remembered sudo password after the target rejects it', () => {
    const connection = {
      host: 'example.test',
      port: 22,
      username: 'tester',
      password: 'ssh-password',
      sudoPassword: 'old-sudo-password',
      rememberPassword: true
    }
    rememberConnection(DEFAULT_USERNAME, connection)
    const id = 'tester@example.test:22'
    // Read back through the only accessor there is: the one that rebuilds a
    // connect request server-side. Nothing hands a saved secret to a browser.
    expect(getSavedConnectionConfig(DEFAULT_USERNAME, id)).toMatchObject({
      password: 'ssh-password',
      sudoPassword: 'old-sudo-password'
    })

    rememberConnection(DEFAULT_USERNAME, {
      ...connection,
      sudoPassword: undefined,
      clearSudoPassword: true
    })
    expect(getSavedConnectionConfig(DEFAULT_USERNAME, id)).toMatchObject({
      password: 'ssh-password',
      sudoPassword: undefined
    })

    rememberConnection(DEFAULT_USERNAME, {
      host: 'key-only.example',
      port: 22,
      username: 'tester',
      sudoPassword: 'verified-sudo-password',
      rememberPassword: true
    })
    expect(
      listConnections(DEFAULT_USERNAME).find(
        (saved) => saved.id === 'tester@key-only.example:22'
      )?.hasSavedPassword
    ).toBe(true)
    // A key-only connection has no SSH password, so there is no request to
    // rebuild - reconnecting asks the browser for one - but the verified sudo
    // password is still remembered, which is what hasSavedPassword reports.
    expect(
      getSavedConnectionConfig(DEFAULT_USERNAME, 'tester@key-only.example:22')
    ).toBeNull()
  })
})
