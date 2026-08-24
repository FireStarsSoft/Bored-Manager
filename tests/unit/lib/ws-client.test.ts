// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_INVOKE_TIMEOUT_MS, RPC_LONG_INVOKE_TIMEOUT_MS } from '@shared/rpc'
import { RpcClientError, WsClient } from '../../../src/lib/ws-client'

/**
 * The reconnect loop, from the browser's side. Everything the client can learn
 * about a rejected upgrade is the close code, and the one case that matters -
 * the session went stale while the socket was down - used to arrive as 1006,
 * the same code a pulled cable produces, so the page reconnected forever
 * behind "Reconnecting to the server..." instead of showing the login.
 */
class FakeSocket {
  static instances: FakeSocket[] = []
  onopen: (() => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  readonly sent: string[] = []
  closedWith: { code: number; reason: string } | null = null

  constructor(readonly url: string) {
    FakeSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code = 1000, reason = ''): void {
    this.closedWith = { code, reason }
  }

  /** The handshake completed. */
  accept(): void {
    this.onopen?.()
  }

  /** The socket went away - with 1006 when the handshake never completed at all. */
  drop(code = 1006, reason = ''): void {
    this.onclose?.({ code, reason })
  }
}

/** Sockets opened so far; index 0 is the first connect, 1 the first retry, and so on. */
function sockets(): FakeSocket[] {
  return FakeSocket.instances
}

function authStatus(body: { authEnabled: boolean; authenticated: boolean }): Response {
  return { ok: true, json: async () => body } as unknown as Response
}

describe('WsClient: a socket the server will not accept', () => {
  let client: WsClient
  let unauthorized: string[]

  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.instances = []
    vi.stubGlobal('WebSocket', FakeSocket)
    client = new WsClient()
    unauthorized = []
    client.onUnauthorized = (reason) => unauthorized.push(reason)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** Get to the state the bug needs: one socket that worked, then a retry pending. */
  async function reconnecting(): Promise<void> {
    void client.connect()
    sockets()[0].accept()
    sockets()[0].drop(1006)
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets()).toHaveLength(2)
  }

  it('stops and asks for a login when the server closes with 4401', async () => {
    void client.connect()
    sockets()[0].accept()

    sockets()[0].drop(4401, 'session expired')
    await vi.advanceTimersByTimeAsync(10_000)

    expect(unauthorized).toEqual(['session expired'])
    expect(sockets()).toHaveLength(1)
  })

  it('asks whether the session survived when the handshake itself failed', async () => {
    const fetchMock = vi.fn(async () => authStatus({ authEnabled: true, authenticated: false }))
    vi.stubGlobal('fetch', fetchMock)
    await reconnecting()

    // The retry never opens: this is the raw HTTP 401 an older server writes.
    sockets()[1].drop(1006)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/status',
      expect.objectContaining({ credentials: 'same-origin' })
    )
    expect(unauthorized).toEqual(['session expired'])
    // And, crucially, it stopped instead of retrying forever.
    expect(sockets()).toHaveLength(2)
  })

  it('keeps retrying when the session is fine and the server is merely down', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('connection refused')
    })
    vi.stubGlobal('fetch', fetchMock)
    await reconnecting()

    sockets()[1].drop(1006)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(unauthorized).toEqual([])
    expect(sockets().length).toBeGreaterThan(2)
  })

  it('keeps retrying when a login is not required at all', async () => {
    const fetchMock = vi.fn(async () => authStatus({ authEnabled: false, authenticated: false }))
    vi.stubGlobal('fetch', fetchMock)
    await reconnecting()

    sockets()[1].drop(1006)
    await vi.advanceTimersByTimeAsync(10_000)

    expect(unauthorized).toEqual([])
    expect(sockets().length).toBeGreaterThan(2)
  })

  /**
   * A socket that dropped after working is an ordinary reconnect: asking the
   * server about the session on every Wi-Fi hiccup would be noise.
   */
  it('does not ask about the session when a working socket simply dropped', async () => {
    const fetchMock = vi.fn(async () => authStatus({ authEnabled: true, authenticated: false }))
    vi.stubGlobal('fetch', fetchMock)

    void client.connect()
    sockets()[0].accept()
    sockets()[0].drop(1006)
    await vi.advanceTimersByTimeAsync(1000)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(sockets()).toHaveLength(2)
  })

  /**
   * The check goes out over HTTP, so it can still be in flight when the user
   * signs out - and it would then answer "not authenticated", which is true
   * and completely beside the point.
   */
  it('ignores a session check that lands after the user signed out', async () => {
    let answer: (() => void) | null = null
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await held
        return authStatus({ authEnabled: true, authenticated: false })
      })
    )
    await reconnecting()
    sockets()[1].drop(1006)
    await vi.advanceTimersByTimeAsync(0)

    client.disconnect()
    answer!()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(unauthorized).toEqual([])
  })

  /** Same race the other way round: the answer is about the session that just ended. */
  it('ignores a session check that lands after signing back in', async () => {
    let answer: (() => void) | null = null
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await held
        return authStatus({ authEnabled: true, authenticated: false })
      })
    )
    await reconnecting()
    sockets()[1].drop(1006)
    await vi.advanceTimersByTimeAsync(0)

    void client.connect()
    const reconnected = sockets().length
    answer!()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(unauthorized).toEqual([])
    // The socket opened by the new sign-in is still the one in play.
    expect(sockets().length).toBeGreaterThanOrEqual(reconnected)
  })

  /**
   * A call made during the outage opens a socket itself (write() -> open()),
   * without going through connect() - so a generation check alone would not
   * catch this: the answer arrives after a handshake that has just proved the
   * session is fine, and acting on it would tear down a working connection and
   * stop reconnecting for good.
   */
  it('ignores a session check that lost the race to a socket that opened', async () => {
    let answer: (() => void) | null = null
    const held = new Promise<void>((resolve) => {
      answer = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        await held
        return authStatus({ authEnabled: true, authenticated: false })
      })
    )
    await reconnecting()
    sockets()[1].drop(1006)
    await vi.advanceTimersByTimeAsync(0)

    // Something in the UI calls while the check is still in flight; that opens
    // a socket of its own, and this time the server accepts it.
    void client.invoke('modules:list')
    expect(sockets()).toHaveLength(3)
    sockets()[2].accept()
    answer!()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(unauthorized).toEqual([])
    expect(client.state).toBe('open')
  })

  /**
   * The server accepts the socket and closes it with 4401 in the same breath,
   * so the reseed that onopen kicks off is cut off before its first reply.
   * That is a sign-out, not a dropped connection, and the code says so.
   */
  it('tells a caller cut off by a 4401 that the session went, not the network', async () => {
    void client.connect()
    sockets()[0].accept()
    const pending = client.invoke('modules:list')

    sockets()[0].drop(4401, 'session expired')

    await expect(pending).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(pending).rejects.toBeInstanceOf(RpcClientError)
  })

  it('tells a caller cut off by a dropped socket that it may try again', async () => {
    void client.connect()
    sockets()[0].accept()
    const pending = client.invoke('modules:list')

    sockets()[0].drop(1006)

    await expect(pending).rejects.toMatchObject({ code: 'SOCKET_CLOSED' })
  })
})

/**
 * server-core#9, from the browser's side: a socket that is up and a server
 * that never answers left the promise pending for as long as the page stayed
 * open, and with it whatever button or dialog was waiting on it.
 */
describe('WsClient: a call the server never answers', () => {
  let client: WsClient

  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.instances = []
    vi.stubGlobal('WebSocket', FakeSocket)
    client = new WsClient()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function connected(): void {
    void client.connect()
    sockets()[0].accept()
  }

  it('gives up on an ordinary call instead of leaving it pending', async () => {
    connected()
    const pending = client.invoke('settings:get')
    // Take the rejection now: it lands part way through the advance below, and
    // an unhandled one there is reported against the whole file.
    const outcome = pending.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(RPC_INVOKE_TIMEOUT_MS + 1)

    const error = await outcome
    expect(error).toBeInstanceOf(RpcClientError)
    expect(error).toMatchObject({ code: 'TIMEOUT' })
    // Only the call was given up on - the socket is still perfectly good.
    expect(client.state).toBe('open')
  })

  it('waits far longer for the calls the server does not bound either', async () => {
    connected()
    const pending = client.invoke('packages:action', 'local', 'upgrade')
    let settled = false
    void pending.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      }
    )

    await vi.advanceTimersByTimeAsync(RPC_INVOKE_TIMEOUT_MS + 1)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(RPC_LONG_INVOKE_TIMEOUT_MS)
    await expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' })
  })

  it('puts a call on the clock only once the calls in front of it are answered', async () => {
    connected()
    // One the server is allowed to spend minutes on, and one ordinary call
    // sent right behind it. The server works through one socket's frames in
    // order, so the second has not been looked at yet.
    const slow = client.invoke('packages:action', 'local', 'upgrade')
    const behind = client.invoke('modules:list')
    let slowSettled = false
    let behindSettled = false
    void slow.then(
      () => {
        slowSettled = true
      },
      () => {
        slowSettled = true
      }
    )
    const outcome = behind.catch((error: unknown) => {
      behindSettled = true
      return error
    })

    await vi.advanceTimersByTimeAsync(RPC_INVOKE_TIMEOUT_MS + 60_000)

    // Failing it here would report a failure for a call the server has not
    // even started, and throw away its answer when it arrives.
    expect(slowSettled).toBe(false)
    expect(behindSettled).toBe(false)

    sockets()[0].onmessage?.({
      data: JSON.stringify({ kind: 'result', id: 1, value: { ok: true } })
    })
    await expect(slow).resolves.toEqual({ ok: true })

    // Now it is the one the server is working on, so now it is on the clock.
    await vi.advanceTimersByTimeAsync(RPC_INVOKE_TIMEOUT_MS + 1)
    expect(await outcome).toMatchObject({ code: 'TIMEOUT' })
  })

  it('does not fail a call that is still waiting for a socket to come back', async () => {
    void client.connect()
    sockets()[0].accept()
    sockets()[0].drop(1006)
    // A reconnect attempt exists, but its handshake never completes - a proxy
    // holding the upgrade, or a connect into a black hole.
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets()).toHaveLength(2)

    const pending = client.invoke('settings:patch', { density: 'high' })
    let settled = false
    const outcome = pending.catch((error: unknown) => {
      settled = true
      return error
    })

    await vi.advanceTimersByTimeAsync(RPC_INVOKE_TIMEOUT_MS + 1)

    // It has not been sent, so nothing has had the chance to answer it.
    // Failing it here reports a failure for a change that then goes out - and
    // is applied - the moment the socket comes back.
    expect(sockets()[1].sent).toEqual([])
    expect(settled).toBe(false)

    sockets()[1].accept()
    expect(sockets()[1].sent).toHaveLength(1)

    // Now it is in front of the server, so now it is on the clock.
    await vi.advanceTimersByTimeAsync(RPC_INVOKE_TIMEOUT_MS + 1)
    expect(await outcome).toMatchObject({ code: 'TIMEOUT' })
  })

  it('fails a call made after the session ended instead of parking it', async () => {
    connected()
    // The server closed with 4401, or the user signed out: the client stops
    // reconnecting, so nothing will ever open a socket for what follows.
    sockets()[0].drop(4401, 'session expired')

    const pending = client.invoke('history:stats')
    const outcome = pending.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)

    // A dashboard's pollers each get one more tick in before the login screen
    // replaces them; parking those would leave them pending for the life of
    // the page, and queue them for replay into the next login.
    expect(await outcome).toMatchObject({ code: 'UNAUTHORIZED' })
    await vi.advanceTimersByTimeAsync(RPC_LONG_INVOKE_TIMEOUT_MS)
    expect(sockets()).toHaveLength(1)
  })

  it('drops the deadline as soon as the answer arrives', async () => {
    connected()
    const pending = client.invoke<number>('history:stats')

    sockets()[0].onmessage?.({ data: JSON.stringify({ kind: 'result', id: 1, value: 7 }) })

    await expect(pending).resolves.toBe(7)
    // Nothing left ticking for a call that is done.
    expect(vi.getTimerCount()).toBe(0)
  })
})
