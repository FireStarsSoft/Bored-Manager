import type { IncomingMessage } from 'http'
import type { Duplex } from 'stream'
import type { WebSocketServer } from 'ws'
import { SESSION_COOKIE } from './auth'
import { closeUnauthorizedUpgrade } from './rpc'
import { requestHostAllowed, requestOriginAllowed, type RequestSecurity } from './security'

/**
 * The gate every WebSocket goes through before it exists.
 *
 * The socket carries every call the UI makes, so it is refused for exactly the
 * reasons /api is, and in the same order: a server on its way down, a Host
 * nobody vouched for, a path that is not /ws, another origin, and finally a
 * session that is missing or stale. The order is the point - the checks that
 * mean "this request is not for this server" answer with a raw HTTP refusal
 * and never reach the session store, so an unauthenticated stranger cannot
 * make the server read from disk.
 *
 * Split out of index.ts so it can be driven by a test against a real HTTP
 * server: index.ts starts listening, writes a pid file and boots the module
 * host the moment it is imported.
 */
export interface UpgradeSession {
  username: string | null
  authVersion: number | null
  sid: string | null
}

export interface UpgradeGateDeps {
  wss: WebSocketServer
  security: RequestSecurity
  /** Refuse everything once the process has begun shutting down. */
  isClosing: () => boolean
  /** Whether a login is required right now - the setting can change while the server runs. */
  authRequired: () => boolean
  readSession: (req: IncomingMessage) => Promise<UpgradeSession>
  isAuthenticated: (found: UpgradeSession) => boolean
  /** A cookie pointing at a session that is no longer good is worth nothing; drop the record. */
  revokeSession: (sid: string) => void
  log: (message: string) => void
}

function refuse(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

export function createUpgradeGate(
  deps: UpgradeGateDeps
): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, socket, head) => {
    if (deps.isClosing()) {
      refuse(socket, '503 Service Unavailable')
      return
    }
    if (!requestHostAllowed(req, deps.security.allowedHosts)) {
      refuse(socket, '421 Misdirected Request')
      deps.log('rejected a WebSocket upgrade with an untrusted Host')
      return
    }
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch {
      refuse(socket, '400 Bad Request')
      return
    }
    if (pathname !== '/ws') {
      socket.destroy()
      return
    }
    void (async () => {
      if (!requestOriginAllowed(req, deps.security)) {
        refuse(socket, '403 Forbidden')
        deps.log('rejected a WebSocket upgrade from another origin')
        return
      }
      // The socket carries every call the UI makes, so it is gated exactly like
      // /api is: no valid session while a login is required means no socket.
      const found = await deps.readSession(req)
      if (deps.authRequired() && !deps.isAuthenticated(found)) {
        if (found.sid) deps.revokeSession(found.sid)
        // Deliberately not a raw 401. A browser learns nothing about a handshake
        // that never completed - it sees close 1006, the same code a pulled
        // cable produces - so the page reconnected every few seconds behind
        // "Reconnecting to the server..." forever while the real answer was "log
        // in again". That is the window between the session going stale (idle
        // expiry, an app update that did not carry data/sessions over, the
        // account deleted) and the browser noticing, and it lasts until someone
        // reloads by hand. Completing the handshake and closing with 4401 is the
        // code ws-client already acts on, and it carries the wording the login
        // notice shows. The origin and Host rejections above stay raw: a request
        // from somewhere else is not owed a WebSocket at all.
        const hadSessionCookie = (req.headers.cookie ?? '')
          .split(';')
          .some((cookie) => cookie.trim().startsWith(`${SESSION_COOKIE}=`))
        const reason = closeUnauthorizedUpgrade(deps.wss, req, socket, head, hadSessionCookie)
        deps.log(`rejected a WebSocket upgrade without a valid session (${reason})`)
        return
      }
      deps.wss.handleUpgrade(req, socket, head, (ws) =>
        deps.wss.emit('connection', ws, req, found)
      )
    })().catch((error) => {
      deps.log(`failed to authorize a WebSocket upgrade: ${String(error)}`)
      try {
        refuse(socket, '500 Internal Server Error')
      } catch {
        // The peer may already have gone away.
      }
    })
  }
}
