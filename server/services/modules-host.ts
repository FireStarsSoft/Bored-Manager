import { createHash } from 'crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import type { Dirent } from 'fs'
import { join, relative, sep } from 'path'
import { pathToFileURL } from 'url'
import type { AppSettings, DetailPollingMode, RefreshSpeed, SlowRefreshTarget } from '@shared/types'
import { REFRESH_INTERVAL_MS } from '@shared/types'
import type {
  ModuleActivate,
  ModuleContext,
  ModuleDescriptor,
  ModuleDocs,
  ModuleIntegrity,
  ModuleMainInstance,
  ModuleManifest,
  ModuleRuntimeState,
  ModuleSource,
  ModuleStorageGrant,
  ModuleStorageUsage,
  ModuleStreamHandle
} from '@shared/modules'
import {
  MODULE_MANIFEST_FILE,
  compareVersions,
  historyStreamProblem,
  manifestProblems,
  moduleCardId
} from '@shared/modules'
import { specStreamEvents } from '@shared/module-ui'
import type { ModuleSpecsEntry, PageSpec, WidgetSpec } from '@shared/module-ui'
import { specProblems } from '@shared/module-ui'
import { connection } from '../connection'
import type { ConnectionManager } from '../connection'
import type { EventDelivery } from '../rpc'
import { runAsModule } from './module-attribution'
import { Poller } from './poller'
import type { MetricsHistoryService } from './history'
import { compileModule } from './module-compiler'
import { ModuleNotices } from './module-notices'
import type { ModuleNoticeEvent } from '@shared/modules'
import { moduleSecrets } from './module-secrets'
import { grantFor, moduleStorage } from './module-storage'
import {
  appRoot,
  appVersion,
  readModuleConfig,
  readModuleData,
  readModuleRegistry,
  writeModuleConfig,
  writeModuleData,
  writeModuleRegistry
} from './store'

/**
 * Modules are folders read from disk at runtime, not code compiled into the
 * app's bundle: `module.json` is read eagerly for every folder present (it is
 * a few hundred bytes of JSON and the host needs it to build the Settings
 * list even for a module that never activates), but a module's main half is
 * only compiled - with esbuild, see module-compiler.ts - and imported the
 * first time it activates. That is what makes install/update/reload not
 * touch the app's own bundle.
 */

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * True when any connected browser is looking at this module: the bare id
 * (legacy) or a page route `'<moduleId>/<pageId>'`.
 */
export function moduleTabActive(tabs: Set<string>, moduleId: string): boolean {
  for (const tab of tabs) {
    if (tab === moduleId || tab.startsWith(`${moduleId}/`)) return true
  }
  return false
}

/**
 * A tab-gated module is also visible through an enabled Overview widget. A
 * missing widget setting follows the manifest's default, exactly like the
 * renderer does.
 */
export function moduleSurfaceActive(
  tabs: Set<string>,
  moduleId: string,
  manifest: ModuleManifest,
  settings: AppSettings
): boolean {
  if (moduleTabActive(tabs, moduleId)) return true
  if (!moduleTabActive(tabs, 'overview')) return false
  return (manifest.widgets ?? []).some(
    (widget) =>
      settings.overviewWidgets[moduleCardId(moduleId, widget.id)] ??
      widget.defaultEnabled ??
      false
  )
}

/** Which stream events each of a module's pages and widgets reads, by surface id. */
export interface SurfaceEvents {
  pages: Map<string, Set<string>>
  widgets: Map<string, Set<string>>
}

/**
 * True when a surface that is open right now reads `event` - the narrower
 * question behind `ctx.streamActive`.
 *
 * `moduleSurfaceActive` answers "is anybody looking at this module at all",
 * which is the right gate for delivering its events but too coarse for
 * deciding what to collect: the Disk module's Overview card and its File
 * systems page both read only the slow `storage` stream, and answering "yes"
 * for them started the per-process I/O sweep as well - a walk of `/proc` on
 * the target every couple of seconds, for a card showing disk usage.
 *
 * Anything not known falls back to the coarse answer rather than to "no".
 * A spec that failed to load, or one the host has not read yet, must not be
 * the reason a collector stops: the cost of being wrong the other way is a
 * page that never fills in.
 */
export function moduleSurfaceReads(
  tabs: Set<string>,
  moduleId: string,
  manifest: ModuleManifest,
  settings: AppSettings,
  event: string,
  surfaces: SurfaceEvents | null
): boolean {
  if (!surfaces) return moduleSurfaceActive(tabs, moduleId, manifest, settings)
  for (const tab of tabs) {
    if (tab === moduleId) {
      // The bare id is the legacy "whichever page it opens on"; without
      // knowing which, any page reading the event counts.
      for (const events of surfaces.pages.values()) if (events.has(event)) return true
      if (surfaces.pages.size === 0) return true
    } else if (tab.startsWith(`${moduleId}/`)) {
      const events = surfaces.pages.get(tab.slice(moduleId.length + 1))
      if (!events || events.has(event)) return true
    }
  }
  if (!moduleTabActive(tabs, 'overview')) return false
  for (const widget of manifest.widgets ?? []) {
    const enabled =
      settings.overviewWidgets[moduleCardId(moduleId, widget.id)] ??
      widget.defaultEnabled ??
      false
    if (!enabled) continue
    const events = surfaces.widgets.get(widget.id)
    if (!events || events.has(event)) return true
  }
  return false
}

// ---------- Integrity ----------

/** `.dist/` is build output, not something a module ships or the lock records. */
function listFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.dist') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) listFiles(path, base, out)
    else if (entry.isFile()) out.push(relative(base, path).split(sep).join('/'))
  }
  return out
}

/**
 * SHA-256 over the whole module folder: every file's relative path and its
 * bytes, in sorted path order. Sorting makes the digest independent of the
 * order the filesystem hands entries back, and hashing the paths as well means
 * renaming a file changes the hash even when its content did not.
 */
export function moduleFolderHash(dir: string): string {
  const hash = createHash('sha256')
  for (const rel of listFiles(dir).sort()) {
    hash.update(rel)
    hash.update('\0')
    hash.update(readFileSync(join(dir, rel)))
  }
  return hash.digest('hex')
}

// ---------- Discovery ----------

export function modulesDir(): string {
  return join(appRoot(), 'modules')
}

/**
 * The folder a module lives in. The id reaches this from a manifest, from a
 * directory listing and from an RPC call, so it is checked here rather than at
 * each of those: one path separator or `..` and `join` would hand out a folder
 * outside `modules/` - which callers go on to hash, compile into, or delete.
 */
export function moduleDir(id: string): string {
  if (!id || id === '.' || id === '..' || /[\\/]/.test(id)) {
    throw new Error(`"${id}" is not a module folder name`)
  }
  return join(modulesDir(), id)
}

/** The bundle the host imports: build output, rebuilt from source when it moves. */
function distPath(id: string): string {
  return join(moduleDir(id), '.dist', 'main.mjs')
}

/** Hashes recorded when the app was packaged, for the modules it ships with. */
interface ModulesLock {
  modules: Record<string, { version: string; hash: string }>
}

function readLock(): ModulesLock['modules'] {
  try {
    const file = join(modulesDir(), 'modules.lock.json')
    if (!existsSync(file)) return {}
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<ModulesLock>
    return raw.modules ?? {}
  } catch {
    return {}
  }
}

function readTextFile(dir: string, name: string): string | undefined {
  try {
    const path = join(dir, name)
    if (!existsSync(path) || !statSync(path).isFile()) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

interface LoadedModule {
  manifest: ModuleManifest
  /** Set when the module cannot be run, with the reason to show the user. */
  problem?: string
}

/**
 * A folder the installer parked mid-transaction: `<id>.candidate-<txid>` or
 * `<id>.backup-<txid>`. It holds a real `module.json`, so discovery would
 * otherwise adopt it as a module of its own - give it a registry entry that
 * `init()` persists, and list it for ever after as a broken module whose id
 * does not match its folder name. Recovery removes these itself when it can;
 * this is what keeps one it could *not* finish from turning into a permanent
 * phantom in Settings.
 */
const TRANSACTION_LEFTOVER = /\.(candidate|backup)-[0-9a-f]{32}$/

/** Read and validate one folder's `module.json`; `null` when the folder has none. */
function readManifest(folder: string): LoadedModule | null {
  if (TRANSACTION_LEFTOVER.test(folder)) return null
  const dir = moduleDir(folder)
  const manifestPath = join(dir, MODULE_MANIFEST_FILE)
  if (!existsSync(manifestPath)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (err) {
    return { manifest: { id: folder } as ModuleManifest, problem: `module.json is not valid JSON: ${message(err)}` }
  }
  const problems = manifestProblems(raw)
  const manifest = { ...(raw as ModuleManifest), id: folder }
  const rawId = (raw as Partial<ModuleManifest>).id
  if (rawId && rawId !== folder) {
    problems.push(`id "${rawId}" does not match the folder name "${folder}"`)
  }
  if (manifest.entries?.main && !existsSync(join(dir, manifest.entries.main))) {
    problems.push(`entries.main does not exist: ${manifest.entries.main}`)
  }
  return { manifest, problem: problems.length ? problems.join('; ') : undefined }
}

/** Every module folder present on disk, keyed by id. A folder with a broken manifest is kept with a `problem` instead of being hidden. */
function discoverModules(): Map<string, LoadedModule> {
  const out = new Map<string, LoadedModule>()
  const dir = modulesDir()
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const loaded = readManifest(entry.name)
      if (loaded) out.set(entry.name, loaded)
    } catch (error) {
      out.set(entry.name, {
        manifest: { id: entry.name } as ModuleManifest,
        problem: `module discovery failed: ${message(error)}`
      })
    }
  }
  return out
}

/**
 * Modules that changed folder name between app versions. The registry is keyed
 * by folder, so without this the successor arrives as a brand new module at
 * its own `defaultEnabled` - which for Container is off, silently taking away
 * a page the user had been using.
 */
const RENAMED_MODULES: Record<string, string> = { docker: 'container' }

/**
 * Move the old id's registry entry onto the new one. Only the switch and the
 * install date are worth keeping - the version, hash and source describe the
 * folder that is actually on disk, and letting the old hash through would
 * report the new module as modified. The old entry goes either way: if that
 * folder is still there (an update unpacked over the previous install) it then
 * comes back as a new, switched-off module rather than running alongside its
 * own successor.
 */
function carryOverRenamed(
  stored: Record<string, ModuleRuntimeState>,
  onDisk: Map<string, LoadedModule>,
  lock: ModulesLock['modules']
): void {
  for (const [from, to] of Object.entries(RENAMED_MODULES)) {
    const previous = stored[from]
    if (!previous || stored[to] || !onDisk.has(to)) continue
    stored[to] = {
      id: to,
      enabled: previous.enabled,
      version: '0.0.0',
      hash: '',
      source: lock[to] != null ? 'default' : previous.source,
      installedAt: previous.installedAt,
      updatedAt: Date.now()
    }
    delete stored[from]
  }
}

/**
 * The hash a module carries into this session. Normally the one recorded when
 * it was installed - comparing against that is the whole point of the check.
 *
 * The exception is a module the app itself ships, at a version the registry
 * has not seen: an app update replaces those folders wholesale without going
 * through the installer, so the previous version's hash would not match and
 * every updated module would be reported as tampered with. The lock file that
 * arrived alongside those files says what they should hash to, and it only
 * answers for the exact version on disk - a folder edited by hand still fails.
 */
function carriedHash(
  prev: ModuleRuntimeState,
  locked: ModulesLock['modules'][string] | undefined,
  version: string
): string {
  if (prev.version === version) return prev.hash
  return locked?.version === version ? locked.hash : prev.hash
}

// ---------- The host ----------

/**
 * The machine-scoped services a module main instance is allowed to reach.
 * MachinePool exposes these through the optional resolver callbacks below;
 * the singleton services remain as a compatibility runtime for old callers.
 */
export interface ModuleMachineRuntime {
  id: string
  manager: ConnectionManager
  history: MetricsHistoryService
}

const LEGACY_MACHINE_ID = 'legacy'

/**
 * One running module, and everything the app has to be able to take back off
 * it. `instance` is what the module returned; the four collections are what
 * the app handed out and therefore what it can revoke without the module's
 * cooperation - which is the whole point, since a module that is being
 * switched off is not necessarily one that behaves.
 */
/**
 * A command a module started, and whether the module has asked for it to stop.
 *
 * The flag is the difference between "left running" and "dying": kill() only
 * signals the process, and the exit that drops the stream from `Live.streams`
 * arrives a tick later - so a module that killed its stream in `dispose()` is
 * still holding one at the moment deactivation counts them.
 */
interface TrackedStream {
  handle: ModuleStreamHandle
  killed: boolean
}

interface Live {
  machineId: string
  runtime: ModuleMachineRuntime
  instance: ModuleMainInstance
  /** RPC channels registered through `ctx.handle`. */
  handlers: Set<string>
  /** Every poller `ctx.createPoller` handed out; the ones still ticking are stopped if `dispose()` did not. */
  pollers: Set<Poller>
  /** Commands started through `ctx.stream` that are still running - each drops out when it exits. */
  streams: Set<TrackedStream>
  /** Callbacks registered through `ctx.onConfigChange`, notified by any instance's `configSet`. */
  configListeners: Set<(value: unknown) => void>
  /**
   * What `ctx.detailMode` answered, keyed by the settings key the module asked
   * about. Recorded rather than guessed from the module's id: which key a
   * module reads is its own business, and the answer is the only thing that
   * says whether its collectors stop when nobody is looking - which is what
   * decides who its snapshots are worth sending to (see `emitDelivery`).
   */
  detailModes: Map<string, DetailPollingMode>
  /** Flipped before `dispose()`; every `ctx` member throws once it is set. */
  revoked: boolean
}

interface RegisteredModuleHandler {
  live: Live
  fn: (...args: unknown[]) => unknown
}

interface PendingActivation {
  runtime: ModuleMachineRuntime
  epoch: number
  generation: number
  machineEpoch: number
  compiled: boolean
  promise: Promise<{ ok: true } | { ok: false; error: string }>
}

/**
 * Owns the installed modules: which ones exist, whether their files are still
 * the ones that were installed, which are switched on, and the main-process
 * half of the ones that are. Everything outside this file talks to modules
 * through it.
 */
export class ModulesHost {
  private compiled = discoverModules()
  private states = new Map<string, ModuleRuntimeState>()
  private integrity = new Map<string, ModuleIntegrity>()
  private live = new Map<string, Map<string, Live>>()
  private settings: AppSettings | null = null
  /** Tabs open in connected browsers, partitioned by the machine they show. */
  private activeTabsByMachine = new Map<string, Set<string>>()
  /** A Set passed by the old IPC layer applies to each compatibility runtime. */
  private legacyActiveTabs: Set<string> | null = null
  /** Which singleton-backed compatibility machine is current. */
  private hostKey: string | null = null
  private hostKeyWasSet = false
  private readonly legacyRuntime: ModuleMachineRuntime
  /** Prevent an in-flight apply/activation from resurrecting modules during teardown. */
  private suspended = false
  private suspendedMachines = new Set<string>()
  private lifecycleEpoch = 0
  private machineEpochs = new Map<string, number>()
  /** Invalidates one module without disturbing unrelated activation work. */
  private generations = new Map<string, number>()
  /** Activation starts before it becomes live; duplicate apply calls share per-machine work. */
  private pendingActivations = new Map<string, Map<string, PendingActivation>>()
  /** Every machine imports the same output, so concurrent builds of one module are coalesced. */
  private compilePromises = new Map<string, Promise<void>>()
  /** Folder hash `verify()` last computed, which is what a build is keyed on. */
  private sourceHashes = new Map<string, string>()
  /** What is in `.dist` per module: the folder hash it was built from, and its own digest. */
  private built = new Map<string, { source: string; digest: string }>()
  /**
   * The imported bundle, keyed by the bytes it came from. Every machine shares
   * one module object: a per-machine import made a fresh copy of the code for
   * each connection, and ESM never releases one - reconnecting all day grew
   * the heap by a bundle each time. Anything that has to be per-machine lives
   * in `activate()`'s closure, which is per instance either way.
   */
  private loadedActivate = new Map<string, { digest: string; activate: ModuleActivate }>()
  /** Parsed and validated ui/*.json per module, keyed on the files it was built from. */
  private specsCache = new Map<
    string,
    { loaded: LoadedModule; stamp: string; entry: ModuleSpecsEntry }
  >()
  /**
   * Which streams each surface of a module reads, derived from the specs
   * `specsCache` already holds and keyed on the entry it came from, so it is
   * rebuilt exactly when those files are re-read. Answers `ctx.streamActive`,
   * which `applyPollers()` calls on every tab and settings change.
   */
  private surfaceEventsCache = new Map<string, { entry: ModuleSpecsEntry } & SurfaceEvents>()
  /** One public dispatcher fans a declared method out to its machine-local handlers. */
  private rpcHandlers = new Map<string, Map<string, RegisteredModuleHandler>>()
  /** Lifecycle transitions run in request order, including reload and enable changes. */
  private lifecycleTail: Promise<void> = Promise.resolve()

  constructor(
    history: MetricsHistoryService,
    private readonly send: (
      channel: string,
      payload: unknown,
      delivery?: EventDelivery
    ) => void,
    private readonly registerHandler: (channel: string, fn: (...a: unknown[]) => unknown) => void,
    private readonly unregisterHandler: (channel: string) => void,
    private readonly logger: (message: string) => void,
    private readonly resolveMachine?: (machineId: string) => ModuleMachineRuntime | undefined,
    private readonly listMachineIds?: () => string[],
    private readonly sendToMachine?: (
      machineId: string,
      channel: string,
      payload: unknown,
      delivery?: EventDelivery
    ) => void
  ) {
    this.legacyRuntime = { id: LEGACY_MACHINE_ID, manager: connection, history }
    // Delivered to every connected browser rather than only to the ones
    // showing this module: the whole point of a notice is that it reaches
    // somebody who is looking at something else.
    this.notices = new ModuleNotices((notice) => this.send('push:module-notice', notice))
  }

  private readonly notices: ModuleNotices

  /**
   * Read the registry, reconcile it with what is on disk and hash every module.
   * `disabledByMigration` comes from a settings file written before modules
   * existed: a feature the user had switched off stays off.
   */
  init(disabledByMigration: string[]): void {
    const stored = readModuleRegistry()
    const lock = readLock()
    carryOverRenamed(stored, this.compiled, lock)
    const now = Date.now()
    for (const [id, loaded] of this.compiled) {
      const prev = stored[id]
      const isDefault = lock[id] != null
      const version = loaded.manifest.version ?? prev?.version ?? '0.0.0'
      const state: ModuleRuntimeState = prev
        ? {
            ...prev,
            version,
            hash: carriedHash(prev, lock[id], version),
            // An app update replaces shipped module folders without going
            // through the installer, so an entry that says 'zip' (the user
            // once installed over this id) goes stale the moment the folder
            // on disk is the one the lock ships. The lock answering for this
            // exact version is that proof.
            //
            // The lock is evidence in both directions, and the second one
            // matters as soon as a module moves out into a repository of its
            // own: the lock no longer listing this id at all is the app saying
            // it has stopped shipping the module. Without this an upgraded
            // install would call it 'default' forever - a "built in" badge for
            // something the app does not ship, the wrong sentence in the
            // uninstall dialog, and `overwritesDefault` stuck true, which
            // turns every ordinary update of it into a warning the user has to
            // confirm past.
            source:
              lock[id]?.version === version
                ? 'default'
                : lock[id] == null && prev.source === 'default'
                  ? 'zip'
                  : prev.source
          }
        : {
            id,
            enabled: loaded.manifest.defaultEnabled ?? true,
            version: loaded.manifest.version ?? '0.0.0',
            hash: lock[id]?.hash ?? '',
            source: isDefault ? 'default' : 'zip',
            installedAt: now,
            updatedAt: now
          }
      this.states.set(id, state)
    }
    // Only folders actually on disk get a state, so a module that was removed
    // outside the app drops out of the registry here instead of lingering as
    // an entry with nothing behind it.
    this.applyLegacyDisabled(disabledByMigration)
    this.persist()
    this.verifyAll()
    // Grants come from manifests, so they can only be worked out once the
    // installed set is known. The first call also runs the retention sweep,
    // which is what prunes whatever expired while the server was down.
    this.refreshStorageGrants()
  }

  /**
   * Switch off the modules a pre-module settings file wants off. Applied to
   * every module in the list, whether or not the registry already knew it: the
   * list is only ever non-empty right after a v2 file was read, which is
   * exactly when what that file says should win.
   */
  applyLegacyDisabled(ids: readonly string[]): void {
    if (ids.length === 0) return
    let changed = false
    for (const id of ids) {
      const state = this.states.get(id)
      if (!state || !state.enabled) continue
      state.enabled = false
      changed = true
      this.logger(`module ${id}: disabled to match the settings file it was migrated from`)
    }
    if (changed) this.persist()
  }

  /** Recompute the integrity of every module from the files on disk. */
  verifyAll(): void {
    for (const id of this.compiled.keys()) this.verify(id)
  }

  /**
   * Compare the folder on disk against the hash recorded at install time. A
   * module with no recorded hash (installed by an older build, or shipped
   * without a lock file) adopts what is on disk instead of crying wolf.
   */
  verify(id: string): ModuleIntegrity {
    const state = this.states.get(id)
    if (!state) {
      this.sourceHashes.delete(id)
      return 'unknown'
    }
    let hash: string
    try {
      hash = moduleFolderHash(moduleDir(id))
    } catch {
      this.sourceHashes.delete(id)
      this.integrity.set(id, 'unknown')
      return 'unknown'
    }
    // What compileModuleShared decides on: this is already the cost of one
    // full read of the folder, so the build gets it for free.
    this.sourceHashes.set(id, hash)
    if (!state.hash) {
      state.hash = hash
      this.persist()
      this.integrity.set(id, 'ok')
      return 'ok'
    }
    const result: ModuleIntegrity = state.hash === hash ? 'ok' : 'modified'
    this.integrity.set(id, result)
    return result
  }

  private persist(): void {
    writeModuleRegistry(Object.fromEntries(this.states))
  }

  // ---------- Queries ----------

  isEnabled(id: string): boolean {
    const loaded = this.compiled.get(id)
    if (!loaded || loaded.problem) return false
    return this.states.get(id)?.enabled === true
  }

  isLive(id: string): boolean {
    return (this.live.get(id)?.size ?? 0) > 0
  }

  enabledIds(): string[] {
    return [...this.compiled.keys()].filter((id) => this.isEnabled(id))
  }

  /**
   * Everything the Settings page needs, sorted by display name. This is pushed
   * to every connected browser on every module change, so it carries no file
   * contents - `docs()` fetches those for the one module being looked at.
   */
  list(): ModuleDescriptor[] {
    const out: ModuleDescriptor[] = []
    for (const [id, loaded] of this.compiled) {
      const state = this.states.get(id)
      if (!state) continue
      out.push({
        manifest: loaded.manifest,
        state,
        integrity: this.integrity.get(id) ?? 'unknown',
        problem: loaded.problem
      })
    }
    return out.sort((a, b) => (a.manifest.name ?? '').localeCompare(b.manifest.name ?? ''))
  }

  /** The README and CHANGELOG a module ships, read when someone opens its Details. */
  docs(id: string): ModuleDocs | null {
    if (!this.compiled.has(id)) return null
    const dir = moduleDir(id)
    return {
      readme: readTextFile(dir, 'README.md'),
      changelog: readTextFile(dir, 'CHANGELOG.md')
    }
  }

  /** Version and source of an installed module, for the installer's checks. */
  installed(id: string): ModuleRuntimeState | null {
    return this.states.get(id) ?? null
  }

  /**
   * Exact registry state before an installer transaction. The installer keeps
   * this outside the candidate module so an activation that writes config and
   * then fails can restore both the files and the host's in-memory view.
   */
  moduleRegistrySnapshot(): Record<string, ModuleRuntimeState> {
    return Object.fromEntries(
      [...this.states].map(([id, state]) => [id, { ...state }])
    )
  }

  /** Replace the registry with a transaction snapshot and persist it atomically. */
  restoreModuleRegistrySnapshot(snapshot: Record<string, ModuleRuntimeState>): void {
    this.states = new Map(
      Object.entries(snapshot).map(([id, state]) => [id, { ...state }])
    )
    this.persist()
    this.integrity.clear()
    for (const [id, state] of this.states) {
      if (!this.compiled.has(id) || !state.hash) {
        this.integrity.set(id, 'unknown')
        continue
      }
      try {
        this.integrity.set(
          id,
          moduleFolderHash(moduleDir(id)) === state.hash ? 'ok' : 'modified'
        )
      } catch {
        this.integrity.set(id, 'unknown')
      }
    }
  }

  /**
   * What every enabled module's pages and widgets render from. Every browser
   * asks for this whenever the module list changes, and building it reads,
   * parses and validates every spec file of every enabled module - so the
   * result is kept until the files behind it move. `specStamp` is what decides
   * that: a stat per spec, against a full read and validation pass.
   */
  specsPayload(): ModuleSpecsEntry[] {
    const out: ModuleSpecsEntry[] = []
    // Nav and Settings need the JSON as soon as the module is enabled. Whether
    // a runtime is live only decides if its handlers answer; a broken activate
    // sets `problem` and `isEnabled` drops it here.
    for (const [id, loaded] of this.compiled) {
      if (!this.isEnabled(id)) continue
      const stamp = this.specStamp(id, loaded.manifest)
      const cached = this.specsCache.get(id)
      // `loaded` is replaced wholesale by rescan(), so comparing the object
      // covers a manifest that changed under the same files.
      if (cached && cached.loaded === loaded && cached.stamp === stamp) {
        out.push(cached.entry)
        continue
      }
      const dir = moduleDir(id)
      const pages: Record<string, PageSpec> = {}
      const widgets: Record<string, WidgetSpec> = {}
      const pageProblems: Record<string, string> = {}
      const widgetProblems: Record<string, string> = {}
      for (const page of loaded.manifest.pages ?? []) {
        const [spec, problem] = this.readSpec<PageSpec>(
          join(dir, 'ui', 'pages', `${page.id}.json`),
          loaded.manifest,
          id,
          `page "${page.id}"`
        )
        if (spec) pages[page.id] = spec
        else if (problem) pageProblems[page.id] = problem
      }
      for (const widget of loaded.manifest.widgets ?? []) {
        const [spec, problem] = this.readSpec<WidgetSpec>(
          join(dir, 'ui', 'widgets', `${widget.id}.json`),
          loaded.manifest,
          id,
          `widget "${widget.id}"`
        )
        if (spec) widgets[widget.id] = spec
        else if (problem) widgetProblems[widget.id] = problem
      }
      const entry: ModuleSpecsEntry = {
        id,
        manifest: loaded.manifest,
        pages,
        widgets,
        pageProblems,
        widgetProblems
      }
      this.specsCache.set(id, { loaded, stamp, entry })
      out.push(entry)
    }
    return out
  }

  /**
   * Null until this module's specs have been read at all - every browser asks
   * for them at boot, so it is warm in practice, and `moduleSurfaceReads`
   * treats null as "assume every surface reads everything" until then.
   */
  private surfaceEventsOf(id: string): SurfaceEvents | null {
    const entry = this.specsCache.get(id)?.entry
    if (!entry) return null
    const cached = this.surfaceEventsCache.get(id)
    if (cached && cached.entry === entry) return cached
    const built = {
      entry,
      pages: new Map(
        Object.entries(entry.pages).map(([pageId, spec]) => [pageId, specStreamEvents(spec)])
      ),
      widgets: new Map(
        Object.entries(entry.widgets).map(([widgetId, spec]) => [
          widgetId,
          specStreamEvents(spec)
        ])
      )
    }
    this.surfaceEventsCache.set(id, built)
    return built
  }

  /** Identity of the spec files on disk: their sizes and mtimes, in manifest order. */
  private specStamp(id: string, manifest: ModuleManifest): string {
    const dir = moduleDir(id)
    const parts: string[] = []
    const stamp = (kind: string, itemId: string): void => {
      const path = join(dir, 'ui', kind, `${itemId}.json`)
      try {
        const info = statSync(path)
        parts.push(`${kind}/${itemId}:${info.mtimeMs}:${info.size}`)
      } catch {
        // Missing is a state of its own: readSpec reports it as a problem, and
        // the file appearing later has to invalidate this.
        parts.push(`${kind}/${itemId}:-`)
      }
    }
    for (const page of manifest.pages ?? []) stamp('pages', page.id)
    for (const widget of manifest.widgets ?? []) stamp('widgets', widget.id)
    return parts.join('|')
  }

  private readSpec<T extends { blocks: unknown[] }>(
    path: string,
    manifest: ModuleManifest,
    moduleId: string,
    label: string
  ): [T | null, string | null] {
    if (!existsSync(path)) {
      const reason = `${label} has no spec file (${path})`
      this.logger(`module ${moduleId}: ${reason}`)
      return [null, reason]
    }
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch (err) {
      const reason = `${label} spec is not valid JSON: ${message(err)}`
      this.logger(`module ${moduleId}: ${reason}`)
      return [null, reason]
    }
    const problems = specProblems(raw, manifest)
    if (problems.length) {
      const reason = `${label} spec problem: ${problems.join('; ')}`
      this.logger(`module ${moduleId}: ${reason}`)
      return [null, reason]
    }
    return [raw as T, null]
  }

  // ---------- Lifecycle ----------

  configure(
    settings: AppSettings,
    activeTabs: Set<string> | Map<string, Set<string>>
  ): void {
    this.settings = settings
    if (activeTabs instanceof Map) {
      this.legacyActiveTabs = null
      this.activeTabsByMachine = activeTabs
      return
    }
    this.legacyActiveTabs = activeTabs
    this.activeTabsByMachine = new Map()
    for (const machineId of this.listedMachineIds()) {
      this.activeTabsByMachine.set(machineId, activeTabs)
    }
  }

  /**
   * Point per-host module data at the machine that just connected, using the
   * same key the metrics history files use. Set to null on disconnect so a
   * module cannot keep writing to the host it is no longer talking to.
   */
  setHostKey(key: string | null): void {
    const previous = this.legacyMachineId()
    this.hostKey = key
    this.hostKeyWasSet = true
    const next = this.legacyMachineId()
    if (previous !== next && previous) {
      this.bumpMachineEpoch(previous)
      this.deactivateMachine(previous)
      this.activeTabsByMachine.delete(previous)
    }
    this.legacyRuntime.id = next ?? LEGACY_MACHINE_ID
    if (next && this.legacyActiveTabs) {
      this.activeTabsByMachine.set(next, this.legacyActiveTabs)
    }
  }

  /** Stop modules and invalidate every activation already awaiting I/O/import. */
  suspend(): void {
    this.suspended = true
    this.lifecycleEpoch++
    for (const id of this.compiled.keys()) this.bumpGeneration(id)
    this.disposeAll()
  }

  /** Permit a newly connected host to activate the configured modules. */
  resume(): void {
    if (!this.suspended) return
    this.suspended = false
    this.lifecycleEpoch++
  }

  /** Stop only one machine's instances and invalidate activations awaiting it. */
  suspendMachine(machineId: string): void {
    if (!this.suspendedMachines.has(machineId)) {
      this.suspendedMachines.add(machineId)
      this.bumpMachineEpoch(machineId)
    }
    this.deactivateMachine(machineId)
  }

  /** Permit the next apply to recreate one machine's module instances. */
  resumeMachine(machineId: string): void {
    if (!this.suspendedMachines.delete(machineId)) return
    this.bumpMachineEpoch(machineId)
    if (this.legacyActiveTabs) {
      this.activeTabsByMachine.set(machineId, this.legacyActiveTabs)
    }
  }

  /**
   * Bring the running set in line with what is enabled, then let each running
   * module start or stop its own pollers. Called whenever anything that can
   * influence a poller changed.
   */
  apply(): Promise<void> {
    return this.enqueueLifecycle(() => this.applyNow())
  }

  private async applyNow(): Promise<void> {
    if (this.suspended) return
    const epoch = this.lifecycleEpoch
    const runtimes = this.currentMachineRuntimes()
    this.deactivateStale(runtimes)
    const activations: Promise<unknown>[] = []
    for (const id of this.compiled.keys()) {
      if (!this.isEnabled(id)) {
        this.deactivate(id)
        continue
      }
      const running = this.live.get(id)
      for (const [machineId, runtime] of runtimes) {
        if (this.suspendedMachines.has(machineId) || running?.has(machineId)) continue
        activations.push(
          this.activate(
            id,
            machineId,
            runtime,
            epoch,
            this.generation(id),
            this.machineEpoch(machineId)
          )
        )
      }
    }
    if (activations.length) {
      const results = await Promise.all(activations)
      // A cancelled/failed activation used to vanish silently here - that is
      // exactly what hid the runtime-identity bug where no module ever went
      // live. Real races (a newer apply superseding this one) still happen
      // occasionally and are expected; logging them costs nothing and makes
      // a stuck module visible instead of mysteriously empty.
      for (const result of results) {
        if (result && typeof result === 'object' && (result as { ok?: boolean }).ok === false) {
          this.logger(`module activation did not complete: ${(result as { error: string }).error}`)
        }
      }
    }
    if (this.suspended || epoch !== this.lifecycleEpoch) return
    this.deactivateStale(this.currentMachineRuntimes())
    for (const [id, instances] of this.live) {
      for (const [machineId, live] of instances) {
        try {
          runAsModule(`${id} on ${machineId}`, () => live.instance.applyPollers?.())
        } catch (err) {
          this.logger(`module ${id} on ${machineId}: applyPollers failed: ${String(err)}`)
        }
      }
    }
  }

  /** Switch a module on or off. Takes effect immediately, no rebuild needed. */
  setEnabled(id: string, enabled: boolean): Promise<void> {
    const state = this.states.get(id)
    if (!state || state.enabled === enabled) return this.apply()
    state.enabled = enabled
    this.bumpGeneration(id)
    this.persist()
    if (!enabled) this.deactivate(id)
    return this.apply()
  }

  /**
   * Refuse to run a module until someone has looked at it. The installer calls
   * this for a module whose interrupted transaction could not be recovered:
   * its folder, config and registry entry may each be from a different half of
   * the operation, and starting code in that state is worse than showing the
   * reason and waiting. `problem` is what `isEnabled()` already reads, so this
   * keeps the module listed and switched off rather than hiding it.
   *
   * Only a module that is actually on disk can be marked - there is nothing to
   * stop otherwise, and inventing an entry would put a phantom module in the
   * registry that `init()` then persists.
   */
  markUnusable(id: string, problem: string): void {
    const loaded = this.compiled.get(id)
    if (!loaded) return
    loaded.problem = problem
    this.logger(`module ${id}: ${problem}`)
  }

  /** Re-read one module's manifest from disk after its folder changed underneath the host (install/upgrade). */
  rescan(id: string): void {
    this.bumpGeneration(id)
    // Whatever was built or imported for this id was built from the folder
    // that just went away.
    this.built.delete(id)
    this.sourceHashes.delete(id)
    try {
      const loaded = readManifest(id)
      if (loaded) this.compiled.set(id, loaded)
      else this.compiled.delete(id)
    } catch (error) {
      this.compiled.set(id, {
        manifest: { id } as ModuleManifest,
        problem: `module discovery failed: ${message(error)}`
      })
    }
    this.refreshStorageGrants()
  }

  /**
   * Hand the storage service the manifests it grants against. Called whenever
   * the installed set changes, because a grant is read off a manifest and a
   * module that was just upgraded may be asking for something different.
   */
  /** Every notice still in the ring, oldest first - for a browser just arriving. */
  recentNotices(): ModuleNoticeEvent[] {
    return this.notices.recent()
  }

  refreshStorageGrants(): void {
    moduleStorage.setManifests(
      [...this.compiled.values()].map((loaded) => loaded.manifest).filter((m) => m?.id != null)
    )
  }

  /** Bytes of metrics history written by one module's own streams. */
  historyBytesFor(moduleId: string): number {
    return this.legacyRuntime.history.moduleBytes(moduleId)
  }

  /** Every installed module's storage footprint, for Settings. */
  storageUsageAll(): ModuleStorageUsage[] {
    return moduleStorage.usageAll((id) => this.historyBytesFor(id))
  }

  /** Grants as they stand, so Settings can show used against allowed. */
  storageGrants(): ModuleStorageGrant[] {
    return [...this.compiled.values()]
      .filter((loaded) => loaded.manifest?.id != null)
      .map((loaded) => moduleStorage.grant(loaded.manifest.id) ?? grantFor(loaded.manifest))
  }

  /** Drop one module's record sets - the user asking, or an uninstall. */
  clearStorage(moduleId: string): void {
    moduleStorage.clear(moduleId)
  }

  /**
   * Stop a module without forgetting it. The installer calls this before it
   * deletes a folder: the module has to be off the target machine and out of
   * the RPC table *before* the files go, or a poller tick lands halfway
   * through the removal.
   */
  stop(id: string): Promise<void> {
    this.bumpGeneration(id)
    this.deactivate(id)
    return this.enqueueLifecycle(async () => undefined)
  }

  /** Forget a module after its folder was deleted; nothing on disk backs it any more. */
  forget(id: string): Promise<void> {
    this.bumpGeneration(id)
    this.deactivate(id)
    return this.enqueueLifecycle(async () => {
      this.states.delete(id)
      this.integrity.delete(id)
      this.compiled.delete(id)
      this.built.delete(id)
      this.sourceHashes.delete(id)
      this.loadedActivate.delete(id)
      this.specsCache.delete(id)
      this.notices.forget(id)
      this.persist()
      // A forgotten module must stop being accounted for as well as stop
      // running. Without this its storage grant survives, so `modules:storage`
      // keeps sending Settings a row for something that is not installed - and
      // the secret store keeps a parsed copy of its credentials in the heap
      // until a reinstall or a restart clears it.
      this.refreshStorageGrants()
    })
  }

  /**
   * Record a freshly installed or updated module so it is recognised as one
   * from now on.
   *
   * An update keeps whatever the user had chosen. A first install follows the
   * manifest's `defaultEnabled`, which is what the flag is documented to mean
   * and what boot discovery already does - a module whose manifest says off
   * used to come up running the moment it was installed through Settings.
   * The app ships no modules at all now, so every module on a machine came
   * through this path, which is exactly where the flag has to be honoured. The
   * installer rescans the folder immediately before calling this, so `compiled`
   * holds the manifest that was just written; a manifest that could not be read
   * leaves a stub behind and falls back to enabled, as it did before.
   */
  record(
    id: string,
    version: string,
    hash: string,
    source: ModuleSource,
    repo?: string
  ): void {
    const prev = this.states.get(id)
    const now = Date.now()
    this.states.set(id, {
      id,
      enabled: prev?.enabled ?? this.compiled.get(id)?.manifest.defaultEnabled ?? true,
      version,
      hash,
      source,
      // An install that did not come from a repository - a zip the user picked,
      // a bare URL - leaves the known repository alone rather than clearing it.
      // Otherwise installing one build from a file would permanently cost the
      // module its Update button, which is the opposite of what picking a file
      // once was meant to mean.
      repo: repo ?? prev?.repo,
      installedAt: prev?.installedAt ?? now,
      updatedAt: now
    })
    this.integrity.set(id, 'ok')
    this.persist()
  }

  /**
   * Recompile a module's main half and, if it is enabled, bring it back to
   * life with the fresh code. Always recompiles (unlike `activate`, which
   * skips it when nothing changed) - the point of Reload, and of calling this
   * right after install/uninstall, is "the files on disk changed, forget what
   * was cached".
   */
  async reload(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const generation = this.bumpGeneration(id)
    // Reload means "the files on disk changed": build again even if the hash
    // says otherwise. The import is still keyed on the bundle's bytes, so an
    // identical rebuild costs nothing beyond the build itself.
    this.built.delete(id)
    this.deactivate(id)
    return this.enqueueLifecycle(() => this.reloadNow(id, generation))
  }

  private async reloadNow(
    id: string,
    generation: number
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const loaded = this.compiled.get(id)
    if (!loaded) return { ok: false, error: `module "${id}" is not known` }
    if (generation !== this.generation(id)) {
      return { ok: false, error: 'module reload was superseded' }
    }
    const integrity = this.verify(id)
    if (integrity !== 'ok' && process.env.BM_DEV !== '1') {
      const error = `module integrity is ${integrity}; refusing to reload`
      loaded.problem = error
      return { ok: false, error }
    }
    try {
      await this.compileModuleShared(id)
    } catch (err) {
      const error = message(err)
      loaded.problem = `compile failed: ${error}`
      this.logger(`module ${id}: ${loaded.problem}`)
      return { ok: false, error }
    }
    if (generation !== this.generation(id) || this.suspended) {
      return { ok: false, error: 'module reload was cancelled' }
    }
    if (this.verify(id) !== 'ok' && process.env.BM_DEV !== '1') {
      const error = 'module files changed while reload was compiling'
      loaded.problem = error
      return { ok: false, error }
    }
    loaded.problem = undefined
    if (this.states.get(id)?.enabled !== true) return { ok: true }
    const epoch = this.lifecycleEpoch
    const activations: Promise<{ ok: true } | { ok: false; error: string }>[] = []
    for (const [machineId, runtime] of this.currentMachineRuntimes()) {
      if (this.suspendedMachines.has(machineId)) continue
      activations.push(
        this.activate(
          id,
          machineId,
          runtime,
          epoch,
          generation,
          this.machineEpoch(machineId),
          true
        )
      )
    }
    const results = await Promise.all(activations)
    const failure = results.find(
      (result): result is { ok: false; error: string } => !result.ok
    )
    if (failure) return failure
    return { ok: true }
  }

  /**
   * Compile from source and construct a module's main half. Callers decide
   * whether a module should be activated at all (`apply()`, `reload()`) - this
   * always tries, whatever the enabled flag says.
   */
  private activate(
    id: string,
    machineId: string,
    runtime: ModuleMachineRuntime,
    epoch: number,
    generation: number,
    machineEpoch: number,
    compiled = false
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    let byMachine = this.pendingActivations.get(id)
    if (!byMachine) {
      byMachine = new Map()
      this.pendingActivations.set(id, byMachine)
    }
    const existing = byMachine.get(machineId)
    if (
      existing &&
      existing.runtime === runtime &&
      existing.epoch === epoch &&
      existing.generation === generation &&
      existing.machineEpoch === machineEpoch &&
      existing.compiled === compiled
    ) {
      return existing.promise
    }
    let pending!: PendingActivation
    const promise = this.activateOnce(
      id,
      machineId,
      runtime,
      epoch,
      generation,
      machineEpoch,
      compiled
    ).finally(() => {
      const current = this.pendingActivations.get(id)
      if (current?.get(machineId) !== pending) return
      current.delete(machineId)
      if (current.size === 0) this.pendingActivations.delete(id)
    })
    pending = { runtime, epoch, generation, machineEpoch, compiled, promise }
    byMachine.set(machineId, pending)
    return promise
  }

  private async activateOnce(
    id: string,
    machineId: string,
    runtime: ModuleMachineRuntime,
    epoch: number,
    generation: number,
    machineEpoch: number,
    compiled: boolean
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const loaded = this.compiled.get(id)
    if (!loaded) return { ok: false, error: `module "${id}" is not known` }
    if (
      !this.activationCurrent(
        id,
        loaded,
        machineId,
        runtime,
        epoch,
        generation,
        machineEpoch
      )
    ) {
      return { ok: false, error: 'module activation was cancelled' }
    }
    // Built before the module runs, because `activate()` uses `ctx` while it
    // is still being called - a poller it creates has to land in this record,
    // not in one written afterwards.
    const live: Live = {
      machineId,
      runtime,
      instance: { dispose: () => {} },
      handlers: new Set(),
      pollers: new Set(),
      streams: new Set(),
      configListeners: new Set(),
      detailModes: new Map(),
      revoked: false
    }
    try {
      if (
        loaded.manifest.minAppVersion &&
        compareVersions(appVersion(), loaded.manifest.minAppVersion) < 0
      ) {
        throw new Error(
          `module needs Bored Manager ${loaded.manifest.minAppVersion} or later (this is ${appVersion()})`
        )
      }
      const integrity = this.verify(id)
      if (integrity !== 'ok' && process.env.BM_DEV !== '1') {
        throw new Error(
          `module integrity is ${integrity}; refuse to activate (set BM_DEV=1 to override)`
        )
      }
      // What is imported has to be a build of the source that was just
      // hashed, so a planted `.dist/main.mjs` cannot skip the import sandbox -
      // see compileModuleShared, which rebuilds unless both still match. All
      // machine activations share that build.
      if (!compiled) await this.compileModuleShared(id)
      if (
        !this.activationCurrent(
          id,
          loaded,
          machineId,
          runtime,
          epoch,
          generation,
          machineEpoch
        )
      ) {
        return { ok: false, error: 'module activation was cancelled' }
      }
      if (this.verify(id) !== 'ok' && process.env.BM_DEV !== '1') {
        throw new Error('module files changed while activation was compiling')
      }
      const activate = await this.importActivate(id)
      if (
        !this.activationCurrent(
          id,
          loaded,
          machineId,
          runtime,
          epoch,
          generation,
          machineEpoch
        )
      ) {
        return { ok: false, error: 'module activation was cancelled' }
      }
      const ctx = this.contextFor(id, loaded.manifest, runtime, machineId, live)
      // Attributed so a promise activate() starts and forgets is charged to
      // this module when it surfaces in the unhandledRejection log.
      const instance = runAsModule(`${id} on ${machineId}`, () => activate(ctx))
      live.instance = this.validatedInstance(instance)
      if (
        !this.activationCurrent(
          id,
          loaded,
          machineId,
          runtime,
          epoch,
          generation,
          machineEpoch
        )
      ) {
        this.disposeCandidate(id, live)
        return { ok: false, error: 'module activation was cancelled' }
      }
      if (this.live.get(id)?.has(machineId)) {
        this.disposeCandidate(id, live)
        return { ok: false, error: 'module already has a live instance for this machine' }
      }
      let instances = this.live.get(id)
      if (!instances) {
        instances = new Map()
        this.live.set(id, instances)
      }
      instances.set(machineId, live)
      loaded.problem = undefined
      try {
        runAsModule(`${id} on ${machineId}`, () => live.instance.applyPollers?.())
      } catch (err) {
        this.logger(`module ${id} on ${machineId}: applyPollers failed: ${String(err)}`)
      }
      return { ok: true }
    } catch (err) {
      // Half of a module is worse than none: take back whatever it managed to
      // register before it threw, and revoke the context so anything it had
      // already scheduled cannot carry on against a module that is not live.
      live.revoked = true
      this.releaseResources(id, live)
      const error = message(err)
      const problem = `activate() failed on ${machineId}: ${error}`
      if (!this.isLive(id)) loaded.problem = problem
      this.logger(`module ${id}: ${problem}`)
      return { ok: false, error }
    }
  }

  private activationCurrent(
    id: string,
    loaded: LoadedModule,
    machineId: string,
    runtime: ModuleMachineRuntime,
    epoch: number,
    generation: number,
    machineEpoch: number
  ): boolean {
    return (
      !this.suspended &&
      !this.suspendedMachines.has(machineId) &&
      epoch === this.lifecycleEpoch &&
      machineEpoch === this.machineEpoch(machineId) &&
      generation === this.generation(id) &&
      this.compiled.get(id) === loaded &&
      this.states.get(id)?.enabled === true &&
      this.runtimeStillCurrent(machineId, runtime)
    )
  }

  /** SHA-256 of the compiled bundle on disk, or null when there is none to read. */
  private distDigest(id: string): string | null {
    try {
      return createHash('sha256').update(readFileSync(distPath(id))).digest('hex')
    } catch {
      return null
    }
  }

  /**
   * Build `.dist/main.mjs` unless it is already the build of these exact
   * files. Every activation used to run esbuild again - once per module per
   * connect - to produce the same bytes.
   *
   * Two things have to match to skip it: the folder hash `verify()` just
   * computed, so edited source still rebuilds, and the digest of the bundle
   * itself. That second one is what keeps the rule this always enforced by
   * rebuilding: `.dist` is build output, deliberately outside the integrity
   * hash, so a bundle replaced behind the app's back would otherwise be
   * imported unchecked. `reload()` drops the record to force a build either
   * way.
   */
  private compileModuleShared(id: string): Promise<void> {
    const existing = this.compilePromises.get(id)
    if (existing) return existing
    const source = this.sourceHashes.get(id)
    const built = this.built.get(id)
    if (source && built?.source === source && this.distDigest(id) === built.digest) {
      return Promise.resolve()
    }
    let pending!: Promise<void>
    pending = compileModule(id)
      .then(() => {
        const digest = this.distDigest(id)
        if (source && digest) this.built.set(id, { source, digest })
        else this.built.delete(id)
      })
      .finally(() => {
        if (this.compilePromises.get(id) === pending) this.compilePromises.delete(id)
      })
    this.compilePromises.set(id, pending)
    return pending
  }

  /**
   * The module's `activate` from `.dist/main.mjs`, imported once per distinct
   * bundle. The query string is the digest itself rather than a counter, so
   * even a rebuild that lands on the same bytes - or a rollback to a version
   * imported earlier - reuses the module object Node already holds instead of
   * adding another one that nothing can free.
   */
  private async importActivate(id: string): Promise<ModuleActivate> {
    const dist = distPath(id)
    const digest = this.distDigest(id)
    if (!digest) throw new Error(`the compiled module is missing (${dist})`)
    const cached = this.loadedActivate.get(id)
    if (cached?.digest === digest) return cached.activate
    const mod = (await import(`${pathToFileURL(dist).href}?v=${digest}`)) as {
      default?: ModuleActivate
    }
    if (typeof mod.default !== 'function') {
      throw new Error('main entry has no default export function')
    }
    this.loadedActivate.set(id, { digest, activate: mod.default })
    return mod.default
  }

  private validatedInstance(value: unknown): ModuleMainInstance {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error('main entry did not return a runtime object')
    }
    const instance = value as Record<string, unknown>
    if (typeof instance['dispose'] !== 'function') {
      throw new Error('module runtime has no dispose() function')
    }
    for (const method of [
      'applyPollers',
      'reset',
      'snapshots',
      'refreshSlow',
      'slowTargets'
    ] as const) {
      if (instance[method] != null && typeof instance[method] !== 'function') {
        throw new Error(`module runtime ${method} must be a function`)
      }
    }
    return value as ModuleMainInstance
  }

  private disposeCandidate(id: string, live: Live): void {
    try {
      runAsModule(`${id} on ${live.machineId}`, () => live.instance.dispose())
    } catch (error) {
      this.logger(
        `module ${id} on ${live.machineId}: dispose after cancelled activation failed: ${message(error)}`
      )
    }
    live.revoked = true
    this.releaseResources(id, live)
  }

  /**
   * Stop a module: its own `dispose()` first, then the app takes back
   * everything it handed out. The order matters - `dispose()` is the module's
   * chance to shut a stream down politely (send a quit, flush a buffer), and
   * it still holds a working context while it does. Afterwards the context is
   * dead and anything left over is cut off.
   */
  private deactivate(id: string, machineId?: string): void {
    const instances = this.live.get(id)
    if (!instances) return
    if (machineId === undefined) {
      for (const currentMachineId of [...instances.keys()]) {
        this.deactivate(id, currentMachineId)
      }
      return
    }
    const live = instances.get(machineId)
    if (!live) return
    instances.delete(machineId)
    if (instances.size === 0) this.live.delete(id)
    try {
      runAsModule(`${id} on ${machineId}`, () => live.instance.dispose())
    } catch (err) {
      this.logger(`module ${id} on ${machineId}: dispose failed: ${String(err)}`)
    }
    live.revoked = true
    this.releaseResources(id, live)
  }

  private deactivateMachine(machineId: string): void {
    for (const id of [...this.live.keys()]) this.deactivate(id, machineId)
  }

  /**
   * Unregister the module's RPC channels and cut off whatever it left
   * running. A poller or stream reaching this point is a bug in the module -
   * it is logged as one, since "disabling a module stops it touching the
   * target machine" is otherwise only true of modules that remember to.
   */
  private releaseResources(id: string, live: Live): void {
    for (const channel of live.handlers) {
      const machineHandlers = this.rpcHandlers.get(channel)
      const registered = machineHandlers?.get(live.machineId)
      if (registered?.live !== live || !machineHandlers) continue
      machineHandlers.delete(live.machineId)
      if (machineHandlers.size === 0) {
        this.rpcHandlers.delete(channel)
        this.unregisterHandler(channel)
      }
    }
    live.handlers.clear()
    live.configListeners.clear()
    // Only the ones still ticking are worth a line: the set holds every poller
    // the module ever created, and a module that stopped its own has done
    // exactly what it was asked to.
    const leaked = [...live.pollers].filter((p) => p.active)
    live.pollers.clear()
    if (leaked.length > 0) {
      this.logger(
        `module ${id} on ${live.machineId}: ${leaked.length} poller(s) still running after dispose() - stopping them`
      )
      for (const poller of leaked) {
        try {
          poller.stop()
        } catch {
          /* a poller that cannot be stopped is still worth trying the next one */
        }
      }
    }
    // Same rule as the pollers above, and for the same reason: a module that
    // killed its stream in `dispose()` has done what it was asked to. Its
    // stream is still in this set only because the exit that removes it is a
    // tick behind the signal, and blaming that would blame every module that
    // streams anything.
    const abandoned = [...live.streams].filter((stream) => !stream.killed)
    live.streams.clear()
    if (abandoned.length > 0) {
      this.logger(
        `module ${id} on ${live.machineId}: ${abandoned.length} command(s) still running after dispose() - killing them`
      )
      for (const stream of abandoned) {
        try {
          stream.handle.kill()
        } catch {
          /* the target may have ended it already */
        }
      }
    }
  }

  /** Drop the per-session state of every running module. */
  resetAll(machineId?: string): void {
    for (const [id, instances] of this.live) {
      for (const [currentMachineId, live] of instances) {
        if (machineId !== undefined && currentMachineId !== machineId) continue
        try {
          live.instance.reset?.()
        } catch (err) {
          this.logger(`module ${id} on ${currentMachineId}: reset failed: ${String(err)}`)
        }
      }
    }
  }

  /** Stop every module; used on a clean close. */
  disposeAll(): void {
    for (const id of [...this.live.keys()]) this.deactivate(id)
  }

  /** What each running module has buffered, for a renderer that just connected. */
  snapshots(machineId?: string): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {}
    const selectedMachineId = machineId ?? this.defaultMachineId()
    if (!selectedMachineId) return out
    for (const [id, instances] of this.live) {
      const live = instances.get(selectedMachineId)
      if (!live) continue
      try {
        out[id] = runAsModule(`${id} on ${selectedMachineId}`, () => live.instance.snapshots?.() ?? {})
      } catch {
        out[id] = {}
      }
    }
    return out
  }

  /**
   * How one `ctx.emit` should be delivered.
   *
   * A stream the manifest declares `latest` is replaceable: the renderer keeps
   * exactly one value for it (module-bus `pushLatest`), so a frame sitting in
   * the queue behind a newer one is data nothing will ever read. Coalescing
   * them also puts these channels behind the high-water wait, which is what
   * stops a snapshot the size of an `ss` dump from filling a slow browser's
   * queue until the router closes it as 4410 "client too slow". A `series`
   * sample and an undeclared event (what a `log` block tails) are each a
   * distinct piece of data and stay non-replaceable.
   *
   * "Replaceable" is also what makes a frame eligible for the router's
   * overflow trim, so a queue far enough over its limit can drop one of these
   * rather than close the socket - the same bargain `packages:state` and
   * `push:update` have always been on. The trim never takes the newest frame
   * on a channel, and any later emit re-sends the whole snapshot, so what it
   * costs is a panel reading one state behind until the next one; what it buys
   * is that the socket is not closed, which used to lose everything.
   *
   * The audience narrows to sockets showing this module, and then only for
   * that same `latest` snapshot, and then only while the module stops
   * collecting when nobody is looking. Everything that rules out is what
   * makes the narrowing lossless:
   *
   * - A `series` sample is the browser's own ring, and the ring is only ever
   *   filled by frames that reached that browser: nothing re-sends it on a
   *   tab change (the renderer's seed runs on connect and on a machine
   *   switch, not here), so withholding it is the one copy that browser was
   *   going to get. It also weighs tens of bytes against a snapshot's half
   *   megabyte, so there is nothing to save by withholding it.
   * - An undeclared event carries deltas - log lines - that nothing re-sends
   *   either. A `log` block only exists on a page of this module anyway.
   * - A module that collects regardless ('always', or one that never asks)
   *   keeps pushing to every socket on the machine, so its ring is warm the
   *   moment one of its pages is opened.
   * - What a tab-gated module emits from work that is *not* its collector - a
   *   container job finishing while its page is closed - is caught up from
   *   `snapshots()` when a surface is opened (see `catchUpEvents`).
   */
  private emitDelivery(
    id: string,
    manifest: ModuleManifest,
    event: string,
    live: Live
  ): EventDelivery {
    const declared = (manifest.streams ?? []).find((stream) => stream.event === event)
    const replaceable = declared?.kind === 'latest'
    const settings = this.settings
    // `replaceable` doubles as "this is a latest snapshot", which is the only
    // kind of event the audience is narrowed for.
    if (!replaceable || !settings || !this.tabGated(live)) return { replaceable }
    return {
      replaceable,
      to: (client) =>
        // No tab reported reads as "not looking", which is what it means: a
        // browser hidden for half a minute says so explicitly (see
        // visibility.ts), and it is the same reading `activeTabsByMachine`
        // already gives a null tab when deciding whether a collector runs at
        // all. Those sockets are the ones this is most worth doing for - a
        // dashboard left open behind another window, kept fed only because
        // somebody else has the page in front of them - and coming back
        // reports a tab, which catches it up.
        client.activeTab !== null &&
        moduleSurfaceActive(new Set([client.activeTab]), id, manifest, settings)
    }
  }

  /** True when every detail-polling gate this module reads says "only while a surface of it is open". */
  private tabGated(live: Live): boolean {
    if (live.detailModes.size === 0) return false
    for (const mode of live.detailModes.values()) if (mode !== 'tab') return false
    return true
  }

  /**
   * The snapshots one client is owed because it has just opened a surface of a
   * module whose events it was not being sent (see `emitDelivery`) - the
   * per-tab counterpart of the seed a freshly connected browser gets through
   * `metrics:history`.
   *
   * `latest` streams and nothing else, because they are the only kind that
   * was withheld (see `emitDelivery`) - and a current value is exactly what
   * `snapshots()` holds. A `series` ring could not be replayed on these
   * channels anyway: the live event carries one sample per frame, and the
   * renderer's stream subscriber drops the array `snapshots()` returns.
   */
  catchUpEvents(
    machineId: string,
    activeTab: string | null,
    previousTab: string | null
  ): Array<{ channel: string; payload: unknown }> {
    const settings = this.settings
    if (!settings || activeTab === null) return []
    const opened = new Set([activeTab])
    const before = previousTab === null ? new Set<string>() : new Set([previousTab])
    const out: Array<{ channel: string; payload: unknown }> = []
    for (const [id, instances] of this.live) {
      const live = instances.get(machineId)
      if (!live || live.revoked || !this.tabGated(live)) continue
      const manifest = this.compiled.get(id)?.manifest
      if (!manifest) continue
      if (!moduleSurfaceActive(opened, id, manifest, settings)) continue
      // Already showing it before this change: it has been receiving all along.
      if (moduleSurfaceActive(before, id, manifest, settings)) continue
      let snapshots: Record<string, unknown>
      try {
        snapshots = runAsModule(`${id} on ${machineId}`, () => live.instance.snapshots?.() ?? {})
      } catch (err) {
        this.logger(`module ${id} on ${machineId}: snapshots failed: ${message(err)}`)
        continue
      }
      for (const stream of manifest.streams ?? []) {
        if (stream.kind !== 'latest') continue
        const value = snapshots[stream.event]
        // Null is "nothing collected yet", not a reading - the same rule the
        // renderer's own seed applies (seedModuleSnapshots). Sending it would
        // blank a block that still holds the last thing this browser heard.
        if (value == null) continue
        out.push({
          channel: `module:${id}:event:${stream.event}`,
          payload: { machineId, data: value }
        })
      }
    }
    return out
  }

  /**
   * Route a manual slow refresh to whichever running module owns the target.
   * Targets are a flat namespace shared with the app's own sections, so two
   * modules can claim the same one; the first still wins, but the clash is
   * logged rather than leaving the user with a refresh button that quietly
   * belongs to somebody else.
   */
  async refreshSlow(machineId: string, target: SlowRefreshTarget): Promise<void>
  async refreshSlow(target: SlowRefreshTarget): Promise<void>
  async refreshSlow(
    machineIdOrTarget: string,
    maybeTarget?: SlowRefreshTarget
  ): Promise<void> {
    const machineId =
      maybeTarget === undefined ? this.defaultMachineId() : machineIdOrTarget
    const target = maybeTarget ?? (machineIdOrTarget as SlowRefreshTarget)
    if (!machineId) return
    const owners: Array<{ id: string; live: Live }> = []
    for (const [id, instances] of this.live) {
      const live = instances.get(machineId)
      if (live && (live.instance.slowTargets?.() ?? []).includes(target)) {
        owners.push({ id, live })
      }
    }
    if (owners.length === 0) return
    if (owners.length > 1) {
      this.logger(
        `slow refresh target "${target}" on ${machineId} is claimed by ${owners.map(({ id }) => id).join(', ')} - only ${owners[0]?.id} will answer it`
      )
    }
    const owner = owners[0]
    if (!owner) return
    try {
      await runAsModule(`${owner.id} on ${machineId}`, () => owner.live.instance.refreshSlow?.(target))
    } catch (err) {
      this.logger(
        `module ${owner.id} on ${machineId}: refreshSlow(${target}) failed: ${String(err)}`
      )
    }
  }

  // ---------- Context ----------

  /**
   * The `ctx` one module sees. Everything it can reach is bound to `id` here -
   * the RPC channels it registers, the event names it emits under, the two
   * stores it reads and the history streams it writes - so a module cannot
   * name another module's anything, whatever it passes in.
   *
   * `live.revoked` closes the whole surface at once when the module stops.
   * Without it a module could keep a reference to `ctx` and go on running
   * commands or rewriting the config file that uninstalling just deleted.
   *
   * Revocation is not uniform, because "stop touching the machine" and "crash
   * the process" are different requirements:
   *
   * - Anything that acts on the target (`exec`, `stream`, `handle`,
   *   `createPoller`) still **throws**. A module has to be able to tell that
   *   its command did not run; a silent success would be read as "the machine
   *   answered nothing".
   * - The record store (`recordAppend`, `recordQuery`, `recordDelete`,
   *   `storageUsage`) also **rejects**, for the same reason as `exec`: a
   *   collector advances a cursor on the strength of a successful append, and
   *   an append that quietly did nothing would move that cursor past rows
   *   nothing kept. `storageGrant` keeps answering, since reading a number
   *   that is no longer being spent against cannot hurt.
   * - Bookkeeping that cannot matter to a module that is already gone
   *   (`emit`, `addHistory`, `log`) and the two JSON stores (`configGet/Set`,
   *   `hostDataGet/Set`) are **no-ops returning null**, warned once. Their
   *   purpose under revocation is "do not write", which a no-op satisfies
   *   exactly - and it satisfies it better than a throw, since a write that
   *   throws from a detached promise used to take the whole server down
   *   (server/index.ts's unhandledRejection handler). It also matches what
   *   the two stores already promise while disconnected: null / does nothing.
   */
  private contextFor(
    id: string,
    manifest: ModuleManifest,
    runtime: ModuleMachineRuntime,
    machineId: string,
    live: Live
  ): ModuleContext {
    const host = this
    const declaredMethods = new Set(manifest.methods ?? [])
    /** Every entry point goes through this first; the message names the module. */
    const active = (): void => {
      if (live.revoked) throw new Error(`module "${id}" is no longer running`)
    }
    /**
     * The same refusal as `active()`, but as a rejected promise. The members
     * that talk to the machine all return promises, and a module writing
     * `ctx.exec(...).catch(...)` cannot catch a synchronous throw - it would
     * escape into a timer callback and become an uncaught exception instead.
     */
    const refuse = <T>(): Promise<T> =>
      Promise.reject(new Error(`module "${id}" is no longer running`))
    let warnedAfterStop = false
    /**
     * True when the call arrived after the module stopped. Logs the first one
     * so a module leaking work past `dispose()` is visible without a line per
     * tick for the rest of the process's life.
     */
    const afterStop = (member: string): boolean => {
      if (!live.revoked) return false
      if (!warnedAfterStop) {
        warnedAfterStop = true
        host.logger(
          `module ${id} on ${machineId}: ctx.${member}() was called after the module stopped - ignoring it (and anything else it does from here)`
        )
      }
      return true
    }
    return {
      id,
      exec: (command, opts) => {
        if (live.revoked) return refuse()
        return runtime.manager.exec(command, opts)
      },
      execSudo: (command, opts) => {
        if (live.revoked) return refuse()
        return runtime.manager.execSudo(command, opts)
      },
      stream: (command) => {
        if (live.revoked) return refuse()
        return host.trackStream(live, runtime.manager.stream(command, id))
      },
      streamSudo: (command) => {
        if (live.revoked) return refuse()
        return host.trackStream(live, runtime.manager.streamSudo(command, id))
      },
      get connected() {
        return !live.revoked && runtime.manager.connected
      },
      get hasSudo() {
        if (live.revoked) return false
        const status = runtime.manager.status()
        return status.isRoot === true || status.hasSudo === true
      },
      createPoller: (name, tick) => {
        active()
        const poller = new Poller(`${id}:${machineId}:${name}`, tick)
        live.pollers.add(poller)
        return {
          start: (intervalMs) => {
            active()
            poller.start(intervalMs)
          },
          stop: () => poller.stop()
        }
      },
      fastIntervalMs: (key) => {
        active()
        // A module-declared key with no default in settings.refresh is not
        // the same thing as the user pausing it - it just means this app
        // build never seeded one, so it polls at the normal speed until the
        // user picks something in the Intervals card.
        const speed = host.requireSettings().refresh[key] as RefreshSpeed | undefined
        return REFRESH_INTERVAL_MS[speed ?? 'normal']
      },
      slowIntervalSec: (key) => {
        active()
        const value = host.requireSettings().slowRefresh[key]
        return typeof value === 'number' ? value : 60
      },
      detailMode: (key) => {
        active()
        const mode = host.requireSettings().detailPolling[
          key as keyof AppSettings['detailPolling']
        ] as DetailPollingMode | undefined
        const answer = mode ?? 'always'
        // Remembered, because asking is how a module tells the host that this
        // gate governs its collectors - see `emitDelivery`. `applyPollers()`
        // asks again whenever settings or open tabs change, so the record
        // follows the setting rather than freezing at activation.
        live.detailModes.set(key, answer)
        return answer
      },
      get tabActive() {
        const tabs = host.activeTabsByMachine.get(machineId)
        return (
          !live.revoked &&
          tabs != null &&
          moduleSurfaceActive(tabs, id, manifest, host.requireSettings())
        )
      },
      streamActive: (event) => {
        const tabs = host.activeTabsByMachine.get(machineId)
        return (
          !live.revoked &&
          tabs != null &&
          moduleSurfaceReads(
            tabs,
            id,
            manifest,
            host.requireSettings(),
            event,
            host.surfaceEventsOf(id)
          )
        )
      },
      get isPrimaryInstance() {
        return !live.revoked && host.primaryInstanceMachineId(id) === machineId
      },
      // An event name is not checked against `manifest.streams`: a `log` block
      // deliberately tails an event that is not a declared stream. The channel
      // carries the module id either way, so an undeclared event can only
      // reach this module's own blocks.
      emit: (event, payload) => {
        if (afterStop('emit')) return
        const channel = `module:${id}:event:${event}`
        const message = { machineId, data: payload }
        const delivery = host.emitDelivery(id, manifest, event, live)
        if (host.sendToMachine) host.sendToMachine(machineId, channel, message, delivery)
        else host.send(channel, message, delivery)
      },
      handle: (method, fn) => {
        active()
        if (!declaredMethods.has(method)) {
          throw new Error(
            `method "${method}" is not in the manifest's methods - a module may only answer calls it declares`
          )
        }
        const channel = `module:${id}:invoke:${method}`
        if (live.handlers.has(channel)) {
          throw new Error(`method "${method}" was registered more than once`)
        }
        host.registerModuleHandler(channel, machineId, live, (...args: unknown[]) => {
          active()
          return fn(...(args as never[]))
        })
      },
      addHistory: (point, stream) => {
        if (afterStop('addHistory')) return
        const name = stream ?? id
        const problem = historyStreamProblem(id, name)
        if (problem) throw new Error(problem)
        runtime.history.add(name, point)
      },
      configGet: () => {
        if (afterStop('configGet')) return null
        return readModuleConfig(id)
      },
      // Silently doing nothing is the point: uninstall deletes this file right
      // after stopping the module, and a late write would put it back.
      configSet: (value) => {
        if (afterStop('configSet')) return
        writeModuleConfig(id, value)
        host.notifyConfigChange(id, value)
      },
      onConfigChange: (cb) => {
        if (live.revoked) return () => {}
        live.configListeners.add(cb)
        return () => live.configListeners.delete(cb)
      },
      get hostKey() {
        return live.revoked ? null : machineId
      },
      hostDataGet: () => {
        if (afterStop('hostDataGet')) return null
        return readModuleData(id, machineId)
      },
      hostDataSet: (value) => {
        if (afterStop('hostDataSet')) return
        writeModuleData(id, machineId, value)
      },
      // The record store rejects rather than no-ops under revocation, unlike
      // the two JSON stores above. A collector that appends keeps a cursor
      // saying how far it has got; a silently dropped append would advance
      // that cursor past rows nothing kept, and the gap would never be
      // noticed. Failing loudly is what lets the cursor stay honest.
      recordAppend: (setId, rows) => {
        if (live.revoked) return refuse()
        try {
          moduleStorage.append(id, setId, rows)
          return Promise.resolve()
        } catch (err) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)))
        }
      },
      recordQuery: (setId, query) => {
        if (live.revoked) return refuse()
        try {
          return Promise.resolve(moduleStorage.query(id, setId, query))
        } catch (err) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)))
        }
      },
      recordDelete: (setId, query) => {
        if (live.revoked) return refuse()
        try {
          return Promise.resolve(moduleStorage.remove(id, setId, query))
        } catch (err) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)))
        }
      },
      // The secret store rejects after revocation for the same reason the
      // record store does, only more so: a module told its credential was
      // saved stops asking the user for it, and a `secretSet` that quietly did
      // nothing would lose a password the user believes they have entered.
      secretGet: (key) => {
        if (live.revoked) return refuse()
        return moduleSecrets.get(id, key)
      },
      secretSet: (key, value) => {
        if (live.revoked) return refuse()
        return moduleSecrets.set(id, key, value)
      },
      secretDelete: (key) => {
        if (live.revoked) return refuse()
        return moduleSecrets.delete(id, key)
      },
      secretList: () => {
        if (live.revoked) return refuse()
        return moduleSecrets.list(id)
      },
      // Silent after revocation rather than throwing: a module that has
      // stopped has no business interrupting anybody, and a throw here would
      // escape a detached promise for the sake of a toast.
      notify: (notice) => (live.revoked ? 'invalid' : this.notices.raise(id, notice)),
      // Reading the grant after the module stopped harms nothing, so this one
      // keeps answering: the figures are what the app agreed to, not a live
      // measurement of anything the module could still be spending.
      storageGrant: () => moduleStorage.grant(id) ?? grantFor(manifest),
      storageUsage: () => {
        if (live.revoked) return refuse()
        try {
          return Promise.resolve(moduleStorage.usage(id, host.historyBytesFor(id)))
        } catch (err) {
          return Promise.reject(err instanceof Error ? err : new Error(String(err)))
        }
      },
      isModuleEnabled: (other) => !live.revoked && host.isEnabled(other),
      log: (message) => {
        if (afterStop('log')) return
        host.logger(`module ${id} on ${machineId}: ${message}`)
      }
    }
  }

  /** Tell every live instance of a module - including the one that just wrote it - what its config is now. */
  private notifyConfigChange(id: string, value: unknown): void {
    const instances = this.live.get(id)
    if (!instances) return
    for (const live of instances.values()) {
      for (const cb of live.configListeners) {
        try {
          runAsModule(`${id} on ${live.machineId}`, () => cb(value))
        } catch (err) {
          this.logger(`module ${id} on ${live.machineId}: onConfigChange listener failed: ${String(err)}`)
        }
      }
    }
  }

  /**
   * Which connected machine's instance of a module should run work that is
   * not really "per machine" (see `ModuleContext.isPrimaryInstance`).
   * Prefers whichever instance's tab is open; falls back to the machine that
   * activated first (`this.live`'s Map preserves insertion order) so there
   * is still exactly one primary when nobody has the page open.
   */
  private primaryInstanceMachineId(id: string): string | null {
    const instances = this.live.get(id)
    if (!instances) return null
    const manifest = this.compiled.get(id)?.manifest
    if (manifest) {
      const settings = this.requireSettings()
      for (const [machineId, live] of instances) {
        if (live.revoked) continue
        const tabs = this.activeTabsByMachine.get(machineId)
        if (tabs != null && moduleSurfaceActive(tabs, id, manifest, settings)) return machineId
      }
    }
    for (const [machineId, live] of instances) {
      if (!live.revoked) return machineId
    }
    return null
  }

  /**
   * Call one of a module's own declared methods directly, the same dispatch
   * `module:<id>:invoke:<method>` RPC calls use - for host code that needs to
   * invoke a module method on a client's behalf outside that generic channel
   * (log-stream ownership: see `module:logs:start`/`module:logs:stop` in
   * ipc.ts).
   */
  invokeMethod(machineId: string, moduleId: string, method: string, args: unknown[]): unknown {
    const registered = this.rpcHandlers.get(`module:${moduleId}:invoke:${method}`)?.get(machineId)
    if (!registered) {
      throw new Error(`module "${moduleId}" has no live "${method}" handler on machine "${machineId}"`)
    }
    return registered.fn(...args)
  }

  private registerModuleHandler(
    channel: string,
    machineId: string,
    live: Live,
    fn: (...args: unknown[]) => unknown
  ): void {
    let machineHandlers = this.rpcHandlers.get(channel)
    if (machineHandlers?.has(machineId)) {
      throw new Error(`RPC channel "${channel}" already has a handler for machine "${machineId}"`)
    }
    if (!machineHandlers) {
      machineHandlers = new Map()
      const dispatcher = (...args: unknown[]): unknown => {
        const requestedMachineId = args[0]
        if (typeof requestedMachineId === 'string') {
          const registered = machineHandlers?.get(requestedMachineId)
          if (registered) return registered.fn(...args.slice(1))
        }
        // A five-argument host predates machine-aware RPC. Keep its one
        // instance callable without a prepended id until IPC is migrated.
        if (this.usesLegacyRuntime() && machineHandlers?.size === 1) {
          const registered = machineHandlers.values().next().value
          if (registered) return registered.fn(...args)
        }
        if (!machineHandlers || machineHandlers.size === 0) {
          throw new Error('module RPC handler is no longer running')
        }
        if (typeof requestedMachineId !== 'string') {
          throw new Error('module RPC call requires a machine id as its first argument')
        }
        throw new Error(`no live module RPC handler for machine "${requestedMachineId}"`)
      }
      this.registerHandler(channel, dispatcher)
      this.rpcHandlers.set(channel, machineHandlers)
    }
    machineHandlers.set(machineId, { live, fn })
    live.handlers.add(channel)
  }

  /**
   * Hold on to a module's long-running command for as long as it runs, so
   * deactivating can kill one the module did not. Dropped again as soon as it
   * exits on its own - the set is "still running", not "ever started".
   */
  private async trackStream(
    live: Live,
    pending: Promise<ModuleStreamHandle>
  ): Promise<ModuleStreamHandle> {
    const handle = await pending
    // Deactivating between the call and the target answering: honour it here
    // rather than leaving a command nothing is tracking.
    if (live.revoked) {
      handle.kill()
      throw new Error('module was stopped before the command started')
    }
    const tracked: TrackedStream = { handle, killed: false }
    const wrapped: ModuleStreamHandle = {
      write: (data) => {
        if (live.revoked) throw new Error('module stream is no longer running')
        handle.write(data)
      },
      // No `revoked` guard: killing a command is the one thing a module should
      // still be able to do on its way out, and it is what marks this stream
      // as dying rather than abandoned.
      kill: () => {
        tracked.killed = true
        handle.kill()
      },
      onData: (callback) => {
        if (live.revoked) throw new Error('module stream is no longer running')
        handle.onData(callback)
      },
      onExit: (callback) => {
        if (live.revoked) throw new Error('module stream is no longer running')
        handle.onExit(callback)
      }
    }
    live.streams.add(tracked)
    handle.onExit(() => live.streams.delete(tracked))
    return wrapped
  }

  private requireSettings(): AppSettings {
    if (!this.settings) throw new Error('modules host used before configure()')
    return this.settings
  }

  private usesLegacyRuntime(): boolean {
    return !this.resolveMachine || !this.listMachineIds
  }

  /**
   * Before setHostKey is ever called, retain one synthetic machine so old
   * tests and embedders can activate modules exactly as the singleton host did.
   * An explicit null means the legacy connection has been disconnected.
   */
  private legacyMachineId(): string | null {
    if (!this.usesLegacyRuntime()) return null
    if (this.hostKey) return this.hostKey
    return this.hostKeyWasSet ? null : LEGACY_MACHINE_ID
  }

  private listedMachineIds(): string[] {
    if (this.usesLegacyRuntime()) {
      const machineId = this.legacyMachineId()
      return machineId ? [machineId] : []
    }
    try {
      return [...new Set(this.listMachineIds?.() ?? [])].filter(Boolean)
    } catch (error) {
      this.logger(`could not list module machines: ${message(error)}`)
      return []
    }
  }

  private resolvedRuntime(machineId: string): ModuleMachineRuntime | undefined {
    if (this.usesLegacyRuntime()) {
      const currentMachineId = this.legacyMachineId()
      if (currentMachineId !== machineId) return undefined
      this.legacyRuntime.id = machineId
      return this.legacyRuntime
    }
    try {
      return this.resolveMachine?.(machineId)
    } catch (error) {
      this.logger(`could not resolve module machine ${machineId}: ${message(error)}`)
      return undefined
    }
  }

  private currentMachineRuntimes(): Map<string, ModuleMachineRuntime> {
    const runtimes = new Map<string, ModuleMachineRuntime>()
    for (const machineId of this.listedMachineIds()) {
      const runtime = this.resolvedRuntime(machineId)
      if (!runtime || runtime.id !== machineId) continue
      // The old singleton host activated while disconnected in unit tests.
      // MachinePool runtimes, however, only own module instances while live.
      if (!this.usesLegacyRuntime() && !runtime.manager.connected) continue
      runtimes.set(machineId, runtime)
      if (this.legacyActiveTabs) {
        this.activeTabsByMachine.set(machineId, this.legacyActiveTabs)
      }
    }
    return runtimes
  }

  private runtimeStillCurrent(
    machineId: string,
    runtime: ModuleMachineRuntime
  ): boolean {
    if (runtime.id !== machineId) return false
    if (!this.listedMachineIds().includes(machineId)) return false
    if (this.resolvedRuntime(machineId) !== runtime) return false
    return this.usesLegacyRuntime() || runtime.manager.connected
  }

  private deactivateStale(runtimes: Map<string, ModuleMachineRuntime>): void {
    for (const [id, instances] of this.live) {
      for (const [machineId, live] of instances) {
        if (
          !this.isEnabled(id) ||
          this.suspendedMachines.has(machineId) ||
          runtimes.get(machineId) !== live.runtime
        ) {
          this.deactivate(id, machineId)
        }
      }
    }
  }

  private defaultMachineId(): string | undefined {
    const legacyMachineId = this.legacyMachineId()
    if (legacyMachineId) return legacyMachineId
    for (const instances of this.live.values()) {
      const machineId = instances.keys().next().value
      if (typeof machineId === 'string') return machineId
    }
    return this.listedMachineIds()[0]
  }

  private machineEpoch(machineId: string): number {
    return this.machineEpochs.get(machineId) ?? 0
  }

  private bumpMachineEpoch(machineId: string): number {
    const next = this.machineEpoch(machineId) + 1
    this.machineEpochs.set(machineId, next)
    return next
  }

  private generation(id: string): number {
    return this.generations.get(id) ?? 0
  }

  private bumpGeneration(id: string): number {
    const next = this.generation(id) + 1
    this.generations.set(id, next)
    return next
  }

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleTail.then(operation, operation)
    this.lifecycleTail = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}
