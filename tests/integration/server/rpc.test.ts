import { describe, expect, it, vi } from 'vitest'
import {
  RpcRouter,
  WS_CLOSE_CODES
} from '../../../server/rpc'
import { ValidationError } from '../../../server/errors'
import { FakeWebSocket } from '../../helpers/fake-websocket'

async function settleDispatch(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

/**
 * server-core#9: frames from one socket are dispatched in order, so a handler
 * that never settles is not just one call left hanging - it holds up every
 * later frame that browser sends until the queue overflows and the socket is
 * closed for it.
 */
describe('RpcRouter handler deadlines', () => {
  it('answers a call whose handler never returns, and carries on with the queue', async () => {
    const logged: string[] = []
    const router = new RpcRouter((message) => logged.push(message), { handlerTimeoutMs: 20 })
    const socket = new FakeWebSocket()
    let finish!: () => void
    const held = new Promise<unknown>((resolve) => {
      finish = () => resolve(['done'])
    })
    router.registerHandler('modules:list', () => held)
    router.registerHandler('settings:get', () => ({ ok: true }))
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 1, channel: 'modules:list', args: [] })
    socket.emitJson({ kind: 'invoke', id: 2, channel: 'settings:get', args: [] })
    await vi.waitFor(() => expect(socket.frames()).toHaveLength(2))

    expect(socket.frames()[0]).toMatchObject({ kind: 'error', id: 1, code: 'TIMEOUT' })
    // The call behind it was answered normally rather than waiting on a
    // handler that is never coming back.
    expect(socket.frames()[1]).toMatchObject({ kind: 'result', id: 2, value: { ok: true } })
    expect(logged.join(' ')).toContain('deadline')

    finish()
    await settleDispatch()
    // A client that has already been answered is not answered twice.
    expect(socket.frames()).toHaveLength(2)
    expect(logged.join(' ')).toContain('finished after its deadline')
  })

  it('does not spend the deadline on a lock another socket is holding', async () => {
    const router = new RpcRouter(() => {}, { handlerTimeoutMs: 30 })
    const holder = new FakeWebSocket()
    const waiter = new FakeWebSocket()
    let finish!: () => void
    const held = new Promise<unknown>((resolve) => {
      finish = () => resolve({ ok: true })
    })
    let ran = false
    router.registerHandler('modules:install', () => held, { resources: ['modules'] })
    router.registerHandler(
      'modules:setEnabled',
      () => {
        ran = true
        return { enabled: true }
      },
      { resources: ['modules'] }
    )
    router.attach(holder.asWebSocket())
    router.attach(waiter.asWebSocket())

    holder.emitJson({ kind: 'invoke', id: 1, channel: 'modules:install', args: [] })
    waiter.emitJson({ kind: 'invoke', id: 7, channel: 'modules:setEnabled', args: ['gpu', true] })
    await new Promise((resolve) => setTimeout(resolve, 90))

    // Its handler has not run a statement yet - it is queued behind an install
    // that is allowed to take minutes. Answering "timed out" here would report
    // a failure for a change that then goes on to happen anyway.
    expect(ran).toBe(false)
    expect(waiter.frames()).toEqual([])

    finish()
    await settleDispatch()
    expect(waiter.frames()).toEqual([{ kind: 'result', id: 7, value: { enabled: true } }])
  })

  it('releases a socket that a late handler protected on its way out', async () => {
    const router = new RpcRouter(() => {}, { handlerTimeoutMs: 20 })
    const socket = new FakeWebSocket()
    let finish!: () => void
    const held = new Promise<void>((resolve) => {
      finish = resolve
    })
    router.registerClientHandler('settings:patch', async (client) => {
      await held
      // What every settings and account write does on its way out, so its own
      // reply is not overtaken by the push that follows it.
      client.protectReply()
      return { ok: true }
    })
    router.registerHandler('settings:get', () => ({ ok: true }))
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 1, channel: 'settings:patch', args: [{}] })
    await vi.waitFor(() => expect(socket.frames()).toHaveLength(1))
    expect(socket.frames()[0]).toMatchObject({ kind: 'error', id: 1, code: 'TIMEOUT' })

    finish()
    await settleDispatch()

    // Nothing else ever clears that protection once dispatch has moved on, and
    // a protected client with nothing in flight is a socket that is dropped
    // frame by frame and push by push while still looking connected.
    socket.emitJson({ kind: 'invoke', id: 2, channel: 'settings:get', args: [] })
    await settleDispatch()
    expect(socket.frames()[1]).toMatchObject({ kind: 'result', id: 2 })
    expect(router.broadcast('push:modules-list', [])).toBe(1)
  })

  it('answers a call whose lock is held by a handler that was already abandoned', async () => {
    const router = new RpcRouter(() => {}, { handlerTimeoutMs: 25 })
    const holder = new FakeWebSocket()
    const waiter = new FakeWebSocket()
    router.registerHandler('settings:set', () => new Promise(() => {}), {
      resources: ['settings']
    })
    router.registerHandler('settings:patch', () => ({ ok: true }), { resources: ['settings'] })
    router.attach(holder.asWebSocket())
    router.attach(waiter.asWebSocket())

    holder.emitJson({ kind: 'invoke', id: 1, channel: 'settings:set', args: [{}] })
    waiter.emitJson({ kind: 'invoke', id: 2, channel: 'settings:patch', args: [{}] })
    await vi.waitFor(() => expect(holder.frames()).toHaveLength(1))
    expect(holder.frames()[0]).toMatchObject({ kind: 'error', id: 1, code: 'TIMEOUT' })

    // A handler left running keeps its locks, so waiting for this one to start
    // is waiting for something that is not going to happen - and the socket it
    // came from would take no frame from that browser ever again.
    await vi.waitFor(() => expect(waiter.frames()).toHaveLength(1))
    expect(waiter.frames()[0]).toMatchObject({ kind: 'error', id: 2, code: 'TIMEOUT' })
  })

  it('answers a call that only asks for the stuck lock later on', async () => {
    const router = new RpcRouter(() => {}, { handlerTimeoutMs: 25 })
    const holder = new FakeWebSocket()
    const waiter = new FakeWebSocket()
    router.registerHandler('settings:set', () => new Promise(() => {}), {
      resources: ['settings']
    })
    router.registerHandler('settings:patch', () => ({ ok: true }), { resources: ['settings'] })
    router.attach(holder.asWebSocket())
    router.attach(waiter.asWebSocket())

    holder.emitJson({ kind: 'invoke', id: 1, channel: 'settings:set', args: [{}] })
    await vi.waitFor(() => expect(holder.frames()).toHaveLength(1))

    // Nothing was queued behind it when it gave up, so there was nobody to put
    // on the clock at that moment. The lock is still gone, and the next call
    // to want it - from any browser, minutes later - has to be told so rather
    // than waiting on it silently for the life of the server.
    waiter.emitJson({ kind: 'invoke', id: 2, channel: 'settings:patch', args: [{}] })
    await vi.waitFor(() => expect(waiter.frames()).toHaveLength(1))
    expect(waiter.frames()[0]).toMatchObject({ kind: 'error', id: 2, code: 'TIMEOUT' })
  })

  it('leaves the call in flight to finish, not the one that came back late', async () => {
    const router = new RpcRouter(() => {}, { handlerTimeoutMs: 20 })
    const socket = new FakeWebSocket()
    let comeBack!: () => void
    const late = new Promise<void>((resolve) => {
      comeBack = resolve
    })
    router.registerClientHandler('settings:patch', async (client) => {
      await late
      client.protectReply()
      return { ok: true }
    })
    router.registerClientHandler('auth:setEnabled', (client) => {
      // How switching a login on ends: this socket is closed once its own
      // reply is out. The abandoned call above comes back mid-dispatch, and
      // protectReply/closeAfterReply are recorded per client, not per call.
      client.closeAfterReply(4401, 'login required')
      comeBack()
      return { ok: true }
    })
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 1, channel: 'settings:patch', args: [{}] })
    await vi.waitFor(() => expect(socket.frames()).toHaveLength(1))
    socket.emitJson({ kind: 'invoke', id: 2, channel: 'auth:setEnabled', args: [true] })
    await settleDispatch()

    // Closing here on the late call's behalf would take the socket down before
    // this reply was written, and the browser would never learn the login was
    // switched on.
    expect(socket.frames()[1]).toMatchObject({ kind: 'result', id: 2, value: { ok: true } })
    expect(socket.closes).toEqual([{ code: 4401, reason: 'login required' }])
  })

  it('drops a module snapshot to relieve a slow browser rather than closing it', async () => {
    const router = new RpcRouter(() => {}, {
      outboundHighWater: 400,
      outboundHardLimit: 2_000,
      outboundRetryMs: 5
    })
    const socket = new FakeWebSocket()
    router.attach(socket.asWebSocket())
    socket.bufferedAmount = 5_000

    for (let n = 0; n < 6; n += 1) {
      // A module's latest-kind stream: a snapshot the next tick replaces, and
      // it says so through its own delivery rather than by being named in the
      // app's own list of replaceable channels.
      router.broadcast(
        `module:demo:event:snapshot${n}`,
        { rows: 'x'.repeat(120) },
        { replaceable: true }
      )
    }
    await settleDispatch()

    expect(socket.closes).toEqual([])
  })

  it('leaves work the server does not bound to take as long as it takes', async () => {
    const router = new RpcRouter(() => {}, { handlerTimeoutMs: 20 })
    const socket = new FakeWebSocket()
    let finish!: (value: unknown) => void
    const held = new Promise<unknown>((resolve) => {
      finish = resolve
    })
    router.registerHandler('packages:action', () => held)
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 1, channel: 'packages:action', args: ['upgrade'] })
    await new Promise((resolve) => setTimeout(resolve, 60))

    // `apt-get upgrade` is allowed to take minutes; the UI follows it on
    // packages:log, not on how long this call takes.
    expect(socket.frames()).toEqual([])

    finish({ ok: true })
    await settleDispatch()
    expect(socket.frames()).toEqual([{ kind: 'result', id: 1, value: { ok: true } }])
  })
})

describe('RpcRouter frame dispatch', () => {
  it('groups each browser active tab by its independently selected machine', () => {
    const router = new RpcRouter()
    const first = router.attach(new FakeWebSocket().asWebSocket())
    const second = router.attach(new FakeWebSocket().asWebSocket())
    first.activeMachine = 'admin@alpha'
    first.activeTab = 'overview'
    second.activeMachine = 'admin@beta'
    second.activeTab = 'disk/devices'

    expect(
      [...router.activeTabsByMachine()].map(([machineId, tabs]) => [
        machineId,
        [...tabs]
      ])
    ).toEqual([
      ['admin@alpha', ['overview']],
      ['admin@beta', ['disk/devices']]
    ])
  })

  it('serializes once and sends machine events only to matching clients', async () => {
    const router = new RpcRouter()
    const alphaSocket = new FakeWebSocket()
    const betaSocket = new FakeWebSocket()
    const idleSocket = new FakeWebSocket()
    const alpha = router.attach(alphaSocket.asWebSocket())
    const beta = router.attach(betaSocket.asWebSocket())
    router.attach(idleSocket.asWebSocket())
    alpha.activeMachine = 'admin@alpha'
    beta.activeMachine = 'admin@beta'
    const stringify = vi.spyOn(JSON, 'stringify')

    expect(
      router.broadcastToMachine('admin@alpha', 'push:system', {
        machineId: 'admin@alpha',
        data: { t: 1 }
      })
    ).toBe(1)
    await settleDispatch()

    expect(stringify).toHaveBeenCalledTimes(1)
    expect(alphaSocket.frames()).toEqual([
      {
        kind: 'event',
        channel: 'push:system',
        payload: { machineId: 'admin@alpha', data: { t: 1 } }
      }
    ])
    expect(betaSocket.frames()).toEqual([])
    expect(idleSocket.frames()).toEqual([])
  })

  it('dispatches validated invoke and send frames', async () => {
    const router = new RpcRouter()
    const socket = new FakeWebSocket()
    const sent = vi.fn()
    router.registerHandler('math:add', (left: unknown, right: unknown) => Number(left) + Number(right))
    router.registerSend('ui:select', (_client, value: unknown) => sent(value))
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 1, channel: 'math:add', args: [2, 3] })
    socket.emitJson({ kind: 'send', channel: 'ui:select', args: ['overview'] })
    await settleDispatch()

    expect(socket.frames()).toEqual([{ kind: 'result', id: 1, value: 5 }])
    expect(sent).toHaveBeenCalledWith('overview')
  })

  it('returns a stable error for a malformed invoke with a safe id', async () => {
    const logger = vi.fn()
    const handler = vi.fn()
    const router = new RpcRouter(logger)
    const socket = new FakeWebSocket()
    router.registerHandler('safe:call', handler)
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 17, channel: 'safe:call', args: { not: 'an array' } })
    await settleDispatch()

    expect(handler).not.toHaveBeenCalled()
    expect(socket.frames()).toEqual([
      {
        kind: 'error',
        id: 17,
        code: 'INVALID_REQUEST',
        message: 'invalid RPC frame: "args" must be an array'
      }
    ])
    expect(logger).not.toHaveBeenCalled()
  })

  it('drops malformed frames that have no response-safe id and logs why', async () => {
    const logger = vi.fn()
    const router = new RpcRouter(logger)
    const socket = new FakeWebSocket()
    router.attach(socket.asWebSocket())

    socket.emitRaw('{not-json')
    socket.emitJson({ kind: 'invoke', id: -1, channel: 'safe:call' })
    socket.emitJson([])
    await settleDispatch()

    expect(socket.frames()).toEqual([])
    expect(logger.mock.calls.map(([message]) => message)).toEqual([
      'ws: dropped a frame that is not JSON',
      'ws: invalid RPC frame: invoke "id" must be a positive safe integer',
      'ws: invalid RPC frame: expected an object'
    ])
  })

  it('keeps the existing no-handler error contract after validation', async () => {
    const router = new RpcRouter()
    const socket = new FakeWebSocket()
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 4, channel: 'missing', args: [] })
    await settleDispatch()

    expect(socket.frames()).toEqual([
      {
        kind: 'error',
        id: 4,
        code: 'METHOD_NOT_FOUND',
        message: 'No handler for "missing"'
      }
    ])
  })

  it('writes the auth-enable result before closing the requester', async () => {
    const router = new RpcRouter()
    const socket = new FakeWebSocket()
    let authEnabled = false
    router.authorize = async () => !authEnabled
    router.registerClientHandler('auth:setEnabled', (client) => {
      client.protectReply()
      authEnabled = true
      router.broadcast('push:system', { shouldNotLeak: true })
      client.closeAfterReply(4401, 'login required')
      return { enabled: true }
    })
    router.attach(socket.asWebSocket())

    socket.emitJson({
      kind: 'invoke',
      id: 8,
      channel: 'auth:setEnabled',
      args: [{ enabled: true }]
    })
    await settleDispatch()

    expect(socket.frames()).toEqual([
      { kind: 'result', id: 8, value: { enabled: true } }
    ])
    expect(socket.closes).toEqual([{ code: 4401, reason: 'login required' }])
  })

  it('does not broadcast to a socket whose session is no longer authorized', async () => {
    const router = new RpcRouter()
    const socket = new FakeWebSocket()
    router.authorize = async () => false
    router.attach(socket.asWebSocket())

    router.broadcast('push:system', { t: 1 })
    await settleDispatch()

    expect(socket.frames()).toEqual([])
    expect(socket.closes).toEqual([{ code: 4401, reason: 'session expired' }])
  })

  /**
   * Authorization is a session-store read, so what a burst costs is decided
   * here. Every event still goes out only under a check that ran after it was
   * queued, but one check now covers everything waiting rather than one read
   * per event - so the cost of a burst stops growing with its size. It is two
   * and not one because the first event starts the pump on its own, and the
   * rest arrive while that first check is in flight.
   */
  it('does not pay a session check per event in a burst', async () => {
    const router = new RpcRouter()
    const socket = new FakeWebSocket()
    const authorize = vi.fn(async () => true)
    router.authorize = authorize
    router.attach(socket.asWebSocket())

    for (let i = 0; i < 20; i++) router.broadcast('term:data', { id: 't', data: `${i}` })
    await settleDispatch()

    expect(authorize).toHaveBeenCalledTimes(2)
    expect(socket.frames()).toHaveLength(20)
  })

  /**
   * Only one message per replaceable channel is ever queued, so trimming one
   * to relieve a slow client drops the only copy of it. That is free for a
   * channel sampled every tick and permanent for one sent on a write.
   */
  it('trims a sample under outbound pressure but never the settings document', async () => {
    const router = new RpcRouter(() => {}, {
      outboundHighWater: 400,
      outboundHardLimit: 1_000_000,
      outboundRetryMs: 5
    })
    const socket = new FakeWebSocket()
    router.attach(socket.asWebSocket())
    // The peer has stopped reading, so everything queues rather than leaving.
    socket.bufferedAmount = 5_000

    router.broadcast('push:settings', { historyWindow: 900 })
    router.broadcast('push:system', { t: 1 })
    for (let n = 0; n < 6; n += 1) {
      router.broadcast('term:data', { id: 't', data: 'x'.repeat(120) })
    }
    await settleDispatch()
    expect(socket.frames()).toEqual([])

    socket.bufferedAmount = 0
    await new Promise((resolve) => setTimeout(resolve, 40))

    const channels = socket.frames().map((frame) => (frame as { channel: string }).channel)
    // A dropped sample is corrected by the next tick a second later; a dropped
    // settings document leaves that browser wrong until somebody reloads it.
    expect(channels).toContain('push:settings')
    expect(channels).not.toContain('push:system')
  })

  /**
   * Batching a check across a queue is only sound while the sends it covers
   * follow immediately. They do, except in one place: a peer that has stopped
   * reading parks the pump on a timer. A session can go stale during that wait,
   * so a backlog must not be able to ride out on a clearance from before it.
   */
  it('re-checks a backlog that waited for a peer to start reading again', async () => {
    const router = new RpcRouter(() => {}, {
      outboundHighWater: 2_000,
      outboundHardLimit: 100_000,
      outboundRetryMs: 5
    })
    const socket = new FakeWebSocket()
    let valid = true
    router.authorize = async () => valid
    router.attach(socket.asWebSocket())

    // The peer stops reading before anything is queued, so the first
    // replaceable event parks the pump rather than being written.
    socket.bufferedAmount = 5_000
    router.broadcast('push:system', { t: 1 })
    router.broadcast('term:data', { id: 't', data: 'backlog' })
    await settleDispatch()
    expect(socket.frames()).toEqual([])

    // The session goes stale while the socket is stalled - nothing pushes, so
    // this is the idle timeout or a password change, not a broadcast.
    valid = false
    socket.bufferedAmount = 0
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(socket.frames()).toEqual([])
    expect(socket.closes).toEqual([{ code: 4401, reason: 'session expired' }])
  })

  /**
   * A replaceable event that is overwritten while the check is in flight is
   * new content the check never saw, so it does not inherit that check.
   */
  it('re-checks an event whose payload was replaced mid-check', async () => {
    const router = new RpcRouter()
    const socket = new FakeWebSocket()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    router.authorize = async () => {
      calls++
      if (calls === 1) await gate
      return true
    }
    router.attach(socket.asWebSocket())

    router.broadcast('push:system', { t: 1 })
    await settleDispatch()
    expect(calls).toBe(1)

    router.broadcast('push:system', { t: 2 })
    release()
    await settleDispatch()

    expect(calls).toBe(2)
    expect(socket.frames()).toEqual([
      { kind: 'event', channel: 'push:system', payload: { t: 2 } }
    ])
  })

  it('processes one socket sequentially while other sockets remain independent', async () => {
    const router = new RpcRouter()
    const first = new FakeWebSocket()
    const second = new FakeWebSocket()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started: string[] = []
    router.registerHandler('work', async (name: unknown) => {
      started.push(String(name))
      if (name === 'first') await gate
      return name
    })
    router.attach(first.asWebSocket())
    router.attach(second.asWebSocket())

    first.emitJson({ kind: 'invoke', id: 1, channel: 'work', args: ['first'] })
    first.emitJson({ kind: 'invoke', id: 2, channel: 'work', args: ['second-on-first'] })
    second.emitJson({ kind: 'invoke', id: 3, channel: 'work', args: ['other-socket'] })
    await settleDispatch()

    expect(started).toEqual(['first', 'other-socket'])
    release()
    await settleDispatch()
    expect(first.frames()).toEqual([
      { kind: 'result', id: 1, value: 'first' },
      { kind: 'result', id: 2, value: 'second-on-first' }
    ])
  })

  it('closes clients that exceed frame rate, queue, or payload limits', async () => {
    const rateRouter = new RpcRouter(undefined, { rateBurst: 2, ratePerSecond: 0 })
    const rateSocket = new FakeWebSocket()
    rateRouter.attach(rateSocket.asWebSocket())
    for (let id = 1; id <= 3; id++) {
      rateSocket.emitJson({ kind: 'invoke', id, channel: 'missing', args: [] })
    }
    expect(rateSocket.closes.at(-1)).toEqual({
      code: WS_CLOSE_CODES.rateLimit,
      reason: 'rate limit exceeded'
    })

    const queueRouter = new RpcRouter(undefined, {
      rateBurst: 100,
      ratePerSecond: 100,
      maxQueuedFrames: 2
    })
    const queueSocket = new FakeWebSocket()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    queueRouter.registerHandler('slow', () => gate)
    queueRouter.attach(queueSocket.asWebSocket())
    queueSocket.emitJson({ kind: 'invoke', id: 1, channel: 'slow', args: [] })
    await settleDispatch()
    for (let id = 2; id <= 4; id++) {
      queueSocket.emitJson({ kind: 'invoke', id, channel: 'slow', args: [] })
    }
    expect(queueSocket.closes.at(-1)).toEqual({
      code: WS_CLOSE_CODES.queueLimit,
      reason: 'too many queued requests'
    })
    release()

    const payloadRouter = new RpcRouter(undefined, { maxPayload: 32 })
    const payloadSocket = new FakeWebSocket()
    payloadRouter.attach(payloadSocket.asWebSocket())
    payloadSocket.emitRaw('x'.repeat(33))
    expect(payloadSocket.closes.at(-1)).toEqual({
      code: 1009,
      reason: 'message too large'
    })
  })

  /**
   * REPLACEABLE_EVENTS cannot name a module's channels: `module:<id>:event:<name>`
   * is built from an id and an event name that exist only at runtime. The
   * caller holding the manifest decides per event instead, and the router
   * takes its word for it.
   */
  it('coalesces a channel the caller marks replaceable and keeps every frame of one it does not', async () => {
    const router = new RpcRouter(() => {}, {
      outboundHighWater: 1_000,
      outboundHardLimit: 100_000,
      outboundRetryMs: 5
    })
    const socket = new FakeWebSocket()
    // Close enough to the high-water mark that a replaceable event parks the
    // pump, but far from the point where the queue itself is trimmed.
    socket.bufferedAmount = 990
    router.attach(socket.asWebSocket())

    // A stream the manifest declares `latest`: the renderer keeps one value,
    // so the older frame is data nothing would ever read.
    expect(
      router.broadcast('module:net:event:snapshot', { rows: 1 }, { replaceable: true })
    ).toBe(1)
    router.broadcast('module:net:event:snapshot', { rows: 2 }, { replaceable: true })
    // An undeclared event - what a `log` block tails. Each frame is a delta
    // nothing re-sends, so none of them may be dropped.
    router.broadcast('module:net:event:logline', 'first')
    router.broadcast('module:net:event:logline', 'second')
    await settleDispatch()
    expect(socket.frames()).toEqual([])

    socket.bufferedAmount = 0
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(socket.frames()).toEqual([
      { kind: 'event', channel: 'module:net:event:snapshot', payload: { rows: 2 } },
      { kind: 'event', channel: 'module:net:event:logline', payload: 'first' },
      { kind: 'event', channel: 'module:net:event:logline', payload: 'second' }
    ])
  })

  /**
   * The machine match is the audience rule for everything the app pushes
   * itself. A module's snapshots narrow it further, to the sockets actually
   * showing that module - see ModulesHost.emitDelivery for when that is safe.
   */
  it('narrows a machine broadcast to the clients the delivery asks for', async () => {
    const router = new RpcRouter()
    const onPage = new FakeWebSocket()
    const elsewhere = new FakeWebSocket()
    const noTabYet = new FakeWebSocket()
    const otherMachine = new FakeWebSocket()
    const tabs: Array<[FakeWebSocket, string | null, string]> = [
      [onPage, 'net/main', 'admin@alpha'],
      [elsewhere, 'packages', 'admin@alpha'],
      [noTabYet, null, 'admin@alpha'],
      [otherMachine, 'net/main', 'admin@beta']
    ]
    for (const [socket, tab, machine] of tabs) {
      const client = router.attach(socket.asWebSocket())
      client.activeMachine = machine
      client.activeTab = tab
    }

    const accepted = router.broadcastToMachine(
      'admin@alpha',
      'module:net:event:snapshot',
      { rows: 1 },
      {
        replaceable: true,
        to: ({ activeTab }) => activeTab !== null && activeTab.startsWith('net/')
      }
    )
    await settleDispatch()

    expect(accepted).toBe(1)
    expect(onPage.frames()).toHaveLength(1)
    expect(elsewhere.frames()).toEqual([])
    expect(noTabYet.frames()).toEqual([])
    // The machine match still comes first, whatever the tab says.
    expect(otherMachine.frames()).toEqual([])
  })

  it('caps slow-client output and coalesces replaceable snapshots', async () => {
    vi.useFakeTimers()
    const router = new RpcRouter(undefined, {
      outboundHighWater: 100,
      outboundHardLimit: 400,
      outboundRetryMs: 5
    })
    const socket = new FakeWebSocket()
    socket.bufferedAmount = 100
    router.attach(socket.asWebSocket())

    router.broadcast('push:system', { sequence: 1 })
    router.broadcast('push:system', { sequence: 2 })
    await Promise.resolve()
    expect(socket.frames()).toEqual([])

    socket.bufferedAmount = 0
    await vi.advanceTimersByTimeAsync(5)
    expect(socket.frames()).toEqual([
      {
        kind: 'event',
        channel: 'push:system',
        payload: { sequence: 2 }
      }
    ])

    const slow = new FakeWebSocket()
    slow.bufferedAmount = 400
    router.attach(slow.asWebSocket())
    router.broadcast('term:data', { data: 'x' })
    await Promise.resolve()
    expect(slow.closes.at(-1)).toEqual({
      code: WS_CLOSE_CODES.slowClient,
      reason: 'client too slow'
    })
  })

  it('serializes one mutation resource across clients', async () => {
    const router = new RpcRouter()
    const left = new FakeWebSocket()
    const right = new FakeWebSocket()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let running = 0
    let maxRunning = 0
    const started: number[] = []
    router.registerHandler(
      'settings:mutate',
      async (value: unknown) => {
        running++
        maxRunning = Math.max(maxRunning, running)
        started.push(Number(value))
        if (value === 1) await gate
        running--
        return value
      },
      { resources: ['settings'] }
    )
    router.attach(left.asWebSocket())
    router.attach(right.asWebSocket())

    left.emitJson({ kind: 'invoke', id: 1, channel: 'settings:mutate', args: [1] })
    right.emitJson({ kind: 'invoke', id: 2, channel: 'settings:mutate', args: [2] })
    await settleDispatch()
    expect(started).toEqual([1])
    release()
    await settleDispatch()

    expect(started).toEqual([1, 2])
    expect(maxRunning).toBe(1)
  })

  it('returns stable validation errors and sanitizes unexpected failures', async () => {
    const logger = vi.fn()
    const router = new RpcRouter(logger)
    const socket = new FakeWebSocket()
    router.registerHandler('validate', () => {
      throw new ValidationError('history range is invalid')
    })
    router.registerHandler('explode', () => {
      throw new Error('secret at C:\\private\\token.txt')
    })
    router.attach(socket.asWebSocket())

    socket.emitJson({ kind: 'invoke', id: 1, channel: 'validate', args: [] })
    socket.emitJson({ kind: 'invoke', id: 2, channel: 'explode', args: [] })
    await settleDispatch()

    expect(socket.frames()).toEqual([
      {
        kind: 'error',
        id: 1,
        code: 'VALIDATION_ERROR',
        message: 'history range is invalid'
      },
      {
        kind: 'error',
        id: 2,
        code: 'INTERNAL_ERROR',
        message: 'Internal server error'
      }
    ])
    expect(JSON.stringify(socket.frames())).not.toContain('private')
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('C:\\private\\token.txt'))
  })

  it('rejects new frames during shutdown and drains active RPC work', async () => {
    const router = new RpcRouter()
    const socket = new FakeWebSocket()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    router.registerHandler('slow', async () => {
      await gate
      return 'done'
    })
    router.attach(socket.asWebSocket())
    socket.emitJson({ kind: 'invoke', id: 1, channel: 'slow', args: [] })
    await settleDispatch()

    router.stopAccepting()
    socket.emitJson({ kind: 'invoke', id: 2, channel: 'slow', args: [] })
    let drained = false
    void router.drain().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)

    release()
    await router.drain()
    expect(socket.frames()).toEqual([
      { kind: 'result', id: 1, value: 'done' },
      {
        kind: 'error',
        id: 2,
        code: 'SERVER_SHUTTING_DOWN',
        message: 'Server is shutting down'
      }
    ])
  })
})
