import { mkdirSync } from 'fs'
import type {
  AppSettings,
  ConnectionConfig,
  ConnectionResult,
  DetailPollingMode,
  HistoryPayload,
  HistoryStats,
  OkResult,
  RefreshSpeed,
  ServicesSnapshot
} from '@shared/types'
import { DEFAULT_USERNAME, REFRESH_INTERVAL_MS } from '@shared/types'
import { applySettingsPatch } from '@shared/app-settings'
import type { ModuleDirectory } from '@shared/modules'
import { MODULE_ARCHIVE_MAX_BYTES, OFFICIAL_MODULES } from '@shared/modules'
import { registerAuthRoutes, usernameOf } from './auth'
import { runCleanClose } from './clean-close'
import { PublicError, ValidationError, internalErrorDetail } from './errors'
import { HostKeyError } from './services/known-hosts'
import { MachinePool, savedConnectionIdFor, type MachineConfig, type MachineContext } from './machines'
import { registry } from './session-registry'
import type { HttpApi } from './http'
import { log } from './log'
import type { EventDelivery, RpcClient, RpcRouter } from './rpc'
import type { MutationResource } from './resource-coordinator'
import {
  validateActiveTab,
  validateBoolean,
  validateConnectionConfig,
  validateCurrentSettingsEnvelope,
  validateEnabledInput,
  validateHistoryQuery,
  validateHttpsUrl,
  validateMachineId,
  validateModuleId,
  validateModuleSource,
  validateOpaqueId,
  validatePackageAction,
  validatePackageQuery,
  validateSettingsPatch,
  validateSlowTarget,
  validateTerminalCreate,
  validateTerminalData,
  validateTerminalId,
  validateTerminalSize,
  validateTransactionId,
  validateUserPasswordInput
} from './rpc-validation'
import * as users from './services/users'
import { MetricsHistoryService, machineIdFor } from './services/history'
import { Poller } from './services/poller'
import { tracker as servicesTracker } from './services/services-tracker'
import { TerminalService } from './services/terminals'
import { UpdaterService } from './services/updater'
import { ModulesHost, moduleTabActive } from './services/modules-host'
import { ModuleInstallerService } from './services/module-installer'
import {
  readUpdateChecks,
  refreshUpdateChecks,
  type UpdateTarget
} from './services/module-updates'
import { attachChecks, mergeListings } from './services/official-modules'
import { getCatalog } from './services/registry'
import * as store from './services/store'
import type { SessionController } from './sessions'
import { PrivateUploadStaging } from './uploads'

let router: RpcRouter | null = null
let shuttingDown = false
const tearingDownMachines = new Set<string>()
let cleanClosePromise: Promise<void> | null = null

/**
 * One log block's stream, shared by every client currently watching it. A
 * `log` block with both `startMethod`/`stopMethod` routes through
 * `module:logs:start`/`module:logs:stop` instead of calling the module
 * directly (see LogBlock.tsx), so two browsers viewing the same stream attach
 * to the one already running rather than fighting over start/stop, and a
 * browser that vanishes without cleanup (closed tab, crash, lost network)
 * still releases its hold when its socket closes.
 */
interface LogHold {
  machineId: string
  moduleId: string
  stopMethod: string
  args: unknown[]
  clients: Set<RpcClient>
}
const logHolds = new Map<string, LogHold>()
const clientLogKeys = new Map<RpcClient, Set<string>>()

function logHoldKey(machineId: string, moduleId: string, stopMethod: string, args: unknown[]): string {
  return `${machineId}\u0000${moduleId}\u0000${stopMethod}\u0000${JSON.stringify(args)}`
}

function addLogHold(client: RpcClient, key: string, hold: LogHold): void {
  hold.clients.add(client)
  let keys = clientLogKeys.get(client)
  if (!keys) {
    keys = new Set()
    clientLogKeys.set(client, keys)
  }
  keys.add(key)
}

/** Drops one client's hold on a log stream; stops it for real only once nobody else is watching it. */
function releaseLogHold(client: RpcClient, key: string): void {
  const hold = logHolds.get(key)
  if (!hold) return
  hold.clients.delete(client)
  clientLogKeys.get(client)?.delete(key)
  if (hold.clients.size > 0) return
  logHolds.delete(key)
  try {
    void modulesHost.invokeMethod(hold.machineId, hold.moduleId, hold.stopMethod, hold.args)
  } catch (err) {
    log(`module:logs:stop ${hold.moduleId}.${hold.stopMethod}: ${internalErrorDetail(err)}`)
  }
}

function send(channel: string, payload: unknown, delivery?: EventDelivery): void {
  router?.broadcast(channel, payload, delivery)
}

/**
 * A push about one machine, to the browsers viewing it - and only to the ones
 * allowed to.
 *
 * `activeMachine` is set by the browser (`ui:activeMachine`), so matching on
 * it says which machine a client is *showing*, never which machines it may
 * use. Everything that goes through here is that machine's own business -
 * its metrics, the stdout of a root shell running a package action, whatever
 * its modules collected - so the audience is narrowed to the account that
 * opened it, exactly as `requireMachine` narrows the calls a client can make.
 * A machine no longer in the pool has no owner to check against and therefore
 * no audience beyond the case where there are no accounts to tell apart.
 */
function sendToMachine(
  machineId: string,
  channel: string,
  payload: unknown,
  delivery?: EventDelivery
): void {
  router?.broadcastToMachine(machineId, channel, payload, {
    ...delivery,
    to: (client) => mayReceiveMachine(client, machineId) && (delivery?.to?.(client) ?? true)
  })
}

/**
 * Whether anything about `machineId` may be written to this socket. The one
 * answer to that question - every path that puts a machine's data on a socket
 * goes through here, so none of them can be the one that forgot.
 *
 * A machine that is not in the pool has no owner to check against and
 * therefore no audience, except where there are no accounts to tell apart.
 */
function mayReceiveMachine(client: RpcClient, machineId: string): boolean {
  const machine = machinePool.get(machineId)
  return machine ? mayReach(client, machine.owner) : !appSettings.auth.enabled
}

export const appHistory = new MetricsHistoryService('_app')

export const machinePool = new MachinePool({
  onSystem: (machineId, snapshot) => {
    machinePool.get(machineId)?.history.addSystem(snapshot)
    sendToMachine(machineId, 'push:system', { machineId, data: snapshot })
  },
  onTop: (machineId, snapshot) =>
    sendToMachine(machineId, 'push:top', { machineId, data: snapshot }),
  // Scoped to the browsers actually viewing that machine, like push:system.
  // A package action's output is a root shell's stdout on one target: there is
  // no reason for a browser looking at a different machine (or a different
  // account) to receive it, and it is the stream a sudo prompt would surface
  // in if anything ever echoed one.
  onPackageLog: (machineId, data) => sendToMachine(machineId, 'packages:log', { machineId, data }),
  onPackageState: (machineId, state) =>
    sendToMachine(machineId, 'packages:state', { machineId, data: state }),
  onBeforeSwap: (machine) => teardownMachine(machine),
  onLost: (machine) => {
    teardownMachine(machine)
    // The id is `user@host`: telling every account that alice's server just
    // dropped is the same disclosure push:conn-status is sent per socket to
    // avoid.
    send('push:conn-lost', { machineId: machine.id }, {
      // The machine is already out of the pool here, so its owner comes from
      // the context rather than from mayReceiveMachine's lookup.
      to: (client) => mayReach(client, machine.owner)
    })
    broadcastConnStatus()
    applyPollers()
  }
})

/** Latest reading of servicesPoller, for a freshly connected renderer (see metrics:history). */
let latestServices: ServicesSnapshot | null = null

/**
 * What Bored Manager itself is costing right now (see services-tracker.ts).
 * Runs on the same clock as the system stream - it is app-wide upkeep, not
 * tied to any one tab, so unlike topService it is not gated by detailPolling.
 * The tracker measures the server's own processes on the server's own host,
 * so it needs no target machine - only a reason to be running (applyPollers).
 */
const servicesPoller = new Poller('core:services', async () => {
  const snap = await servicesTracker.snapshot()
  latestServices = snap
  send('push:services', snap)
  appHistory.add('services', {
    t: snap.t,
    cpu: snap.totalCpu,
    mem: snap.totalMemBytes,
    count: snap.count
  })
})
/**
 * A terminal belongs to the server, not to a browser: every browser signed in
 * as the account that opened it sees the same shell, and one that opens the
 * page later catches up through `term:buffer`. It is not broadcast wider than
 * that - the output of a PTY is whatever somebody typed into a shell on their
 * own machine, passwords included.
 *
 * `seq` rides along so a browser doing both at once - subscribing here and
 * asking for the replay - can tell which of these events that replay already
 * contained, rather than printing a block of the shell's output twice.
 */
export const terminalService = new TerminalService(
  (id, data, owner, seq) => sendToOwner(owner, 'term:data', { id, data, seq }),
  (id, owner) => sendToOwner(owner, 'term:exit', { id }),
  (machineId) => machinePool.get(machineId)?.manager
)
export const updaterService = new UpdaterService((s) => send('push:update', s))

/**
 * The server-side half of every installed module. Its handlers are registered
 * and removed as modules are switched on and off, which is why it is given the
 * router's register/remove pair rather than importing them itself.
 */
export const modulesHost = new ModulesHost(
  appHistory,
  send,
  // A module method is invoked as `(machineId, ...args)`, so the same
  // ownership rule the core channels use applies here too: a module can do
  // anything on the machine it is given (install a runtime, kill a process),
  // which is not something another account gets to ask for.
  (channel, fn) =>
    router?.registerClientHandler(channel, (client, ...args: unknown[]) => {
      if (typeof args[0] === 'string') requireMachine(client, args[0])
      return fn(...args)
    }),
  (channel) => router?.removeHandler(channel),
  (msg) => log(`[modules] ${msg}`),
  // Must return the SAME object for the lifetime of a MachineContext: the
  // host compares runtimes by identity (see MachineContext.moduleRuntime in
  // machines.ts) to tell "still this machine" from "a replacement context
  // after reconnect". A fresh literal per call made every activation look
  // stale before it finished compiling, so no module ever went live.
  (machineId) => machinePool.get(machineId)?.moduleRuntime,
  () => machinePool.values().map((machine) => machine.id),
  sendToMachine
)

export const moduleInstaller = new ModuleInstallerService(
  modulesHost,
  (s) => send('push:modules', s),
  // Fires once every install, update, uninstall and rollback has finished.
  // The set of enabled modules is an input to `applyPollers` - the Overview's
  // top-consumers sweeps follow the Disk and Network modules - so a module
  // arriving or leaving has to re-run it, exactly like the enable toggle
  // does. Without this the core sweeps kept running for a module that was
  // just uninstalled (or stayed off for one just installed) until some
  // unrelated event - a tab switch, a settings write, a reconnect - happened
  // to call `applyPollers` again.
  () => {
    applyPollers()
    send('push:modules-list', modulesHost.list())
  },
  () => appSettings.update.repo
)

/**
 * A login can only be required while the default account has a password: there
 * is no reset flow, on purpose, so "required" plus "no password anywhere" locks
 * everyone out for good. `auth:setEnabled` refuses that outright; this is the
 * net under the other ways the same flag can be written - a whole-settings
 * write, an imported file, a hand-edited settings.json. Returns the settings
 * unchanged when there is nothing to correct.
 */
function withUsableAuth<T extends { auth?: AppSettings['auth'] }>(settings: T): T {
  if (settings.auth?.enabled !== true || users.hasPassword(DEFAULT_USERNAME)) return settings
  log(`"require login" switched off: "${DEFAULT_USERNAME}" has no password, so nobody could sign in`)
  return { ...settings, auth: { ...settings.auth, enabled: false } }
}

/**
 * store.saveSettings, with the guard above applied to the payload rather than
 * to the result - so an unusable "require login" never reaches the disk at all.
 */
function saveSettings(next: Partial<AppSettings>): AppSettings {
  return store.saveSettings(withUsableAuth(next))
}

/**
 * Everything that changes the settings goes through here, because every
 * browser is looking at the same document: without the push, a second tab
 * keeps its copy from whenever it loaded and reverts this change the next
 * time it saves anything at all.
 */
function commitSettings(next: Partial<AppSettings>): AppSettings {
  appSettings = saveSettings(next)
  appHistory.configure(appSettings.history)
  for (const machine of machinePool.values()) machine.history.configure(appSettings.history)
  send('push:settings', appSettings)
  return appSettings
}

/**
 * Settings the server only stores: nothing polls on them, no account sees
 * them, and the other browsers hear about them through push:settings like any
 * other write. A patch confined to these is safe to run while a module is
 * installing, which matters because dragging one Overview card is a settings
 * write - and it used to queue behind every module operation in the app.
 */
const PRESENTATION_SETTINGS = new Set([
  'settingsVersion',
  'theme',
  'density',
  'densityAutoDetected',
  'historyWindow',
  'overviewLayout'
])

/** Everything a settings write may reach when it is not one of the above. */
const SETTINGS_RESOURCES: readonly MutationResource[] = ['modules', 'settings', 'users']

/**
 * Runs on the raw RPC arguments, before validation, so it says "no" to
 * anything it does not recognise: a patch that is not a plain object, or is
 * empty, takes the full set and is rejected by the validator moments later.
 */
function presentationOnly(patch: unknown): boolean {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return false
  const keys = Object.keys(patch)
  return keys.length > 0 && keys.every((key) => PRESENTATION_SETTINGS.has(key))
}

function validatedSettings(value: unknown): AppSettings {
  const envelope = validateCurrentSettingsEnvelope(value)
  try {
    store.validateSettingsDocument(envelope)
  } catch (error) {
    throw new ValidationError(
      error instanceof Error ? error.message : 'Settings payload is invalid'
    )
  }
  return envelope as unknown as AppSettings
}

function serverSettingsChanged(
  before: AppSettings['server'],
  after: AppSettings['server']
): boolean {
  return (
    before.port !== after.port ||
    before.host !== after.host ||
    before.trustProxy !== after.trustProxy ||
    before.allowedHosts.length !== after.allowedHosts.length ||
    before.allowedHosts.some((host, index) => host !== after.allowedHosts[index])
  )
}

function rethrowUserMutation(error: unknown, username: string): never {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('already exists')) {
    throw new PublicError('CONFLICT', `"${username}" already exists`, 409)
  }
  if (message.includes('does not exist')) {
    throw new PublicError('NOT_FOUND', `"${username}" does not exist`, 404)
  }
  if (message.includes('cannot be deleted')) {
    throw new PublicError('CONFLICT', `"${username}" cannot be deleted`, 409)
  }
  throw error
}

/**
 * Close sockets that no longer have a current stored session. For the socket
 * that changed the setting, RpcRouter delays the close until its result frame
 * has been written.
 */
async function evictUnauthenticated(
  sessions: SessionController,
  except?: RpcClient
): Promise<void> {
  if (!appSettings.auth.enabled || !router) return
  for (const client of router.sockets()) {
    let valid = false
    if (client.sessionId && client.username) {
      try {
        const session = await sessions.get(client.sessionId)
        valid =
          session?.username === client.username &&
          users.sessionIsCurrent(client.username, session.authVersion)
      } catch {
        valid = false
      }
    }
    if (valid) continue
    if (client === except) client.closeAfterReply(4401, 'login required')
    else client.close(4401, 'login required')
  }
}

function closeSessionSockets(sessionId: string, reason: string): void {
  if (!router || !sessionId) return
  for (const client of router.sockets()) {
    if (client.sessionId === sessionId) client.close(4401, reason)
  }
}

/**
 * Close the sockets of every account other than the admin. Used when the
 * login is switched off, which changes who each socket acts as.
 */
function closeNonAdminSockets(reason: string, except?: RpcClient): void {
  if (!router) return
  for (const client of router.sockets()) {
    if (!client.username || client.username === DEFAULT_USERNAME) continue
    if (client === except) client.closeAfterReply(4401, reason)
    else client.close(4401, reason)
  }
}

/** Disconnect and tear down every machine one account still has in the pool. */
async function disconnectMachinesOf(username: string): Promise<void> {
  const machines = machinePool.values().filter((machine) => machine.owner === username)
  for (const machine of machines) {
    teardownMachine(machine)
    await machinePool.disconnect(machine.id)
    log(`machine ${machine.id} disconnected with the account that opened it`)
  }
  if (machines.length === 0) return
  if (!machinePool.anyConnected()) latestServices = null
  applyPollers()
  broadcastConnStatus()
}

function closeUserSockets(username: string, reason: string, except?: RpcClient): void {
  if (!router) return
  for (const client of router.sockets()) {
    if (client.username !== username) continue
    if (client === except) client.closeAfterReply(4401, reason)
    else client.close(4401, reason)
  }
}

let appSettings = withUsableAuth(store.loadSettings())

/** The settings the server is running on, for the parts outside this file. */
export function currentSettings(): AppSettings {
  return appSettings
}

/**
 * Which account a client acts as. With a login required that is whoever is
 * logged in on that socket; with auth off there is only the default account,
 * and everything (including the saved connections) belongs to it.
 */
function ownerOf(client: RpcClient): string {
  return usernameOf({ username: client.username ?? undefined }, appSettings.auth.enabled)
}

/**
 * Whether account `who` may see and drive machines opened by `owner`.
 *
 * With the login off there is one account, so everything is shared - that is
 * what "no login" means. With it on, a connection carries the credentials and
 * the sudo password of whoever opened it, so it stays theirs; `bored-admin`
 * (the account that cannot be deleted and administers the host) sees all of
 * them, because somebody has to be able to clean up after a deleted user.
 */
function mayReachOwner(who: string, owner: string): boolean {
  if (!appSettings.auth.enabled) return true
  return who === owner || who === DEFAULT_USERNAME
}

/** Same check for a live client, whose account still has to be looked up. */
function mayReach(client: RpcClient, owner: string): boolean {
  return mayReachOwner(ownerOf(client), owner)
}

/**
 * A connected machine `client` is allowed to use. Another account's machine
 * answers exactly like one that is not connected: with a login required, its
 * existence is not this client's business.
 */
function requireMachine(client: RpcClient, value: unknown): MachineContext {
  const id = validateMachineId(value)
  const machine = machinePool.get(id)
  if (!machine?.manager.connected || !mayReach(client, machine.owner)) {
    throw new PublicError('NOT_FOUND', `Machine "${id}" is not connected`, 404)
  }
  return machine
}

/** The pool as one client is allowed to see it. */
function machinesFor(client: RpcClient): ReturnType<typeof machinePool.list> {
  const visible = new Set(
    machinePool
      .values()
      .filter((machine) => mayReach(client, machine.owner))
      .map((machine) => machine.id)
  )
  return machinePool.list().filter((status) => visible.has(status.machineId))
}

/**
 * The machine list, per socket. It cannot be one broadcast: a MachineStatus
 * carries the host and the account it was opened with, and its id is
 * `user@host`, so there is no version of it that is safe to send to somebody
 * who may not use that machine.
 */
function broadcastConnStatus(): void {
  if (!router) return
  for (const client of router.sockets()) {
    client.send('push:conn-status', machinesFor(client))
  }
}

/**
 * Managing accounts is `bored-admin`'s, not everyone's. The model is still
 * flat - there are no roles - but "any account can reset the admin password,
 * delete other accounts and switch the login off" is not a flat model, it is
 * no model at all. With the login off there is only `bored-admin`, so nothing
 * changes there.
 */
function requireAdmin(client: RpcClient, action: string): void {
  if (!appSettings.auth.enabled || ownerOf(client) === DEFAULT_USERNAME) return
  throw new PublicError('UNAUTHORIZED', `only "${DEFAULT_USERNAME}" can ${action}`, 403)
}

/** Send to the sockets of one account (every socket when the login is off). */
function sendToOwner(owner: string, channel: string, payload: unknown): void {
  if (!router) return
  for (const client of router.sockets()) {
    if (mayReach(client, owner)) client.send(channel, payload)
  }
}

/**
 * Which tabs are open, across every connected browser. The heavy detail
 * collectors can be limited to "while their tab is open", and with several
 * clients that means "while at least one client has it open" - so the set is
 * read from the router rather than kept as a single value here.
 */
function activeTabsByMachine(): Map<string, Set<string>> {
  return router?.activeTabsByMachine() ?? new Map<string, Set<string>>()
}

const SETTINGS_UPLOAD_MAX = 2 * 1024 * 1024
export const uploadStaging = new PrivateUploadStaging(4)
const settingsUpload = uploadStaging.singleFile(SETTINGS_UPLOAD_MAX)
const moduleUpload = uploadStaging.singleFile(MODULE_ARCHIVE_MAX_BYTES)
const updateUpload = uploadStaging.singleFile(300 * 1024 * 1024)

/**
 * Start or stop everything that polls, from the current settings, connection
 * and visible tab. The app owns three collectors (the system stream, the
 * Overview's top consumers, and the services tracker); every other one
 * belongs to a module, so the rest of the work is handed to the host.
 */
function stopCorePollers(machine?: MachineContext): void {
  const machines = machine ? [machine] : machinePool.values()
  for (const target of machines) {
    target.systemMetrics.poller.stop()
    target.topService.poller.stop()
  }
  servicesPoller.stop()
}

function applyPollers(): void {
  if (shuttingDown) {
    stopCorePollers()
    return
  }

  const tabs = activeTabsByMachine()
  const ms = (speed: RefreshSpeed): number => REFRESH_INTERVAL_MS[speed]
  const c = appSettings.collectors
  appHistory.configure(appSettings.history)
  modulesHost.configure(appSettings, tabs)
  modulesHost.resume()
  for (const machine of machinePool.values()) {
    if (tearingDownMachines.has(machine.id)) continue
    modulesHost.resumeMachine(machine.id)
    machine.history.configure(appSettings.history)
    machine.systemMetrics.configure(c)
    // These two sweeps only feed cards supplied by their corresponding module.
    machine.topService.configure({
      perProcessIo: modulesHost.isEnabled('disk'),
      perProcessNet: modulesHost.isEnabled('network')
    })
    if (
      machine.systemMetrics.hasEnabledSections() &&
      ms(appSettings.refresh.system) > 0
    ) {
      machine.systemMetrics.poller.start(ms(appSettings.refresh.system))
    } else {
      machine.systemMetrics.poller.stop()
    }
    const machineTabs = tabs.get(machine.id) ?? new Set<string>()
    const detailOn = (mode: DetailPollingMode, tab: string): boolean =>
      mode === 'always' || (mode === 'tab' && moduleTabActive(machineTabs, tab))
    if (
      detailOn(appSettings.detailPolling.overviewTop, 'overview') &&
      ms(appSettings.refresh.processes) > 0
    ) {
      machine.topService.poller.start(ms(appSettings.refresh.processes))
    } else {
      machine.topService.poller.stop()
      // Otherwise `metrics:history` keeps answering with whatever this
      // collector last measured, and a client that reconnects or switches to
      // this machine sees processes that may not even be running any more.
      machine.topService.reset()
    }
  }
  void modulesHost
    .apply()
    .catch((error) => log(`module lifecycle apply failed: ${internalErrorDetail(error)}`))

  // App upkeep is global and only needs one poller while at least one target is live.
  if (machinePool.anyConnected() && ms(appSettings.refresh.system) > 0) {
    servicesPoller.start(ms(appSettings.refresh.system))
  } else {
    servicesPoller.stop()
  }
}

function teardownMachine(
  machine: MachineContext,
  options: { terminals?: boolean; history?: boolean } = {}
): void {
  if (tearingDownMachines.has(machine.id)) return
  tearingDownMachines.add(machine.id)
  const run = (label: string, action: () => void): void => {
    try {
      action()
    } catch (error) {
      log(`machine ${machine.id} teardown ${label} failed: ${internalErrorDetail(error)}`)
    }
  }
  try {
    run('core poller stop', () => stopCorePollers(machine))
    run('package action stop', () => machine.packagesService.cancelAction())
    run('module stop', () => modulesHost.suspendMachine(machine.id))
    if (options.history !== false) {
      run('history flush', () => machine.history.close())
    }
    if (options.terminals !== false) run('terminal stop', () => terminalService.disposeMachine(machine.id))
    run('system reset', () => machine.systemMetrics.reset())
    run('top reset', () => machine.topService.reset())
    run('packages reset', () => machine.packagesService.reset())
    run('module reset', () => modulesHost.resetAll(machine.id))
  } finally {
    tearingDownMachines.delete(machine.id)
  }
}

export function registerRpc(
  rpc: RpcRouter,
  api: HttpApi,
  sessions: SessionController,
  restart: () => void = () => {
    // Fallback used by callers (mainly tests) that do not care about restart
    // semantics: same exitCode+SIGTERM trick server/index.ts uses when it is
    // running under systemd.
    process.exitCode = 1
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 200)
  }
): void {
  router = rpc
  registerAuthRoutes(api, currentSettings, {
    closeSession: (sid) => closeSessionSockets(sid, 'logged out')
  })
  // Before accounts existed there was one connection list for the machine; it
  // becomes the default account's.
  const moved = store.migrateLegacyConnections()
  if (moved) log(`moved the saved connections to ${moved}`)
  appHistory.configure(appSettings.history)
  // A settings file written before modules existed carries a switch per
  // feature; a feature the user had turned off becomes a disabled module.
  // Recovery reports what it could not finish on the install state (see
  // recoverPendingTransactions), and anything that still escapes it must not
  // be the reason the server never reaches server.listen().
  try {
    moduleInstaller.recoverPendingTransactions()
  } catch (error) {
    log(`interrupted module operations could not be recovered: ${internalErrorDetail(error)}`)
  }
  modulesHost.init(store.takeLegacyDisabledModules())
  modulesHost.configure(appSettings, activeTabsByMachine())
  applyPollers()

  // The last browser showing a tab just went away, so whatever was collecting
  // for it has nobody left to collect for.
  rpc.onClose = (client) => {
    log(
      `client ${client.id} left (machine ${client.activeMachine ?? 'none'}, tab ${client.activeTab ?? 'none'})`
    )
    // A browser that vanished without ever sending module:logs:stop (closed
    // tab, crash, lost network) must not leave its log holds running forever.
    for (const key of clientLogKeys.get(client) ?? []) releaseLogHold(client, key)
    clientLogKeys.delete(client)
    applyPollers()
  }

  // ---------- Connection ----------

  /** What reconnectOnStart needs to redial this machine next time the server boots. */
  const lastMachineFromConfig = (config: MachineConfig): store.LastMachine =>
    config.mode === 'local'
      ? { mode: 'local' }
      : { mode: 'ssh', host: config.host, port: config.port, username: config.username }

  const connectTarget = async (
    owner: string,
    cfg: ConnectionConfig
  ): Promise<ConnectionResult> => {
    try {
      // The pool is keyed by user@host, so "connect to a machine somebody
      // else already opened" would otherwise swap the executor underneath
      // them: their terminals are disposed, their module instances stop and
      // the session continues with this client's sudo state.
      const existing = machinePool.get(machineIdFor(cfg.mode, cfg.host, cfg.username))
      if (existing?.manager.connected && !mayReachOwner(owner, existing.owner)) {
        return { ok: false, error: 'Another account is connected to that machine' }
      }
      const { machine, outcome } = await machinePool.connect(cfg, owner)
      if (cfg.mode === 'ssh' && cfg.host && cfg.username) {
        try {
          store.rememberConnection(owner, {
            host: cfg.host,
            port: cfg.port || 22,
            username: cfg.username,
            label: cfg.label,
            password: cfg.password,
            sudoPassword:
              outcome.sudoState === 'password-verified' ? cfg.sudoPassword : undefined,
            clearSudoPassword: outcome.sudoPasswordRejected,
            rememberPassword: cfg.rememberPassword
          })
        } catch (error) {
          log(`could not remember connection: ${internalErrorDetail(error)}`)
        }
      }
      try {
        store.rememberLastMachine(owner, lastMachineFromConfig(machine.config))
      } catch (error) {
        log(`could not remember last machine: ${internalErrorDetail(error)}`)
      }
      machine.systemMetrics.reset()
      machine.topService.reset()
      machine.packagesService.reset()
      machine.history.configure(appSettings.history)
      modulesHost.resumeMachine(machine.id)
      applyPollers()
      await modulesHost.apply()
      // Specs are live-instance gated; tell every browser to refetch them now
      // that this host has activated its enabled modules.
      send('push:modules-list', modulesHost.list())
      log(`machine ${machine.id} connected`)
      return {
        ok: true,
        machineId: machine.id,
        ...(outcome.warning ? { error: outcome.warning } : {})
      }
    } catch (err) {
      if (err instanceof HostKeyError) {
        return { ok: false, error: err.message, hostKey: err.hostKey }
      }
      log(`connection failed: ${internalErrorDetail(err)}`)
      return { ok: false, error: 'Could not connect to the target' }
    } finally {
      broadcastConnStatus()
    }
  }

  rpc.registerClientHandler(
    'conn:connect',
    (client, input: unknown) => connectTarget(ownerOf(client), validateConnectionConfig(input)),
    { resources: ['connection'] }
  )

  rpc.registerClientHandler(
    'conn:reconnect',
    (
      client,
      savedId: unknown,
      hostKeyConfirmation?: unknown
    ): Promise<ConnectionResult> | ConnectionResult => {
      const id = validateOpaqueId(savedId, 'connection id')
      const saved = store.getSavedConnectionConfig(ownerOf(client), id)
      if (!saved) {
        return {
          ok: false,
          needsCredentials: true,
          error: 'Saved credentials are required to reconnect'
        }
      }
      const cfg =
        hostKeyConfirmation === undefined
          ? saved
          : validateConnectionConfig({ ...saved, hostKeyConfirmation })
      return connectTarget(ownerOf(client), cfg)
    },
    { resources: ['connection'] }
  )

  rpc.registerClientHandler(
    'conn:disconnect',
    async (client, machineId: unknown): Promise<OkResult> => {
      const id = validateMachineId(machineId)
      const machine = machinePool.get(id)
      // Disconnecting kills that account's terminals and module instances, so
      // it is not something another account gets to do to them.
      if (machine && !mayReach(client, machine.owner)) {
        throw new PublicError('NOT_FOUND', `Machine "${id}" is not connected`, 404)
      }
      try {
        if (machine) {
          teardownMachine(machine)
          // A deliberate disconnect, unlike a dropped connection - it must
          // not come back on its own the next time the server starts.
          try {
            store.forgetLastMachine(machine.owner, lastMachineFromConfig(machine.config))
          } catch (error) {
            log(`could not forget last machine: ${internalErrorDetail(error)}`)
          }
        }
        await machinePool.disconnect(id)
        if (!machinePool.anyConnected()) latestServices = null
        applyPollers()
        log(`machine ${id} disconnected`)
        return { ok: true }
      } finally {
        broadcastConnStatus()
      }
    },
    { resources: ['connection'] }
  )

  rpc.registerClientHandler('conn:status', (client) => machinesFor(client))
  rpc.registerClientHandler('conn:list', (client) => store.listConnections(ownerOf(client)))
  rpc.registerClientHandler(
    'conn:delete',
    (client, id: unknown) => {
      store.deleteConnection(ownerOf(client), validateOpaqueId(id, 'connection id'))
      return store.listConnections(ownerOf(client))
    },
    { resources: ['connection', 'users'] }
  )

  /**
   * Redial whatever `bored-admin` had open when the server last stopped -
   * only with the setting on, and each browser opens no session of its own
   * for this, so there is no other account to attribute it to. Runs in the
   * background: an unreachable SSH host must not hold up server.listen(), and
   * one bad target must not stop the rest from being tried.
   */
  async function reconnectOnStart(): Promise<void> {
    if (!appSettings.server.reconnectOnStart) return
    const targets = store.readLastMachines(DEFAULT_USERNAME)
    for (const target of targets) {
      const label = target.mode === 'local' ? 'the local machine' : `${target.username}@${target.host}`
      try {
        const cfg: ConnectionConfig | null =
          target.mode === 'local'
            ? { mode: 'local' }
            : store.getSavedConnectionConfig(DEFAULT_USERNAME, savedConnectionIdFor(target) ?? '')
        if (!cfg) {
          log(`reconnect on start: skipping ${label} - no saved password`)
          continue
        }
        const result = await connectTarget(DEFAULT_USERNAME, cfg)
        if (!result.ok) log(`reconnect on start: could not reach ${label}: ${result.error}`)
      } catch (error) {
        log(`reconnect on start: ${label} failed: ${internalErrorDetail(error)}`)
      }
    }
  }
  void reconnectOnStart()

  // ---------- Metrics ----------

  rpc.registerClientHandler(
    'metrics:history',
    (client, machineId: unknown): HistoryPayload => {
      const machine = requireMachine(client, machineId)
      return {
        system: machine.systemMetrics.history,
        top: machine.topService.latest,
        services: latestServices,
        modules: modulesHost.snapshots(machine.id)
      }
    }
  )

  // Manual refresh of a slow section; the owning module answers it.
  rpc.registerClientHandler('metrics:refreshSlow', (client, machineId: unknown, target: unknown) =>
    modulesHost.refreshSlow(requireMachine(client, machineId).id, validateSlowTarget(target))
  )

  // ---------- Metrics history (data/metrics) ----------

  rpc.registerClientHandler(
    'history:query',
    (
      client,
      machineId: unknown,
      stream: unknown,
      windowSec: unknown,
      maxPoints?: unknown
    ) => {
      const valid = validateHistoryQuery(stream, windowSec, maxPoints)
      return valid[0] === 'services'
        ? appHistory.query(...valid)
        : requireMachine(client, machineId).history.query(...valid)
    }
  )
  const combinedHistoryStats = (): HistoryStats => {
    const base = appHistory.stats()
    const live = machinePool.values().map((machine) => machine.history.stats())
    const lastFlush = [base, ...live]
      .map((stats) => stats.lastFlushMs ?? 0)
      .reduce((latest, value) => Math.max(latest, value), 0)
    const newest = [base, ...live]
      .map((stats) => stats.newestMs ?? 0)
      .reduce((latest, value) => Math.max(latest, value), 0)
    return {
      ...base,
      hostKey: null,
      currentFile: null,
      lastFlushMs: lastFlush || null,
      newestMs: newest || null,
      pendingPoints:
        base.pendingPoints + live.reduce((total, stats) => total + stats.pendingPoints, 0)
    }
  }
  rpc.registerHandler('history:stats', combinedHistoryStats)
  rpc.registerHandler('history:flush', () => {
    appHistory.flush()
    for (const machine of machinePool.values()) machine.history.flush()
    return combinedHistoryStats()
  })
  rpc.registerHandler('history:purge', () => {
    appHistory.purge()
    for (const machine of machinePool.values()) machine.history.purge()
    return combinedHistoryStats()
  })
  // The browser cannot open a folder on the host, so it gets the path to show.
  rpc.registerHandler('history:folder', (): string => {
    const dir = appHistory.dir()
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* the path is still worth showing */
    }
    return dir
  })

  // The browser reports which tab is visible so 'tab' detail polling can
  // start/stop the matching collectors accordingly. Module pages arrive as
  // `'<moduleId>/<pageId>'`; matching that back to a module is prefix-based
  // (see moduleTabActive).
  rpc.registerSend('ui:activeTab', (client, tab: unknown) => {
    const previous = client.activeTab
    client.activeTab = validateActiveTab(tab)
    applyPollers()
    // A module whose snapshots this socket was not being sent (see
    // ModulesHost.emitDelivery) is caught up the moment one of its surfaces
    // opens here, so the page starts from the current reading rather than
    // whatever this browser last happened to hear. Marked replaceable for the
    // same reason the live pushes are: if one arrives before this is written,
    // the newer reading is the one worth sending.
    if (
      client.activeMachine &&
      client.activeTab !== previous &&
      // `activeMachine` was checked when it was set, but only against the pool
      // as it stood then - a machine that had not connected yet was taken as
      // reported. This is a push of that machine's data, so it answers the
      // question again, here, where the data actually leaves.
      mayReceiveMachine(client, client.activeMachine)
    ) {
      for (const event of modulesHost.catchUpEvents(
        client.activeMachine,
        client.activeTab,
        previous
      )) {
        client.send(event.channel, event.payload, { replaceable: true })
      }
    }
  })
  rpc.registerSend('ui:activeMachine', (client, machineId: unknown) => {
    const id =
      machineId === null || machineId === undefined ? null : validateMachineId(machineId)
    // A browser can only show a machine it may use. Taking the id on trust
    // would let one account hold another's tab-gated collectors open - this
    // is the set `applyPollers` reads - on top of asking for pushes it is not
    // sent anyway (see sendToMachine). An id that is not in the pool is kept
    // as reported: there is nobody to check it against, and the browser is
    // allowed to name a machine that is still connecting.
    const machine = id ? machinePool.get(id) : null
    client.activeMachine = machine && !mayReach(client, machine.owner) ? null : id
    applyPollers()
  })

  // ---------- Packages ----------

  rpc.registerClientHandler('packages:overview', (client, machineId: unknown) =>
    requireMachine(client, machineId).packagesService.overview()
  )
  rpc.registerClientHandler('packages:search', (client, machineId: unknown, query: unknown) =>
    requireMachine(client, machineId).packagesService.search(validatePackageQuery(query))
  )
  rpc.registerClientHandler(
    'packages:action',
    (client, machineId: unknown, action: unknown, pkg?: unknown) => {
      const valid = validatePackageAction(action, pkg)
      return requireMachine(client, machineId).packagesService.runAction(...valid)
    },
    { resources: ['packages'] }
  )
  rpc.registerClientHandler(
    'packages:cancel',
    (client, machineId: unknown) =>
      requireMachine(client, machineId).packagesService.cancelAction(),
    { resources: ['packages'] }
  )
  rpc.registerClientHandler('packages:state', (client, machineId: unknown) =>
    requireMachine(client, machineId).packagesService.getState()
  )

  // ---------- Terminals ----------

  // Every terminal call carries the calling account: a PTY is a shell on
  // somebody's machine, so reading its buffer, typing into it and closing it
  // all stay with the account that opened it (see TerminalService.visibleTo).
  rpc.registerClientHandler(
    'term:create',
    (
      client,
      machineId: unknown,
      preset: unknown,
      cols: unknown,
      rows: unknown,
      customCommand?: unknown
    ) =>
      terminalService.create(
        requireMachine(client, machineId).id,
        ...validateTerminalCreate(preset, cols, rows, customCommand),
        ownerOf(client)
      )
  )
  /**
   * Open a shell whose command line the module composes, on the server.
   *
   * The point is what does NOT happen: the command never passes through the
   * browser. That is what lets a module open something with a credential
   * behind it - an IPMI Serial-over-LAN session, say - by staging the secret
   * itself and answering with a command that names only a path. A `terminal`
   * block's `commandTemplate` is built in the browser from the spec and a row,
   * which is right for `docker exec` and wrong for anything with a password
   * anywhere near it.
   */
  rpc.registerClientHandler(
    'term:createForModule',
    async (
      client,
      machineId: unknown,
      moduleId: unknown,
      method: unknown,
      args: unknown,
      cols: unknown,
      rows: unknown
    ) => {
      const machine = requireMachine(client, machineId)
      const id = validateModuleId(moduleId)
      if (typeof method !== 'string' || !method) {
        throw new ValidationError('commandMethod is required')
      }
      const answer = await modulesHost.invokeMethod(
        machine.id,
        id,
        method,
        Array.isArray(args) ? args : []
      )
      const built = answer as { command?: unknown; problem?: unknown } | null
      const problem = typeof built?.problem === 'string' ? built.problem : ''
      if (problem) return { ok: false, error: problem }
      const command = typeof built?.command === 'string' ? built.command.trim() : ''
      if (!command) {
        return { ok: false, error: 'that module did not answer with a command to run' }
      }
      const [preset, safeCols, safeRows, custom] = validateTerminalCreate(
        'custom',
        cols,
        rows,
        command
      )
      return terminalService.create(machine.id, preset, safeCols, safeRows, custom, ownerOf(client))
    }
  )
  rpc.registerClientHandler('term:list', (client) => terminalService.list(ownerOf(client)))
  rpc.registerClientHandler('term:buffer', (client, id: unknown) =>
    terminalService.getBuffer(validateTerminalId(id), ownerOf(client))
  )
  rpc.registerSend('term:write', (client, id: unknown, data: unknown) => {
    terminalService.write(validateTerminalId(id), validateTerminalData(data), ownerOf(client))
  })
  rpc.registerSend('term:resize', (client, id: unknown, cols: unknown, rows: unknown) => {
    const size = validateTerminalSize(cols, rows)
    terminalService.resize(validateTerminalId(id), ...size, ownerOf(client))
  })
  rpc.registerClientHandler('term:dispose', (client, id: unknown) =>
    terminalService.dispose(validateTerminalId(id), ownerOf(client))
  )

  // ---------- Settings ----------

  rpc.registerHandler('settings:get', () => appSettings)
  /**
   * Change some settings without restating the rest. The merge happens here,
   * against the document in force, rather than in the browser against whatever
   * copy that tab loaded - which is what made one tab's save silently undo
   * everything another tab had changed since.
   */
  rpc.registerClientHandler(
    'settings:patch',
    async (client, input: unknown) => {
      const patch = validateSettingsPatch(input)
      client.protectReply()
      const before = appSettings.server
      const merged = applySettingsPatch(appSettings, patch)
      // The merged document is validated exactly like a whole-document write,
      // so a patch cannot put anything in that settings:set could not.
      commitSettings(validatedSettings(merged))
      // Recomputing the sweeps and re-checking every session is the reason
      // this call takes the module and account locks at all; a patch that
      // changed neither has nothing to recompute, and holds neither.
      if (!presentationOnly(patch)) {
        applyPollers()
        await evictUnauthenticated(sessions, client)
      }
      return { ...appSettings, restartRequired: serverSettingsChanged(before, appSettings.server) }
    },
    {
      resources: SETTINGS_RESOURCES,
      narrowResources: (args) => (presentationOnly(args[0]) ? ['settings'] : SETTINGS_RESOURCES)
    }
  )
  rpc.registerClientHandler(
    'settings:set',
    async (client, input: unknown) => {
      const next = validatedSettings(input)
      client.protectReply()
      const before = appSettings.server
      // saveSettings normalises, so the browser gets back what is on disk.
      commitSettings(next)
      applyPollers()
      // The UI switches the login through auth:setEnabled, but a whole-settings
      // write can carry the flag too, and it has to have the same consequence.
      await evictUnauthenticated(sessions, client)
      return { ...appSettings, restartRequired: serverSettingsChanged(before, appSettings.server) }
    },
    { resources: SETTINGS_RESOURCES }
  )

  // ---------- Accounts ----------
  //
  // Flat model: anyone who can log in can manage the accounts. The WebUI is a
  // tool for the people who administer the machine it watches, and a role
  // system would be pretending otherwise.

  rpc.registerHandler('auth:users', () => users.listUsers())
  rpc.registerClientHandler(
    'auth:createUser',
    async (client, value: unknown) => {
      requireAdmin(client, 'add an account')
      const input = validateUserPasswordInput(value)
      try {
        await users.createUser(input.username, input.password!)
      } catch (error) {
        rethrowUserMutation(error, input.username)
      }
      return users.listUsers()
    },
    { resources: ['users'] }
  )
  rpc.registerClientHandler(
    'auth:deleteUser',
    async (client, value: unknown) => {
      requireAdmin(client, 'delete an account')
      client.protectReply()
      const { username } = validateUserPasswordInput(value, { password: false })
      try {
        await users.deleteUser(username)
      } catch (error) {
        rethrowUserMutation(error, username)
      }
      // Their machines outlive the account otherwise: still connected, still
      // holding their sudo password, and now reachable by whoever is left.
      await disconnectMachinesOf(username)
      closeUserSockets(username, 'account removed', client)
      await sessions.revokeUsername(username)
      log(`account "${username}" deleted by "${ownerOf(client)}"`)
      return users.listUsers()
    },
    { resources: ['users'] }
  )
  rpc.registerClientHandler(
    'auth:setPassword',
    async (client, value: unknown) => {
      const input = validateUserPasswordInput(value)
      // Anyone may change their own password; changing somebody else's is
      // taking over their account, so that stays with the admin.
      if (input.username !== ownerOf(client)) requireAdmin(client, "change another account's password")
      client.protectReply()
      try {
        await users.setPassword(input.username, input.password!)
      } catch (error) {
        rethrowUserMutation(error, input.username)
      }
      const username = input.username
      closeUserSockets(username, 'password changed', client)
      await sessions.revokeUsername(username)
      return users.listUsers()
    },
    { resources: ['users'] }
  )
  rpc.registerClientHandler(
    'auth:setEnabled',
    async (client, input: unknown) => {
      requireAdmin(client, 'switch the login on or off')
      client.protectReply()
      const enabled = validateEnabledInput(input)
      // Turning the login on without a password would lock everyone out, with
      // nothing to log in with and no reset flow.
      if (enabled && !users.hasPassword(DEFAULT_USERNAME)) {
        throw new PublicError('PRECONDITION_FAILED', 'set-admin-password-first', 409)
      }
      commitSettings({ ...appSettings, auth: { ...appSettings.auth, enabled } })
      log(`login is now ${enabled ? 'required' : 'not required'}`)
      // Switching the login off re-maps every socket to `bored-admin`, so a
      // browser signed in as somebody else would silently start acting as -
      // and saving connections into - the admin account. Make them re-boot
      // with the identity they actually have now.
      if (!enabled) closeNonAdminSockets('the login was switched off', client)
      await evictUnauthenticated(sessions, client)
      return appSettings
    },
    { resources: ['settings', 'users'] }
  )

  // Export and import are HTTP, not RPC: one is a file download, the other a
  // file upload, and a WebSocket carrying JSON frames can do neither well.
  api.get('/settings/export', async (_req, res) => {
    await rpc.runExclusive(['settings'], () => {
      try {
        store.saveSettings(appSettings)
      } catch {
        /* an unwritable folder must not block an existing file download */
      }
    })
    res.download(store.settingsFile(), 'bored-manager-settings.json')
  })

  api.post('/settings/import', settingsUpload, async (req, res) => {
    const file = req.file
    if (!file) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_UPLOAD',
        error: 'No file was uploaded'
      })
      return
    }
    let imported: Partial<AppSettings>
    try {
      imported = store.readSettingsFile(file.path)
    } catch (error) {
      log(`settings import rejected: ${internalErrorDetail(error)}`)
      throw new ValidationError('The settings file is not valid')
    }
    await rpc.runExclusive(['modules', 'settings', 'users'], async () => {
      // Read, then save through the same funnel as a settings write, so an
      // imported file cannot set anything a settings write could not.
      commitSettings(imported)
      // An imported file written before modules existed switches features off
      // with a collector flag; honour that here as a migration would.
      modulesHost.applyLegacyDisabled(store.takeLegacyDisabledModules())
      applyPollers()
      // An import that switched the login on has to close the sockets that
      // predate it, the same as the toggle does. This one is an HTTP request,
      // so there is no socket of its own to spare.
      await evictUnauthenticated(sessions)
      send('push:modules-list', modulesHost.list())
    })
    res.json({ ok: true, settings: appSettings })
  })

  // ---------- Modules ----------

  rpc.registerHandler('modules:list', () => modulesHost.list())
  // Read for one module when its Details dialog opens, rather than shipped
  // with every list to every browser - see ModuleDescriptor.
  rpc.registerHandler('modules:docs', (id: unknown) => {
    const moduleId = validateModuleId(id)
    const docs = modulesHost.docs(moduleId)
    if (!docs) throw new PublicError('NOT_FOUND', `"${moduleId}" is not installed`, 404)
    return docs
  })
  rpc.registerHandler('modules:enabledIds', () => modulesHost.enabledIds())
  rpc.registerHandler('modules:specs', () => modulesHost.specsPayload())
  rpc.registerHandler(
    'modules:setEnabled',
    async (id: unknown, enabled: unknown) => {
      await modulesHost.setEnabled(validateModuleId(id), validateBoolean(enabled, 'enabled'))
      // `setEnabled` only reaches the module's own pollers. The app's
      // top-consumers collector reads the same flag (perProcessIo follows
      // Disk, perProcessNet follows Network), and only `applyPollers` tells
      // it so.
      applyPollers()
      const list = modulesHost.list()
      send('push:modules-list', list)
      return list
    },
    { resources: ['modules'] }
  )
  rpc.registerHandler(
    'modules:verify',
    (id: unknown) => {
      modulesHost.verify(validateModuleId(id))
      const list = modulesHost.list()
      send('push:modules-list', list)
      return list
    },
    { resources: ['modules'] }
  )
  rpc.registerHandler(
    'modules:reload',
    async (id: unknown) => {
      const result = await modulesHost.reload(validateModuleId(id))
      // A reload can leave a module that failed to compile switched off, so
      // the core sweeps have to be recomputed here too.
      applyPollers()
      send('push:modules-list', modulesHost.list())
      return result
    },
    { resources: ['modules'] }
  )
  rpc.registerHandler('modules:installState', () => moduleInstaller.getState())
  rpc.registerHandler(
    'modules:checkUrl',
    // The second argument only says which row Settings should draw the
    // progress panel under. What gets installed is decided by the staged
    // manifest and the confirmation token, so a wrong id here misplaces a
    // panel and nothing else - but it is still validated, because it reaches
    // the client again inside the pushed state.
    (url: unknown, forModuleId: unknown) =>
      moduleInstaller.checkUrl(
        validateModuleSource(url),
        forModuleId == null ? undefined : validateModuleId(forModuleId)
      ),
    { resources: ['modules'] }
  )
  rpc.registerHandler(
    'modules:install',
    (confirmationToken: unknown) => moduleInstaller.install(confirmationToken),
    { resources: ['modules'] }
  )
  rpc.registerHandler(
    'modules:uninstall',
    (id: unknown) => moduleInstaller.uninstall(validateModuleId(id)),
    { resources: ['modules'] }
  )
  rpc.registerHandler(
    'modules:cancel',
    () => moduleInstaller.cancel(),
    { resources: ['modules'] }
  )
  // An interrupted install/uninstall blocks every module operation until it is
  // recovered. These two are the way out without touching data/ by hand.
  rpc.registerHandler(
    'modules:recover',
    () => moduleInstaller.recover(),
    { resources: ['modules'] }
  )
  rpc.registerHandler(
    'modules:discardTransaction',
    (transactionId: unknown) =>
      moduleInstaller.discardTransaction(validateTransactionId(transactionId)),
    { resources: ['modules'] }
  )
  rpc.registerHandler('modules:catalog', () => getCatalog(appSettings.update.repo))
  rpc.registerHandler(
    'modules:catalogRefresh',
    () => getCatalog(appSettings.update.repo, true),
    { resources: ['modules'] }
  )

  /**
   * Every module the app can offer, from the built-in list of first-party
   * repositories and the community catalog together, each carrying whatever
   * its repository last said about its releases.
   *
   * `refresh` is the whole difference between the two channels below: without
   * it nothing here touches the network beyond the catalog fetch that was
   * already happening, so opening Settings costs no GitHub API budget.
   */
  const moduleDirectory = async (refresh: boolean): Promise<ModuleDirectory> => {
    const catalog = await getCatalog(appSettings.update.repo)
    const installed = modulesHost.list().map((entry) => ({
      id: entry.manifest.id,
      name: entry.manifest.name,
      description: entry.manifest.description,
      author: entry.manifest.author,
      repo: entry.state.repo
    }))
    const listings = mergeListings(OFFICIAL_MODULES, catalog.entries, installed)
    // Read at answer time rather than cached with the release: a module that
    // was installed a second ago turns from "install" into "up-to-date"
    // without anyone spending a request to discover it.
    const targets: UpdateTarget[] = listings.flatMap((listing) =>
      listing.repo
        ? [
            {
              id: listing.id,
              repo: listing.repo,
              installedVersion: modulesHost.installed(listing.id)?.version ?? null
            }
          ]
        : []
    )
    const result = refresh ? await refreshUpdateChecks(targets) : readUpdateChecks(targets)
    return {
      listings: attachChecks(listings, result.checks),
      catalog: {
        sourceRepo: catalog.sourceRepo,
        sourceUrl: catalog.sourceUrl,
        fetchedAt: catalog.fetchedAt,
        stale: catalog.stale
      },
      checkedAt: result.checkedAt,
      checksStale: result.stale
    }
  }

  rpc.registerHandler('modules:directory', () => moduleDirectory(false))
  rpc.registerHandler('modules:updatesRefresh', () => moduleDirectory(true), {
    resources: ['modules']
  })

  /**
   * What every installed module was granted, and what it is actually using.
   * Assembled rather than cached: the figures come from walking the module's
   * own folder, and a stale number here would have the user clearing storage
   * that is already gone.
   */
  rpc.registerHandler('modules:storage', () => ({
    grants: modulesHost.storageGrants(),
    usage: modulesHost.storageUsageAll()
  }))
  rpc.registerHandler(
    'modules:clearStorage',
    (id: unknown) => {
      const moduleId = validateModuleId(id)
      modulesHost.clearStorage(moduleId)
      return {
        grants: modulesHost.storageGrants(),
        usage: modulesHost.storageUsageAll()
      }
    },
    { resources: ['modules'] }
  )

  // A log block with both startMethod/stopMethod routes through here instead
  // of calling the module directly, so the host - not whichever browser
  // happens to ask first - owns when the underlying stream actually starts
  // and stops. See the LogHold type above.
  rpc.registerClientHandler(
    'module:logs:start',
    async (client, machineId: unknown, moduleId: unknown, startMethod: unknown, stopMethod: unknown, args: unknown) => {
      const machine = requireMachine(client, machineId)
      const id = validateModuleId(moduleId)
      if (typeof startMethod !== 'string' || !startMethod) throw new ValidationError('startMethod is required')
      if (typeof stopMethod !== 'string' || !stopMethod) throw new ValidationError('stopMethod is required')
      const callArgs = Array.isArray(args) ? args : []
      const key = logHoldKey(machine.id, id, stopMethod, callArgs)
      const existing = logHolds.get(key)
      if (existing) {
        addLogHold(client, key, existing)
        return { ok: true }
      }
      const result = await modulesHost.invokeMethod(machine.id, id, startMethod, callArgs)
      if (result && typeof result === 'object' && (result as { ok?: boolean }).ok === false) return result
      const hold: LogHold = { machineId: machine.id, moduleId: id, stopMethod, args: callArgs, clients: new Set() }
      logHolds.set(key, hold)
      addLogHold(client, key, hold)
      return result ?? { ok: true }
    }
  )

  rpc.registerClientHandler(
    'module:logs:stop',
    (client, machineId: unknown, moduleId: unknown, stopMethod: unknown, args: unknown) => {
      const machine = requireMachine(client, machineId)
      const id = validateModuleId(moduleId)
      if (typeof stopMethod !== 'string' || !stopMethod) throw new ValidationError('stopMethod is required')
      const callArgs = Array.isArray(args) ? args : []
      releaseLogHold(client, logHoldKey(machine.id, id, stopMethod, callArgs))
      return { ok: true }
    }
  )

  // A module archive arrives as an upload; the installer grades the file on disk.
  api.post('/modules/check-file', moduleUpload, async (req, res) => {
    const file = req.file
    if (!file) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_UPLOAD',
        error: 'No file was uploaded'
      })
      return
    }
    const result = await rpc.runExclusive(['modules'], () =>
      moduleInstaller.checkFile(file.path)
    )
    res.json(result.source === file.path ? { ...result, source: 'upload' } : result)
  })

  // ---------- App update ----------

  rpc.registerHandler('update:state', () => updaterService.getState())
  rpc.registerHandler(
    'update:check',
    (url: unknown) => updaterService.check(validateHttpsUrl(url)),
    { resources: ['update'] }
  )
  rpc.registerHandler('update:checkRepo', () => updaterService.checkRepo(appSettings.update.repo))
  rpc.registerHandler(
    'update:cancel',
    () => updaterService.cancel(),
    { resources: ['update'] }
  )
  rpc.registerHandler(
    'update:apply',
    () => updaterService.apply(),
    { resources: ['update'] }
  )
  rpc.registerHandler(
    'update:consumeResult',
    () => updaterService.consumeResult(),
    { resources: ['update'] }
  )

  api.post('/update/check-file', updateUpload, async (req, res) => {
    const file = req.file
    if (!file) {
      res.status(400).json({
        ok: false,
        code: 'INVALID_UPLOAD',
        error: 'No file was uploaded'
      })
      return
    }
    res.json(await rpc.runExclusive(['update'], () => updaterService.checkFile(file.path)))
  })

  // The browser cannot read process.platform of the host, but the UI needs it:
  // "Local" only makes sense when the server itself runs on Linux. `supervised`
  // tells it whether app:restart will bring the server back on its own
  // (systemd) or from a replacement process this server launches itself.
  rpc.registerHandler('app:info', () => ({
    platform: process.platform,
    version: store.appVersion(),
    supervised: !!process.env['INVOCATION_ID']
  }))

  // Quitting is how the server restarts: under systemd (Restart=on-failure)
  // the unit starts it again; otherwise `restart` launches a replacement
  // process itself before this one exits - see launchDetachedReplacement.
  rpc.registerHandler('app:restart', () => {
    log('restart requested from the WebUI')
    restart()
  })
}

/** Full clean close: terminals, watchers, pollers, log streams, SSH connection. */
export function cleanClose(): Promise<void> {
  if (cleanClosePromise) return cleanClosePromise
  shuttingDown = true
  cleanClosePromise = runCleanClose({
    stopNewWork: () => {
      const failures: unknown[] = []
      for (const stop of [
        () => uploadStaging.dispose(),
        () => updaterService.cancel(),
        () => moduleInstaller.cancel()
      ]) {
        try {
          stop()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, 'Could not stop all pending upload/update work')
      }
    },
    stopHostServices: () => {
      for (const machine of machinePool.values()) {
        teardownMachine(machine, { terminals: false, history: false })
      }
      servicesPoller.stop()
      modulesHost.suspend()
    },
    flushHistory: () => {
      appHistory.close()
      for (const machine of machinePool.values()) machine.history.close()
    },
    disconnectExecutor: () => machinePool.disconnectAll(),
    disposeTerminals: () => terminalService.disposeAll(),
    disposeRegistry: () => registry.disposeAll(5000)
  })
  return cleanClosePromise
}
