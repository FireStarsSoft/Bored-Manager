import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocket, WebSocketServer } from 'ws'
import {
  isUnboundedRpc,
  parseRpcClientFrame,
  RPC_HANDLER_TIMEOUT_MS,
  type RpcServerFrame
} from '@shared/rpc'
import { isRecord } from '@shared/validation'
import {
  PUBLIC_ERROR_CODES,
  PublicError,
  internalErrorDetail,
  publicErrorPayload
} from './errors'
import {
  ResourceCoordinator,
  type MutationResource
} from './resource-coordinator'

export type RpcHandler = (...args: unknown[]) => unknown
export type RpcSendHandler = (client: RpcClient, ...args: unknown[]) => unknown

export interface RpcClient {
  readonly id: number
  activeTab: string | null
  activeMachine: string | null
  username: string | null
  /** The session this socket was opened with, so its idle timer can be rolled. */
  sessionId: string | null
  /** False means the event was dropped or the client was closed as too slow. */
  send(channel: string, payload: unknown, delivery?: EventDelivery): boolean
  close(code: number, reason: string): void
  /** Suppress authorization-triggered pushes until this invoke is answered. */
  protectReply(): void
  /** Close only after the current invoke result/error has been written. */
  closeAfterReply(code: number, reason: string): void
}

export interface RpcRegistrationOptions {
  /** Everything this call may touch; the widest set it can need. */
  resources?: readonly MutationResource[]
  /**
   * Narrows `resources` for a single call from its arguments, for a handler
   * whose reach is decided by what it is asked to do: dragging an Overview
   * card and switching the login both arrive as `settings:patch`, and only one
   * of them has any business waiting behind a module install. Must not throw -
   * if it does, the call takes the full `resources` set.
   */
  narrowResources?: (args: readonly unknown[]) => readonly MutationResource[]
}

export interface RpcRouterLimits {
  maxPayload: number
  ratePerSecond: number
  rateBurst: number
  maxQueuedFrames: number
  maxQueuedBytes: number
  outboundHighWater: number
  outboundHardLimit: number
  outboundRetryMs: number
  /** Per-invoke deadline; see RPC_HANDLER_TIMEOUT_MS and isUnboundedRpc. */
  handlerTimeoutMs: number
}

export const RPC_LIMITS: RpcRouterLimits = {
  // Checked module forms allow a 4 MiB text bundle. A selected file and the
  // paste fallback may both be populated; CRLF becomes escaped JSON on the
  // wire. Keep room for both fields and the envelope, with a finite ceiling.
  // The module still enforces its own file limit; apply omits the large fields.
  maxPayload: 16 * 1024 * 1024,
  ratePerSecond: 30,
  rateBurst: 60,
  maxQueuedFrames: 64,
  // One allowed inbound frame must fit this queue. Outbound replies keep their
  // separate 8 MiB per-message ceiling below; queue length/rate also stay bounded.
  maxQueuedBytes: 16 * 1024 * 1024,
  outboundHighWater: 2 * 1024 * 1024,
  outboundHardLimit: 8 * 1024 * 1024,
  outboundRetryMs: 25,
  handlerTimeoutMs: RPC_HANDLER_TIMEOUT_MS
}

/** How long a refused upgrade may take to acknowledge its close frame. */
const UNAUTHORIZED_CLOSE_MS = 2000

export const WS_CLOSE_CODES = {
  invalidData: 4400,
  unauthorized: 4401,
  queueLimit: 4409,
  slowClient: 4410,
  rateLimit: 4429
} as const

/**
 * Refuse an upgrade from a browser whose session is not valid, in the one way
 * a browser can actually hear.
 *
 * Writing a raw `HTTP/1.1 401` and destroying the socket tells the page
 * nothing: a handshake that never completed surfaces as close 1006, exactly
 * like a pulled cable, so the client reconnects for as long as the tab is
 * open. Completing the handshake and closing with 4401 costs one round trip
 * and carries both the code the client acts on and the wording the login
 * notice shows.
 *
 * Only for a session that is missing or stale. A request from another origin,
 * or for another Host, is not owed a WebSocket at all and still gets the raw
 * refusal.
 *
 * `hadSessionCookie` is what picks the wording, and it has to be the cookie
 * rather than the resolved username: in the case this whole path exists for -
 * the record expired or was not carried over by an update - express-session
 * answers with a fresh empty session, so the username is null exactly when the
 * honest answer is "your session expired", not "this server wants a login".
 */
export function closeUnauthorizedUpgrade(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  hadSessionCookie: boolean
): string {
  const reason = hadSessionCookie ? 'session expired' : 'login required'
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.close(WS_CLOSE_CODES.unauthorized, reason)
    // This socket is never emitted as a connection, so nothing else is holding
    // it, and a peer that simply never answers the close frame would keep it
    // for ws's own 30 s close timeout - which is a lot of sockets for anyone
    // who wants to open a lot of rejected upgrades. Long enough to flush a
    // close frame, and no longer.
    const timer = setTimeout(() => ws.terminate(), UNAUTHORIZED_CLOSE_MS)
    timer.unref()
    ws.once('close', () => clearTimeout(timer))
  })
  return reason
}

interface HandlerEntry<T> {
  fn: T
  resources: readonly MutationResource[]
  narrowResources?: (args: readonly unknown[]) => readonly MutationResource[]
}

interface QueuedInput {
  raw: string
  bytes: number
}

interface QueuedEvent {
  channel: string
  text: string
  bytes: number
  replaceable: boolean
  /** See trimmableEvent: replaceable is not the same as safe to drop. */
  trimmable: boolean
  authorized: boolean
  version: number
}

interface SerializedEvent {
  channel: string
  text: string
  bytes: number
  replaceable: boolean
}

/**
 * What the router cannot work out from a channel name on its own.
 *
 * Whether a channel coalesces is fixed per channel for everything the app
 * pushes itself, which is why REPLACEABLE_EVENTS is a plain set - but a
 * module's channels are `module:<id>:event:<name>` for an id and a name that
 * only appear at runtime, so the caller holding that manifest says instead
 * (see ModulesHost.emitDelivery). Who an event is for is a question the
 * router cannot answer at all: accounts and module surfaces are ipc.ts's
 * subject, not the transport's.
 */
export interface EventDelivery {
  /**
   * Overrides REPLACEABLE_EVENTS: a newer frame on the same channel takes the
   * place of one still queued rather than being sent after it. Only true where
   * the older frame is genuinely nothing - a snapshot the receiver keeps one
   * of - never for a sample in a series or a line of a log.
   */
  replaceable?: boolean
  /**
   * A second audience test, applied after the machine match. Lets a push be
   * kept off sockets that are not showing the thing it belongs to, or that
   * are not allowed to see it at all - `activeMachine` is something the
   * browser sets, so on its own it is a statement of intent and not a
   * permission.
   */
  to?: (client: RpcClient) => boolean
}

interface ClientState {
  socket: WebSocket
  client: RpcClient
  queue: QueuedInput[]
  queuedBytes: number
  processing: boolean
  tokens: number
  lastRefill: number
  closed: boolean
  events: QueuedEvent[]
  eventBytes: number
  eventPumping: boolean
  eventTimer: ReturnType<typeof setTimeout> | null
}

export interface RpcRouterOptions extends Partial<RpcRouterLimits> {
  now?: () => number
}

const OPEN = 1
const REPLACEABLE_EVENTS = new Set([
  'push:system',
  'push:top',
  'push:services',
  'push:update',
  'push:modules',
  'push:modules-list',
  'push:conn-status',
  'push:settings',
  'packages:state'
])

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function dataBytes(data: unknown): number {
  if (typeof data === 'string') return byteLength(data)
  if (Buffer.isBuffer(data)) return data.byteLength
  if (data instanceof ArrayBuffer) return data.byteLength
  if (Array.isArray(data)) {
    return data.reduce((total, part) => total + dataBytes(part), 0)
  }
  if (ArrayBuffer.isView(data)) return data.byteLength
  return byteLength(String(data))
}

function dataText(data: unknown): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (Array.isArray(data)) {
    return Buffer.concat(
      data.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(String(part))))
    ).toString('utf8')
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  }
  return String(data)
}

function replaceableEvent(channel: string): boolean {
  return REPLACEABLE_EVENTS.has(channel)
}

/**
 * Whether a queued event may be dropped outright to relieve a slow client,
 * rather than merely superseded by a newer one on the same channel. Only one
 * message per replaceable channel is ever queued, so dropping one drops the
 * only copy of it - which costs a browser nothing for a channel something
 * samples every tick (the app's own collectors, and a module's latest-kind
 * streams, which say so through their delivery rather than through the list
 * above), but everything for `push:settings`: that is sent when somebody
 * writes settings and never again, so the browser would keep showing the old
 * document with nothing to correct it - and unlike a socket closed for being
 * too slow, nothing recovers from that.
 */
function trimmableEvent(channel: string, replaceable: boolean): boolean {
  return replaceable && channel !== 'push:settings'
}

export class RpcRouter {
  private readonly handlers = new Map<string, HandlerEntry<RpcHandler>>()
  private readonly clientHandlers = new Map<
    string,
    HandlerEntry<(client: RpcClient, ...args: unknown[]) => unknown>
  >()
  private readonly sendHandlers = new Map<string, HandlerEntry<RpcSendHandler>>()
  private readonly clients = new Map<WebSocket, ClientState>()
  private readonly deferredCloses = new Map<RpcClient, { code: number; reason: string }>()
  private readonly protectedReplies = new Set<RpcClient>()
  /**
   * Calls waiting for a resource lock, each with the arm() that puts it on the
   * clock. A handler abandoned at its deadline keeps the locks it holds, so
   * whoever is queued behind it may never start - and a deadline measured from
   * "started" would then never run at all, wedging that socket's dispatch for
   * good.
   */
  private readonly lockWaiters = new Set<{
    resources: readonly MutationResource[]
    arm: () => void
  }>()
  /**
   * Resources held by handlers that were abandoned at their deadline, counted
   * because more than one can be stuck on the same lock. A call that wants one
   * of these goes on the clock the moment it arrives: waiting for it to start
   * would be waiting for a lock whose owner has no schedule left.
   */
  private readonly stalledResources = new Map<MutationResource, number>()
  private readonly coordinator = new ResourceCoordinator()
  private readonly limits: RpcRouterLimits
  private readonly now: () => number
  private nextClientId = 1
  private accepting = true
  private activeWork = 0
  private readonly drainWaiters = new Set<() => void>()

  constructor(
    private readonly logger: (message: string) => void = () => {},
    options: RpcRouterOptions = {}
  ) {
    const { now, ...configured } = options
    this.limits = { ...RPC_LIMITS, ...configured }
    this.now = now ?? Date.now
  }

  /**
   * Checked before every frame. Returning false means the socket is no longer
   * allowed to talk (an expired session) and it is closed with 4401.
   */
  authorize: ((client: RpcClient, activity: boolean) => Promise<boolean>) | null = null

  registerHandler<A extends unknown[]>(
    channel: string,
    fn: (...args: A) => unknown,
    options: RpcRegistrationOptions = {}
  ): void {
    this.handlers.set(channel, {
      fn: fn as RpcHandler,
      resources: options.resources ?? [],
      ...(options.narrowResources ? { narrowResources: options.narrowResources } : {})
    })
  }

  registerClientHandler<A extends unknown[]>(
    channel: string,
    fn: (client: RpcClient, ...args: A) => unknown,
    options: RpcRegistrationOptions = {}
  ): void {
    this.clientHandlers.set(channel, {
      fn: fn as (client: RpcClient, ...args: unknown[]) => unknown,
      resources: options.resources ?? [],
      ...(options.narrowResources ? { narrowResources: options.narrowResources } : {})
    })
  }

  removeHandler(channel: string): void {
    this.handlers.delete(channel)
    this.clientHandlers.delete(channel)
  }

  registerSend<A extends unknown[]>(
    channel: string,
    fn: (client: RpcClient, ...args: A) => unknown,
    options: RpcRegistrationOptions = {}
  ): void {
    this.sendHandlers.set(channel, {
      fn: fn as RpcSendHandler,
      resources: options.resources ?? [],
      ...(options.narrowResources ? { narrowResources: options.narrowResources } : {})
    })
  }

  /**
   * What this call locks: what the handler declared, unless it declared a way
   * to narrow that from the arguments. A narrowing that throws is not allowed
   * to decide anything, so the call falls back to the full set.
   */
  private resourcesFor(
    entry: HandlerEntry<unknown>,
    args: readonly unknown[]
  ): readonly MutationResource[] {
    if (!entry.narrowResources) return entry.resources
    try {
      return entry.narrowResources(args)
    } catch (error) {
      this.logger(`resource narrowing failed, taking every lock: ${internalErrorDetail(error)}`)
      return entry.resources
    }
  }

  /** Share the same mutation lock with an HTTP upload/import route. */
  runExclusive<T>(
    resources: readonly MutationResource[],
    operation: () => T | Promise<T>
  ): Promise<T> {
    return this.coordinator.run(resources, operation)
  }

  attach(socket: WebSocket): RpcClient {
    let state!: ClientState
    const client: RpcClient = {
      id: this.nextClientId++,
      activeTab: null,
      activeMachine: null,
      username: null,
      sessionId: null,
      send: (channel, payload, delivery) => this.queueEvent(state, channel, payload, delivery),
      close: (code, reason) => this.closeState(state, code, reason),
      protectReply: () => {
        this.protectedReplies.add(client)
      },
      closeAfterReply: (code, reason) => {
        this.protectedReplies.add(client)
        this.deferredCloses.set(client, { code, reason })
      }
    }
    state = {
      socket,
      client,
      queue: [],
      queuedBytes: 0,
      processing: false,
      tokens: this.limits.rateBurst,
      lastRefill: this.now(),
      closed: false,
      events: [],
      eventBytes: 0,
      eventPumping: false,
      eventTimer: null
    }
    this.clients.set(socket, state)

    socket.on('message', (data, isBinary) => {
      this.acceptInput(state, data, isBinary)
    })
    socket.on('close', () => {
      state.closed = true
      state.queue = []
      state.queuedBytes = 0
      state.events = []
      state.eventBytes = 0
      if (state.eventTimer) clearTimeout(state.eventTimer)
      this.clients.delete(socket)
      this.deferredCloses.delete(client)
      this.protectedReplies.delete(client)
      this.onClose?.(client)
    })
    socket.on('error', (error) => this.logger(`ws socket error: ${internalErrorDetail(error)}`))
    return client
  }

  /** Called after a socket went away, so pollers can be re-evaluated. */
  onClose: ((client: RpcClient) => void) | null = null

  sockets(): RpcClient[] {
    return [...this.clients.values()].map((state) => state.client)
  }

  activeTabs(): Set<string> {
    const out = new Set<string>()
    for (const state of this.clients.values()) {
      if (state.client.activeTab) out.add(state.client.activeTab)
    }
    return out
  }

  activeTabsByMachine(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>()
    for (const state of this.clients.values()) {
      const { activeMachine, activeTab } = state.client
      if (!activeMachine || !activeTab) continue
      const tabs = out.get(activeMachine) ?? new Set<string>()
      tabs.add(activeTab)
      out.set(activeMachine, tabs)
    }
    return out
  }

  /** Number of clients that accepted the event into a bounded queue. */
  broadcast(channel: string, payload: unknown, delivery?: EventDelivery): number {
    const event = this.serializeEvent(channel, payload, delivery)
    if (!event) return 0
    let accepted = 0
    for (const state of this.clients.values()) {
      if (delivery?.to && !delivery.to(state.client)) continue
      if (this.queueSerializedEvent(state, event)) accepted++
    }
    return accepted
  }

  /** Broadcast a machine-scoped snapshot only to browsers viewing that machine. */
  broadcastToMachine(
    machineId: string,
    channel: string,
    payload: unknown,
    delivery?: EventDelivery
  ): number {
    const event = this.serializeEvent(channel, payload, delivery)
    if (!event) return 0
    let accepted = 0
    for (const state of this.clients.values()) {
      if (state.client.activeMachine !== machineId) continue
      if (delivery?.to && !delivery.to(state.client)) continue
      if (this.queueSerializedEvent(state, event)) accepted++
    }
    return accepted
  }

  /** Reject new work while allowing the currently executing handlers to finish. */
  stopAccepting(): void {
    if (!this.accepting) return
    this.accepting = false
    for (const state of this.clients.values()) {
      state.events = []
      state.eventBytes = 0
      if (state.eventTimer) {
        clearTimeout(state.eventTimer)
        state.eventTimer = null
      }
    }
  }

  drain(): Promise<void> {
    if (this.activeWork === 0) return Promise.resolve()
    return new Promise((resolve) => this.drainWaiters.add(resolve))
  }

  closeAll(code = 1001, reason = 'server shutting down'): void {
    for (const state of this.clients.values()) this.closeState(state, code, reason)
  }

  terminateAll(): void {
    for (const state of this.clients.values()) {
      state.closed = true
      try {
        state.socket.terminate()
      } catch {
        // The peer may have disappeared between iteration and termination.
      }
    }
  }

  private acceptInput(state: ClientState, data: unknown, isBinary = false): void {
    if (state.closed) return
    if (isBinary) {
      this.closeState(state, WS_CLOSE_CODES.invalidData, 'text frames required')
      return
    }
    const bytes = dataBytes(data)
    if (bytes > this.limits.maxPayload) {
      this.closeState(state, 1009, 'message too large')
      return
    }
    if (!this.takeRateToken(state)) {
      this.closeState(state, WS_CLOSE_CODES.rateLimit, 'rate limit exceeded')
      return
    }

    const raw = dataText(data)
    if (!this.accepting) {
      if (
        state.processing &&
        state.queue.length < this.limits.maxQueuedFrames &&
        state.queuedBytes + bytes <= this.limits.maxQueuedBytes
      ) {
        state.queue.push({ raw, bytes })
        state.queuedBytes += bytes
      } else {
        this.rejectDuringShutdown(state, raw)
      }
      return
    }
    if (
      state.queue.length >= this.limits.maxQueuedFrames ||
      state.queuedBytes + bytes > this.limits.maxQueuedBytes
    ) {
      this.closeState(state, WS_CLOSE_CODES.queueLimit, 'too many queued requests')
      return
    }
    state.queue.push({ raw, bytes })
    state.queuedBytes += bytes
    void this.pumpInput(state)
  }

  private takeRateToken(state: ClientState): boolean {
    const now = this.now()
    const elapsed = Math.max(0, now - state.lastRefill)
    state.lastRefill = now
    state.tokens = Math.min(
      this.limits.rateBurst,
      state.tokens + (elapsed * this.limits.ratePerSecond) / 1000
    )
    if (state.tokens < 1) return false
    state.tokens -= 1
    return true
  }

  private async pumpInput(state: ClientState): Promise<void> {
    if (state.processing || state.closed) return
    state.processing = true
    try {
      await this.withActiveWork(async () => {
        while (!state.closed && state.queue.length > 0) {
          const next = state.queue.shift()!
          state.queuedBytes -= next.bytes
          await this.dispatch(state, next.raw)
        }
      })
    } finally {
      state.processing = false
      // A reply protection lives from inside a handler to the end of its own
      // dispatch, so one still standing once the queue has drained belongs to
      // a call nobody is waiting on any more - an abandoned handler that came
      // back while this loop was running. Left in place it silently drops
      // every later frame and every push on this socket.
      if (this.protectedReplies.has(state.client)) this.finishDeferredClose(state)
    }
  }

  /**
   * Wait for a handler, but not forever. Frames from one socket are dispatched
   * in order, so a handler that never settles blocks every later call that
   * browser makes - the tab ends up with a spinner that never stops and a
   * socket that is eventually closed for a full queue, neither of which says
   * what actually went wrong. Past the deadline the call is answered without
   * it and the queue moves on; the work itself cannot be cancelled (it may be
   * mid-write on a target), so it is left running and its resource lock left
   * held, which is what the log line is for.
   *
   * `null` means the deadline passed. It is measured from the point the
   * handler actually starts, not from when the call arrived: a call waiting on
   * a resource lock held by a deliberately unbounded one has taken no time of
   * its own yet, and answering it with a timeout would report a failure for
   * work that then goes on to happen anyway. Channels the server does not
   * bound (isUnboundedRpc) never time out here.
   */
  private async settleWithin(
    work: Promise<unknown>,
    started: Promise<void>,
    channel: string,
    state: ClientState,
    resources: readonly MutationResource[]
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown } | null> {
    const settled = work.then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error })
    )
    const deadline = this.limits.handlerTimeoutMs
    if (deadline <= 0 || isUnboundedRpc(channel)) return settled
    let timer: NodeJS.Timeout | null = null
    let running = false
    const waiter = { resources, arm: (): void => {} }
    const expiry = new Promise<null>((resolve) => {
      waiter.arm = (): void => {
        if (timer) return
        timer = setTimeout(() => resolve(null), deadline)
        timer.unref?.()
      }
      void started.then(() => {
        running = true
        waiter.arm()
      })
      this.lockWaiters.add(waiter)
      // A lock somebody walked away from is not going to come free on its own,
      // so a call that wants it is on the clock from the start rather than
      // waiting for a turn that is not coming.
      if (this.isStalled(resources)) waiter.arm()
    })
    const outcome = await Promise.race([settled, expiry])
    this.lockWaiters.delete(waiter)
    if (timer) clearTimeout(timer)
    if (outcome !== null) return outcome
    // Only a handler that actually started is holding anything; one that gave
    // up while still queued for a lock holds none of them.
    if (running) this.markStalled(resources)
    const marked = running
    // And whatever is already queued behind those locks goes on the clock too,
    // rather than waiting for a start that may never come.
    for (const queued of [...this.lockWaiters]) {
      if (queued.resources.some((resource) => resources.includes(resource))) queued.arm()
    }
    this.logger(
      `rpc "${channel}" from client ${state.client.id} passed its ` +
        `${Math.round(deadline / 1000)}s deadline; the client was answered without it ` +
        'and it is still running'
    )
    void settled.then((late) => {
      this.logger(
        late.ok
          ? `rpc "${channel}" finished after its deadline`
          : `rpc "${channel}" failed after its deadline: ${internalErrorDetail(late.error)}`
      )
      // It ran on past the point dispatch stopped waiting, and may have asked
      // to hold the socket open for a reply (protectReply) or to close it once
      // that reply was out (closeAfterReply, how a session eviction ends).
      // Nothing else clears either now that dispatch has moved on, and a
      // protected client with nothing in flight is a socket that is never
      // written to again. Only when nothing else is in flight, though: both
      // are recorded per client rather than per call, so releasing them while
      // a later call is mid-dispatch would fire that call's close before its
      // own reply is out. The queue draining covers that case instead.
      if (marked) this.releaseStalled(resources)
      if (!state.processing) this.finishDeferredClose(state)
    })
    return null
  }

  private isStalled(resources: readonly MutationResource[]): boolean {
    return resources.some((resource) => this.stalledResources.has(resource))
  }

  private markStalled(resources: readonly MutationResource[]): void {
    for (const resource of new Set(resources)) {
      this.stalledResources.set(resource, (this.stalledResources.get(resource) ?? 0) + 1)
    }
  }

  /** The handler came back after all, so its locks are in circulation again. */
  private releaseStalled(resources: readonly MutationResource[]): void {
    for (const resource of new Set(resources)) {
      const stuck = (this.stalledResources.get(resource) ?? 0) - 1
      if (stuck > 0) this.stalledResources.set(resource, stuck)
      else this.stalledResources.delete(resource)
    }
  }

  private async withActiveWork(operation: () => Promise<void>): Promise<void> {
    this.activeWork++
    try {
      await operation()
    } finally {
      this.activeWork--
      if (this.activeWork === 0) {
        for (const resolve of this.drainWaiters) resolve()
        this.drainWaiters.clear()
      }
    }
  }

  private async dispatch(state: ClientState, raw: string): Promise<void> {
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      this.logger('ws: dropped a frame that is not JSON')
      return
    }
    if (!isRecord(frame)) {
      this.logger('ws: invalid RPC frame: expected an object')
      return
    }
    if (this.protectedReplies.has(state.client)) return

    if (this.authorize && !(await this.isAuthorized(state.client, true))) {
      this.closeState(state, WS_CLOSE_CODES.unauthorized, 'session expired')
      return
    }

    const parsed = parseRpcClientFrame(frame)
    if (!parsed.ok) {
      if (parsed.id !== undefined) {
        this.writeError(state, parsed.id, PUBLIC_ERROR_CODES.invalidRequest, parsed.error)
      } else {
        this.logger(`ws: ${parsed.error}`)
      }
      return
    }

    if (!this.accepting) {
      if (parsed.frame.kind === 'invoke') {
        this.writeError(
          state,
          parsed.frame.id,
          PUBLIC_ERROR_CODES.shuttingDown,
          'Server is shutting down'
        )
      }
      return
    }

    if (parsed.frame.kind === 'invoke') {
      const { id, channel, args } = parsed.frame
      const normal = this.handlers.get(channel)
      const withClient = this.clientHandlers.get(channel)
      if (!normal && !withClient) {
        this.writeError(state, id, 'METHOD_NOT_FOUND', `No handler for "${channel}"`)
        return
      }
      const entry = withClient ?? normal!
      const resources = this.resourcesFor(entry, args)
      let begin = (): void => {}
      // Resolves when the handler itself starts, which is not when the call
      // arrives: coordinator.run waits for every resource lock the handler
      // declared first.
      const started = new Promise<void>((resolve) => {
        begin = resolve
      })
      const outcome = await this.settleWithin(
        this.coordinator.run(resources, () => {
          begin()
          return withClient
            ? withClient.fn(state.client, ...args)
            : (normal as HandlerEntry<RpcHandler>).fn(...args)
        }),
        started,
        channel,
        state,
        resources
      )
      if (outcome === null) {
        this.writeError(
          state,
          id,
          PUBLIC_ERROR_CODES.timeout,
          `"${channel}" is taking longer than expected and was left running`
        )
      } else if (outcome.ok) {
        if (!this.writeFrame(state, { kind: 'result', id, value: outcome.value ?? null })) {
          if (!state.closed) {
            this.writeError(
              state,
              id,
              PUBLIC_ERROR_CODES.internal,
              'Internal server error'
            )
          }
        }
      } else {
        const error = outcome.error
        if (!(error instanceof PublicError)) {
          this.logger(
            `rpc "${channel}" failed for client ${state.client.id}: ${internalErrorDetail(error)}`
          )
        }
        const exposed = publicErrorPayload(error)
        this.writeError(state, id, exposed.code, exposed.message)
      }
      this.finishDeferredClose(state)
      return
    }

    const { channel, args } = parsed.frame
    const entry = this.sendHandlers.get(channel)
    if (!entry) {
      this.logger(`ws: no send handler for "${channel}"`)
      return
    }
    try {
      await this.coordinator.run(
        this.resourcesFor(entry, args),
        () => entry.fn(state.client, ...args)
      )
    } catch (error) {
      if (error instanceof PublicError) {
        this.closeState(state, WS_CLOSE_CODES.invalidData, 'invalid request')
      } else {
        this.logger(
          `ws send "${channel}" failed for client ${state.client.id}: ${internalErrorDetail(error)}`
        )
        this.closeState(state, 1011, 'request failed')
      }
    }
  }

  private rejectDuringShutdown(state: ClientState, raw: string): void {
    try {
      const parsed = parseRpcClientFrame(JSON.parse(raw) as unknown)
      if (parsed.ok && parsed.frame.kind === 'invoke') {
        this.writeError(
          state,
          parsed.frame.id,
          PUBLIC_ERROR_CODES.shuttingDown,
          'Server is shutting down'
        )
      }
    } catch {
      // There is no safe id to answer.
    }
  }

  private async isAuthorized(client: RpcClient, activity: boolean): Promise<boolean> {
    if (!this.authorize) return true
    try {
      return await this.authorize(client, activity)
    } catch (error) {
      this.logger(`ws authorization failed: ${internalErrorDetail(error)}`)
      return false
    }
  }

  private queueEvent(
    state: ClientState,
    channel: string,
    payload: unknown,
    delivery?: EventDelivery
  ): boolean {
    const event = this.serializeEvent(channel, payload, delivery)
    return event ? this.queueSerializedEvent(state, event) : false
  }

  private serializeEvent(
    channel: string,
    payload: unknown,
    delivery?: EventDelivery
  ): SerializedEvent | null {
    let text: string
    try {
      text = JSON.stringify({ kind: 'event', channel, payload })
    } catch (error) {
      this.logger(`could not serialize event "${channel}": ${internalErrorDetail(error)}`)
      return null
    }
    return {
      channel,
      text,
      bytes: byteLength(text),
      replaceable: delivery?.replaceable ?? replaceableEvent(channel)
    }
  }

  private queueSerializedEvent(state: ClientState, event: SerializedEvent): boolean {
    if (
      !this.accepting ||
      state.closed ||
      state.socket.readyState !== OPEN ||
      this.protectedReplies.has(state.client)
    ) {
      return false
    }

    const { channel, text, bytes, replaceable } = event
    if (bytes > this.limits.outboundHardLimit) {
      this.closeState(state, WS_CLOSE_CODES.slowClient, 'outbound message too large')
      return false
    }

    const existing = replaceable
      ? state.events.find((event) => event.replaceable && event.channel === channel)
      : undefined
    if (existing) {
      state.eventBytes += bytes - existing.bytes
      existing.text = text
      existing.bytes = bytes
      existing.authorized = false
      existing.version++
    } else {
      state.events.push({
        channel,
        text,
        bytes,
        replaceable,
        trimmable: trimmableEvent(channel, replaceable),
        authorized: false,
        version: 1
      })
      state.eventBytes += bytes
    }

    this.trimReplaceableEvents(state)
    if (
      state.eventBytes > this.limits.outboundHardLimit ||
      state.events.length > this.limits.maxQueuedFrames
    ) {
      this.closeState(state, WS_CLOSE_CODES.slowClient, 'client too slow')
      return false
    }
    void this.pumpEvents(state)
    return true
  }

  private trimReplaceableEvents(state: ClientState): void {
    while (
      state.eventBytes > this.limits.outboundHighWater ||
      state.events.length > this.limits.maxQueuedFrames
    ) {
      const index = state.events.findIndex(
        (event, at) => event.trimmable && at < state.events.length - 1
      )
      if (index < 0) return
      const [dropped] = state.events.splice(index, 1)
      state.eventBytes -= dropped.bytes
    }
  }

  private async pumpEvents(state: ClientState): Promise<void> {
    if (state.eventPumping || state.closed || !this.accepting) return
    state.eventPumping = true
    try {
      while (
        !state.closed &&
        this.accepting &&
        state.events.length > 0 &&
        !this.protectedReplies.has(state.client)
      ) {
        const event = state.events[0]
        if (!event.authorized) {
          // One check clears every event already waiting, not just the head.
          // The guarantee is unchanged - each of them was queued before the
          // check ran - but the cost of a burst (a module emitting per
          // machine, a fleet sweep finishing, a terminal printing) stops
          // growing with its size, and a check is a session-store read.
          // Versions are captured first so an event *replaced* while the
          // check was in flight is not cleared by it: that is new content the
          // check never saw, and it gets a check of its own.
          const waiting = state.events.map((queued) => [queued, queued.version] as const)
          const authorized = await this.isAuthorized(state.client, false)
          if (!authorized) {
            this.closeState(state, WS_CLOSE_CODES.unauthorized, 'session expired')
            return
          }
          for (const [queued, version] of waiting) {
            if (queued.version === version) queued.authorized = true
          }
          // The queue may have moved on entirely while awaiting; re-read it.
          continue
        }

        const buffered = this.bufferedAmount(state.socket)
        if (
          event.replaceable &&
          buffered + event.bytes > this.limits.outboundHighWater
        ) {
          // Waiting for a peer that has stopped reading is the one place where
          // an arbitrary amount of time passes between a check and the sends it
          // covers - everything else in this loop runs to completion without
          // yielding. A session can go stale during that wait (idle expiry, a
          // password change, a logout in another tab), so the backlog gives up
          // its clearance and the next pass pays for a check again. That is one
          // check per retry tick for a stalled socket, not one per event.
          for (const queued of state.events) queued.authorized = false
          this.scheduleEventPump(state)
          return
        }
        if (buffered + event.bytes > this.limits.outboundHardLimit) {
          this.closeState(state, WS_CLOSE_CODES.slowClient, 'client too slow')
          return
        }
        state.events.shift()
        state.eventBytes -= event.bytes
        if (!this.sendText(state, event.text, event.bytes)) return
      }
    } finally {
      state.eventPumping = false
    }
  }

  private scheduleEventPump(state: ClientState): void {
    if (state.eventTimer || state.closed) return
    state.eventTimer = setTimeout(() => {
      state.eventTimer = null
      void this.pumpEvents(state)
    }, this.limits.outboundRetryMs)
    state.eventTimer.unref?.()
  }

  private bufferedAmount(socket: WebSocket): number {
    const value = Number(socket.bufferedAmount)
    return Number.isFinite(value) && value > 0 ? value : 0
  }

  private writeError(state: ClientState, id: number, code: string, message: string): boolean {
    return this.writeFrame(state, { kind: 'error', id, code, message })
  }

  private writeFrame(state: ClientState, frame: RpcServerFrame): boolean {
    let text: string
    try {
      text = JSON.stringify(frame)
    } catch (error) {
      this.logger(`could not serialize RPC response: ${internalErrorDetail(error)}`)
      return false
    }
    return this.sendText(state, text, byteLength(text))
  }

  private sendText(state: ClientState, text: string, bytes: number): boolean {
    if (state.closed || state.socket.readyState !== OPEN) return false
    if (this.bufferedAmount(state.socket) + bytes > this.limits.outboundHardLimit) {
      this.closeState(state, WS_CLOSE_CODES.slowClient, 'client too slow')
      return false
    }
    try {
      state.socket.send(text)
      return true
    } catch {
      return false
    }
  }

  private finishDeferredClose(state: ClientState): void {
    this.protectedReplies.delete(state.client)
    const pending = this.deferredCloses.get(state.client)
    if (pending) {
      this.deferredCloses.delete(state.client)
      this.closeState(state, pending.code, pending.reason)
      return
    }
    void this.pumpEvents(state)
  }

  private closeState(state: ClientState, code: number, reason: string): void {
    if (state.closed) return
    state.closed = true
    state.queue = []
    state.queuedBytes = 0
    state.events = []
    state.eventBytes = 0
    if (state.eventTimer) {
      clearTimeout(state.eventTimer)
      state.eventTimer = null
    }
    try {
      state.socket.close(code, reason.slice(0, 123))
    } catch {
      // A socket that died between the state check and close needs no action.
    }
  }
}
