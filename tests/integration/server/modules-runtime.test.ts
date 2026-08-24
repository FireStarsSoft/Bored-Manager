import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionConfig } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'
import { ConnectionManager } from '../../../server/connection'
import { MachinePool } from '../../../server/machines'
import { RpcRouter } from '../../../server/rpc'
import { ModulesHost } from '../../../server/services/modules-host'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { FakeExecutor } from '../../helpers/fake-executor'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * Wires MachinePool + ModulesHost + RpcRouter exactly the way server/ipc.ts
 * does - resolveMachine returns `machinePool.get(id)?.moduleRuntime`, the
 * same reference for the life of the MachineContext - and drives a module
 * through a real connect and a real invoke frame over the router. This is
 * the regression test for the 0.3.3-0.3.7 bug where the production resolver
 * built a fresh `{ id, manager, history }` literal per call: identity
 * comparisons in ModulesHost then cancelled every activation before it could
 * compile, so no module ever went live outside of unit tests that happened
 * to memoise the runtime.
 */

const compilerMock = vi.hoisted(() => vi.fn<(id: string) => Promise<void>>())

vi.mock('../../../server/services/module-compiler', () => ({
  compileModule: compilerMock
}))

let temp: TestTempDir
let previousRoot: string | undefined

function writeTestModule(): void {
  const dir = join(temp.path, 'modules', 'test-module')
  mkdirSync(join(dir, 'main'), { recursive: true })
  mkdirSync(join(dir, 'ui', 'pages'), { recursive: true })
  writeFileSync(
    join(dir, 'module.json'),
    JSON.stringify({
      apiVersion: 2,
      id: 'test-module',
      name: 'Test module',
      version: '1.0.0',
      description: 'Integration fixture',
      author: 'Tests',
      entries: { main: 'main/index.ts' },
      pages: [{ id: 'main', label: 'Main' }],
      streams: [
        { event: 'snapshot', kind: 'latest' },
        { event: 'series', kind: 'series' }
      ],
      methods: ['ping'],
      fastInterval: 'test-module'
    })
  )
  writeFileSync(join(dir, 'main', 'index.ts'), 'source\n')
  writeFileSync(
    join(dir, 'ui', 'pages', 'main.json'),
    JSON.stringify({ blocks: [{ type: 'stat', label: 'Ping', source: { kind: 'stream', event: 'snapshot' }, format: 'text' }] })
  )
}

function compiledPath(): string {
  return join(temp.path, 'modules', 'test-module', '.dist', 'main.mjs')
}

function localConfig(): ConnectionConfig {
  return { mode: 'local' }
}

function healthyExecutor(): FakeExecutor {
  return new FakeExecutor(
    (command) =>
      command === 'id -u && uname -s'
        ? { stdout: '1000\nLinux\n', stderr: '', code: 0 }
        : { stdout: '', stderr: 'no sudo', code: 1 },
    'local'
  )
}

beforeEach(() => {
  temp = createTestTempDir('modules-runtime')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  delete process.env['BM_DEV']
  resetStoreCacheForTests()
  mkdirSync(join(temp.path, 'modules'), { recursive: true })
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
  compilerMock.mockReset()
  compilerMock.mockImplementation(async (id) => {
    mkdirSync(join(temp.path, 'modules', id, '.dist'), { recursive: true })
    writeFileSync(
      compiledPath(),
      `export default (ctx) => {
        let n = 0
        ctx.handle('ping', () => {
          n++
          ctx.emit('snapshot', 'pong ' + n)
          ctx.emit('series', { t: n, v: n })
          return 'pong ' + n
        })
        return { dispose() {} }
      }`
    )
  })
})

afterEach(() => {
  temp.cleanup()
  if (previousRoot === undefined) delete process.env['BM_APP_ROOT']
  else process.env['BM_APP_ROOT'] = previousRoot
  resetStoreCacheForTests()
})

describe('production-shaped module wiring (MachinePool + ModulesHost + RpcRouter)', () => {
  it('activates a module on a connected machine and answers a real invoke frame over the router', async () => {
    writeTestModule()
    const executor = healthyExecutor()
    const pool = new MachinePool({
      createManager: () => new ConnectionManager({ platform: 'linux', createLocal: () => executor })
    })
    const router = new RpcRouter()
    const sendToMachine = vi.fn(
      (machineId: string, channel: string, payload: unknown) =>
        router.broadcastToMachine(machineId, channel, payload)
    )
    const logs: string[] = []
    const host = new ModulesHost(
      { add: vi.fn() } as never,
      (channel, payload) => router.broadcast(channel, payload),
      (channel, fn) => router.registerHandler(channel, fn),
      (channel) => router.removeHandler(channel),
      (line) => logs.push(line),
      // The exact shape of the fix: the SAME object every call, sourced from
      // the MachineContext created once by MachinePool.
      (machineId) => pool.get(machineId)?.moduleRuntime,
      () => pool.values().map((machine) => machine.id),
      sendToMachine
    )
    host.init([])

    const { machine } = await pool.connect(localConfig())
    const settings = structuredClone(DEFAULT_SETTINGS)
    host.configure(settings, new Map())
    host.resumeMachine(machine.id)
    await host.apply()

    expect(host.isLive('test-module')).toBe(true)
    expect(logs.some((line) => line.includes('activation did not complete'))).toBe(false)

    // A real invoke frame through the router, exactly like the browser sends
    // (machineId is always the first positional arg on a module channel).
    // This socket is not watching any machine, so the invoke result is the
    // only frame it should ever receive.
    const socket = new FakeWebSocket()
    router.attach(socket.asWebSocket())
    // A second, separate client that IS watching the machine, to prove
    // ctx.emit's push actually reaches a real socket through the router
    // rather than just the sendToMachine mock's call arguments.
    const watcherSocket = new FakeWebSocket()
    const watcher = router.attach(watcherSocket.asWebSocket())
    watcher.activeMachine = machine.id

    socket.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'module:test-module:invoke:ping',
      args: [machine.id]
    })
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(socket.frames()).toEqual([{ kind: 'result', id: 1, value: 'pong 1' }])
    // `snapshot` is declared `latest`, so the push carries the replaceable
    // flag the router cannot work out from a module channel's name. This
    // module never asks for a detail-polling mode, so its audience is not
    // narrowed and no `toTab` is attached.
    expect(sendToMachine).toHaveBeenCalledWith(
      machine.id,
      'module:test-module:event:snapshot',
      { machineId: machine.id, data: 'pong 1' },
      { replaceable: true }
    )
    // A `series` sample is a distinct point on a chart, so it must never be
    // allowed to replace one already queued - the flag has to say so, rather
    // than the channel simply not being in the router's own replaceable set.
    expect(sendToMachine).toHaveBeenCalledWith(
      machine.id,
      'module:test-module:event:series',
      { machineId: machine.id, data: { t: 1, v: 1 } },
      { replaceable: false }
    )
    expect(watcherSocket.frames()).toEqual([
      {
        kind: 'event',
        channel: 'module:test-module:event:snapshot',
        payload: { machineId: machine.id, data: 'pong 1' }
      },
      {
        kind: 'event',
        channel: 'module:test-module:event:series',
        payload: { machineId: machine.id, data: { t: 1, v: 1 } }
      }
    ])
    expect(host.snapshots(machine.id)).toEqual({ 'test-module': {} })

    // Disconnecting tears the instance down through the same identity-based
    // path, so a stale handler cannot answer for a machine that is gone.
    await pool.disconnect(machine.id)
    host.suspendMachine(machine.id)
    expect(host.isLive('test-module')).toBe(false)
  })
})
