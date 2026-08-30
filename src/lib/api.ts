import type {
  AppSettings,
  AuthStatus,
  ConnectionConfig,
  ConnectionResult,
  HelloPayload,
  HistoryPayload,
  HistoryPoint,
  HistoryStats,
  HistoryStream,
  OkResult,
  MachinePayload,
  MachineStatus,
  PackageSearchResult,
  PackagesOverview,
  PkgAction,
  PkgActionState,
  SavedConnection,
  ServicesSnapshot,
  SlowRefreshTarget,
  SystemSnapshot,
  TerminalInfo,
  TerminalPreset,
  TerminalReplay,
  TopConsumersSnapshot,
  UpdateResult,
  UpdateRepoInfo,
  UpdateState,
  UserAccount
} from '@shared/types'
import type { SettingsPatch } from '@shared/app-settings'
import type {
  ModuleCatalog,
  ModuleDescriptor,
  ModuleDirectory,
  ModuleStorageReport,
  ModuleDocs,
  ModuleInstallState,
  ModuleNoticeEvent
} from '@shared/modules'
import type { ModuleSpecsEntry } from '@shared/module-ui'
import { createWsApi } from './ws-api'
import { wsClient } from './ws-client'

type Unsubscribe = () => void

/** What the host the server runs on is, and which version is running there. */
export interface AppInfo {
  platform: string
  version: string
  /** Whether app:restart is a systemd Restart=on-failure, or a self-launched replacement. */
  supervised: boolean
}

/** Settings as they were written, plus what the write could not do live. */
export type SavedSettings = AppSettings & {
  /** The new port or host only takes effect when the server binds again. */
  restartRequired?: boolean
}

/** Why a login attempt did not work, in the terms the form has to explain. */
export interface LoginResult {
  ok: boolean
  /** Too many wrong passwords for this username or client address: only `unlock` helps now. */
  locked: boolean
  /** Attempts left before that happens. */
  remaining?: number
  error?: string
}

export interface Api {
  connection: {
    connect(cfg: ConnectionConfig): Promise<ConnectionResult>
    reconnect(savedId: string, confirmation?: ConnectionConfig['hostKeyConfirmation']): Promise<ConnectionResult>
    disconnect(machineId: string): Promise<OkResult>
    status(): Promise<MachineStatus[]>
    listSaved(): Promise<SavedConnection[]>
    deleteSaved(id: string): Promise<SavedConnection[]>
    onLost(cb: (payload: { machineId: string }) => void): Unsubscribe
    onStatus(cb: (machines: MachineStatus[]) => void): Unsubscribe
  }
  metrics: {
    history(machineId: string): Promise<HistoryPayload>
    refreshSlow(machineId: string, target: SlowRefreshTarget): Promise<void>
    onSystem(cb: (s: MachinePayload<SystemSnapshot>) => void): Unsubscribe
    onTop(cb: (s: MachinePayload<TopConsumersSnapshot>) => void): Unsubscribe
    onServices(cb: (s: ServicesSnapshot) => void): Unsubscribe
  }
  history: {
    /** `to` is the server's own `Date.now()` at query time, not this browser's - see HelloPayload. */
    query(
      machineId: string,
      stream: HistoryStream,
      windowSec: number,
      maxPoints?: number
    ): Promise<HistoryPoint[]>
    stats(): Promise<HistoryStats>
    flush(): Promise<HistoryStats>
    purge(): Promise<HistoryStats>
    /** Absolute path of the metrics folder on the host, to show and copy. */
    folder(): Promise<string>
  }
  ui: {
    setActiveTab(tab: string | null): void
    setActiveMachine(machineId: string | null): void
  }
  packages: {
    overview(machineId: string): Promise<PackagesOverview>
    search(machineId: string, query: string): Promise<PackageSearchResult[]>
    action(machineId: string, action: PkgAction, pkg?: string): Promise<OkResult>
    cancel(machineId: string): Promise<void>
    state(machineId: string): Promise<PkgActionState>
    onLog(cb: (payload: MachinePayload<string>) => void): Unsubscribe
    onState(cb: (payload: MachinePayload<PkgActionState>) => void): Unsubscribe
  }
  terminals: {
    create(
      machineId: string,
      preset: TerminalPreset,
      cols: number,
      rows: number,
      customCommand?: string
    ): Promise<TerminalInfo | OkResult>
    /**
     * Open a shell whose command line the module composes on the server, so it
     * never passes through this browser - which is what lets one open a
     * session with a credential behind it.
     */
    createForModule(
      machineId: string,
      moduleId: string,
      method: string,
      args: unknown[],
      cols: number,
      rows: number
    ): Promise<TerminalInfo | OkResult>
    list(): Promise<TerminalInfo[]>
    buffer(id: string): Promise<TerminalReplay>
    write(id: string, data: string): void
    resize(id: string, cols: number, rows: number): void
    dispose(id: string): Promise<void>
    onData(cb: (p: { id: string; data: string; seq: number }) => void): Unsubscribe
    onExit(cb: (p: { id: string }) => void): Unsubscribe
  }
  settings: {
    get(): Promise<AppSettings>
    set(s: AppSettings): Promise<SavedSettings>
    /**
     * Change some settings without restating the rest. Preferred over `set`:
     * the merge happens on the server against the document in force, so two
     * browsers changing different things cannot undo each other.
     */
    patch(patch: SettingsPatch): Promise<SavedSettings>
    /** Starts a browser download of the settings file. */
    export(): void
    import(file: File): Promise<OkResult & { settings?: AppSettings }>
    /** Every settings write, from any browser. */
    onChanged(cb: (settings: AppSettings) => void): Unsubscribe
  }
  update: {
    state(): Promise<UpdateState>
    check(url: string): Promise<UpdateState>
    checkRepo(): Promise<UpdateRepoInfo>
    /** Uploads a zip the user picked in the browser and grades it. */
    checkFile(file: File): Promise<UpdateState>
    cancel(): Promise<UpdateState>
    apply(): Promise<OkResult>
    /** Acknowledges the result pushed by onResult; stops it being sent again. */
    consumeResult(): Promise<UpdateResult | null>
    onState(cb: (s: UpdateState) => void): Unsubscribe
    /** Sent on every socket that connects while the last update's result is unacknowledged. */
    onResult(cb: (result: UpdateResult) => void): Unsubscribe
  }
  modules: {
    list(): Promise<ModuleDescriptor[]>
    /** The module's own README/CHANGELOG, read on demand for the Details dialog. */
    docs(id: string): Promise<ModuleDocs>
    /** What every enabled module's pages and widgets render from. */
    specs(): Promise<ModuleSpecsEntry[]>
    setEnabled(id: string, enabled: boolean): Promise<ModuleDescriptor[]>
    verify(id: string): Promise<ModuleDescriptor[]>
    /** Recompile a module's main half and bring it back to life - no restart. */
    reload(id: string): Promise<{ ok: true } | { ok: false; error: string }>
    installState(): Promise<ModuleInstallState>
    /**
     * Grade what is at `url`. `forModuleId` is the row whose Update button
     * started this, so Settings can put the progress panel under it before the
     * archive has been read far enough to name itself; leave it out for the
     * manual URL box.
     */
    checkUrl(url: string, forModuleId?: string): Promise<ModuleInstallState>
    /** Uploads a zip the user picked in the browser and grades it. */
    checkFile(file: File): Promise<ModuleInstallState>
    install(confirmationToken: string): Promise<ModuleInstallState>
    uninstall(id: string): Promise<ModuleInstallState>
    cancel(): Promise<ModuleInstallState>
    /** Retry the startup recovery of an interrupted install/uninstall. */
    recover(): Promise<ModuleInstallState>
    /** Give up on one interrupted operation so the rest can run again. */
    discardTransaction(transactionId: string): Promise<ModuleInstallState>
    onInstallState(cb: (s: ModuleInstallState) => void): Unsubscribe
    onListChanged(cb: (list: ModuleDescriptor[]) => void): Unsubscribe
    /** A module saying something to whoever is using the app, wherever they are in it. */
    onNotice(cb: (notice: ModuleNoticeEvent) => void): Unsubscribe
    /** What modules said while this browser was not connected, oldest first. */
    onNoticeBacklog(cb: (notices: ModuleNoticeEvent[]) => void): Unsubscribe
    /** The community catalog, cached server-side for 24h. */
    catalog(): Promise<ModuleCatalog>
    /** Same, but skips the cache and refetches now. */
    catalogRefresh(): Promise<ModuleCatalog>
    /**
     * Every module the app can offer - the built-in first-party list merged
     * with the catalog - plus the last thing each repository said about its
     * releases. Reads only what is already cached, so opening Settings never
     * spends GitHub API budget.
     */
    directory(): Promise<ModuleDirectory>
    /** Same, but asks every repository now. Only a user press should reach this. */
    updatesRefresh(): Promise<ModuleDirectory>
    /**
     * What every installed module was granted and what it is using. Walked on
     * demand rather than read from the ledger cache, because this is the
     * figure a user decides to clear storage on.
     */
    storage(): Promise<ModuleStorageReport>
    /** Drop one module's record sets, answering with the refreshed picture. */
    clearStorage(id: string): Promise<ModuleStorageReport>
    /** Call a method a module's main half registered with `ctx.handle`. */
    invoke<T>(machineId: string, moduleId: string, method: string, args: unknown[]): Promise<T>
    /**
     * Start a "log" block's stream through the host so it is tracked per
     * client: a second viewer of the same stream (same moduleId/stopMethod/
     * args) attaches to the one already running instead of restarting it, and
     * the host stops it for real only once every holder has released it (an
     * explicit stop, or its socket closing).
     */
    logsStart(machineId: string, moduleId: string, startMethod: string, stopMethod: string, args: unknown[]): Promise<unknown>
    /** Release this client's hold from logsStart, matched by moduleId/stopMethod/args. */
    logsStop(machineId: string, moduleId: string, stopMethod: string, args: unknown[]): Promise<void>
    /** Subscribe to an event a module's main half emits with `ctx.emit`. */
    onEvent<T>(
      moduleId: string,
      event: string,
      cb: (payload: MachinePayload<T>) => void
    ): Unsubscribe
  }
  app: {
    /** Cached after the first call; it cannot change while the page is open. */
    info(): Promise<AppInfo>
    /** Quits; the service manager or the launcher starts the server again. */
    restart(): Promise<void>
    /** Fires once per socket, right as it opens - see HelloPayload. */
    onHello(cb: (payload: HelloPayload) => void): () => void
  }
  /**
   * Logging in is HTTP, not RPC: the session cookie it sets is what the
   * WebSocket is later allowed to open with. Managing accounts is RPC, because
   * by then there is a socket and it is already authenticated.
   */
  auth: {
    status(): Promise<AuthStatus>
    login(username: string, password: string): Promise<LoginResult>
    logout(): Promise<void>
    users(): Promise<UserAccount[]>
    createUser(username: string, password: string): Promise<UserAccount[]>
    deleteUser(username: string): Promise<UserAccount[]>
    setPassword(username: string, password: string): Promise<UserAccount[]>
    /** Rejects with 'set-admin-password-first' when there is no password yet. */
    setEnabled(enabled: boolean): Promise<AppSettings>
  }
}

export const api: Api = createWsApi(wsClient)
