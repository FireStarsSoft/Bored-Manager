import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Router } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcClient, RpcRouter } from '../../../server/rpc'
import type { SessionController } from '../../../server/sessions'
import { FakeWebSocket } from '../../helpers/fake-websocket'
import { DEFAULT_USERNAME } from '@shared/types'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * Who a module's pushes reach, driven through the real `registerRpc` wiring:
 * ipc.ts owns `ui:activeTab` and the catch-up that follows it, ModulesHost
 * reads the manifest that says which events are snapshots, and the router
 * does the filtering. Splitting any of the three out into a stub would test
 * the stub - a lesson this file's neighbours (modules-runtime.test.ts) exist
 * because of.
 *
 * `connection.ts` is mocked to only ever hand out a fake executor: a real
 * `ConnectionManager` refuses `local` mode outside Linux, which would make
 * this test's outcome depend on the host it happens to run on.
 */

const compilerMock = vi.hoisted(() => vi.fn<(id: string) => Promise<void>>())

vi.mock('../../../server/services/module-compiler', () => ({
  compileModule: compilerMock
}))

/**
 * Set by the fake executor so a test can drop the connection the way a real
 * SSH session does. `vi.resetModules()` between tests means only one fake
 * connection is ever live.
 */
let dropConnection: (() => void) | null = null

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
            // What makes this executor "loss aware": without it the manager
            // has no way to report a dropped session (see connection.ts).
            onConnectionLost: (cb: () => void) => {
              dropConnection = cb
              return () => {
                dropConnection = null
              }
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

/** Collects only while one of its surfaces is open. */
const GATED_ID = 'evt-gated'
/** Reads a detail-polling gate that says 'always'. */
const OPEN_ID = 'evt-open'
/**
 * Never asks for a detail-polling mode at all - the shape service-fleet, BMC
 * and OpenWRT have. Their pushes are job progress from background work, which
 * is exactly what must not be filtered on the guess that nobody is looking.
 */
const QUIET_ID = 'evt-quiet'

/**
 * Each fixture emits a declared `latest` stream, a declared `series` stream
 * and an undeclared event, so a single tick exercises the whole rule at once.
 *
 * The detail-polling key a fixture reads is deliberately *not* its own id.
 * Which key a module consults is the module's own business - the host records
 * the answer it gave rather than guessing a key from the id - and this is what
 * proves it. `network` is 'tab' in the shipped defaults and `gpu` 'always'; a
 * null key is a module that never asks at all.
 */
function source(detailKey: string | null, snapshots: boolean): string {
  return `
export default (ctx) => {
  let n = 0
  const ring = []
  ctx.handle('tick', () => {
    n++
    ring.push({ t: n, v: n })
    ctx.emit('snapshot', { n })
    ctx.emit('series', { t: n, v: n })
    ctx.emit('logline', 'line ' + n)
    return n
  })
  return {
    applyPollers() { ${detailKey === null ? '/* asks for no gate at all */' : `ctx.detailMode('${detailKey}')`} },
    ${snapshots ? 'snapshots() { return { snapshot: n === 0 ? null : { n }, series: ring } },' : ''}
    dispose() {}
  }
}
`
}

function writeModule(id: string, pages: string[], widget = false): void {
  const dir = join(temp.path, 'modules', id)
  mkdirSync(join(dir, 'main'), { recursive: true })
  mkdirSync(join(dir, 'ui', 'pages'), { recursive: true })
  mkdirSync(join(dir, 'ui', 'widgets'), { recursive: true })
  writeFileSync(
    join(dir, 'module.json'),
    JSON.stringify({
      apiVersion: 2,
      id,
      name: id,
      version: '1.0.0',
      description: 'Integration fixture for module event delivery',
      author: 'Tests',
      entries: { main: 'main/index.ts' },
      pages: pages.map((page) => ({ id: page, label: page })),
      ...(widget ? { widgets: [{ id: 'card', label: 'Card', defaultEnabled: true }] } : {}),
      streams: [
        { event: 'snapshot', kind: 'latest' },
        { event: 'series', kind: 'series' }
      ],
      methods: ['tick']
    })
  )
  writeFileSync(join(dir, 'main', 'index.ts'), 'source\n')
  const block = {
    type: 'stat',
    label: 'N',
    source: { kind: 'stream', event: 'snapshot', path: 'n' },
    format: 'number'
  }
  if (widget) {
    writeFileSync(join(dir, 'ui', 'widgets', 'card.json'), JSON.stringify({ blocks: [block] }))
  }
  for (const page of pages) {
    writeFileSync(
      join(dir, 'ui', 'pages', `${page}.json`),
      JSON.stringify({
        blocks: [
          {
            type: 'stat',
            label: 'N',
            source: { kind: 'stream', event: 'snapshot', path: 'n' },
            format: 'number'
          }
        ]
      })
    )
  }
}

interface Client {
  socket: FakeWebSocket
  client: RpcClient
}

function attachClient(router: RpcRouter): Client {
  const socket = new FakeWebSocket()
  return { socket, client: router.attach(socket.asWebSocket()) }
}

/** Exactly what a browser sends when it navigates - never set on the client object directly. */
function report(target: Client, machineId: string | null, tab: string | null): void {
  target.socket.emitJson({ kind: 'send', channel: 'ui:activeMachine', args: [machineId] })
  target.socket.emitJson({ kind: 'send', channel: 'ui:activeTab', args: [tab] })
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

function snapshotsOf(target: Client, moduleId: string): unknown[] {
  return events(target.socket, `module:${moduleId}:event:snapshot`)
}

/** Account mutations hash with scrypt behind a queue, so a reply takes a few turns. */
async function waitForResult(socket: FakeWebSocket, id: number): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const seen = socket
      .frames()
      .some((frame) => (frame as { id?: unknown }).id === id)
    if (seen) return
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`no reply to invoke ${id}`)
}

async function settle(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

interface Harness {
  router: RpcRouter
  ipc: typeof import('../../../server/ipc')
  machineId: string
  driver: Client
  /**
   * One emit from `moduleId`, through the module's own RPC dispatcher. Send it
   * from a different socket when the default driver is not allowed to - a
   * refused invoke emits nothing, and every "did not receive" assertion would
   * then hold for the wrong reason.
   */
  tick(moduleId: string, from?: Client): Promise<void>
}

async function harness(): Promise<Harness> {
  const { RpcRouter } = await import('../../../server/rpc')
  const ipc = await import('../../../server/ipc')

  compilerMock.mockReset()
  compilerMock.mockImplementation(async (id) => {
    mkdirSync(join(temp.path, 'modules', id, '.dist'), { recursive: true })
    const sources: Record<string, string> = {
      [GATED_ID]: source('network', true),
      [OPEN_ID]: source('gpu', false),
      [QUIET_ID]: source(null, false)
    }
    writeFileSync(join(temp.path, 'modules', id, '.dist', 'main.mjs'), sources[id] ?? '')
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
  for (const id of [GATED_ID, OPEN_ID, QUIET_ID]) {
    if (!ipc.modulesHost.isLive(id)) {
      throw new Error(`fixture module ${id} did not go live - check the fake connection wiring`)
    }
  }

  // Never given a machine, so `broadcastToMachine` skips it entirely and it
  // cannot muddy what the browsers under test received.
  const driver = attachClient(router)
  let id = 0
  return {
    router,
    ipc,
    machineId: machine.id,
    driver,
    async tick(moduleId, from = driver) {
      const frameId = ++id
      from.socket.emitJson({
        kind: 'invoke',
        id: frameId,
        channel: `module:${moduleId}:invoke:tick`,
        args: [machine.id]
      })
      await settle()
      // A refused invoke emits nothing, which would make every "did not
      // receive" assertion below pass for the wrong reason.
      const reply = from.socket
        .frames()
        .find((frame) => (frame as { id?: unknown }).id === frameId) as
        | { kind: string; message?: string }
        | undefined
      if (!reply) throw new Error(`no reply to ${moduleId} tick`)
      if (reply.kind !== 'result') {
        throw new Error(`${moduleId} tick was refused: ${reply.message ?? reply.kind}`)
      }
    }
  }
}

beforeEach(() => {
  vi.resetModules()
  temp = createTestTempDir('module-event-delivery')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  delete process.env['BM_DEV']
  mkdirSync(join(temp.path, 'modules'), { recursive: true })
  mkdirSync(join(temp.path, 'data'), { recursive: true })
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
  writeModule(GATED_ID, ['main', 'detail'], true)
  writeModule(OPEN_ID, ['main'])
  writeModule(QUIET_ID, ['main'])
  dropConnection = null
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

describe('module event delivery', () => {
  it('sends a tab-gated module snapshot only to the browsers showing it', async () => {
    const app = await harness()
    const onPage = attachClient(app.router)
    const elsewhere = attachClient(app.router)
    report(onPage, app.machineId, `${GATED_ID}/main`)
    report(elsewhere, app.machineId, 'packages')
    await settle()

    // Opening the page before anything has been collected hands over nothing:
    // the module's snapshot is null, which is "no reading yet" and not a value
    // to push (see catchUpEvents).
    expect(snapshotsOf(onPage, GATED_ID)).toEqual([])

    await app.tick(GATED_ID)

    expect(snapshotsOf(onPage, GATED_ID)).toEqual([
      { machineId: app.machineId, data: { n: 1 } }
    ])
    // Nothing is lost by not sending it: this module stops collecting when no
    // surface of it is open, so what the Packages tab is missing only exists
    // because somebody *else* has the page open.
    expect(snapshotsOf(elsewhere, GATED_ID)).toEqual([])

    // Only the snapshot is narrowed. A `series` sample is the browser's own
    // chart ring and nothing ever re-sends it, so withholding it would be the
    // one copy that browser was going to get - for tens of bytes.
    expect(events(elsewhere.socket, `module:${GATED_ID}:event:series`)).toHaveLength(1)
    // `logline` is not a declared stream either - it is what a `log` block
    // tails, a delta nothing re-sends - so it is never filtered.
    expect(events(onPage.socket, `module:${GATED_ID}:event:logline`)).toHaveLength(1)
    expect(events(elsewhere.socket, `module:${GATED_ID}:event:logline`)).toHaveLength(1)
  })

  /**
   * A module is on screen through its Overview card as well as through its own
   * pages, and the card reads the same stream. Filtering on the page route
   * alone would leave every enabled card of a tab-gated module frozen for
   * anyone sitting on Overview - which is the tab most browsers are on.
   */
  it('counts an enabled Overview card as showing the module', async () => {
    const app = await harness()
    const onOverview = attachClient(app.router)
    report(onOverview, app.machineId, 'overview')
    await settle()

    await app.tick(GATED_ID)

    expect(snapshotsOf(onOverview, GATED_ID)).toEqual([
      { machineId: app.machineId, data: { n: 1 } }
    ])
    // evt-open has no card, but it is not gated either, so Overview still
    // sees it - the two reasons to be sent something are independent.
    await app.tick(OPEN_ID)
    expect(snapshotsOf(onOverview, OPEN_ID)).toHaveLength(1)
  })

  it('keeps pushing a module that collects whether or not anyone is looking', async () => {
    const app = await harness()
    const elsewhere = attachClient(app.router)
    report(elsewhere, app.machineId, 'packages')
    await settle()

    await app.tick(OPEN_ID)
    await app.tick(QUIET_ID)

    // Its ring stays warm, so opening its page shows the last minutes rather
    // than starting from empty.
    expect(snapshotsOf(elsewhere, OPEN_ID)).toEqual([
      { machineId: app.machineId, data: { n: 1 } }
    ])
    // And a module that never asks about a gate is never treated as gated:
    // guessing wrong here would drop a fleet job's progress on the floor for
    // every browser that was not sitting on its page while it ran.
    expect(snapshotsOf(elsewhere, QUIET_ID)).toEqual([
      { machineId: app.machineId, data: { n: 1 } }
    ])
  })

  /**
   * `activeMachine` is whatever the browser said it was - it is how a client
   * asks to be sent a machine's pushes, and it is not a permission. The RPC
   * surface has always checked ownership (requireMachine); the push side did
   * not, so an account could point itself at another account's machine and be
   * sent its metrics, the stdout of its package actions and everything its
   * modules collect, without ever making a call that would be refused.
   */
  it('never sends a machine event to an account that does not own the machine', async () => {
    const app = await harness()
    const users = await import('../../../server/services/users')
    users.ensureDefaultAdmin()
    await users.setPassword(DEFAULT_USERNAME, 'admin-password')
    await users.createUser('bob', 'bob-password')

    // The machine was opened before the login was required, so it belongs to
    // bored-admin - the ordinary way a single-user install grows a second
    // account.
    const admin = attachClient(app.router)
    admin.client.username = DEFAULT_USERNAME
    admin.client.sessionId = `sid-${DEFAULT_USERNAME}`
    admin.socket.emitJson({
      kind: 'invoke',
      id: 99,
      channel: 'auth:setEnabled',
      args: [{ enabled: true }]
    })
    await waitForResult(admin.socket, 99)

    // Switching the login on evicts every socket that cannot show a stored
    // session - including the one that switched it and the harness's driver -
    // so the ticks below are driven from a fresh bored-admin socket.
    const ticker = attachClient(app.router)
    ticker.client.username = DEFAULT_USERNAME
    ticker.client.sessionId = `sid-${DEFAULT_USERNAME}`

    const bob = attachClient(app.router)
    bob.client.username = 'bob'
    bob.client.sessionId = 'sid-bob'
    report(bob, app.machineId, `${OPEN_ID}/main`)
    await settle()

    // Pointing at it is not refused loudly - it simply is not that browser's
    // machine, so nothing about it is sent.
    expect(bob.client.activeMachine).toBeNull()

    await app.tick(OPEN_ID, ticker)
    await app.tick(GATED_ID, ticker)

    expect(snapshotsOf(bob, OPEN_ID)).toEqual([])
    expect(snapshotsOf(bob, GATED_ID)).toEqual([])
    expect(events(bob.socket, `module:${GATED_ID}:event:logline`)).toEqual([])

    // ...and the push path does not rely on that entry point having checked.
    // A socket can hold an `activeMachine` from before the login was switched
    // on, or from before a machine changed hands; whatever put it there, the
    // frame is only written to a client allowed to see it.
    bob.client.activeMachine = app.machineId
    await app.tick(OPEN_ID, ticker)
    await app.tick(GATED_ID, ticker)

    expect(snapshotsOf(bob, OPEN_ID)).toEqual([])
    expect(snapshotsOf(bob, GATED_ID)).toEqual([])
    expect(events(bob.socket, `module:${GATED_ID}:event:logline`)).toEqual([])

    // Including the catch-up, which is the same data pushed on a different
    // path: opening a page of a tab-gated module is a request for that
    // machine's current snapshots, and it has to be refused for the same
    // reason. (Only the tab frame here - reporting the machine again would
    // clear it, which is what makes the direct assignment above the case
    // worth testing.)
    bob.socket.emitJson({
      kind: 'send',
      channel: 'ui:activeTab',
      args: [`${GATED_ID}/main`]
    })
    await settle()
    expect(snapshotsOf(bob, GATED_ID)).toEqual([])

    // The account that does own it is unaffected. (A fresh socket: switching
    // the login on evicts every socket that cannot show a stored session,
    // including the one that switched it.)
    const owner = attachClient(app.router)
    owner.client.username = DEFAULT_USERNAME
    owner.client.sessionId = `sid-${DEFAULT_USERNAME}`
    report(owner, app.machineId, `${OPEN_ID}/main`)
    await settle()
    await app.tick(OPEN_ID, ticker)
    expect(snapshotsOf(owner, OPEN_ID)).toHaveLength(1)
  })

  /**
   * A machine id is `user@host`, so "alice's server just dropped" is itself
   * something only alice's own browsers should be told - the same disclosure
   * push:conn-status is sent per socket to avoid.
   */
  it('tells only the owner that a machine dropped', async () => {
    const app = await harness()
    const users = await import('../../../server/services/users')
    users.ensureDefaultAdmin()
    await users.setPassword(DEFAULT_USERNAME, 'admin-password')
    await users.createUser('bob', 'bob-password')

    const admin = attachClient(app.router)
    admin.client.username = DEFAULT_USERNAME
    admin.client.sessionId = `sid-${DEFAULT_USERNAME}`
    admin.socket.emitJson({
      kind: 'invoke',
      id: 99,
      channel: 'auth:setEnabled',
      args: [{ enabled: true }]
    })
    await waitForResult(admin.socket, 99)

    const owner = attachClient(app.router)
    owner.client.username = DEFAULT_USERNAME
    owner.client.sessionId = `sid-${DEFAULT_USERNAME}`
    const bob = attachClient(app.router)
    bob.client.username = 'bob'
    bob.client.sessionId = 'sid-bob'
    await settle()

    if (!dropConnection) throw new Error('the fake executor was never asked about connection loss')
    dropConnection()
    await settle()

    expect(events(owner.socket, 'push:conn-lost')).toEqual([{ machineId: app.machineId }])
    expect(events(bob.socket, 'push:conn-lost')).toEqual([])
  })

  /**
   * The catch-up rides the same channel as the live pushes, and its payload is
   * the same snapshot - up to half a megabyte for a busy host. If it went out
   * un-coalesced it would sail past the high-water wait that this whole change
   * exists to put those channels behind, at the one moment several of them can
   * land at once: a browser navigating while every gated module replays.
   */
  it('lets a live snapshot overtake a catch-up that has not gone out yet', async () => {
    const app = await harness()
    const browser = attachClient(app.router)
    report(browser, app.machineId, 'packages')
    await settle()
    await app.tick(GATED_ID)

    // The peer stops reading, so nothing coalescible is written until it
    // starts again.
    browser.socket.bufferedAmount = 3 * 1024 * 1024
    report(browser, app.machineId, `${GATED_ID}/main`)
    await settle()
    expect(snapshotsOf(browser, GATED_ID)).toEqual([])

    // A fresher reading arrives while the catch-up is still queued behind the
    // stall. It is the same channel, so it takes its place.
    await app.tick(GATED_ID)
    browser.socket.bufferedAmount = 0
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(snapshotsOf(browser, GATED_ID)).toEqual([
      { machineId: app.machineId, data: { n: 2 } }
    ])
  })

  /**
   * A browser hidden for half a minute reports no tab at all (visibility.ts),
   * which is exactly the socket worth not sending half a megabyte a second to:
   * it is only being fed because somebody else has the page in front of them.
   */
  it('stops sending to a browser that has reported it is not looking, and catches it up when it returns', async () => {
    const app = await harness()
    const hidden = attachClient(app.router)
    report(hidden, app.machineId, `${GATED_ID}/main`)
    await settle()
    await app.tick(GATED_ID)
    expect(snapshotsOf(hidden, GATED_ID)).toHaveLength(1)

    // What a backgrounded browser sends once the grace period is up.
    hidden.socket.emitJson({ kind: 'send', channel: 'ui:activeTab', args: [null] })
    await settle()
    await app.tick(GATED_ID)
    await app.tick(GATED_ID)
    expect(snapshotsOf(hidden, GATED_ID)).toHaveLength(1)

    // Coming back reports the tab again, which hands over what it missed
    // rather than leaving the page on the reading from before it went away.
    hidden.socket.emitJson({
      kind: 'send',
      channel: 'ui:activeTab',
      args: [`${GATED_ID}/main`]
    })
    await settle()
    expect(snapshotsOf(hidden, GATED_ID)).toEqual([
      { machineId: app.machineId, data: { n: 1 } },
      { machineId: app.machineId, data: { n: 3 } }
    ])
  })

  it('catches a browser up with what it missed when it opens the page', async () => {
    const app = await harness()
    const browser = attachClient(app.router)
    report(browser, app.machineId, 'packages')
    await settle()

    await app.tick(GATED_ID)
    await app.tick(GATED_ID)
    expect(snapshotsOf(browser, GATED_ID)).toEqual([])
    // Its chart ring was never withheld, so there is nothing to rebuild there.
    expect(events(browser.socket, `module:${GATED_ID}:event:series`)).toHaveLength(2)

    // Opening the page hands over the current reading rather than leaving the
    // block empty until the next tick - the per-tab counterpart of the seed a
    // freshly connected browser gets through metrics:history.
    report(browser, app.machineId, `${GATED_ID}/main`)
    await settle()
    expect(snapshotsOf(browser, GATED_ID)).toEqual([
      { machineId: app.machineId, data: { n: 2 } }
    ])
    // The catch-up is the snapshot and nothing else: the series ring was never
    // withheld, and it could not be replayed on this channel anyway (the live
    // event carries one sample per frame, and the renderer's subscriber drops
    // the array `snapshots()` returns).
    expect(events(browser.socket, `module:${GATED_ID}:event:series`)).toHaveLength(2)

    // Moving between two pages of the same module is not a fresh opening: it
    // has been receiving all along, so there is nothing to catch up.
    report(browser, app.machineId, `${GATED_ID}/detail`)
    await settle()
    expect(snapshotsOf(browser, GATED_ID)).toHaveLength(1)

    // ...and from here it is on the live path like any other viewer.
    await app.tick(GATED_ID)
    expect(snapshotsOf(browser, GATED_ID)).toEqual([
      { machineId: app.machineId, data: { n: 2 } },
      { machineId: app.machineId, data: { n: 3 } }
    ])
  })
})
