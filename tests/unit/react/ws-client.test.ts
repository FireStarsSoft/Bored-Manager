// @vitest-environment jsdom

/**
 * The transport's own state machine, driven through a socket the test opens,
 * drops and answers by hand. Everything here is about the gaps a real browser
 * leaves between asking and being told: close() returns long before the close
 * event arrives, a reconnect is a timer rather than a call, and a session that
 * ends while another is starting produces both in the same turn.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isTransportNoise, RpcClientError, WS_UNAUTHORIZED, WsClient } from '@/lib/ws-client'
import { createWsApi } from '@/lib/ws-api'
import {
  validateHistoryQuery,
  validatePackageAction,
  validateTerminalCreate
} from '../../../server/rpc-validation'

class FakeSocket {
  static readonly opened: FakeSocket[] = []

  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null
  onerror: (() => void) | null = null
  readonly sent: string[] = []
  readonly closes: Array<{ code: number; reason: string }> = []

  constructor(readonly url: string) {
    FakeSocket.opened.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  // Asking to close is not the same as being closed - see drop().
  close(code = 1000, reason = ''): void {
    this.closes.push({ code, reason })
  }

  // ---------- what the network does, when a test says so ----------

  accept(): void {
    this.onopen?.()
  }

  drop(code = 1006, reason = ''): void {
    this.onclose?.({ code, reason })
  }

  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  frames(): unknown[] {
    return this.sent.map((text) => JSON.parse(text) as unknown)
  }
}

const opened = (index: number): FakeSocket => {
  const socket = FakeSocket.opened[index]
  if (!socket) throw new Error(`no socket #${index} was opened`)
  return socket
}

/** Opens a client and gets its first socket accepted. */
const connected = async (): Promise<{ client: WsClient; socket: FakeSocket }> => {
  const client = new WsClient()
  const waiter = client.connect()
  const socket = opened(0)
  socket.accept()
  await waiter
  return { client, socket }
}

beforeEach(() => {
  FakeSocket.opened.length = 0
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('WsClient connect', () => {
  it('hands a second caller the waiter the first one is already holding', async () => {
    const client = new WsClient()

    const first = client.connect()
    const second = client.connect()

    // One socket, not two - and, more to the point, one waiter.
    expect(FakeSocket.opened).toHaveLength(1)
    opened(0).accept()

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
  })
})

describe('WsClient session handover', () => {
  it('ignores a close that belongs to a socket it has already replaced', async () => {
    const { client } = await connected()
    const first = opened(0)
    // Captured while it was still this client's socket: a real close event can
    // already be on its way when disconnect() detaches the handler.
    const staleClose = first.onclose
    expect(staleClose).toBeTruthy()

    client.disconnect()
    // Detached on the way out, so a browser still holding the event has
    // nowhere to deliver it.
    expect(first.onclose).toBeNull()

    const again = client.connect()
    opened(1).accept()
    await again

    staleClose?.({ code: 1006, reason: '' })

    expect(client.state).toBe('open')
    client.send('ui:activeTab', 'overview')
    expect(opened(1).frames()).toContainEqual({
      kind: 'send',
      channel: 'ui:activeTab',
      args: ['overview']
    })
  })

  it('does not replay what the ended session never sent into the next one', async () => {
    const client = new WsClient()
    const first = client.connect()
    // Still connecting, so this waits in the outbox rather than going out.
    client.send('ui:activeTab', 'settings')
    expect(opened(0).sent).toEqual([])

    client.disconnect()
    const second = client.connect()
    opened(1).accept()
    await Promise.all([first, second])

    expect(opened(1).sent).toEqual([])
  })
})

describe('WsClient optional arguments', () => {
  const lastArgs = (socket: FakeSocket): unknown[] =>
    (socket.frames().at(-1) as { args: unknown[] }).args

  // JSON has no undefined: inside an array it is written as null, which the
  // server reads as a value somebody sent. Checked on the frame itself and
  // against the server's own validators, because each half is right alone.
  it('leaves an omitted trailing argument out of the frame', async () => {
    const { client, socket } = await connected()
    void client.invoke('a:call', 'one', undefined, undefined).catch(() => {})
    expect(lastArgs(socket)).toEqual(['one'])
    client.send('a:send', 'one', undefined)
    expect(lastArgs(socket)).toEqual(['one'])
    void client.invoke('a:call', undefined).catch(() => {})
    expect(lastArgs(socket)).toEqual([])
  })

  it('keeps null, falsy values and the position of a gap', async () => {
    const { client, socket } = await connected()
    client.send('ui:activeMachine', null)
    expect(lastArgs(socket)).toEqual([null])
    void client.invoke('a:call', undefined, 0, '', false).catch(() => {})
    expect(lastArgs(socket)).toEqual([null, 0, '', false])
  })

  it('sends calls without their optional value in a form the server accepts', async () => {
    const { client, socket } = await connected()
    const api = createWsApi(client)

    void api.terminals.create('m1', 'shell', 100, 30).catch(() => {})
    const [, preset, cols, rows, command] = lastArgs(socket)
    expect(validateTerminalCreate(preset, cols, rows, command)).toEqual(['shell', 100, 30, undefined])

    void api.packages.action('m1', 'upgradeAll').catch(() => {})
    const [, action, pkg] = lastArgs(socket)
    expect(validatePackageAction(action, pkg)).toEqual(['upgradeAll', undefined])

    void api.history.query('m1', 'system', 60).catch(() => {})
    const [, stream, windowSec, maxPoints] = lastArgs(socket)
    expect(validateHistoryQuery(stream, windowSec, maxPoints)[3]).toBe(600)

    // server/ipc.ts takes the saved connection as it is only when this is absent.
    void api.connection.reconnect('saved-1').catch(() => {})
    expect(lastArgs(socket)).toEqual(['saved-1'])
  })
})

describe('WsClient signing out', () => {
  it('fails a call in flight as signed out, which nobody needs a toast for', async () => {
    const { client } = await connected()
    const failed = client.invoke('term:create').catch((err: unknown) => err)
    client.disconnect()

    const err = await failed
    expect(err).toBeInstanceOf(RpcClientError)
    expect(isTransportNoise(err, client.state)).toBe(true)
  })
})

describe('WsClient while the server is away', () => {
  it('lets a scheduled reconnect keep its backoff instead of dialling per write', async () => {
    vi.useFakeTimers()
    const { client, socket } = await connected()

    socket.drop(1006, '')
    expect(client.state).toBe('closed')
    expect(FakeSocket.opened).toHaveLength(1)

    // What a page of interval-polled blocks does during a restart.
    client.send('ui:activeTab', 'overview')
    client.send('ui:activeMachine', 'alpha')
    expect(FakeSocket.opened).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeSocket.opened).toHaveLength(2)
    opened(1).accept()
    expect(opened(1).frames()).toHaveLength(2)
  })

  it('answers a call made during the outage once the socket is back', async () => {
    vi.useFakeTimers()
    const { client, socket } = await connected()
    socket.drop(1006, '')

    const pending = client.invoke<number>('history:stats')
    await vi.advanceTimersByTimeAsync(1000)
    const second = opened(1)
    second.accept()

    const sent = second.frames()[0] as { kind: string; id: number; channel: string }
    expect(sent).toMatchObject({ kind: 'invoke', channel: 'history:stats' })
    second.deliver({ kind: 'result', id: sent.id, value: 42 })

    await expect(pending).resolves.toBe(42)
  })
})

describe('WsClient after a 4401', () => {
  it('stops, says why once, and fails later calls straight away', async () => {
    vi.useFakeTimers()
    const { client, socket } = await connected()
    const reasons: string[] = []
    client.onUnauthorized = (reason) => reasons.push(reason)

    const inFlight = client.invoke('settings:get')
    socket.drop(WS_UNAUTHORIZED, 'login required')

    await expect(inFlight).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    expect(reasons).toEqual(['login required'])
    await expect(client.invoke('settings:get')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // No retry loop against a server that will only refuse again.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(FakeSocket.opened).toHaveLength(1)
  })
})

describe('isTransportNoise', () => {
  it('keeps the outage quiet and everything else audible', () => {
    const err = (code: string): RpcClientError => new RpcClientError('whatever', code)

    // The server said it is going away; the reconnect banner follows.
    expect(isTransportNoise(err('SERVER_SHUTTING_DOWN'), 'open')).toBe(true)
    // Signed out; the login screen is the answer.
    expect(isTransportNoise(err('UNAUTHORIZED'), 'open')).toBe(true)
    // A dropped socket, only while it is still down.
    expect(isTransportNoise(err('SOCKET_CLOSED'), 'closed')).toBe(true)
    expect(isTransportNoise(err('SOCKET_CLOSED'), 'connecting')).toBe(true)
    expect(isTransportNoise(err('SOCKET_CLOSED'), 'open')).toBe(false)
    // A real failure, whatever the socket is doing.
    expect(isTransportNoise(err('TIMEOUT'), 'closed')).toBe(false)
    expect(isTransportNoise(new Error('the disk is full'), 'closed')).toBe(false)
  })
})
