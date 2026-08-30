import type { RequestHandler } from 'express'
import type { IncomingMessage } from 'http'
import { createServer } from 'http'
import { join } from 'path'
import { WebSocketServer, type WebSocket } from 'ws'
import { createSocketAuthorizer, isAuthenticatedSession } from './auth'
import { internalErrorDetail } from './errors'
import { applyHttpServerLimits, createHttpApp } from './http'
import { cleanClose, currentSettings, modulesHost, registerRpc, updaterService } from './ipc'
import {
  acquirePidFile,
  launchDetachedReplacement,
  RequestTracker,
  withinDeadline
} from './lifecycle'
import { log, startLogSession } from './log'
import { RPC_LIMITS, RpcRouter } from './rpc'
import { deriveAllowedHostnames } from './security'
import { currentModuleAttribution } from './services/module-attribution'
import { appRoot, appVersion, dataDir, hardenDataPermissions } from './services/store'
import { ensureDefaultAdmin } from './services/users'
import { createUpgradeGate } from './ws-upgrade'
import { isOpenBind, SETTINGS_VERSION } from '@shared/types'

/**
 * The Bored Manager server: one Express app for the built renderer and the
 * few /api routes, one WebSocket endpoint (/ws) carrying the RPC that used to
 * be Electron IPC. Every browser on the network talks to this one process.
 */

const HEARTBEAT_MS = 30_000

// `unlock` is its own entry (server/unlock.ts, built to out/server/unlock.mjs)
// so clearing a login lockout doesn't need to load this whole module graph.

const root = appRoot()
startLogSession()
ensureDefaultAdmin()
hardenDataPermissions()

const pidLease = acquirePidFile(join(dataDir(), 'server.pid'))

// Set by systemd on every unit it starts - the one reliable way to tell a
// supervised run (Restart=on-failure brings the process back on its own)
// from one started by hand or by the CLI's own `start`, where nothing will.
const supervised = !!process.env['INVOCATION_ID']

/** `--port 9999 --host 127.0.0.1`, the only flags the server takes. */
function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : undefined
}

function port(): number {
  const raw = flag('port') ?? process.env['BM_PORT']
  const value = Number.parseInt(raw ?? '', 10)
  if (Number.isInteger(value) && value > 0 && value < 65536) return value
  return currentSettings().server.port
}

function host(): string {
  return flag('host') ?? process.env['BM_HOST'] ?? currentSettings().server.host
}

const buildTime = typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : 'unknown'
/**
 * What this server calls itself, and it has to be the same answer `app:info`
 * gives: the renderer compares `push:hello`'s version against the one built
 * into its own bundle and reloads the tab when they differ, because a mismatch
 * means the server was updated or restarted under it.
 *
 * `__APP_VERSION__` only exists in a bundled build. Under `tsx` it does not, so
 * the literal 'dev' that used to stand in here disagreed with the renderer's
 * baked-in package version on every single hello - and the tab reloaded, hello'd
 * again, and reloaded again, for as long as it was open. Reading package.json is
 * what `appVersion()` already does for `app:info`, so both now say the same
 * thing whichever way the server was started.
 */
const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : appVersion()
log(
  `starting Bored Manager ${version} (build ${buildTime}, node ${process.versions.node}, ` +
    `${process.platform} ${process.arch}, root ${root})`
)

const router = new RpcRouter(log)
const listenPort = port()
const listenHost = host()
const startupServerSettings = {
  ...currentSettings().server,
  port: listenPort,
  host: listenHost
}
const requestSecurity = {
  allowedHosts: deriveAllowedHostnames(startupServerSettings),
  devMode: process.env.BM_DEV === '1'
}
const requestTracker = new RequestTracker()
const { app, api, session: sessionMiddleware, sessions, sessionIdleMs } = createHttpApp(
  root,
  currentSettings,
  { security: requestSecurity, requestTracker, logger: log }
)
const server = createServer(app)
applyHttpServerLimits(server)
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: RPC_LIMITS.maxPayload,
  perMessageDeflate: false
})

// A socket that stopped answering pings is gone even when TCP has not noticed;
// without this a laptop that was closed mid-session would hold pollers open.
const alive = new WeakSet<WebSocket>()

/**
 * Who an upgrade request is, according to its session cookie. The session
 * middleware is written for Express, but it only reads the cookie and loads
 * from the store - an upgrade never sends a response body, so a bare object
 * stands in for the one it would write to.
 */
function readSession(req: IncomingMessage): Promise<{
  username: string | null
  authVersion: number | null
  sid: string | null
}> {
  return new Promise((resolve) => {
    const request = req as unknown as Parameters<RequestHandler>[0]
    const response = {} as Parameters<RequestHandler>[1]
    sessionMiddleware(request, response, () =>
      resolve({
        username: request.session?.username ?? null,
        authVersion: request.session?.authVersion ?? null,
        sid: request.sessionID ?? null
      })
    )
  })
}

// Idle expiry over the socket, the WebSocket's half of `rolling`.
router.authorize = createSocketAuthorizer(currentSettings, sessions, sessionIdleMs)

let closing = false
server.on(
  'upgrade',
  createUpgradeGate({
    wss,
    security: requestSecurity,
    isClosing: () => closing,
    authRequired: () => currentSettings().auth.enabled,
    readSession,
    isAuthenticated: isAuthenticatedSession,
    revokeSession: (sid) => void sessions.revokeSession(sid).catch(() => {}),
    log
  })
)

wss.on(
  'connection',
  (
    ws,
    _req,
    found?: { username: string | null; authVersion: number | null; sid: string | null }
  ) => {
    const client = router.attach(ws)
    client.username = found?.username ?? null
    client.sessionId = found?.sid ?? null
    // Sent before anything else on this socket - the client needs its clock
    // offset (see HelloPayload) before any age/duration it renders can trust
    // a server-issued timestamp.
    client.send('push:hello', { version, buildTime, settingsVersion: SETTINGS_VERSION, now: Date.now() })
    // Every browser that reconnects while the last update/restart's result is
    // still unacknowledged gets to see it, not just whichever one asks first.
    const pendingUpdateResult = updaterService.getPendingResult()
    if (pendingUpdateResult) client.send('push:update-result', pendingUpdateResult)
    // What a module said while nobody was here. A toast is gone in seconds,
    // which is fine for "you did that" and useless for "your rack went
    // critical at three in the morning" - so the backlog arrives as its own
    // event rather than as a burst of toasts nobody asked for.
    const missedNotices = modulesHost.recentNotices()
    if (missedNotices.length > 0) client.send('push:module-notices', missedNotices)
    alive.add(ws)
    ws.on('pong', () => alive.add(ws))
    log(`client ${client.id} connected (${wss.clients.size} total)`)
    // ws has already dropped the socket from wss.clients by the time this fires.
    ws.on('close', () => log(`client ${client.id} disconnected (${wss.clients.size} left)`))
  }
)

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.has(ws)) {
      ws.terminate()
      continue
    }
    alive.delete(ws)
    ws.ping()
  }
}, HEARTBEAT_MS)
heartbeat.unref()

router.registerHandler('app:ping', () => 'pong')
registerRpc(router, api, sessions, restart)

let shutdownPromise: Promise<void> | null = null

function closeHttpListener(): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    server.close((error) => {
      if (error) log(`HTTP close reported: ${internalErrorDetail(error)}`)
      resolve()
    })
    server.closeIdleConnections?.()
  })
}

function closeWebSockets(): Promise<void> {
  return new Promise((resolve) => {
    router.closeAll(1001, 'server shutting down')
    try {
      wss.close((error) => {
        if (error) log(`WebSocket close reported: ${internalErrorDetail(error)}`)
        resolve()
      })
    } catch (error) {
      log(`WebSocket close failed: ${internalErrorDetail(error)}`)
      resolve()
    }
  })
}

function requestShutdown(
  reason: string,
  requestedCode: number,
  afterRelease?: () => Promise<void>
): Promise<void> {
  if (requestedCode !== 0) process.exitCode = requestedCode
  if (shutdownPromise) return shutdownPromise
  closing = true
  log(`${reason} - stopping new work and draining clients`)
  clearInterval(heartbeat)
  requestTracker.stopAccepting()
  router.stopAccepting()
  const httpClosed = closeHttpListener()

  shutdownPromise = (async () => {
    try {
      const drained = await withinDeadline(
        Promise.all([router.drain(), requestTracker.drain()]),
        5_000
      )
      if (!drained) log('shutdown drain deadline reached; closing remaining clients')

      const socketsClosed = closeWebSockets()
      const networkClosed = await withinDeadline(
        Promise.all([httpClosed, socketsClosed]),
        2_000
      )
      if (!networkClosed) {
        log('network close deadline reached; terminating remaining connections')
        router.terminateAll()
        // A refused upgrade is a real WebSocket that was never handed to the
        // router, and an upgraded socket is no longer the HTTP server's to
        // close - so neither escalation above can reach one whose peer is
        // ignoring its close frame.
        for (const ws of wss.clients) ws.terminate()
        server.closeAllConnections?.()
      }

      const cleaned = await withinDeadline(
        cleanClose().catch((error) => {
          log(`clean close failed: ${internalErrorDetail(error)}`)
          throw error
        }),
        10_000
      )
      log(cleaned ? 'clean close done' : 'clean close deadline reached')
    } catch (error) {
      log(`shutdown failed: ${internalErrorDetail(error)}`)
      process.exitCode = process.exitCode || 1
    } finally {
      pidLease.release()
      // The replacement, if any, has to start after the PID file is gone -
      // see launchDetachedReplacement - and before this process actually
      // exits, or nothing would ever launch it.
      if (afterRelease) {
        try {
          await afterRelease()
        } catch (error) {
          log(`could not launch a replacement process: ${internalErrorDetail(error)}`)
        }
      }
      process.exit(process.exitCode || 0)
    }
  })()
  return shutdownPromise
}

/**
 * `app:restart`'s implementation. Systemd (or an equivalent launcher) gets a
 * Restart=on-failure exit, same as before this existed. Anything else has no
 * supervisor bringing the process back, so this process launches its own
 * replacement before going down instead. The 200ms delay in both branches
 * gives the RPC response to the `app:restart` call itself time to reach the
 * browser before the socket carrying it starts closing.
 */
function restart(): void {
  if (supervised) {
    setTimeout(() => {
      process.exitCode = 1
      process.kill(process.pid, 'SIGTERM')
    }, 200)
    return
  }
  setTimeout(() => {
    void requestShutdown('restart requested from the WebUI (unsupervised)', 0, () =>
      launchDetachedReplacement(root, join(dataDir(), 'app.log'))
    )
  }, 200)
}

process.on('uncaughtException', (error) => {
  log(`FATAL uncaughtException: ${internalErrorDetail(error)}`)
  void requestShutdown('fatal uncaught exception', 1)
})

/**
 * A rejected promise nobody awaited is logged, not fatal.
 *
 * Modules run inside this process, and a module's fire-and-forget work (a
 * fleet job still resolving, a slow refresh in flight) can reject long after
 * the module was switched off - most often because its context was revoked.
 * Taking the server down for that means one browser tab disabling a module
 * disconnects every machine, closes every terminal and drops every other
 * user. The rejection is a bug in whoever forgot the `.catch`, and the log
 * line is how it gets found; the process staying up is how everyone else
 * keeps working. `uncaughtException` above stays fatal: that one really can
 * leave the process in an unknown state.
 *
 * Registering this listener also disables Node's default `--unhandled-
 * rejections=throw`, which would otherwise route the same rejection into
 * uncaughtException and shut down anyway.
 */
process.on('unhandledRejection', (reason) => {
  // The attribution rides the promise chain (AsyncLocalStorage), so a module
  // that leaked this rejection is named even though its stack is long gone.
  const owner = currentModuleAttribution()
  log(
    `unhandledRejection (ignored, but somebody forgot a catch)${
      owner ? ` - leaked by module ${owner}` : ''
    }: ${internalErrorDetail(reason)}`
  )
})

server.listen(listenPort, listenHost, () => {
  log(`listening on http://${listenHost}:${listenPort}`)
  if (isOpenBind(listenHost) && !currentSettings().auth.enabled) {
    log(
      'WARNING: login is off and the server is bound to every interface - ' +
        'anyone who can reach this address has full access. Enable login in Settings, ' +
        'or bind 127.0.0.1.'
    )
  }
})
server.on('error', (err) => {
  log(`FATAL server error: ${internalErrorDetail(err)}`)
  void requestShutdown('server error', 1)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    const code =
      typeof process.exitCode === 'number'
        ? process.exitCode
        : Number.parseInt(process.exitCode ?? '', 10) || 0
    void requestShutdown(`received ${signal}`, code)
  })
}
