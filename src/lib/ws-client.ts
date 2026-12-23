/**
 * The browser end of the RPC that used to be Electron IPC. One WebSocket to
 * /ws carries every call and every push; it reconnects on its own, because a
 * laptop that was asleep, a Wi-Fi hiccup or a server restart must not mean the
 * user has to reload the page.
 *
 * The frame shapes and runtime validators are defined in shared/rpc.ts.
 */
import {
  isUnboundedRpc,
  parseRpcServerFrame,
  RPC_INVOKE_TIMEOUT_MS,
  RPC_LONG_INVOKE_TIMEOUT_MS
} from '@shared/rpc'

export type WsState = 'connecting' | 'open' | 'closed'

/** The server closes the socket with this when the session is no longer valid. */
export const WS_UNAUTHORIZED = 4401

const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 5000
/**
 * How long the session check may take before reconnecting carries on without
 * its answer. Reconnection must never be hostage to an HTTP request: a proxy
 * that refuses the upgrade but holds ordinary requests, or a network stack
 * that is not up yet after a laptop wakes, would otherwise stall the loop for
 * as long as the fetch hangs - which browsers do not bound on their own.
 */
const AUTH_PROBE_TIMEOUT_MS = 5000

/**
 * A call the server never answers used to leave its promise pending for as
 * long as the page stayed open: the button that made it kept spinning, and
 * nothing ever said why. The socket dropping is handled elsewhere (onclose
 * rejects everything in flight) - this is for a socket that is fine and an
 * answer that does not come.
 */
function invokeTimeoutMs(channel: string): number {
  return isUnboundedRpc(channel) ? RPC_LONG_INVOKE_TIMEOUT_MS : RPC_INVOKE_TIMEOUT_MS
}

interface Pending {
  channel: string
  resolve(value: unknown): void
  reject(error: Error): void
  /** Set only while this is the oldest call in flight - see armHead. */
  timer: ReturnType<typeof setTimeout> | null
}

type Listener = (payload: unknown) => void

export class RpcClientError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message)
    this.name = 'RpcClientError'
  }
}

/**
 * Whether an error is one the connection produces on its own while the server
 * is going away or already gone, rather than something a user asked for and
 * did not get. A restart takes down every poll on the page at once - three
 * blocks, the history chart and the settings tab's stats all fail in the same
 * second - and stacking a toast per failure per reconnect attempt says nothing
 * the "Reconnecting to the server…" banner is not already saying.
 */
export function isTransportNoise(err: unknown, state: WsState): boolean {
  if (!(err instanceof RpcClientError)) return false
  // The server answered "I am going away". Whoever asked for that - Restart
  // server, an update - reports it themselves; everything else in flight is
  // collateral, and the reconnect banner follows within the second.
  if (err.code === 'SERVER_SHUTTING_DOWN') return true
  // Signed out. The login screen is already the answer.
  if (err.code === 'UNAUTHORIZED') return true
  // The socket dropped: silent only while it is still down. One that came
  // back up and then failed a call is a real failure and worth hearing about.
  return err.code === 'SOCKET_CLOSED' && state !== 'open'
}

/**
 * The arguments as they go on the wire, without the optional ones the caller
 * left out at the end. JSON has no undefined: inside an array it becomes null,
 * and the server reads that as a value somebody sent and refuses it. A gap in
 * the middle still travels as null, because the ones after it need their place.
 */
function wireArgs(args: unknown[]): unknown[] {
  let length = args.length
  while (length > 0 && args[length - 1] === undefined) length--
  return args.slice(0, length)
}

function socketUrl(): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${location.host}/ws`
}

export class WsClient {
  private socket: WebSocket | null = null
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Map<string, Set<Listener>>()
  /** Frames written before the socket was open; flushed once it is. */
  private outbox: string[] = []
  private nextId = 1
  private reconnectMs = RECONNECT_MIN_MS
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private openedOnce = false
  /** Set after a 4401: the session is gone, reconnecting would loop. */
  private stopped = false
  /**
   * Bumped by connect()/disconnect(). An in-flight session check (see
   * retryUnlessSignedOut) belongs to the connection it started for: signing
   * out, or signing back in, must not be undone by an answer about the session
   * that was current a moment ago.
   */
  private generation = 0
  /**
   * The waiter handed to connect() while the socket is still coming up. It is
   * kept, promise and all, so a second connect() can be given the same one:
   * replacing it would leave whoever called first waiting for a resolve that
   * now belongs to somebody else.
   */
  private firstOpen: { promise: Promise<void>; resolve(): void } | null = null

  state: WsState = 'closed'

  /** Called after a reconnect (not the first connect), to re-seed the UI. */
  onReconnected: (() => void) | null = null
  /**
   * Called when the server closed the socket because it is not allowed to talk.
   * The reason is the server's own wording, so the UI can say whether a session
   * expired or a login was just switched on.
   */
  onUnauthorized: ((reason: string) => void) | null = null
  onStateChange: ((state: WsState) => void) | null = null

  /** Opens the socket and resolves the first time it is connected. */
  connect(): Promise<void> {
    this.stopped = false
    this.generation++
    if (this.state === 'open') return Promise.resolve()
    if (!this.firstOpen) {
      let resolve!: () => void
      const promise = new Promise<void>((res) => {
        resolve = res
      })
      this.firstOpen = { promise, resolve }
    }
    this.open()
    return this.firstOpen.promise
  }

  /** Closes the socket and stops reconnecting; used when logging out. */
  disconnect(): void {
    this.stopped = true
    this.generation++
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // Nothing from the session that just ended may be replayed into the next
    // one, and no caller may be left waiting for an answer that cannot come.
    this.openedOnce = false
    this.outbox = []
    this.rejectPending(new RpcClientError('signed out', 'UNAUTHORIZED'))
    // Detached before the close so nothing from this socket can run again:
    // the close event arrives a turn later, by which time boot() may already
    // have put a replacement in this.socket (see the guards in open()).
    this.detach(this.socket)
    this.socket?.close(1000, 'signed out')
    this.socket = null
    this.setState('closed')
  }

  invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
    if (this.stopped) {
      // Signed out, or told the session is gone: no socket will open for this,
      // so holding it would leave the caller waiting for the life of the page.
      // A dashboard's pollers can each fire once more before the login screen
      // replaces them, and that is what this answers.
      return Promise.reject(new RpcClientError('the session has ended', 'UNAUTHORIZED'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        channel,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null
      })
      this.armHead()
      this.write({ kind: 'invoke', id, channel, args: wireArgs(args) })
    })
  }

  send(channel: string, ...args: unknown[]): void {
    this.write({ kind: 'send', channel, args: wireArgs(args) })
  }

  on(channel: string, cb: Listener): () => void {
    const set = this.listeners.get(channel) ?? new Set<Listener>()
    set.add(cb)
    this.listeners.set(channel, set)
    return () => {
      set.delete(cb)
      if (set.size === 0) this.listeners.delete(channel)
    }
  }

  // ---------- Internals ----------

  /**
   * Put the oldest call in flight on the clock, and only that one. The server
   * dispatches one socket's frames in the order they arrived, so a call queued
   * behind a module install or a package action has not been looked at yet -
   * running its own deadline from the moment it was sent would fail a call
   * that is perfectly fine and then discard the answer when it does arrive.
   */
  private armHead(): void {
    // Nothing is on the clock until it is actually on the wire: write() holds
    // a frame in the outbox while the socket is down, and failing a call the
    // server has never been sent - which is then sent, and run, the moment the
    // socket comes back - is worse than the wait it was meant to bound.
    if (this.state !== 'open') return
    const head = this.pending.entries().next()
    if (head.done) return
    const [id, entry] = head.value
    if (entry.timer) return
    entry.timer = setTimeout(() => {
      const expired = this.take(id)
      expired?.reject(
        new RpcClientError(`the server did not answer "${entry.channel}" in time`, 'TIMEOUT')
      )
    }, invokeTimeoutMs(entry.channel))
  }

  /** Remove a call from the queue, stop its clock, and start the next one's. */
  private take(id: number): Pending | undefined {
    const entry = this.pending.get(id)
    if (!entry) return undefined
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(id)
    this.armHead()
    return entry
  }

  /** Fail everything in flight; nothing may be left waiting for a dead socket. */
  private rejectPending(error: Error): void {
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private setState(state: WsState): void {
    if (this.state === state) return
    this.state = state
    this.onStateChange?.(state)
  }

  private open(): void {
    if (this.socket || this.stopped) return
    this.setState('connecting')
    const socket = new WebSocket(socketUrl())
    this.socket = socket
    /** Whether *this* attempt got as far as a completed handshake - see onclose. */
    let handshook = false

    socket.onopen = () => {
      if (this.socket !== socket) {
        // Replaced while it was still connecting - it is nobody's socket now.
        socket.close(1000, 'superseded')
        return
      }
      handshook = true
      this.reconnectMs = RECONNECT_MIN_MS
      this.setState('open')
      for (const frame of this.outbox.splice(0)) socket.send(frame)
      // Whatever waited out the reconnect is only now in front of the server.
      this.armHead()
      this.firstOpen?.resolve()
      this.firstOpen = null
      if (this.openedOnce) this.onReconnected?.()
      this.openedOnce = true
    }

    socket.onmessage = (event) => {
      if (this.socket !== socket) return
      this.receive(String(event.data))
    }

    socket.onclose = (event) => {
      // A socket that is no longer this client's has nothing to say about it.
      // disconnect() closes one and boot() opens the next in the same turn, so
      // by the time this arrives the replacement may already be connecting -
      // and clearing this.socket, rejecting its calls and scheduling a
      // reconnect for it would orphan a socket that is doing fine.
      if (this.socket !== socket) return
      this.socket = null
      this.setState('closed')
      // Nothing that was in flight can still be answered. The code is what
      // lets a caller tell "you are signed out" from "try again": the server
      // may close with 4401 in the same breath as accepting the socket, so a
      // reseed started by onopen can be cut off before its first reply.
      const unauthorized = event.code === WS_UNAUTHORIZED
      const error = new RpcClientError(
        unauthorized ? 'the session expired' : 'the server connection dropped',
        unauthorized ? 'UNAUTHORIZED' : 'SOCKET_CLOSED'
      )
      this.rejectPending(error)
      this.outbox = []
      if (unauthorized) {
        this.stopped = true
        this.onUnauthorized?.(event.reason)
        return
      }
      // A handshake that never completed is indistinguishable from a dropped
      // network here: no code, no reason, just 1006. A server that answers an
      // invalid session with a plain HTTP 401 - an older build, or a proxy in
      // front - lands exactly here, and retrying that forever is the loop this
      // avoids. Only worth asking once a socket has worked before: until then
      // the app's own boot has already checked the session.
      if (!handshook && this.openedOnce) {
        void this.retryUnlessSignedOut()
        return
      }
      this.scheduleReconnect()
    }

    // onerror always comes with an onclose, which does the reconnecting.
    socket.onerror = () => {}
  }

  /**
   * Ask the one endpoint that does not go through the socket whether this
   * browser is still signed in, then either give up or carry on retrying. A
   * fetch that fails means the server is unreachable, which is precisely what
   * reconnecting is for.
   */
  private async retryUnlessSignedOut(): Promise<void> {
    const generation = this.generation
    /**
     * An answer only counts for the connection that asked. Signing out, signing
     * back in, or simply a later attempt that succeeded while this one was in
     * flight all make it stale - and acting on a stale "not authenticated"
     * means tearing down a socket whose handshake just proved otherwise.
     */
    const current = (): boolean =>
      this.generation === generation && !this.socket && this.state !== 'open'
    try {
      const res = await fetch('/api/auth/status', {
        credentials: 'same-origin',
        signal: AbortSignal.timeout?.(AUTH_PROBE_TIMEOUT_MS)
      })
      if (!current()) return
      if (res.ok) {
        const status = (await res.json()) as { authEnabled?: boolean; authenticated?: boolean }
        if (!current()) return
        if (status.authEnabled && !status.authenticated) {
          this.stopped = true
          this.onUnauthorized?.('session expired')
          return
        }
      }
    } catch {
      // Unreachable, timed out, malformed, or served by something that is not
      // us - all of which mean carry on retrying.
      if (!current()) return
    }
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) return
    const delay = this.reconnectMs
    this.reconnectMs = Math.min(Math.round(this.reconnectMs * 1.5), RECONNECT_MAX_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.open()
    }, delay)
  }

  /** Silence a socket this client has finished with, before letting it go. */
  private detach(socket: WebSocket | null): void {
    if (!socket) return
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
  }

  private write(frame: unknown): void {
    // Nothing from an ended session may be replayed into the next one, and
    // open() would refuse to make a socket for it anyway.
    if (this.stopped) return
    const text = JSON.stringify(frame)
    if (this.socket && this.state === 'open') {
      this.socket.send(text)
      return
    }
    // Mid-reconnect: hold the frame instead of failing the call outright.
    this.outbox.push(text)
    // A reconnect that is already scheduled keeps its backoff. A page with a
    // few interval-polled blocks on it writes every few seconds, and letting
    // each of those tick straight into a fresh attempt turns a restart into a
    // connect-fail-reject loop at poll rate - every round of which rejects
    // whatever else was waiting.
    if (!this.reconnectTimer) this.open()
  }

  private receive(raw: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    const parsed = parseRpcServerFrame(frame)
    if (!parsed.ok) return
    const received = parsed.frame

    if (received.kind === 'result') {
      this.take(received.id)?.resolve(received.value)
      return
    }
    if (received.kind === 'error') {
      this.take(received.id)?.reject(new RpcClientError(received.message, received.code))
      return
    }
    if (received.kind === 'event') {
      const set = this.listeners.get(received.channel)
      if (!set) return
      for (const cb of [...set]) cb(received.payload)
    }
  }
}

export const wsClient = new WsClient()
