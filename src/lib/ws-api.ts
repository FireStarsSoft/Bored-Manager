import type {
  AppSettings,
  AuthStatus,
  ConnectionConfig,
  ConnectionResult,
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
  UpdateRepoInfo,
  UpdateResult,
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
import type { Api, AppInfo, SavedSettings } from './api'
import type { HelloPayload } from '@shared/types'
import type { WsClient } from './ws-client'

/**
 * Every call the UI can make, mapped onto the transport. This is the file that
 * replaced preload.ts: same channel names, same shapes, a WebSocket instead of
 * ipcRenderer - plus the three things a socket cannot do (download a file,
 * upload a file), which go over plain HTTP.
 */

/** POST a single file to an /api route as multipart/form-data. */
async function postFile<T>(path: string, file: File): Promise<T> {
  const body = new FormData()
  body.append('file', file)
  const response = await fetch(path, { method: 'POST', body })
  const text = await response.text()
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    throw new Error(`the server replied with something unexpected (${response.status})`)
  }
  if (!response.ok) {
    const error = (json as { error?: string } | null)?.error
    throw new Error(error || `the server replied ${response.status}`)
  }
  return json as T
}

/** Ask the browser to save a URL, without opening a window a blocker may eat. */
function downloadUrl(url: string): void {
  const link = document.createElement('a')
  link.href = url
  link.download = ''
  document.body.append(link)
  link.click()
  link.remove()
}

export function createWsApi(client: WsClient): Api {
  const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> =>
    client.invoke<T>(channel, ...args)
  const on = <T>(channel: string, cb: (payload: T) => void): (() => void) =>
    client.on(channel, (payload) => cb(payload as T))

  return {
    connection: {
      connect: (cfg: ConnectionConfig) => invoke<ConnectionResult>('conn:connect', cfg),
      reconnect: (savedId: string, confirmation?: ConnectionConfig['hostKeyConfirmation']) =>
        invoke<ConnectionResult>('conn:reconnect', savedId, confirmation),
      disconnect: (machineId: string) => invoke<OkResult>('conn:disconnect', machineId),
      status: () => invoke<MachineStatus[]>('conn:status'),
      listSaved: () => invoke<SavedConnection[]>('conn:list'),
      deleteSaved: (id: string) => invoke<SavedConnection[]>('conn:delete', id),
      onLost: (cb: (payload: { machineId: string }) => void) => on('push:conn-lost', cb),
      onStatus: (cb: (machines: MachineStatus[]) => void) => on('push:conn-status', cb)
    },

    metrics: {
      history: (machineId: string) => invoke<HistoryPayload>('metrics:history', machineId),
      refreshSlow: (machineId: string, target: SlowRefreshTarget) =>
        invoke<void>('metrics:refreshSlow', machineId, target),
      onSystem: (cb: (s: MachinePayload<SystemSnapshot>) => void) => on('push:system', cb),
      onTop: (cb: (s: MachinePayload<TopConsumersSnapshot>) => void) => on('push:top', cb),
      onServices: (cb: (s: ServicesSnapshot) => void) => on('push:services', cb)
    },

    history: {
      query: (
        machineId: string,
        stream: HistoryStream,
        windowSec: number,
        maxPoints?: number
      ) => invoke<HistoryPoint[]>('history:query', machineId, stream, windowSec, maxPoints),
      stats: () => invoke<HistoryStats>('history:stats'),
      flush: () => invoke<HistoryStats>('history:flush'),
      purge: () => invoke<HistoryStats>('history:purge'),
      folder: () => invoke<string>('history:folder')
    },

    ui: {
      setActiveTab: (tab: string | null) => client.send('ui:activeTab', tab),
      setActiveMachine: (machineId: string | null) =>
        client.send('ui:activeMachine', machineId)
    },

    packages: {
      overview: (machineId: string) =>
        invoke<PackagesOverview>('packages:overview', machineId),
      search: (machineId: string, query: string) =>
        invoke<PackageSearchResult[]>('packages:search', machineId, query),
      action: (machineId: string, action: PkgAction, pkg?: string) =>
        invoke<OkResult>('packages:action', machineId, action, pkg),
      cancel: (machineId: string) => invoke<void>('packages:cancel', machineId),
      state: (machineId: string) => invoke<PkgActionState>('packages:state', machineId),
      onLog: (cb: (payload: MachinePayload<string>) => void) => on('packages:log', cb),
      onState: (cb: (payload: MachinePayload<PkgActionState>) => void) =>
        on('packages:state', cb)
    },

    terminals: {
      create: (
        machineId: string,
        preset: TerminalPreset,
        cols: number,
        rows: number,
        customCommand?: string
      ) => invoke<TerminalInfo | OkResult>('term:create', machineId, preset, cols, rows, customCommand),
      createForModule: (
        machineId: string,
        moduleId: string,
        method: string,
        args: unknown[],
        cols: number,
        rows: number
      ) =>
        invoke<TerminalInfo | OkResult>(
          'term:createForModule',
          machineId,
          moduleId,
          method,
          args,
          cols,
          rows
        ),
      list: () => invoke<TerminalInfo[]>('term:list'),
      buffer: (id: string) => invoke<TerminalReplay>('term:buffer', id),
      write: (id: string, data: string) => client.send('term:write', id, data),
      resize: (id: string, cols: number, rows: number) =>
        client.send('term:resize', id, cols, rows),
      dispose: (id: string) => invoke<void>('term:dispose', id),
      onData: (cb: (p: { id: string; data: string; seq: number }) => void) => on('term:data', cb),
      onExit: (cb: (p: { id: string }) => void) => on('term:exit', cb)
    },

    settings: {
      get: () => invoke<AppSettings>('settings:get'),
      set: (s: AppSettings) => invoke<SavedSettings>('settings:set', s),
      patch: (patch: SettingsPatch) => invoke<SavedSettings>('settings:patch', patch),
      export: () => downloadUrl('/api/settings/export'),
      import: (file: File) =>
        postFile<OkResult & { settings?: AppSettings }>('/api/settings/import', file),
      onChanged: (cb: (settings: AppSettings) => void) => on('push:settings', cb)
    },

    update: {
      state: () => invoke<UpdateState>('update:state'),
      check: (url: string) => invoke<UpdateState>('update:check', url),
      checkRepo: () => invoke<UpdateRepoInfo>('update:checkRepo'),
      checkFile: (file: File) => postFile<UpdateState>('/api/update/check-file', file),
      cancel: () => invoke<UpdateState>('update:cancel'),
      apply: () => invoke<OkResult>('update:apply'),
      consumeResult: () => invoke<UpdateResult | null>('update:consumeResult'),
      onState: (cb: (s: UpdateState) => void) => on('push:update', cb),
      onResult: (cb: (result: UpdateResult) => void) => on('push:update-result', cb)
    },

    modules: {
      list: () => invoke<ModuleDescriptor[]>('modules:list'),
      docs: (id: string) => invoke<ModuleDocs>('modules:docs', id),
      specs: () => invoke<ModuleSpecsEntry[]>('modules:specs'),
      setEnabled: (id: string, enabled: boolean) =>
        invoke<ModuleDescriptor[]>('modules:setEnabled', id, enabled),
      verify: (id: string) => invoke<ModuleDescriptor[]>('modules:verify', id),
      reload: (id: string) => invoke<{ ok: true } | { ok: false; error: string }>('modules:reload', id),
      installState: () => invoke<ModuleInstallState>('modules:installState'),
      checkUrl: (url: string, forModuleId?: string) =>
        invoke<ModuleInstallState>('modules:checkUrl', url, forModuleId),
      checkFile: (file: File) => postFile<ModuleInstallState>('/api/modules/check-file', file),
      install: (confirmationToken: string) =>
        invoke<ModuleInstallState>('modules:install', confirmationToken),
      uninstall: (id: string) => invoke<ModuleInstallState>('modules:uninstall', id),
      cancel: () => invoke<ModuleInstallState>('modules:cancel'),
      recover: () => invoke<ModuleInstallState>('modules:recover'),
      discardTransaction: (transactionId: string) =>
        invoke<ModuleInstallState>('modules:discardTransaction', transactionId),
      onInstallState: (cb: (s: ModuleInstallState) => void) => on('push:modules', cb),
      onListChanged: (cb: (list: ModuleDescriptor[]) => void) => on('push:modules-list', cb),
      onNotice: (cb: (notice: ModuleNoticeEvent) => void) => on('push:module-notice', cb),
      onNoticeBacklog: (cb: (notices: ModuleNoticeEvent[]) => void) =>
        on('push:module-notices', cb),
      catalog: () => invoke<ModuleCatalog>('modules:catalog'),
      catalogRefresh: () => invoke<ModuleCatalog>('modules:catalogRefresh'),
      directory: () => invoke<ModuleDirectory>('modules:directory'),
      updatesRefresh: () => invoke<ModuleDirectory>('modules:updatesRefresh'),
      storage: () => invoke<ModuleStorageReport>('modules:storage'),
      clearStorage: (id: string) => invoke<ModuleStorageReport>('modules:clearStorage', id),

      invoke: <T>(machineId: string, moduleId: string, method: string, args: unknown[]) =>
        invoke<T>(`module:${moduleId}:invoke:${method}`, machineId, ...args),
      logsStart: (machineId: string, moduleId: string, startMethod: string, stopMethod: string, args: unknown[]) =>
        invoke<unknown>('module:logs:start', machineId, moduleId, startMethod, stopMethod, args),
      logsStop: (machineId: string, moduleId: string, stopMethod: string, args: unknown[]) =>
        invoke<void>('module:logs:stop', machineId, moduleId, stopMethod, args),
      onEvent: <T>(
        moduleId: string,
        event: string,
        cb: (payload: MachinePayload<T>) => void
      ) =>
        on(`module:${moduleId}:event:${event}`, cb)
    },

    app: {
      // version can change under a page that stays open across an update, so
      // this is never cached - see push:hello/__APP_VERSION__ in store.ts for
      // the reload prompt that actually reacts to that.
      info: () => invoke<AppInfo>('app:info'),
      restart: () => invoke<void>('app:restart'),
      onHello: (cb: (payload: HelloPayload) => void) => on('push:hello', cb)
    },

    auth: {
      status: async () => {
        const res = await fetch('/api/auth/status')
        if (!res.ok) throw new Error(`auth status failed (${res.status})`)
        return (await res.json()) as AuthStatus
      },
      login: async (username: string, password: string) => {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username, password })
        })
        const body = (await res.json().catch(() => ({}))) as {
          ok?: boolean
          locked?: boolean
          remaining?: number
          error?: string
        }
        return {
          ok: res.ok && body.ok === true,
          locked: res.status === 423 || body.locked === true,
          remaining: body.remaining,
          error: body.error
        }
      },
      logout: async () => {
        await fetch('/api/auth/logout', { method: 'POST' })
      },
      users: () => invoke<UserAccount[]>('auth:users'),
      createUser: (username: string, password: string) =>
        invoke<UserAccount[]>('auth:createUser', { username, password }),
      deleteUser: (username: string) => invoke<UserAccount[]>('auth:deleteUser', { username }),
      setPassword: (username: string, password: string) =>
        invoke<UserAccount[]>('auth:setPassword', { username, password }),
      setEnabled: (enabled: boolean) => invoke<AppSettings>('auth:setEnabled', { enabled })
    }
  }
}
