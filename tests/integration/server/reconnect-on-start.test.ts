import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, DEFAULT_USERNAME } from '@shared/types'
import type { SessionController } from '../../../server/sessions'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * gap-update#11: with a server restart clearing the whole machine pool, a
 * browser lands back on the Connect screen with nothing to show unless
 * something redials the targets that were live before. reconnectOnStart
 * (server/ipc.ts) is that redial - gated by a setting that defaults off, and
 * scoped to bored-admin because boot has no session to attribute it to.
 *
 * The fake ConnectionManager below skips real networking (local mode is not
 * available on this test runner's platform, and SSH would need a live host)
 * the same way modules-runtime/module-toggle-pollers already do: a uid-0
 * probe response short-circuits every sudo check, so a "connection" is just
 * an object satisfying Executor.
 */
function fakeExecutor(kind: 'local' | 'ssh'): {
  kind: 'local' | 'ssh'
  exec: (command: string) => Promise<{ stdout: string; stderr: string; code: number }>
  stream: () => Promise<never>
  shell: () => Promise<never>
  onConnectionLost: () => () => void
  dispose: () => Promise<void>
} {
  return {
    kind,
    exec: async (command: string) =>
      command === 'id -u && uname -s'
        ? { stdout: '0\nLinux\n', stderr: '', code: 0 }
        : { stdout: '', stderr: '', code: 0 },
    stream: async () => {
      throw new Error('stream is not used by this fixture')
    },
    shell: async () => {
      throw new Error('shell is not used by this fixture')
    },
    onConnectionLost: () => () => {},
    dispose: async () => {}
  }
}

vi.mock('../../../server/connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/connection')>()
  return {
    ...actual,
    ConnectionManager: class extends actual.ConnectionManager {
      constructor() {
        super({
          platform: 'linux',
          createLocal: () => fakeExecutor('local'),
          createSsh: () => fakeExecutor('ssh')
        })
      }
    }
  }
})

let temp: TestTempDir
let previousRoot: string | undefined

interface Harness {
  store: typeof import('../../../server/services/store')
  ipc: typeof import('../../../server/ipc')
}

async function boot(): Promise<Harness> {
  const { RpcRouter } = await import('../../../server/rpc')
  const store = await import('../../../server/services/store')
  const ipc = await import('../../../server/ipc')

  const router = new RpcRouter()
  const sessions = {
    get: vi.fn(async () => null),
    touch: vi.fn(async () => true),
    revokeSession: vi.fn(async () => undefined),
    revokeUsername: vi.fn(async () => undefined)
  } as unknown as SessionController
  ipc.registerRpc(router, Router(), sessions)

  return { store, ipc }
}

/** reconnectOnStart runs in the background; give its promise chain room to settle. */
async function settle(ticks = 10): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function writeSettings(reconnectOnStart: boolean): void {
  mkdirSync(join(temp.path, 'data', 'user-settings'), { recursive: true })
  writeFileSync(
    join(temp.path, 'data', 'user-settings', 'settings.json'),
    JSON.stringify({
      ...DEFAULT_SETTINGS,
      server: { ...DEFAULT_SETTINGS.server, reconnectOnStart }
    }),
    'utf8'
  )
}

beforeEach(() => {
  vi.resetModules()
  temp = createTestTempDir('reconnect-on-start')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  mkdirSync(join(temp.path, 'data'), { recursive: true })
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
})

afterEach(async () => {
  try {
    const ipc = await import('../../../server/ipc')
    await ipc.cleanClose()
  } catch {
    /* a test that never imported ipc has nothing to close */
  }
  vi.resetModules()
  temp.cleanup()
  if (previousRoot === undefined) delete process.env['BM_APP_ROOT']
  else process.env['BM_APP_ROOT'] = previousRoot
})

describe('reconnect on start', () => {
  it('leaves the pool empty when the setting is off, even with a target on record', async () => {
    writeSettings(false)
    const store = await import('../../../server/services/store')
    store.rememberLastMachine(DEFAULT_USERNAME, { mode: 'local' })

    const { ipc } = await boot()
    await settle()

    expect(ipc.machinePool.anyConnected()).toBe(false)
  })

  it('redials the local machine on its own once the setting is on', async () => {
    writeSettings(true)
    const store = await import('../../../server/services/store')
    store.rememberLastMachine(DEFAULT_USERNAME, { mode: 'local' })

    const { ipc } = await boot()
    await vi.waitFor(() => expect(ipc.machinePool.anyConnected()).toBe(true), { timeout: 2000 })

    expect(ipc.machinePool.list()).toMatchObject([{ machineId: 'local', mode: 'local' }])
  })

  it('redials a saved SSH target and leaves an unsaved one alone', async () => {
    writeSettings(true)
    const store = await import('../../../server/services/store')
    store.rememberConnection(DEFAULT_USERNAME, {
      host: 'saved.example.test',
      port: 22,
      username: 'tester',
      password: 'secret',
      rememberPassword: true
    })
    store.rememberLastMachine(DEFAULT_USERNAME, {
      mode: 'ssh',
      host: 'saved.example.test',
      port: 22,
      username: 'tester'
    })
    // Recorded as live before the restart, but its password was never kept -
    // redialling it blind would mean prompting nobody for credentials.
    store.rememberLastMachine(DEFAULT_USERNAME, {
      mode: 'ssh',
      host: 'unsaved.example.test',
      port: 22,
      username: 'tester'
    })

    const { ipc } = await boot()
    await vi.waitFor(
      () => expect(ipc.machinePool.get('tester@saved.example.test')?.manager.connected).toBe(true),
      { timeout: 2000 }
    )
    await settle()

    expect(ipc.machinePool.get('tester@unsaved.example.test')).toBeUndefined()
    expect(ipc.machinePool.list()).toHaveLength(1)
  })
})
