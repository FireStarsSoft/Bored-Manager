import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router } from 'express'
import type { TopConsumersSnapshot } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcRouter } from '../../../server/rpc'
import type { SessionController } from '../../../server/sessions'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * tabs#8: `metrics:history` answers a freshly connecting (or reconnecting)
 * client with `machine.topService.latest` verbatim. Before this fix that
 * field only ever cleared on disconnect (teardownMachine), so once the
 * Overview top-consumers collector was switched off - detailPolling.
 * overviewTop set to Off, or refresh.processes paused - the last snapshot it
 * ever took kept answering that RPC forever, describing processes that may
 * not even be running any more. `applyPollers` (server/ipc.ts) now resets it
 * in the same place it stops the poller.
 */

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
            exec: async () => ({ stdout: '1000\nLinux\n', stderr: '', code: 0 }),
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

function fakeSnapshot(): TopConsumersSnapshot {
  return {
    t: 1,
    sudo: false,
    cpu: [{ pid: 1, name: 'ffmpeg', value: 42 }],
    memory: [],
    disk: [],
    network: []
  }
}

async function settle(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

interface Harness {
  ipc: typeof import('../../../server/ipc')
  machineId: string
  call(channel: string, args?: unknown[]): Promise<unknown>
}

async function harness(): Promise<Harness> {
  const { RpcRouter } = await import('../../../server/rpc')
  const ipc = await import('../../../server/ipc')

  const router: RpcRouter = new RpcRouter()
  const sessions = {
    get: vi.fn(async () => null),
    touch: vi.fn(async () => true),
    revokeSession: vi.fn(async () => undefined),
    revokeUsername: vi.fn(async () => undefined)
  } as unknown as SessionController
  ipc.registerRpc(router, Router(), sessions)

  await ipc.machinePool.connect({ mode: 'local' })

  const socket = new FakeWebSocket()
  router.attach(socket.asWebSocket())
  let frameId = 0

  return {
    ipc,
    machineId: [...ipc.machinePool.values()][0]!.id,
    async call(channel, args = []) {
      const id = ++frameId
      socket.emitJson({ kind: 'invoke', id, channel, args })
      for (let attempt = 0; attempt < 200; attempt++) {
        const reply = socket.frames().find((frame) => (frame as { id?: unknown }).id === id) as
          | { kind: string; message?: string; value?: unknown }
          | undefined
        if (reply) {
          if (reply.kind !== 'result') {
            throw new Error(`${channel} was refused: ${reply.message ?? reply.kind}`)
          }
          await settle()
          return reply.value
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 5))
      }
      throw new Error(`no reply to ${channel}`)
    }
  }
}

beforeEach(() => {
  vi.resetModules()
  temp = createTestTempDir('overview-top-reset')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  delete process.env['BM_DEV']
  mkdirSync(join(temp.path, 'modules'), { recursive: true })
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

describe('applyPollers and the top-consumers collector going off', () => {
  it('clears topService.latest when detailPolling.overviewTop is switched to off', async () => {
    const app = await harness()
    const machine = [...app.ipc.machinePool.values()][0]!
    machine.topService.latest = fakeSnapshot()

    await app.call('settings:patch', [{ detailPolling: { overviewTop: 'off' } }])

    expect(machine.topService.latest).toBeNull()
    expect((await app.call('metrics:history', [app.machineId])) as { top: unknown }).toMatchObject({
      top: null
    })
  })

  it('clears topService.latest when refresh.processes is paused, independent of overviewTop', async () => {
    const app = await harness()
    const machine = [...app.ipc.machinePool.values()][0]!
    await app.call('settings:patch', [{ detailPolling: { overviewTop: 'always' } }])
    machine.topService.latest = fakeSnapshot()

    await app.call('settings:patch', [{ refresh: { processes: 'paused' } }])

    expect(machine.topService.latest).toBeNull()
  })

  it('leaves topService.latest alone while the collector keeps running', async () => {
    const app = await harness()
    const machine = [...app.ipc.machinePool.values()][0]!
    await app.call('settings:patch', [{ detailPolling: { overviewTop: 'always' } }])
    machine.topService.latest = fakeSnapshot()

    // An unrelated field still runs applyPollers - overviewTop stays 'always'.
    await app.call('settings:patch', [{ refresh: { network: 'low' } }])

    expect(machine.topService.latest).not.toBeNull()
  })
})
