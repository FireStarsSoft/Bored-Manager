import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcClient, RpcRouter } from '../../../server/rpc'
import type { SessionController } from '../../../server/sessions'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * The per-client ownership `module:logs:start`/`module:logs:stop` add on top
 * of a module's own start/stop RPC methods (see ipc.ts's `logHolds`), driven
 * through the real `registerRpc` wiring - same shape as ipc-account-scope.test.ts,
 * since ipc.ts is where the policy lives and it had no test of its own.
 *
 * `connection.ts` is mocked to only ever hand out a fake executor: a real
 * `ConnectionManager` refuses `local` mode outside Linux, which would make
 * this test's outcome depend on the host it happens to run on.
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
                : { stdout: '', stderr: 'no sudo', code: 1 },
            stream: async () => {
              throw new Error('stream is not used by this fixture')
            },
            shell: async () => {
              throw new Error('shell is not used by this fixture')
            },
            dispose: async () => {}
          })
        })
      }
    }
  }
})

let temp: TestTempDir
let previousRoot: string | undefined

const MODULE_ID = 'log-test-module'

/**
 * Counts its own start/stop calls and emits `started`/`stopped` with that
 * count, so a test can tell exactly how many times each ran - independent of
 * what any one client's RPC reply says (a client attaching to an existing
 * hold gets back a plain `{ ok: true }`, not the module's own return value).
 */
const MODULE_SOURCE = `
export default (ctx) => {
  let starts = 0
  let stops = 0
  ctx.handle('start', (containerId) => {
    starts++
    ctx.emit('started', { containerId, n: starts })
    return { ok: true, n: starts }
  })
  ctx.handle('stop', (containerId) => {
    stops++
    ctx.emit('stopped', { containerId, n: stops })
    return { ok: true, n: stops }
  })
  return { dispose() {} }
}
`

function writeTestModule(): void {
  const dir = join(temp.path, 'modules', MODULE_ID)
  mkdirSync(join(dir, 'main'), { recursive: true })
  writeFileSync(
    join(dir, 'module.json'),
    JSON.stringify({
      apiVersion: 2,
      id: MODULE_ID,
      name: 'Log test module',
      version: '1.0.0',
      description: 'Integration fixture for module:logs ownership',
      author: 'Tests',
      entries: { main: 'main/index.ts' },
      methods: ['start', 'stop']
    })
  )
  writeFileSync(join(dir, 'main', 'index.ts'), 'source\n')
}

function compiledPath(): string {
  return join(temp.path, 'modules', MODULE_ID, '.dist', 'main.mjs')
}

interface Client {
  socket: FakeWebSocket
  client: RpcClient
}

function attachClient(router: RpcRouter): Client {
  const socket = new FakeWebSocket()
  const client = router.attach(socket.asWebSocket())
  return { socket, client }
}

function replies(socket: FakeWebSocket): Array<Record<string, unknown>> {
  return socket.frames().filter((frame): frame is Record<string, unknown> => {
    const kind = (frame as { kind?: unknown }).kind
    return kind === 'result' || kind === 'error'
  })
}

async function waitForReplies(socket: FakeWebSocket, count: number): Promise<void> {
  for (let attempt = 0; attempt < 200 && replies(socket).length < count; attempt++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

async function settle(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

function events(socket: FakeWebSocket, channel: string): unknown[] {
  return socket
    .frames()
    .filter(
      (frame): frame is { kind: string; channel: string; payload: unknown } =>
        (frame as { kind?: unknown }).kind === 'event' &&
        (frame as { channel?: unknown }).channel === channel
    )
    .map((frame) => frame.payload)
}

interface Harness {
  router: RpcRouter
  ipc: typeof import('../../../server/ipc')
  machineId: string
}

async function harness(): Promise<Harness> {
  const { RpcRouter } = await import('../../../server/rpc')
  const ipc = await import('../../../server/ipc')

  compilerMock.mockReset()
  compilerMock.mockImplementation(async (id) => {
    mkdirSync(join(temp.path, 'modules', id, '.dist'), { recursive: true })
    writeFileSync(compiledPath(), MODULE_SOURCE)
  })

  const router = new RpcRouter()
  const sessions = {
    get: vi.fn(async () => null),
    touch: vi.fn(async () => true),
    revokeSession: vi.fn(async () => undefined),
    revokeUsername: vi.fn(async () => undefined)
  } as unknown as SessionController
  ipc.registerRpc(router, Router(), sessions)

  const { machine } = await ipc.machinePool.connect({ mode: 'local' })
  await ipc.modulesHost.apply()
  if (!ipc.modulesHost.isLive(MODULE_ID)) {
    throw new Error('fixture module did not go live - check the fake connection wiring')
  }

  return { router, ipc, machineId: machine.id }
}

beforeEach(() => {
  vi.resetModules()
  temp = createTestTempDir('module-logs-ownership')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  delete process.env['BM_DEV']
  mkdirSync(join(temp.path, 'modules'), { recursive: true })
  mkdirSync(join(temp.path, 'data'), { recursive: true })
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
  writeTestModule()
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

describe('module:logs:start / module:logs:stop ownership', () => {
  it('starts the module method once for two clients sharing a stream, and stops it only once both release', async () => {
    const app = await harness()
    const alpha = attachClient(app.router)
    const beta = attachClient(app.router)
    const watcher = attachClient(app.router)
    watcher.client.activeMachine = app.machineId

    alpha.socket.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'module:logs:start',
      args: [app.machineId, MODULE_ID, 'start', 'stop', ['container-1']]
    })
    await waitForReplies(alpha.socket, 1)
    expect(replies(alpha.socket)[0]).toMatchObject({
      kind: 'result',
      id: 1,
      value: { ok: true, n: 1 }
    })

    // beta asks for the exact same stream (same moduleId/stopMethod/args) -
    // it attaches to alpha's hold instead of starting a second one, so it
    // gets back the generic "attached" reply, not the module's own n:1.
    beta.socket.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'module:logs:start',
      args: [app.machineId, MODULE_ID, 'start', 'stop', ['container-1']]
    })
    await waitForReplies(beta.socket, 1)
    expect(replies(beta.socket)[0]).toMatchObject({ kind: 'result', id: 1, value: { ok: true } })
    expect(events(watcher.socket, `module:${MODULE_ID}:event:started`)).toHaveLength(1)

    // alpha releases first - beta still holds it, so the underlying module
    // method must not have run yet.
    alpha.socket.emitJson({
      kind: 'invoke',
      id: 2,
      channel: 'module:logs:stop',
      args: [app.machineId, MODULE_ID, 'stop', ['container-1']]
    })
    await waitForReplies(alpha.socket, 2)
    expect(replies(alpha.socket)[1]).toMatchObject({ kind: 'result', id: 2, value: { ok: true } })
    expect(events(watcher.socket, `module:${MODULE_ID}:event:stopped`)).toHaveLength(0)

    // beta's release is the last one - only now does the module's stop run.
    beta.socket.emitJson({
      kind: 'invoke',
      id: 2,
      channel: 'module:logs:stop',
      args: [app.machineId, MODULE_ID, 'stop', ['container-1']]
    })
    await waitForReplies(beta.socket, 2)
    expect(events(watcher.socket, `module:${MODULE_ID}:event:stopped`)).toHaveLength(1)
  })

  it("releases a client's hold when its socket closes, without an explicit module:logs:stop", async () => {
    const app = await harness()
    const alpha = attachClient(app.router)
    const beta = attachClient(app.router)
    const watcher = attachClient(app.router)
    watcher.client.activeMachine = app.machineId

    for (const holder of [alpha, beta]) {
      holder.socket.emitJson({
        kind: 'invoke',
        id: 1,
        channel: 'module:logs:start',
        args: [app.machineId, MODULE_ID, 'start', 'stop', ['container-2']]
      })
      await waitForReplies(holder.socket, 1)
    }
    expect(events(watcher.socket, `module:${MODULE_ID}:event:started`)).toHaveLength(1)

    // alpha's browser crashes/loses network - its cleanup never runs, only
    // the socket goes away.
    alpha.socket.close()
    await settle()
    expect(events(watcher.socket, `module:${MODULE_ID}:event:stopped`)).toHaveLength(0)

    beta.socket.close()
    await settle()
    expect(events(watcher.socket, `module:${MODULE_ID}:event:stopped`)).toHaveLength(1)
  })
})
