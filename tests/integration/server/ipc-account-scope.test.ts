import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_USERNAME } from '@shared/types'
import type { SessionController } from '../../../server/sessions'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * The account rules on the RPC surface, driven through the real `registerRpc`
 * wiring rather than by calling the helpers directly - ipc.ts is where the
 * policy lives and it had no test of its own.
 *
 * Everything here is about the flat-but-not-anarchic model: with a login
 * required, managing accounts is `bored-admin`'s, and anyone may still change
 * their own password.
 */

let temp: TestTempDir
let previousRoot: string | undefined

interface Harness {
  router: import('../../../server/rpc').RpcRouter
  clientSocket(username: string | null): FakeWebSocket
  ipc: typeof import('../../../server/ipc')
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * Account mutations hash a password with scrypt and run behind a queue, so a
 * reply can take a few turns of the loop to arrive.
 */
async function waitForReplies(socket: FakeWebSocket, count: number): Promise<void> {
  for (let attempt = 0; attempt < 200 && replies(socket).length < count; attempt++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

function replies(socket: FakeWebSocket): Array<Record<string, unknown>> {
  return socket.frames().filter((frame): frame is Record<string, unknown> => {
    const kind = (frame as { kind?: unknown }).kind
    return kind === 'result' || kind === 'error'
  })
}

async function harness(): Promise<Harness> {
  // Imported after BM_APP_ROOT is pointed at the temp folder: ipc.ts reads the
  // settings and opens its upload staging at module load.
  const { RpcRouter } = await import('../../../server/rpc')
  const ipc = await import('../../../server/ipc')
  const users = await import('../../../server/services/users')
  users.ensureDefaultAdmin()
  await users.setPassword(DEFAULT_USERNAME, 'admin-password')
  await users.createUser('bob', 'bob-password')

  const router = new RpcRouter()
  const sessions = {
    get: vi.fn(async () => null),
    touch: vi.fn(async () => true),
    revokeSession: vi.fn(async () => undefined),
    revokeUsername: vi.fn(async () => undefined)
  } as unknown as SessionController
  ipc.registerRpc(router, Router(), sessions)

  return {
    router,
    ipc,
    clientSocket(username) {
      const socket = new FakeWebSocket()
      const client = router.attach(socket.asWebSocket())
      client.username = username
      client.sessionId = username ? `sid-${username}` : null
      return socket
    }
  }
}

async function enableLogin(app: Harness): Promise<void> {
  const admin = app.clientSocket(DEFAULT_USERNAME)
  admin.emitJson({
    kind: 'invoke',
    id: 1,
    channel: 'auth:setEnabled',
    args: [{ enabled: true }]
  })
  await waitForReplies(admin, 1)
  expect(replies(admin)[0]).toMatchObject({ kind: 'result' })
}

beforeEach(() => {
  vi.resetModules()
  temp = createTestTempDir('ipc-account-scope')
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

describe('settings shared by every browser', () => {
  /** Every frame this socket has been sent on a channel. */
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

  it('tells the other browsers about a write instead of letting them go stale', async () => {
    const app = await harness()
    const first = app.clientSocket(null)
    const second = app.clientSocket(null)

    first.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'settings:patch',
      args: [{ refresh: { system: 'high' } }]
    })
    await waitForReplies(first, 1)

    expect(replies(first)[0]).toMatchObject({ kind: 'result', id: 1 })
    const pushed = events(second, 'push:settings')
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toMatchObject({ refresh: { system: 'high' } })
  })

  it('merges a patch into what is stored rather than replacing it', async () => {
    // The bug this closes: browser B, holding a copy from when it loaded, saves
    // one toggle and reverts everything A changed since. A patch cannot do
    // that - it only names what it changes.
    const app = await harness()
    const alpha = app.clientSocket(null)
    const beta = app.clientSocket(null)

    alpha.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'settings:patch',
      args: [{ refresh: { system: 'high' } }]
    })
    await waitForReplies(alpha, 1)
    beta.emitJson({
      kind: 'invoke',
      id: 2,
      channel: 'settings:patch',
      args: [{ theme: 'light' }]
    })
    await waitForReplies(beta, 1)

    const settings = app.ipc.currentSettings()
    expect(settings.theme).toBe('light')
    expect(settings.refresh.system).toBe('high')
  })

  it('refuses a patch that would put an invalid value in', async () => {
    const app = await harness()
    const client = app.clientSocket(null)

    client.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'settings:patch',
      args: [{ server: { port: 0 } }]
    })
    await waitForReplies(client, 1)

    expect(replies(client)[0]).toMatchObject({ kind: 'error', id: 1 })
    expect(app.ipc.currentSettings().server.port).toBe(8686)
  })
})

describe('account scope on the RPC surface', () => {
  it('lets only bored-admin add accounts, delete them and switch the login', async () => {
    const app = await harness()
    await enableLogin(app)
    const bob = app.clientSocket('bob')

    bob.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'auth:createUser',
      args: [{ username: 'carol', password: 'carol-password' }]
    })
    bob.emitJson({
      kind: 'invoke',
      id: 2,
      channel: 'auth:deleteUser',
      args: [{ username: DEFAULT_USERNAME }]
    })
    bob.emitJson({
      kind: 'invoke',
      id: 3,
      channel: 'auth:setEnabled',
      args: [{ enabled: false }]
    })
    await waitForReplies(bob, 3)

    expect(replies(bob)).toEqual([
      expect.objectContaining({ kind: 'error', id: 1, code: 'UNAUTHORIZED' }),
      expect.objectContaining({ kind: 'error', id: 2, code: 'UNAUTHORIZED' }),
      expect.objectContaining({ kind: 'error', id: 3, code: 'UNAUTHORIZED' })
    ])
    const users = await import('../../../server/services/users')
    expect(users.listUsers().map((user) => user.username).sort()).toEqual(
      [DEFAULT_USERNAME, 'bob'].sort()
    )
    expect(app.ipc.currentSettings().auth.enabled).toBe(true)
  })

  it('lets an account change its own password but not another one', async () => {
    const app = await harness()
    await enableLogin(app)
    const bob = app.clientSocket('bob')

    bob.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'auth:setPassword',
      args: [{ username: DEFAULT_USERNAME, password: 'stolen-password' }]
    })
    await waitForReplies(bob, 1)
    bob.emitJson({
      kind: 'invoke',
      id: 2,
      channel: 'auth:setPassword',
      args: [{ username: 'bob', password: 'bob-new-password' }]
    })
    await waitForReplies(bob, 2)

    expect(replies(bob)[0]).toMatchObject({ kind: 'error', id: 1, code: 'UNAUTHORIZED' })
    expect(replies(bob)[1]).toMatchObject({ kind: 'result', id: 2 })
    const users = await import('../../../server/services/users')
    expect(await users.verify(DEFAULT_USERNAME, 'admin-password')).toBe(true)
    expect(await users.verify('bob', 'bob-new-password')).toBe(true)
  })

  it('imposes nothing while the login is off, where every client is bored-admin', async () => {
    const app = await harness()
    const anyone = app.clientSocket(null)

    anyone.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'auth:createUser',
      args: [{ username: 'carol', password: 'carol-password' }]
    })
    await waitForReplies(anyone, 1)

    expect(replies(anyone)[0]).toMatchObject({ kind: 'result', id: 1 })
  })

  it('answers a machine that is not this account with "not connected"', async () => {
    const app = await harness()
    await enableLogin(app)
    const bob = app.clientSocket('bob')

    // Nothing is connected at all here, which is the same answer another
    // account's machine gets: with a login required, a machine's existence is
    // not other accounts' business.
    bob.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'metrics:history',
      args: ['alice@somehost']
    })
    await settle()

    expect(replies(bob)[0]).toMatchObject({
      kind: 'error',
      id: 1,
      code: 'NOT_FOUND'
    })
  })

  it('has no channel that reads a saved password back out', async () => {
    // Saved SSH and sudo passwords leave the server only inside a connect
    // request the server builds itself (conn:reconnect). The browser used to
    // be able to ask for them in clear text.
    const app = await harness()
    const anyone = app.clientSocket(null)

    anyone.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'conn:credentials',
      args: ['tester@example.test:22']
    })
    await settle()

    expect(replies(anyone)[0]).toMatchObject({
      kind: 'error',
      id: 1,
      code: 'METHOD_NOT_FOUND'
    })
  })

  it('shows each client only the machines it may use', async () => {
    const app = await harness()
    await enableLogin(app)
    const bob = app.clientSocket('bob')

    bob.emitJson({ kind: 'invoke', id: 1, channel: 'conn:status', args: [] })
    await settle()

    expect(replies(bob)[0]).toMatchObject({ kind: 'result', id: 1, value: [] })
  })
})

/**
 * Dragging one Overview card is a settings write, and settings writes declare
 * the module and account locks because switching the login or a collector
 * reaches both. A drag reaches neither, and used to spend a module install
 * queued behind it anyway.
 */
describe('what a settings write has to wait for', () => {
  it('saves an Overview drag while a module operation holds the module lock, and still queues a write that changes polling', async () => {
    const app = await harness()
    const socket = app.clientSocket(null)
    let release!: () => void
    const installing = new Promise<void>((resolve) => {
      release = resolve
    })
    const holding = app.router.runExclusive(['modules'], () => installing)

    socket.emitJson({
      kind: 'invoke',
      id: 1,
      channel: 'settings:patch',
      args: [{ overviewLayout: { lg: [{ i: 'cpu', x: 0, y: 0, w: 2 }] } }]
    })
    await waitForReplies(socket, 1)
    expect(replies(socket)[0]).toMatchObject({ kind: 'result', id: 1 })

    // The same channel with something the pollers read: that one does belong
    // behind the install, because applyPollers() reads the module list.
    socket.emitJson({
      kind: 'invoke',
      id: 2,
      channel: 'settings:patch',
      args: [{ refresh: { system: 'high' } }]
    })
    await settle()
    await settle()
    expect(replies(socket)).toHaveLength(1)

    release()
    await holding
    await waitForReplies(socket, 2)
    expect(replies(socket)[1]).toMatchObject({ kind: 'result', id: 2 })
  })
})
