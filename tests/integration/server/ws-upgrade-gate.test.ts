import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { createUpgradeGate, type UpgradeSession } from '../../../server/ws-upgrade'

/**
 * The gate every WebSocket goes through, driven end to end over a real socket.
 *
 * The individual predicates have their own tests (security.test.ts); what is
 * only true of the wiring is the *order*, and that is the part that carries
 * the security. Everything that means "this request is not for this server" -
 * a Host nobody vouched for, another origin - is refused before the session
 * store is ever read, so an anonymous stranger cannot make the server touch
 * disk. And a session that is merely stale is refused differently on purpose:
 * a completed handshake closed with 4401, because a raw 401 reaches the
 * browser as 1006 and it reconnects behind "Reconnecting to the server..."
 * forever instead of asking anyone to log in.
 */

interface GateOptions {
  closing?: boolean
  authRequired?: boolean
  session?: UpgradeSession
  allowedHosts?: string[]
}

const ANONYMOUS: UpgradeSession = { username: null, authVersion: null, sid: null }

/** Everything the gate did that is not visible from the client's end. */
interface Harness {
  port: number
  logs: string[]
  sessionReads: number
  revoked: string[]
  connections: number
}

describe('the WebSocket upgrade gate', () => {
  let server: Server | null = null

  afterEach(async () => {
    const current = server
    server = null
    if (current) await new Promise<void>((resolve) => current.close(() => resolve()))
  })

  async function listening(options: GateOptions = {}): Promise<Harness> {
    const wss = new WebSocketServer({ noServer: true })
    const harness: Harness = { port: 0, logs: [], sessionReads: 0, revoked: [], connections: 0 }
    wss.on('connection', (ws) => {
      harness.connections += 1
      ws.close()
    })
    const gate = createUpgradeGate({
      wss,
      security: { allowedHosts: new Set(options.allowedHosts ?? ['127.0.0.1', 'localhost']) },
      isClosing: () => options.closing ?? false,
      authRequired: () => options.authRequired ?? false,
      readSession: async () => {
        harness.sessionReads += 1
        return options.session ?? ANONYMOUS
      },
      isAuthenticated: (found) => found.username !== null,
      revokeSession: (sid) => harness.revoked.push(sid),
      log: (message) => harness.logs.push(message)
    })
    const http = createServer((_req, res) => res.end())
    server = http
    http.on('upgrade', gate)
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    harness.port = (http.address() as AddressInfo).port
    return harness
  }

  /**
   * The client only ever learns a close code, so a refusal is either a raw
   * HTTP status carried on the `error` (the handshake never completed) or a
   * close frame. Both are reported here, which is exactly the distinction the
   * gate is making.
   */
  function attempt(
    harness: Harness,
    path = '/ws',
    headers: Record<string, string> = {}
  ): Promise<{ error?: string; code?: number; reason?: string }> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${harness.port}${path}`, { headers })
      const timer = setTimeout(() => reject(new Error('nothing happened within the timeout')), 10_000)
      let failure: string | undefined
      socket.on('error', (error) => {
        failure = error.message
      })
      socket.on('close', (code, reason) => {
        clearTimeout(timer)
        resolve({ error: failure, code, reason: reason.toString() })
      })
    })
  }

  it('lets a request with a trusted Host through when no login is required', async () => {
    const harness = await listening()

    const result = await attempt(harness)

    expect(result.error).toBeUndefined()
    expect(harness.connections).toBe(1)
    expect(harness.logs).toEqual([])
  })

  it('refuses everything with 503 once the server is shutting down', async () => {
    const harness = await listening({ closing: true })

    const result = await attempt(harness)

    expect(result.error).toContain('503')
    expect(harness.connections).toBe(0)
    expect(harness.sessionReads).toBe(0)
  })

  /**
   * A Host header the server does not answer to is a DNS-rebinding attempt or
   * a misrouted proxy. Neither is owed a socket, and neither should cost a
   * session lookup.
   */
  it('refuses an untrusted Host with 421, without reading a session', async () => {
    const harness = await listening({ allowedHosts: ['bored.example'] })

    const result = await attempt(harness)

    expect(result.error).toContain('421')
    expect(harness.sessionReads).toBe(0)
    expect(harness.logs).toEqual(['rejected a WebSocket upgrade with an untrusted Host'])
  })

  it('refuses a cross-origin upgrade with 403, without reading a session', async () => {
    const harness = await listening()

    const result = await attempt(harness, '/ws', { origin: 'http://evil.example' })

    expect(result.error).toContain('403')
    expect(harness.sessionReads).toBe(0)
    expect(harness.logs).toEqual(['rejected a WebSocket upgrade from another origin'])
  })

  it('drops an upgrade for any path other than /ws', async () => {
    const harness = await listening()

    const result = await attempt(harness, '/admin')

    expect(harness.connections).toBe(0)
    expect(harness.sessionReads).toBe(0)
    expect(result.code).toBe(1006)
  })

  /**
   * The Host and origin checks come first precisely so that this one - the only
   * check that touches the session store - is reached by requests that at least
   * claim to be this server's own page.
   */
  it('reads the session only once the request has cleared Host, path and origin', async () => {
    const harness = await listening({ authRequired: true, session: ANONYMOUS })

    const result = await attempt(harness)

    expect(harness.sessionReads).toBe(1)
    expect(result).toMatchObject({ code: 4401, reason: 'login required' })
  })

  it('closes with 4401 "session expired" when a session cookie was presented, and revokes it', async () => {
    const harness = await listening({
      authRequired: true,
      session: { username: null, authVersion: null, sid: 'sid-from-a-stale-cookie' }
    })

    const result = await attempt(harness, '/ws', { cookie: 'bm.sid=s%3Aold-session' })

    expect(result).toMatchObject({ code: 4401, reason: 'session expired' })
    expect(harness.revoked).toEqual(['sid-from-a-stale-cookie'])
    expect(harness.logs).toEqual([
      'rejected a WebSocket upgrade without a valid session (session expired)'
    ])
  })

  /**
   * Some other cookie is not this server's session cookie, so the honest
   * answer is still "log in", not "your session expired".
   */
  it('does not read an unrelated cookie as a session that expired', async () => {
    const harness = await listening({ authRequired: true })

    const result = await attempt(harness, '/ws', { cookie: 'theme=dark; lang=vi' })

    expect(result).toMatchObject({ code: 4401, reason: 'login required' })
  })

  it('lets an authenticated session through and hands it to the connection', async () => {
    const harness = await listening({
      authRequired: true,
      session: { username: 'bored-admin', authVersion: 3, sid: 'sid-live' }
    })

    const result = await attempt(harness)

    expect(result.error).toBeUndefined()
    expect(harness.connections).toBe(1)
    expect(harness.revoked).toEqual([])
  })
})
