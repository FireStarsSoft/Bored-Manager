import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings, type ConnectionConfig } from '@shared/types'
import { ConnectionManager } from '../../../server/connection'
import { MachinePool } from '../../../server/machines'
import { RpcRouter } from '../../../server/rpc'
import { ModulesHost } from '../../../server/services/modules-host'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { FakeExecutor } from '../../helpers/fake-executor'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * `ctx.streamActive` through the real host, not a stub of it.
 *
 * The narrowing only happens once the host has read the module's spec files -
 * before that it deliberately falls back to `tabActive`, so a wrong assumption
 * about where those specs are cached would not fail anything: the gate would
 * simply never narrow, and the expensive collector would keep running exactly
 * as it did before. That is a silent no-op, which is why this drives a real
 * `ModulesHost` with real spec files on disk rather than handing
 * `moduleSurfaceReads` a map built by the test.
 */

const compilerMock = vi.hoisted(() => vi.fn<(id: string) => Promise<void>>())

vi.mock('../../../server/services/module-compiler', () => ({
  compileModule: compilerMock
}))

let temp: TestTempDir
let previousRoot: string | undefined

/** Two pages and a card, reading different streams - the Disk shape. */
function writeTestModule(): void {
  const dir = join(temp.path, 'modules', 'test-module')
  mkdirSync(join(dir, 'main'), { recursive: true })
  mkdirSync(join(dir, 'ui', 'pages'), { recursive: true })
  mkdirSync(join(dir, 'ui', 'widgets'), { recursive: true })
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
      pages: [
        { id: 'devices', label: 'Devices' },
        { id: 'filesystems', label: 'File systems' }
      ],
      widgets: [{ id: 'filesystems', label: 'File systems', defaultEnabled: true }],
      streams: [
        { event: 'snapshot', kind: 'latest' },
        { event: 'storage', kind: 'latest' }
      ],
      methods: ['gate'],
      fastInterval: 'test-module'
    })
  )
  writeFileSync(join(dir, 'main', 'index.ts'), 'source\n')
  const page = (event: string): string =>
    JSON.stringify({
      blocks: [
        { type: 'stat', label: 'Value', source: { kind: 'stream', event }, format: 'text' }
      ]
    })
  writeFileSync(join(dir, 'ui', 'pages', 'devices.json'), page('snapshot'))
  writeFileSync(join(dir, 'ui', 'pages', 'filesystems.json'), page('storage'))
  writeFileSync(join(dir, 'ui', 'widgets', 'filesystems.json'), page('storage'))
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
  temp = createTestTempDir('module-stream-active')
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
      join(temp.path, 'modules', id, '.dist', 'main.mjs'),
      // The module reports what its context says, which is the whole point:
      // this is the answer a real applyPollers() would gate its poller on.
      `export default (ctx) => {
        ctx.handle('gate', (event) => ({
          streamActive: ctx.streamActive(event),
          tabActive: ctx.tabActive
        }))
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

describe('what a module is told about the surface that is open', () => {
  it('narrows to the streams that surface reads, once the host has read the specs', async () => {
    writeTestModule()
    const executor = healthyExecutor()
    const pool = new MachinePool({
      createManager: () => new ConnectionManager({ platform: 'linux', createLocal: () => executor })
    })
    const router = new RpcRouter()
    const host = new ModulesHost(
      { add: vi.fn() } as never,
      (channel, payload) => router.broadcast(channel, payload),
      (channel, fn) => router.registerHandler(channel, fn),
      (channel) => router.removeHandler(channel),
      () => {},
      (machineId) => pool.get(machineId)?.moduleRuntime,
      () => pool.values().map((machine) => machine.id),
      (machineId, channel, payload) => router.broadcastToMachine(machineId, channel, payload)
    )
    host.init([])

    const config: ConnectionConfig = { mode: 'local' }
    const { machine } = await pool.connect(config)
    const settings: AppSettings = structuredClone(DEFAULT_SETTINGS)

    // A real socket sending real invoke frames, the way a browser asks.
    const socket = new FakeWebSocket()
    router.attach(socket.asWebSocket())
    let frameId = 0

    /** Ask the live instance what its context says, with this tab open. */
    const ask = async (tab: string, event: string): Promise<Record<string, boolean>> => {
      host.configure(settings, new Map([[machine.id, new Set([tab])]]))
      frameId += 1
      socket.emitJson({
        kind: 'invoke',
        id: frameId,
        channel: 'module:test-module:invoke:gate',
        args: [machine.id, event]
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      const result = socket
        .frames()
        .find(
          (frame) => (frame as { id?: number }).id === frameId
        ) as { value: Record<string, boolean> }
      return result.value
    }

    host.configure(settings, new Map([[machine.id, new Set(['test-module/devices'])]]))
    host.resumeMachine(machine.id)
    await host.apply()
    expect(host.isLive('test-module')).toBe(true)

    // Before the specs have been read, everything falls back to the coarse
    // answer - which is the state a fresh boot is in, and must stay safe.
    expect(await ask('test-module/filesystems', 'snapshot')).toEqual({
      streamActive: true,
      tabActive: true
    })

    // What every browser does at boot, and what warms the cache behind this.
    expect(host.specsPayload().map((entry) => entry.id)).toEqual(['test-module'])

    expect(await ask('test-module/devices', 'snapshot')).toEqual({
      streamActive: true,
      tabActive: true
    })
    // The regression: this page shows the slow stream and nothing else, but
    // it is still a surface of this module, so `tabActive` says yes.
    expect(await ask('test-module/filesystems', 'snapshot')).toEqual({
      streamActive: false,
      tabActive: true
    })
    expect(await ask('test-module/filesystems', 'storage')).toEqual({
      streamActive: true,
      tabActive: true
    })

    // The Overview card reads the slow stream too, and is enabled by default.
    expect(await ask('overview', 'storage')).toEqual({ streamActive: true, tabActive: true })
    expect(await ask('overview', 'snapshot')).toEqual({ streamActive: false, tabActive: true })

    // Turning the card off leaves nothing of this module on screen at all.
    settings.overviewWidgets['test-module.filesystems'] = false
    expect(await ask('overview', 'storage')).toEqual({ streamActive: false, tabActive: false })

    await pool.disconnect(machine.id)
    host.suspendMachine(machine.id)
  })
})
