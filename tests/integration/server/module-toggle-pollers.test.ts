import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcRouter } from '../../../server/rpc'
import type { SessionController } from '../../../server/sessions'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * The app's own top-consumers collector runs two extra sweeps that only feed a
 * module's line on an Overview card: `/proc/PID/io` for Disk, an `ss` dump for
 * Network. Which of them runs is decided in one place - `applyPollers()` in
 * ipc.ts - from `modulesHost.isEnabled()`.
 *
 * Every module lifecycle transition therefore has to re-run it, and none of
 * them did: `modules:setEnabled` and `modules:reload` only reached the
 * module's own pollers, and install/uninstall only broadcast the new list. The
 * expensive sweep for a module that had just been switched off went on running
 * (and the one for a module just switched on stayed off, so the card read "no
 * per-process traffic this tick") until some unrelated event - a tab switch, a
 * settings write, a reconnect, a browser closing - happened to call
 * `applyPollers` again.
 *
 * Driven through the real `registerRpc` wiring for the same reason as its
 * neighbours: the bug was in how ipc.ts joins these pieces, so a stub of any
 * one of them would test the stub.
 */

const compilerMock = vi.hoisted(() => vi.fn<(id: string) => Promise<void>>())

vi.mock('../../../server/services/module-compiler', () => ({
  compileModule: compilerMock
}))

vi.mock('../../../server/connection', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../server/connection')>()
  return {
    ...actual,
    ConnectionManager: class extends actual.ConnectionManager {
      constructor() {
        super({
          platform: 'linux',
          createLocal: () => ({
            kind: 'local' as const,
            exec: async (command: string) =>
              command === 'id -u && uname -s'
                ? { stdout: '1000\nLinux\n', stderr: '', code: 0 }
                : { stdout: '', stderr: '', code: 0 },
            stream: async () => {
              throw new Error('stream is not used by this fixture')
            },
            shell: async () => {
              throw new Error('shell is not used by this fixture')
            },
            onConnectionLost: () => () => {},
            dispose: async () => {}
          })
        })
      }
    }
  }
})

let temp: TestTempDir
let previousRoot: string | undefined

/**
 * The two ids `applyPollers` reads by name. They are the shipped Disk and
 * Network modules in production; here they are the smallest thing that can be
 * enabled, reloaded and uninstalled.
 */
function writeModule(id: string): void {
  const dir = join(temp.path, 'modules', id)
  mkdirSync(join(dir, 'main'), { recursive: true })
  mkdirSync(join(dir, 'ui', 'pages'), { recursive: true })
  writeFileSync(
    join(dir, 'module.json'),
    JSON.stringify({
      apiVersion: 2,
      id,
      name: id,
      version: '1.0.0',
      description: 'Poller fixture',
      author: 'Tests',
      entries: { main: 'main/index.ts' },
      pages: [{ id: 'main', label: 'Main' }],
      methods: ['ping']
    })
  )
  writeFileSync(join(dir, 'main', 'index.ts'), 'source\n')
  writeFileSync(
    join(dir, 'ui', 'pages', 'main.json'),
    JSON.stringify({
      blocks: [
        { type: 'stat', label: 'Ping', source: { kind: 'core', stream: 'system' }, format: 'text' }
      ]
    })
  )
}

async function settle(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

interface Harness {
  ipc: typeof import('../../../server/ipc')
  machineId: string
  /** The probes `applyPollers` last handed the core top-consumers collector. */
  lastProbes(): { perProcessIo: boolean; perProcessNet: boolean } | null
  call(channel: string, args?: unknown[]): Promise<unknown>
}

async function harness(): Promise<Harness> {
  const { RpcRouter } = await import('../../../server/rpc')
  const ipc = await import('../../../server/ipc')

  compilerMock.mockReset()
  compilerMock.mockImplementation(async (id) => {
    mkdirSync(join(temp.path, 'modules', id, '.dist'), { recursive: true })
    writeFileSync(
      join(temp.path, 'modules', id, '.dist', 'main.mjs'),
      'export default (ctx) => { ctx.handle("ping", () => "pong"); return { dispose() {} } }'
    )
  })

  const router: RpcRouter = new RpcRouter()
  const sessions = {
    get: vi.fn(async () => null),
    touch: vi.fn(async () => true),
    revokeSession: vi.fn(async () => undefined),
    revokeUsername: vi.fn(async () => undefined)
  } as unknown as SessionController
  ipc.registerRpc(router, Router(), sessions)

  const { machine } = await ipc.machinePool.connect({ mode: 'local' })
  await ipc.modulesHost.apply()
  for (const id of ['disk', 'network']) {
    if (!ipc.modulesHost.isLive(id)) {
      throw new Error(`fixture module ${id} did not go live - check the fake connection wiring`)
    }
  }

  // What the collector is actually told, rather than what the test hopes was
  // recomputed: `configure` is the only way those two flags can change.
  const probes = vi.spyOn(machine.topService, 'configure')

  const socket = new FakeWebSocket()
  router.attach(socket.asWebSocket())
  let frameId = 0

  return {
    ipc,
    machineId: machine.id,
    lastProbes() {
      const call = probes.mock.calls.at(-1)
      return call ? (call[0] as { perProcessIo: boolean; perProcessNet: boolean }) : null
    },
    async call(channel, args = []) {
      const id = ++frameId
      socket.emitJson({ kind: 'invoke', id, channel, args })
      for (let attempt = 0; attempt < 200; attempt++) {
        const reply = socket.frames().find((frame) => (frame as { id?: unknown }).id === id) as
          | { kind: string; message?: string }
          | undefined
        if (reply) {
          if (reply.kind !== 'result') {
            throw new Error(`${channel} was refused: ${reply.message ?? reply.kind}`)
          }
          await settle()
          return (reply as { value?: unknown }).value
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
      }
      throw new Error(`no reply to ${channel}`)
    }
  }
}

beforeEach(() => {
  vi.resetModules()
  temp = createTestTempDir('module-toggle-pollers')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  delete process.env['BM_DEV']
  mkdirSync(join(temp.path, 'modules'), { recursive: true })
  mkdirSync(join(temp.path, 'data'), { recursive: true })
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
  writeModule('disk')
  writeModule('network')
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

describe('core sweeps follow the module lifecycle', () => {
  it('stops the /proc/PID/io sweep as soon as Disk is switched off, and starts it again', async () => {
    const app = await harness()

    await app.call('modules:setEnabled', ['disk', false])
    expect(app.lastProbes()).toEqual({ perProcessIo: false, perProcessNet: true })

    await app.call('modules:setEnabled', ['disk', true])
    expect(app.lastProbes()).toEqual({ perProcessIo: true, perProcessNet: true })
  })

  it('stops the sweep for a module a reload could not bring back', async () => {
    const app = await harness()

    // A module whose main half no longer compiles is left with a `problem`,
    // which is exactly what `isEnabled` reads - so the sweep it fed has to go
    // with it, without waiting for an unrelated event to notice.
    compilerMock.mockImplementation(async (id) => {
      if (id === 'network') throw new Error('syntax error')
    })
    const result = (await app.call('modules:reload', ['network'])) as { ok: boolean }

    expect(result.ok).toBe(false)
    expect(app.ipc.modulesHost.isEnabled('network')).toBe(false)
    expect(app.lastProbes()).toEqual({ perProcessIo: true, perProcessNet: false })
  })

  it('stops the sweep for an uninstalled module when the install finishes', async () => {
    const app = await harness()

    // Uninstall goes through the installer, which reports back through the
    // list-changed callback rather than through the RPC handler: that callback
    // is the only chance install, update, uninstall and rollback get to
    // recompute the core sweeps.
    await app.call('modules:uninstall', ['network'])

    expect(app.ipc.modulesHost.installed('network')).toBe(null)
    expect(app.lastProbes()).toEqual({ perProcessIo: true, perProcessNet: false })
  })
})
