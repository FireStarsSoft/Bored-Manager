import { create } from 'zustand'
import { toast } from 'sonner'
import type {
  AppSettings,
  AuthStatus,
  ConnectionConfig,
  ConnectionResult,
  ConnectionStatus,
  Density,
  MachineStatus,
  ServicesSnapshot,
  SystemSnapshot,
  TerminalInfo,
  Theme,
  TopConsumersSnapshot
} from '@shared/types'
import type { SettingsPatch } from '@shared/app-settings'
import { MODULE_NOTICE_HISTORY } from '@shared/modules'
import type { ModuleDescriptor, ModuleNoticeEvent } from '@shared/modules'
import { api, type SavedSettings } from '@/lib/api'
import { setServerOffset } from '@/lib/clock'
import { clearModule, clearModuleBus } from '@/lib/module-bus'
import { seedModuleSnapshots, subscribeModuleStreams, useModuleSpecs } from '@/lib/module-registry'
import { appendByTime, errorMessage, pruneByAge } from '@/lib/utils'
import {
  reportActiveTab,
  startDocumentVisibilityTracking
} from '@/lib/visibility'
import { isTransportNoise, wsClient, type WsState } from '@/lib/ws-client'

/** Matches LIVE_WINDOW_SEC (src/lib/history.ts) and module-bus's own RING_MS -
 * a window up to that long is served from this buffer, so it has to hold
 * that much. */
const HISTORY_MS = 10 * 60 * 1000

/**
 * How many connection changes this browser started and has not finished. The
 * server tells every client when the shared target machine is connected or
 * disconnected, including the client that asked for it - and that one already
 * knows, so it must not report its own action as somebody else's.
 */
let selfChanging = 0
let machineSeedGeneration = 0

const ACTIVE_MACHINE_KEY = 'bm.activeMachine'
/**
 * Theme and density are per browser, not part of the shared settings document
 * (see setSettingsFull): two people watching the same server should not fight
 * over dark/light or font size. The server's copy is read once, as the
 * starting point for a browser that has never chosen either.
 */
const THEME_KEY = 'bm.theme'
const DENSITY_KEY = 'bm.density'
const THEME_VALUES: readonly Theme[] = ['dark', 'light', 'system']
const DENSITY_VALUES: readonly Density[] = ['low', 'medium', 'high']

function readLocalTheme(): Theme | null {
  const value = localStorage.getItem(THEME_KEY)
  return (THEME_VALUES as readonly string[]).includes(value ?? '') ? (value as Theme) : null
}

function readLocalDensity(): Density | null {
  const value = localStorage.getItem(DENSITY_KEY)
  return (DENSITY_VALUES as readonly string[]).includes(value ?? '') ? (value as Density) : null
}
const SESSION_MACHINES_KEY = 'bm.sessionMachines'

export interface SessionMachine {
  machineId: string
  mode: ConnectionConfig['mode']
  label?: string
  host?: string
  port?: number
  username?: string
  savedId?: string
}

function readSessionMachines(): SessionMachine[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(SESSION_MACHINES_KEY) ?? '[]') as unknown
    return Array.isArray(value)
      ? value.filter(
          (item): item is SessionMachine =>
            !!item &&
            typeof item === 'object' &&
            typeof (item as SessionMachine).machineId === 'string' &&
            ((item as SessionMachine).mode === 'local' || (item as SessionMachine).mode === 'ssh')
        )
      : []
  } catch {
    return []
  }
}

function writeSessionMachines(machines: SessionMachine[]): void {
  try {
    sessionStorage.setItem(SESSION_MACHINES_KEY, JSON.stringify(machines))
  } catch {
    /* storage can be unavailable in a hardened browser */
  }
}

function storedActiveMachine(): string | null {
  try {
    return sessionStorage.getItem(ACTIVE_MACHINE_KEY)
  } catch {
    return null
  }
}

function persistActiveMachine(machineId: string | null): void {
  try {
    if (machineId) sessionStorage.setItem(ACTIVE_MACHINE_KEY, machineId)
    else sessionStorage.removeItem(ACTIVE_MACHINE_KEY)
  } catch {
    /* storage can be unavailable in a hardened browser */
  }
}

function sessionMachineFromStatus(machine: MachineStatus): SessionMachine {
  return {
    machineId: machine.machineId,
    mode: machine.mode ?? 'ssh',
    label: machine.label,
    host: machine.host,
    port: machine.port,
    username: machine.username,
    savedId:
      machine.mode === 'ssh' && machine.username && machine.host
        ? `${machine.username}@${machine.host}:${machine.port || 22}`
        : undefined
  }
}

function mergeSessionMachines(
  current: SessionMachine[],
  connected: MachineStatus[]
): SessionMachine[] {
  const byId = new Map(current.map((machine) => [machine.machineId, machine]))
  for (const machine of connected) byId.set(machine.machineId, sessionMachineFromStatus(machine))
  const result = [...byId.values()]
  writeSessionMachines(result)
  return result
}

/**
 * A page id. Either one of the app's own (`overview`, `packages`, `terminals`,
 * `settings` - see CORE_TABS in Dashboard.tsx) or a module page
 * `'<moduleId>/<pageId>'` (e.g. `'disk/devices'`), which is why this is a
 * plain string rather than a union.
 */
export type TabId = string

/**
 * What a settings control may change. Defined next to the merge that applies
 * it, which now runs on the server - see `applySettingsPatch`.
 */
export type { SettingsPatch }

/** Same hard backstop as module-bus's ring - see its comment on RING_MAX_SAMPLES. */
const HISTORY_MAX_SAMPLES = 1200

/**
 * Machines this browser was just told dropped (push:conn-lost). The status
 * diff in onStatus would otherwise announce the same disappearance a second
 * time as "Another client disconnected ..." - two contradictory toasts for
 * one event. Entries only matter for a few seconds; stale ones are harmless.
 */
const recentlyLost = new Map<string, number>()
const RECENTLY_LOST_MS = 15_000

function prune<T extends { t: number }>(arr: T[]): T[] {
  const byAge = pruneByAge(arr, HISTORY_MS)
  return byAge.length > HISTORY_MAX_SAMPLES ? byAge.slice(-HISTORY_MAX_SAMPLES) : byAge
}

/**
 * One series out of two, ordered by the timestamp the server put on each
 * sample. Both come from the same collector - a seed fetched for the machine
 * and whatever it pushed while that fetch was in flight - so a repeated `t` is
 * the same sample twice, not two readings.
 */
function mergeByTime<T extends { t: number }>(seeded: T[], live: T[]): T[] {
  if (live.length === 0) return seeded
  const byTime = new Map<number, T>()
  for (const sample of seeded) byTime.set(sample.t, sample)
  for (const sample of live) byTime.set(sample.t, sample)
  return [...byTime.values()].sort((a, b) => a.t - b.t)
}

/** The later of a seeded snapshot and one that arrived while it was fetched. */
function newerOf<T extends { t: number }>(seeded: T | null, live: T | null): T | null {
  if (!live) return seeded
  if (!seeded) return live
  return live.t >= seeded.t ? live : seeded
}

/** Everything a session collects, cleared on connect, disconnect and loss. */
function emptySession(): {
  system: SystemSnapshot[]
  topNow: TopConsumersSnapshot | null
  servicesNow: ServicesSnapshot | null
  terminals: TerminalInfo[]
} {
  clearModuleBus()
  return { system: [], topNow: null, servicesNow: null, terminals: [] }
}

/**
 * Every call site that needs a fresh `modules:specs` routes through here
 * instead of calling `useModuleSpecs.getState().refresh()` directly.
 * `refresh()` now rejects on failure rather than swallowing it, so this is
 * where that surfaces: a toast naming the problem, with its own Retry action,
 * instead of a sidebar or module page that just stays empty with no reason
 * given. Never rejects itself, so callers can `await` it unconditionally.
 */
function refreshModuleSpecs(): Promise<void> {
  return useModuleSpecs
    .getState()
    .refresh()
    .catch((err: unknown) => {
      toast.error(`Could not load module pages: ${errorMessage(err)}`, {
        id: 'module-specs-failed',
        action: { label: 'Retry', onClick: () => void refreshModuleSpecs() }
      })
    })
}

interface AppState {
  initialized: boolean
  /** Set when init/boot failed so the splash can offer a retry. */
  initError: string | null
  /** The socket to the Bored Manager server, not to the monitored machine. */
  server: WsState
  /** null until the server has been asked whether a login is required. */
  auth: AuthStatus | null
  /** Every target currently connected to the shared server pool. */
  machines: MachineStatus[]
  /** The target this browser is rendering. */
  activeMachineId: string | null
  /** Targets seen by this browser tab, including disconnected ones. */
  sessionMachines: SessionMachine[]
  /** Compatibility view of the active machine for existing core components. */
  status: ConnectionStatus
  settings: AppSettings | null
  /** This browser's colour scheme; per-device, independent of settings.theme (see setSettingsFull). */
  theme: Theme
  /** This browser's display density; per-device like theme. */
  density: Density
  /** The theme after resolving 'system'; see applyTheme. */
  dark: boolean
  activeTab: TabId
  /** Installed modules as the main process reports them. */
  modules: ModuleDescriptor[]
  /** Ids of the modules that are switched on, derived from `modules`. */
  enabledModules: string[]
  system: SystemSnapshot[]
  topNow: TopConsumersSnapshot | null
  /** What the app itself is running right now (services-tracker.ts), for the "App services" card. */
  servicesNow: ServicesSnapshot | null
  /** Chart range of the Overview, shared with the cards modules contribute. */
  overviewWindow: number
  /** Slow sections with a manual refresh in flight, keyed by settings key. */
  slowRefreshing: Record<string, boolean>
  terminals: TerminalInfo[]
  /**
   * Terminals opened from a `terminal` block, one entry per block instance
   * still tracking a PTY - keyed by a stable id from the block and its scope,
   * not by machine, so it survives an active-machine switch instead of
   * orphaning the shell (see TerminalBlockView).
   */
  openBlockTerminals: Record<string, { terminalId: string; machineId: string }>
  connecting: boolean
  /**
   * Set while this browser is deliberately trading one session for another -
   * switching the login on from Settings, then signing straight back in. The
   * server closes the old socket with 4401 the moment the setting lands, which
   * looks exactly like a session that expired; here a valid one is a fraction
   * of a second away, so tearing the page down to the login form - and wiping
   * the remembered machines on the way out - would be undoing work in progress.
   */
  reauthPending: boolean

  init(): Promise<void>
  /** Re-run auth/boot after a failed init without re-subscribing. */
  retryInit(): Promise<void>
  /** Ask whether a login is needed, then open the socket if it is not. */
  startSession(): Promise<void>
  /** Opens the socket and loads everything; also used right after a login. */
  boot(): Promise<void>
  /**
   * Pick up a session that was created while the app was already open, by
   * switching the login on from Settings. The socket predates the session and
   * the server only reads the cookie when a socket is opened, so it is replaced.
   */
  adoptSession(): Promise<void>
  /** Drop the session and show the login form again. */
  requireLogin(reason?: string): void
  logout(): Promise<void>
  /** Pull the current server-side state again, after (re)connecting to it. */
  reseed(): Promise<void>
  connect(cfg: ConnectionConfig): Promise<ConnectionResult>
  reconnect(savedId: string, confirmation?: ConnectionConfig['hostKeyConfirmation']): Promise<ConnectionResult>
  disconnect(machineId?: string): Promise<void>
  setActiveMachine(machineId: string | null): Promise<void>
  setActiveTab(tab: TabId): void
  setOverviewWindow(sec: number): void
  updateSettings(patch: SettingsPatch): Promise<SavedSettings>
  setSettingsFull(s: AppSettings): void
  /** Sets this browser's theme; does not touch the shared settings document. */
  setTheme(theme: Theme): void
  /** Sets this browser's density; does not touch the shared settings document. */
  setDensity(density: Density): void
  setModules(list: ModuleDescriptor[]): void
  /**
   * What modules have said, newest last, capped by the server's own ring.
   *
   * The toast is the interruption; this is the record of it, for somebody who
   * was not at the desk when it happened.
   */
  moduleNotices: ModuleNoticeEvent[]
  /** When the notice list was last opened, so a badge can count what is new. */
  noticesReadAt: number
  markNoticesRead(): void
  clearModuleNotices(): void
  /** Raises a toast; the signature predates sonner and is kept for its callers. */
  showNotice(kind: 'error' | 'info', text: string): void
  /**
   * A caught error on its way to a toast. Everything the connection produces
   * on its own while the server is away stays quiet (see isTransportNoise) -
   * this is what a catch block should call, in place of showNotice.
   */
  noticeError(err: unknown): void
  /** See reauthPending; cleared by requireLogin and adoptSession either way. */
  setReauthPending(pending: boolean): void
  refreshTerminals(): Promise<void>
  /** Records or clears a block-opened terminal's `{terminalId, machineId}` entry. */
  setBlockTerminal(key: string, value: { terminalId: string; machineId: string } | null): void
  refreshSlow(target: string): Promise<void>
}

export const useApp = create<AppState>((set, get) => ({
  initialized: false,
  initError: null,
  server: 'closed',
  auth: null,
  machines: [],
  activeMachineId: storedActiveMachine(),
  sessionMachines: readSessionMachines(),
  status: { connected: false },
  settings: null,
  theme: readLocalTheme() ?? 'dark',
  density: readLocalDensity() ?? 'medium',
  dark: document.documentElement.classList.contains('dark'),
  activeTab: 'overview',
  modules: [],
  enabledModules: [],
  ...emptySession(),
  overviewWindow: 60,
  slowRefreshing: {},
  openBlockTerminals: {},
  connecting: false,
  reauthPending: false,

  async init() {
    if (get().initialized) return
    set({ initialized: true, initError: null })

    // Nothing can be asked before the socket is up, and everything has to be
    // asked again after it came back: the server may have been restarted, or
    // the target machine may have been connected from another browser.
    wsClient.onStateChange = (server) => set({ server })
    // The server can accept the socket and close it with 4401 in the same
    // breath (a session that went stale while the browser was away), which
    // cuts this reseed off mid-flight. requireLogin is already saying what
    // happened, so saying "the server connection dropped" as well is only
    // confusing.
    // A reseed cut off by the socket going away again needs no announcement:
    // it is retried by the next open, because that open lands right back here.
    wsClient.onReconnected = () => void get().reseed().catch((err) => get().noticeError(err))
    wsClient.onUnauthorized = (reason) => {
      // The 4401 this browser asked for by switching the login on. adoptSession
      // is already on its way with the session that replaces it.
      if (get().reauthPending) return
      get().requireLogin(
        reason === 'login required'
          ? 'This server now requires a login.'
          : 'Your session expired. Please log in again.'
      )
    }

    // Subscriptions live on the client, not on the socket, so they are set up
    // once and survive both a reconnect and a new login.
    //
    // Sent by every socket the moment it opens (see HelloPayload) - the
    // offset it establishes has to be current before anything else renders an
    // age or duration off a server timestamp, so this is the very first thing
    // subscribed here.
    api.app.onHello(({ now, version }) => {
      setServerOffset(now - Date.now())
      // __APP_VERSION__ is baked into this bundle at build time, so it never
      // changes while the tab is open - a mismatch means the server has
      // moved on (update or plain restart) since this tab last loaded. An
      // open terminal is the only state a reload would actually lose (PTY
      // sessions outlive the drawer, but not the page), so reload right away
      // when none are open, otherwise leave a dismissable way to do it by
      // hand. `id` keeps a stale reconnect from stacking duplicate toasts.
      if (version === __APP_VERSION__) return
      if (Object.keys(get().openBlockTerminals).length === 0) {
        location.reload()
        return
      }
      toast.info(`Bored Manager is now running version ${version}. Reload this tab to match it.`, {
        id: 'stale-version',
        duration: Infinity,
        action: { label: 'Reload', onClick: () => location.reload() }
      })
    })
    // Pushed on every socket that connects while the last update/restart's
    // result is unacknowledged - a page loaded fresh and a tab that merely
    // reconnected both get it this way, unlike the old one-shot RPC pulled
    // once in boot(), which only the first browser to load a page ever saw.
    api.update.onResult((result) => {
      if (result.ok) {
        const quarantined = (result.quarantined ?? []).filter(Boolean)
        const extra = quarantined.length
          ? `. These modules could not be built against the new version and were moved to modules-disabled/: ${quarantined.join(', ')}`
          : ''
        get().showNotice(
          'info',
          `Bored Manager was updated${result.version ? ` to version ${result.version}` : ''}${extra}. Reload the page to use it.`
        )
      } else {
        get().showNotice('error', `Update failed: ${result.error || 'see data/update.log'}`)
      }
      void api.update.consumeResult().catch(() => {})
    })
    api.modules.onNoticeBacklog((notices) => {
      // Replaced rather than merged: this is the server's whole ring, and it
      // arrives once as this socket opens. No toasts - these already happened.
      set({ moduleNotices: notices.slice(-MODULE_NOTICE_HISTORY) })
    })
    api.modules.onNotice((notice) => {
      set((st) => ({ moduleNotices: [...st.moduleNotices, notice].slice(-MODULE_NOTICE_HISTORY) }))
      // A module's findings live on the module's own pages, so this is the one
      // path by which a fleet going critical can reach somebody who is looking
      // at a terminal. The server has already rate-limited it; this only has to
      // decide how loudly to say it.
      const shown = notice.body ? `${notice.title} - ${notice.body}` : notice.title
      if (notice.level === 'error') toast.error(shown)
      else if (notice.level === 'warning') toast.warning(shown)
      else toast.info(shown)
    })
    api.metrics.onSystem(({ machineId, data }) => {
      if (machineId === get().activeMachineId) {
        set((st) => ({ system: prune(appendByTime(st.system, data)) }))
      }
    })
    api.metrics.onTop(({ machineId, data }) => {
      if (machineId === get().activeMachineId) set({ topNow: data })
    })
    api.metrics.onServices((s) => set({ servicesNow: s }))
    // Settings are one document shared by every browser, so a write from any
    // of them has to reach the rest - otherwise this tab keeps the copy it
    // loaded and reverts their change the next time it saves anything. Theme
    // and density are the exception; setSettingsFull leaves them alone.
    api.settings.onChanged((next) => get().setSettingsFull(next))
    // Every module's declared streams land in the module bus, not here.
    subscribeModuleStreams(() => get().activeMachineId)
    api.modules.onListChanged((list) => get().setModules(list))
    api.connection.onLost(({ machineId }) => {
      recentlyLost.set(machineId, Date.now())
      const machine = get().machines.find((entry) => entry.machineId === machineId)
      get().showNotice(
        'error',
        `Connection to ${machine?.label ?? machine?.host ?? machineId} was lost`
      )
    })
    api.connection.onStatus((machines) => {
      const before = get().machines
      const beforeIds = new Set(before.map((machine) => machine.machineId))
      const nextIds = new Set(machines.map((machine) => machine.machineId))
      const sessionMachines = mergeSessionMachines(get().sessionMachines, machines)
      const current = get().activeMachineId
      // A machine that was active and drops out of the pool is gone, not "pick
      // another one for the user" - falling back to machines[0] here was the
      // silent auto-switch that pointed a stale drawer/selection/terminal at
      // the wrong host. That fallback only makes sense when nothing was active
      // yet (first connect), which is the `else` branch below.
      const preferred = current
        ? nextIds.has(current)
          ? current
          : null
        : ((storedActiveMachine() && nextIds.has(storedActiveMachine()!) ? storedActiveMachine() : null) ??
            machines[0]?.machineId ??
            null)
      const activeRevisionChanged =
        preferred != null &&
        preferred === current &&
        before.find((machine) => machine.machineId === preferred)?.revision !==
          machines.find((machine) => machine.machineId === preferred)?.revision
      // The pool list is connected machines only, so a new id means a host just
      // went live and `modules:specs` can now return its pages.
      const newlyLive = machines.some((machine) => !beforeIds.has(machine.machineId))

      set({ machines, sessionMachines })
      void (async () => {
        if (newlyLive) await refreshModuleSpecs()
        if (preferred !== current || activeRevisionChanged) {
          await get().setActiveMachine(preferred)
          return
        }
        set({
          status: machines.find((machine) => machine.machineId === preferred) ?? { connected: false }
        })
      })().catch((err) => get().noticeError(err))

      if (selfChanging === 0) {
        if (activeRevisionChanged && preferred) {
          const machine = machines.find((entry) => entry.machineId === preferred)
          get().showNotice(
            'info',
            `Another client reconnected ${machine?.label ?? machine?.host ?? preferred}`
          )
        }
        for (const machine of machines) {
          if (!beforeIds.has(machine.machineId)) {
            get().showNotice(
              'info',
              `Another client connected to ${machine.label ?? machine.host ?? machine.machineId}`
            )
          }
        }
        for (const machine of before) {
          if (!nextIds.has(machine.machineId)) {
            // push:conn-lost already toasted "Connection ... was lost" for
            // this drop; announcing the same disappearance again as another
            // client's doing would be a second, contradictory message.
            if (Date.now() - (recentlyLost.get(machine.machineId) ?? 0) < RECENTLY_LOST_MS) {
              continue
            }
            get().showNotice(
              'info',
              `Another client disconnected ${machine.label ?? machine.host ?? machine.machineId}`
            )
          }
        }
      }
    })
    api.terminals.onExit(({ id }) => {
      void get().refreshTerminals()
      // A block-opened terminal's entry has to go the moment its PTY does,
      // even while the block that opened it is not mounted (its drawer is
      // closed, its machine is not the active one) - otherwise reopening it
      // later renders a dead xterm instead of the "open shell" button.
      const stale = Object.entries(get().openBlockTerminals).find(([, v]) => v.terminalId === id)
      if (stale) get().setBlockTerminal(stale[0], null)
    })
    startDocumentVisibilityTracking(() => get().activeTab)

    await get().startSession()
  },

  async retryInit() {
    set({ initError: null })
    if (!get().initialized) {
      await get().init()
      return
    }
    await get().startSession()
  },

  async startSession() {
    try {
      // Whether a login is needed is the first thing to know: with one required
      // and no session, opening the socket would only be refused.
      const auth = await api.auth.status()
      set({ auth, initError: null })
      if (auth.authEnabled && !auth.authenticated) return
      await get().boot()
    } catch (err) {
      set({ initError: errorMessage(err) })
    }
  },

  async boot() {
    await wsClient.connect()
    let settings = await api.settings.get()
    // This browser's own choice always wins; the server is only consulted the
    // first time it has none, and only to seed a starting point for it.
    let density = readLocalDensity()
    if (!density) {
      // First run: pick density from the actual screen resolution, the same
      // way the server used to for every browser before this was per-device.
      if (!settings.densityAutoDetected) {
        const w = window.screen.width * (window.devicePixelRatio || 1)
        density = w >= 2304 ? 'high' : w >= 1728 ? 'medium' : 'low'
        settings = await api.settings.patch({ density, densityAutoDetected: true })
      } else {
        density = settings.density
      }
      localStorage.setItem(DENSITY_KEY, density)
    }
    let theme = readLocalTheme()
    if (!theme) {
      theme = settings.theme
      localStorage.setItem(THEME_KEY, theme)
    }
    applyDensity(density)
    applyTheme(theme)
    set({ settings, theme, density, overviewWindow: settings.historyWindow })
    await get().reseed()
  },

  async adoptSession() {
    try {
      const auth = await api.auth.status()
      set({ auth })
      wsClient.disconnect()
      await get().boot()
    } catch (err) {
      get().noticeError(err)
    } finally {
      // However that went, a 4401 from here on is a real one again.
      set({ reauthPending: false })
    }
  },

  requireLogin(reason) {
    wsClient.disconnect()
    set({
      reauthPending: false,
      auth: { authEnabled: true, authenticated: false, username: null, locked: false },
      settings: null,
      machines: [],
      activeMachineId: null,
      sessionMachines: [],
      status: { connected: false },
      modules: [],
      enabledModules: [],
      ...emptySession()
    })
    persistActiveMachine(null)
    writeSessionMachines([])
    if (reason) get().showNotice('error', reason)
  },

  async logout() {
    await api.auth.logout()
    get().requireLogin()
  },

  /**
   * The server holds the session, not the browser: on a reload - or on a
   * reconnect after the socket dropped - what it already collected is fetched
   * back instead of starting from an empty page.
   */
  async reseed() {
    const [machines, modules, settings] = await Promise.all([
      api.connection.status(),
      api.modules.list(),
      // A reconnect can span a settings change (another browser, a restart);
      // without this the tab carries its pre-disconnect copy forward.
      api.settings.get()
    ])
    // Everything is asked for before any of it is applied. A socket that goes
    // away mid-reseed - a restart that drains twice, an update script that
    // starts the server, stops it and starts it again - used to leave the tab
    // holding the new module list beside the old machine list, with a machine
    // selected the server no longer had. Seeding also needs the specs (a
    // module's `streams`) to be there, which setModules only kicks off.
    await refreshModuleSpecs()
    const sessionMachines = mergeSessionMachines(get().sessionMachines, machines)
    get().setSettingsFull(settings)
    get().setModules(modules)
    // A boot whose reseed was cut off left the error screen up with nothing to
    // take it down again; the reconnect that follows ends up here.
    set({ machines, sessionMachines, initError: null })
    const current = get().activeMachineId
    const stored = storedActiveMachine()
    // Same rule as onStatus: only fall back to machines[0] when nothing was
    // active before this reseed, not when the active machine just dropped out.
    const active = current
      ? machines.some((machine) => machine.machineId === current)
        ? current
        : null
      : ((stored && machines.some((machine) => machine.machineId === stored) ? stored : null) ??
          machines[0]?.machineId ??
          null)
    if (!active) {
      persistActiveMachine(null)
      api.ui.setActiveMachine(null)
      set({ activeMachineId: null, status: { connected: false }, ...emptySession() })
      return
    }
    await get().setActiveMachine(active)
  },

  async connect(cfg) {
    set({ connecting: true })
    selfChanging++
    try {
      const res = await api.connection.connect(cfg)
      if (!res.ok) {
        if (!res.hostKey) get().showNotice('error', res.error || 'Connection failed')
        return res
      }
      if (res.error) {
        // Connected, but with a warning (e.g. sudo password rejected).
        get().showNotice('error', res.error)
      }
      const machines = await api.connection.status()
      const sessionMachines = mergeSessionMachines(get().sessionMachines, machines)
      set({ machines, sessionMachines, activeTab: 'overview' })
      // Specs were fetched at boot while nothing was live; pages exist only
      // after activate(), which connect just awaited on the server.
      await refreshModuleSpecs()
      if (res.machineId) await get().setActiveMachine(res.machineId)
      reportActiveTab('overview')
      return res
    } finally {
      selfChanging--
      set({ connecting: false })
    }
  },

  async reconnect(savedId, confirmation) {
    set({ connecting: true })
    selfChanging++
    try {
      const res = await api.connection.reconnect(savedId, confirmation)
      if (!res.ok) {
        if (!res.hostKey && !res.needsCredentials) {
          get().showNotice('error', res.error || 'Reconnect failed')
        }
        return res
      }
      if (res.error) get().showNotice('error', res.error)
      const machines = await api.connection.status()
      const sessionMachines = mergeSessionMachines(get().sessionMachines, machines)
      set({ machines, sessionMachines })
      await refreshModuleSpecs()
      if (res.machineId) await get().setActiveMachine(res.machineId)
      return res
    } finally {
      selfChanging--
      set({ connecting: false })
    }
  },

  async disconnect(machineId) {
    const id = machineId ?? get().activeMachineId
    if (!id) return
    const wasActive = id === get().activeMachineId
    selfChanging++
    try {
      await api.connection.disconnect(id)
    } finally {
      selfChanging--
    }
    if (!wasActive) {
      // Nothing about the active machine changed - a full reseed would still
      // wipe and refetch its rings/bus/terminals for one pointless round-trip.
      const machines = await api.connection.status()
      set({ machines, sessionMachines: mergeSessionMachines(get().sessionMachines, machines) })
      return
    }
    await get().reseed()
  },

  async setActiveMachine(machineId) {
    const generation = ++machineSeedGeneration
    const machine = machineId
      ? get().machines.find((entry) => entry.machineId === machineId)
      : undefined
    if (!machine) {
      persistActiveMachine(null)
      api.ui.setActiveMachine(null)
      set({ activeMachineId: null, status: { connected: false }, ...emptySession() })
      return
    }

    persistActiveMachine(machine.machineId)
    api.ui.setActiveMachine(machine.machineId)
    set({
      ...emptySession(),
      activeMachineId: machine.machineId,
      status: machine
    })
    const history = await api.metrics.history(machine.machineId)
    if (generation !== machineSeedGeneration || get().activeMachineId !== machine.machineId) return
    seedModuleSnapshots(history.modules)
    // The collectors do not stop while this fetch is in flight, and the tab is
    // already listening as the new machine: what arrived in between is newer
    // than anything the reply can hold. Replacing the session with the reply
    // threw those samples away - on a slow link, the first seconds of a chart
    // stayed empty even though the data was already here.
    set((st) => ({
      system: prune(mergeByTime(history.system, st.system)),
      topNow: newerOf(history.top, st.topNow),
      servicesNow: newerOf(history.services, st.servicesNow)
    }))
    await get().refreshTerminals()
    reportActiveTab(get().activeTab)
  },

  setActiveTab(tab) {
    set({ activeTab: tab })
    // Main process starts/stops the tab-scoped detail collectors on this.
    reportActiveTab(tab)
  },

  setOverviewWindow(sec) {
    set({ overviewWindow: sec })
  },

  /**
   * Send only what changed. The merge is the server's: merging here would
   * merge into whatever copy this tab loaded, so saving one toggle would
   * quietly restore every other setting to how it looked back then - undoing
   * whatever another browser had changed in between.
   */
  async updateSettings(patch) {
    if (!get().settings) throw new Error('settings have not been loaded yet')
    const saved = await api.settings.patch(patch)
    get().setSettingsFull(saved)
    return saved
  },

  setSettingsFull(s) {
    // Theme and density are per-device (see readLocalTheme/readLocalDensity)
    // and deliberately not applied here: this runs for every settings change
    // from any browser, and re-applying s.theme/s.density would overwrite
    // what this browser chose for itself with whatever the server happens to
    // still hold as its seed value.
    // The Overview's picker follows the configured default until somebody
    // moves it, so a change in Settings has to be visible without a reload.
    const previous = get().settings
    const followWindow = previous?.historyWindow !== s.historyWindow
    set({ settings: s, ...(followWindow ? { overviewWindow: s.historyWindow } : {}) })
  },

  setTheme(theme) {
    localStorage.setItem(THEME_KEY, theme)
    applyTheme(theme)
    set({ theme })
  },

  setDensity(density) {
    localStorage.setItem(DENSITY_KEY, density)
    applyDensity(density)
    set({ density })
  },

  setModules(list) {
    const enabled = list.filter((m) => m.state.enabled && !m.problem).map((m) => m.manifest.id)
    // A module that was just switched off keeps its last snapshot in the bus,
    // which would look current when it is switched back on.
    for (const id of get().enabledModules) {
      if (!enabled.includes(id)) clearModule(id)
    }
    set({ modules: list, enabledModules: enabled })
    // Whatever changed the list - install, uninstall, reload, enable, disable
    // - the pages and widgets it renders from need a fresh copy too.
    void refreshModuleSpecs()
  },

  moduleNotices: [],
  noticesReadAt: 0,

  markNoticesRead() {
    set({ noticesReadAt: Date.now() })
  },

  clearModuleNotices() {
    // Browser-local. The server's ring is a rolling history shared by every
    // browser, and one person dismissing a list should not delete what another
    // has not read yet.
    set({ moduleNotices: [], noticesReadAt: Date.now() })
  },

  showNotice(kind, text) {
    if (kind === 'error') toast.error(text)
    else toast.info(text)
  },

  noticeError(err) {
    if (isTransportNoise(err, get().server)) return
    get().showNotice('error', errorMessage(err))
  },

  setReauthPending(pending) {
    set({ reauthPending: pending })
  },

  async refreshTerminals() {
    try {
      const machineId = get().activeMachineId
      const terminals = (await api.terminals.list()).filter(
        (terminal) => terminal.machineId === machineId
      )
      set({ terminals })
    } catch (err) {
      get().noticeError(err)
    }
  },

  setBlockTerminal(key, value) {
    set((st) => {
      const next = { ...st.openBlockTerminals }
      if (value) next[key] = value
      else delete next[key]
      return { openBlockTerminals: next }
    })
  },

  // The owning module pushes the fresh snapshot itself, so this only has to
  // keep the button spinning until the reading is in.
  async refreshSlow(target) {
    const machineId = get().activeMachineId
    if (!machineId) return
    if (get().slowRefreshing[target]) return
    set((st) => ({ slowRefreshing: { ...st.slowRefreshing, [target]: true } }))
    try {
      await api.metrics.refreshSlow(machineId, target)
    } catch (err) {
      get().noticeError(err)
    } finally {
      set((st) => ({ slowRefreshing: { ...st.slowRefreshing, [target]: false } }))
    }
  }
}))

export function applyDensity(density: Density): void {
  document.documentElement.dataset.density = density
}

const systemDark = (): boolean => window.matchMedia('(prefers-color-scheme: dark)').matches

/**
 * Tailwind's dark variant is class-based here (see @custom-variant in
 * styles.css). `dark` is mirrored into the store because anything painting on a
 * canvas (xterm, the charts) cannot read a CSS variable through a class and has
 * to be told when the resolved scheme changed - which 'system' does without the
 * setting itself changing.
 */
export function applyTheme(theme: Theme): void {
  const dark = theme === 'dark' || (theme === 'system' && systemDark())
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  if (useApp.getState().dark !== dark) useApp.setState({ dark })
}

/** Registered once for the lifetime of the page. */
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  const theme = useApp.getState().theme
  if (theme === 'system') applyTheme(theme)
})
