import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { closeUnauthorizedUpgrade } from '../../../server/rpc'

/**
 * What a browser is told when its session is no longer valid at upgrade time.
 *
 * The client can only ever see the close code (ws-client.ts), and a raw
 * `HTTP/1.1 401` produces none: the handshake never completes, so the page
 * gets 1006 - a pulled cable - and reconnects for as long as the tab is open.
 * This asserts the refusal arrives as 4401 with the wording the login notice
 * distinguishes, over a real socket rather than a stub.
 */
describe('an upgrade refused because the session is not valid', () => {
  let server: Server | null = null

  afterEach(async () => {
    const current = server
    server = null
    if (current) await new Promise<void>((resolve) => current.close(() => resolve()))
  })

  async function refusing(hadSessionCookie: boolean): Promise<number> {
    const wss = new WebSocketServer({ noServer: true })
    const http = createServer()
    server = http
    http.on('upgrade', (req, socket, head) => {
      closeUnauthorizedUpgrade(wss, req, socket, head, hadSessionCookie)
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    return (http.address() as AddressInfo).port
  }

  function closeOf(port: number): Promise<{ code: number; reason: string }> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`)
      const timer = setTimeout(() => reject(new Error('no close within the timeout')), 10_000)
      // An upgrade that is destroyed instead of completed surfaces here, which
      // is the failure this test exists to catch.
      socket.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      socket.on('close', (code, reason) => {
        clearTimeout(timer)
        resolve({ code, reason: reason.toString() })
      })
    })
  }

  /**
   * The wording follows the cookie, not the resolved username: once the session
   * record is gone, express-session answers with a fresh empty session, so the
   * username is null in exactly the case that deserves "session expired".
   */
  it('tells a browser that presented a session cookie that its session expired', async () => {
    const port = await refusing(true)

    await expect(closeOf(port)).resolves.toEqual({ code: 4401, reason: 'session expired' })
  })

  it('tells a browser with no session cookie that a login is required', async () => {
    const port = await refusing(false)

    await expect(closeOf(port)).resolves.toEqual({ code: 4401, reason: 'login required' })
  })
})
