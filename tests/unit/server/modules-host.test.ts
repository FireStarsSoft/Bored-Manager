import {
  mkdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/types'
import {
  MODULE_STORAGE_DEFAULTS,
  type ModuleManifest,
  type ModuleSecretEntry,
  type ModuleStorageGrant,
  type ModuleStorageUsage,
  type ModuleStreamHandle
} from '@shared/modules'
import {
  moduleFolderHash,
  ModulesHost,
  moduleSurfaceActive,
  type ModuleMachineRuntime
} from '../../../server/services/modules-host'
import { moduleSecrets } from '../../../server/services/module-secrets'
import { resetSecretKeyCacheForTests } from '../../../server/services/secret'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const compilerMock = vi.hoisted(() => vi.fn<(id: string) => Promise<void>>())

vi.mock('../../../server/services/module-compiler', () => ({
  compileModule: compilerMock
}))

interface Harness {
  host: ModulesHost
  handlers: Map<string, (...args: unknown[]) => unknown>
  logs: string[]
}

let temp: TestTempDir
let previousRoot: string | undefined
let previousDev: string | undefined

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: 2,
    id: 'race-module',
    name: 'Race module',
    version: '1.0.0',
    description: 'Lifecycle fixture',
    author: 'Tests',
    entries: { main: 'main/index.ts' },
    pages: [{ id: 'main', label: 'Main' }],
    methods: ['ping'],
    ...overrides
  }
}

function writeModule(
  id = 'race-module',
  manifestValue: Record<string, unknown> = manifest({ id }),
  main = 'source\n'
): void {
  const dir = join(temp.path, 'modules', id)
  mkdirSync(join(dir, 'main'), { recursive: true })
  mkdirSync(join(dir, 'ui', 'pages'), { recursive: true })
  writeFileSync(join(dir, 'module.json'), JSON.stringify(manifestValue))
  writeFileSync(join(dir, 'main', 'index.ts'), main)
  writeFileSync(
    join(dir, 'ui', 'pages', 'main.json'),
    JSON.stringify({ blocks: [{ type: 'stat', label: 'Ready', source: { kind: 'core', stream: 'system' }, format: 'number' }] })
  )
}

/**
 * A transaction the installer could not finish leaves `<id>.candidate-<txid>`
 * and `<id>.backup-<txid>` beside the module - each a complete copy, module.json
 * and all. Discovery used to adopt them as modules in their own right, so
 * init() gave each one a registry entry and Settings listed them for ever as
 * broken modules whose id does not match their folder.
 */
describe('module folders left behind by an interrupted install', () => {
  const leftovers = ['race-module.backup-' + 'a'.repeat(32), 'race-module.candidate-' + 'a'.repeat(32)]

  it('are not discovered as modules and never reach the registry', () => {
    writeModule()
    for (const name of leftovers) writeModule(name, manifest({ id: 'race-module' }))

    const { host } = makeHost()

    expect(host.list().map((m) => m.manifest.id)).toEqual(['race-module'])
    const registry = JSON.parse(
      readFileSync(join(temp.path, 'data', 'user-settings', 'modules.json'), 'utf8')
    ) as { modules?: Record<string, unknown> }
    expect(Object.keys(registry.modules ?? registry)).toEqual(['race-module'])
  })

  /** Only that exact shape: a module may legitimately have dots in its folder name. */
  it('does not hide a module whose name merely looks similar', () => {
    writeModule('race-module.backup-not-a-transaction', manifest({ id: 'race-module.backup-not-a-transaction' }))

    const { host } = makeHost()

    expect(host.list().map((m) => m.manifest.id)).toContain('race-module.backup-not-a-transaction')
  })
})

function compiledPath(id = 'race-module'): string {
  return join(temp.path, 'modules', id, '.dist', 'main.mjs')
}

function compileAs(source: string): void {
  compilerMock.mockImplementation(async (id) => {
    mkdirSync(join(temp.path, 'modules', id, '.dist'), { recursive: true })
    writeFileSync(compiledPath(id), source)
  })
}

function makeHost(): Harness {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const logs: string[] = []
  const host = new ModulesHost(
    { add: vi.fn() } as never,
    vi.fn(),
    (channel, fn) => handlers.set(channel, fn),
    (channel) => handlers.delete(channel),
    (line) => logs.push(line)
  )
  host.init([])
  host.configure({} as AppSettings, new Set())
  return { host, handlers, logs }
}

beforeEach(() => {
  temp = createTestTempDir('modules-host')
  previousRoot = process.env['BM_APP_ROOT']
  previousDev = process.env['BM_DEV']
  process.env['BM_APP_ROOT'] = temp.path
  delete process.env['BM_DEV']
  resetStoreCacheForTests()
  mkdirSync(join(temp.path, 'modules'), { recursive: true })
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
  compilerMock.mockReset()
})

afterEach(() => {
  temp.cleanup()
  if (previousRoot === undefined) delete process.env['BM_APP_ROOT']
  else process.env['BM_APP_ROOT'] = previousRoot
  if (previousDev === undefined) delete process.env['BM_DEV']
  else process.env['BM_DEV'] = previousDev
  delete (globalThis as Record<string, unknown>)['__modulePoller']
  resetStoreCacheForTests()
})

describe('ModulesHost lifecycle serialization', () => {
  it('treats an enabled Overview widget as an active module surface', () => {
    const gpu = {
      id: 'gpu',
      widgets: [{ id: 'summary', label: 'Summary', defaultEnabled: true }]
    } as ModuleManifest
    const settings = structuredClone(DEFAULT_SETTINGS)
    const overview = new Set(['overview'])

    expect(moduleSurfaceActive(overview, 'gpu', gpu, settings)).toBe(true)
    settings.overviewWidgets['gpu.summary'] = false
    expect(moduleSurfaceActive(overview, 'gpu', gpu, settings)).toBe(false)

    settings.overviewWidgets['gpu.summary'] = true
    expect(moduleSurfaceActive(new Set(['settings']), 'gpu', gpu, settings)).toBe(false)
    expect(moduleSurfaceActive(new Set(['gpu/dashboard']), 'gpu', gpu, settings)).toBe(true)
  })

  it('cannot commit an activation disabled while compilation is pending', async () => {
    writeModule()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const compiling = new Promise<void>((resolve) => {
      started = resolve
    })
    compilerMock.mockImplementation(async (id) => {
      mkdirSync(join(temp.path, 'modules', id, '.dist'), { recursive: true })
      writeFileSync(compiledPath(id), 'export default () => ({ dispose() {} })')
      started()
      await gate
    })
    const { host, handlers } = makeHost()
    const applying = host.apply()
    await compiling
    const disabling = host.setEnabled('race-module', false)
    release()
    await Promise.all([applying, disabling])
    expect(host.isLive('race-module')).toBe(false)
    expect(handlers.size).toBe(0)
  })

  it('coalesces duplicate apply requests into one live instance', async () => {
    writeModule()
    compileAs('export default (ctx) => { ctx.handle("ping", () => "pong"); return { dispose() {} } }')
    const { host, handlers } = makeHost()
    await Promise.all([host.apply(), host.apply(), host.apply()])
    expect(host.isLive('race-module')).toBe(true)
    expect(compilerMock).toHaveBeenCalledTimes(1)
    expect(handlers.size).toBe(1)
  })

  it('validates the runtime return contract before publishing specs', async () => {
    writeModule()
    compileAs('export default () => ({})')
    const { host } = makeHost()
    await host.apply()
    expect(host.isLive('race-module')).toBe(false)
    expect(host.specsPayload()).toEqual([])
    expect(host.list()[0]?.problem).toMatch(/dispose/)
  })

  it('publishes specs for enabled modules before they become live', async () => {
    writeModule()
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const compiling = new Promise<void>((resolve) => {
      started = resolve
    })
    compilerMock.mockImplementation(async (id) => {
      mkdirSync(join(temp.path, 'modules', id, '.dist'), { recursive: true })
      writeFileSync(
        compiledPath(id),
        'export default (ctx) => { ctx.handle("ping", () => "pong"); return { dispose() {} } }'
      )
      started()
      await gate
    })
    const { host, handlers } = makeHost()
    const applying = host.apply()
    await compiling
    expect(host.isLive('race-module')).toBe(false)
    expect(host.specsPayload()).toHaveLength(1)
    release()
    await applying
    expect(handlers.has('module:race-module:invoke:ping')).toBe(true)
    expect(host.isLive('race-module')).toBe(true)
    expect(host.specsPayload()).toHaveLength(1)
  })

  it('reports a reason and omits the page when its spec is invalid JSON', () => {
    writeModule()
    writeFileSync(
      join(temp.path, 'modules', 'race-module', 'ui', 'pages', 'main.json'),
      '{ not valid json'
    )
    const { host } = makeHost()
    const specs = host.specsPayload()
    expect(specs).toHaveLength(1)
    const entry = specs[0]!
    expect(entry.pages['main']).toBeUndefined()
    expect(entry.pageProblems['main']).toMatch(/main.*not valid JSON/)
    expect(entry.widgetProblems).toEqual({})
  })

  it('rechecks exact bytes and refuses a stale integrity reload', async () => {
    writeModule('race-module', manifest(), 'line-one\nline-two\n')
    compileAs('export default () => ({ dispose() {} })')
    const { host } = makeHost()
    writeFileSync(
      join(temp.path, 'modules', 'race-module', 'main', 'index.ts'),
      'line-one\r\nline-two\r\n'
    )
    expect(host.verify('race-module')).toBe('modified')
    compilerMock.mockClear()
    await expect(host.reload('race-module')).resolves.toMatchObject({ ok: false })
    expect(compilerMock).not.toHaveBeenCalled()
  })

  it('enforces minAppVersion again at activation', async () => {
    writeModule('race-module', manifest({ minAppVersion: '9.0.0' }))
    compileAs('export default () => ({ dispose() {} })')
    const { host } = makeHost()
    await host.apply()
    expect(host.isLive('race-module')).toBe(false)
    expect(host.list()[0]?.problem).toMatch(/9\.0\.0/)
  })

  it('revokes pollers and retained handler wrappers after deactivation', async () => {
    writeModule()
    compileAs(`
      export default (ctx) => {
        globalThis.__modulePoller = ctx.createPoller("test", async () => {})
        ctx.handle("ping", () => "pong")
        return { dispose() {} }
      }
    `)
    const { host, handlers } = makeHost()
    await host.apply()
    const retainedHandler = handlers.get('module:race-module:invoke:ping')
    const poller = (globalThis as Record<string, unknown>)['__modulePoller'] as {
      start(ms: number): void
    }
    await host.setEnabled('race-module', false)
    expect(() => poller.start(10)).toThrow(/no longer running/)
    expect(() => retainedHandler?.()).toThrow(/no longer running/)
  })

  it('ignores bookkeeping and store calls made after the module stopped, warning once', async () => {
    writeModule()
    compileAs(`
      export default (ctx) => {
        globalThis.__moduleCtx = ctx
        return { dispose() {} }
      }
    `)
    const { host, logs } = makeHost()
    await host.apply()
    const ctx = (globalThis as Record<string, unknown>)['__moduleCtx'] as {
      emit(event: string, payload: unknown): void
      log(message: string): void
      addHistory(point: { t: number }): void
      configGet(): unknown
      configSet(value: unknown): void
      hostDataGet(): unknown
      hostDataSet(value: unknown): void
      exec(command: string): Promise<unknown>
      hostKey: string | null
    }

    await host.setEnabled('race-module', false)

    // The detached-work surface: no throw, nothing written, one warning.
    expect(() => ctx.emit('snapshot', { t: 1 })).not.toThrow()
    expect(() => ctx.log('still going')).not.toThrow()
    expect(() => ctx.addHistory({ t: 1 })).not.toThrow()
    expect(() => ctx.configSet({ rules: {} })).not.toThrow()
    expect(() => ctx.hostDataSet({ tags: [] })).not.toThrow()
    expect(ctx.configGet()).toBeNull()
    expect(ctx.hostDataGet()).toBeNull()
    expect(ctx.hostKey).toBeNull()
    const warnings = logs.filter((line) => line.includes('after the module stopped'))
    expect(warnings).toHaveLength(1)

    // Anything that would act on the target machine still fails loudly, so a
    // module cannot mistake "not run" for "the machine said nothing".
    await expect(ctx.exec('echo hi')).rejects.toThrow(/no longer running/)

    delete (globalThis as Record<string, unknown>)['__moduleCtx']
  })

  it('treats an undeclared refresh key as normal speed, not paused', async () => {
    writeModule()
    compileAs(`
      export default (ctx) => {
        globalThis.__moduleCtx = ctx
        return { dispose() {} }
      }
    `)
    const { host } = makeHost()
    host.configure(
      { ...DEFAULT_SETTINGS, refresh: { ...DEFAULT_SETTINGS.refresh, 'race-module': 'paused' } },
      new Set()
    )
    await host.apply()
    const ctx = (globalThis as Record<string, unknown>)['__moduleCtx'] as {
      fastIntervalMs(key: string): number
    }

    // A key the module declares but the settings document never seeded is
    // not the same as the user pausing it - it has to keep polling.
    expect(ctx.fastIntervalMs('never-declared')).toBe(2000)
    // A key the user (or a default) actually set to `paused` still means 0.
    expect(ctx.fastIntervalMs('race-module')).toBe(0)

    delete (globalThis as Record<string, unknown>)['__moduleCtx']
  })

  it('contains malformed manifests per folder during startup', () => {
    writeModule()
    writeModule(
      'broken-module',
      manifest({
        id: 'broken-module',
        entries: [],
        pages: { not: 'an array' }
      })
    )
    compileAs('export default () => ({ dispose() {} })')
    const { host } = makeHost()
    expect(host.list().map((item) => item.manifest.id).sort()).toEqual([
      'broken-module',
      'race-module'
    ])
    expect(host.list().find((item) => item.manifest.id === 'broken-module')?.problem).toBeTruthy()
    expect(readFileSync(join(temp.path, 'modules', 'race-module', 'module.json'), 'utf8')).toContain(
      'race-module'
    )
  })

  it('dispatches one public method to isolated instances by machine id', async () => {
    writeModule()
    // `activations` is module scope, which every machine shares - the two
    // instances come from one evaluation of the bundle. What is per machine is
    // the `ctx` each activate() was called with, and anything the module keeps
    // in that closure (see MODULE-RULESET, "State").
    compileAs(`
      let activations = 0
      export default (ctx) => {
        activations++
        ctx.handle("ping", (value) => ({ host: ctx.hostKey, value, activations }))
        return { dispose() {}, snapshots() { return { host: ctx.hostKey } } }
      }
    `)
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const manager = {
      connected: true,
      status: () => ({ connected: true }),
      exec: vi.fn(),
      execSudo: vi.fn(),
      stream: vi.fn(),
      streamSudo: vi.fn()
    }
    const runtimes = new Map(
      ['alpha', 'beta'].map((id) => [
        id,
        {
          id,
          manager: manager as never,
          history: { add: vi.fn() } as never
        }
      ])
    )
    const host = new ModulesHost(
      { add: vi.fn() } as never,
      vi.fn(),
      (channel, handler) => handlers.set(channel, handler),
      (channel) => handlers.delete(channel),
      vi.fn(),
      (machineId) => runtimes.get(machineId),
      () => [...runtimes.keys()]
    )
    host.init([])
    host.configure(DEFAULT_SETTINGS, new Map())

    await host.apply()

    const ping = handlers.get('module:race-module:invoke:ping')
    expect(ping?.('alpha', 'left')).toEqual({
      host: 'alpha',
      value: 'left',
      activations: 2
    })
    expect(ping?.('beta', 'right')).toEqual({
      host: 'beta',
      value: 'right',
      activations: 2
    })
    expect(host.snapshots('alpha')).toEqual({
      'race-module': { host: 'alpha' }
    })

    host.suspendMachine('alpha')
    expect(() => ping?.('alpha', 'gone')).toThrow(/no live module RPC handler/)
    expect(ping?.('beta', 'still')).toMatchObject({ host: 'beta' })
  })

  it('never goes live when the machine resolver hands out a fresh object every call (regression guard)', async () => {
    // This mirrors the historic bug in server/ipc.ts: a resolver that builds
    // `{ id, manager, history }` inline on every call returns a structurally
    // identical but reference-different object each time. ModulesHost compares
    // runtimes by identity (see runtimeStillCurrent), so every activation was
    // silently cancelled before it could compile - no module ever went live in
    // production. This test documents the failure mode so a future resolver
    // cannot regress into it unnoticed.
    writeModule()
    compileAs('export default (ctx) => { ctx.handle("ping", () => "pong"); return { dispose() {} } }')
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const logs: string[] = []
    const manager = {
      connected: true,
      status: () => ({ connected: true }),
      exec: vi.fn(),
      execSudo: vi.fn(),
      stream: vi.fn(),
      streamSudo: vi.fn()
    }
    const base = { id: 'alpha', manager: manager as never, history: { add: vi.fn() } as never }
    const host = new ModulesHost(
      { add: vi.fn() } as never,
      vi.fn(),
      (channel, handler) => handlers.set(channel, handler),
      (channel) => handlers.delete(channel),
      (line) => logs.push(line),
      // A fresh object literal every call - the bug.
      () => ({ ...base }),
      () => ['alpha']
    )
    host.init([])
    host.configure(DEFAULT_SETTINGS, new Map())

    await host.apply()

    expect(host.isLive('race-module')).toBe(false)
    expect(handlers.size).toBe(0)
    expect(logs.some((line) => line.includes('activation did not complete'))).toBe(true)
  })

  it('goes live when the machine resolver hands out the same object every call', async () => {
    writeModule()
    compileAs('export default (ctx) => { ctx.handle("ping", () => "pong"); return { dispose() {} } }')
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    const manager = {
      connected: true,
      status: () => ({ connected: true }),
      exec: vi.fn(),
      execSudo: vi.fn(),
      stream: vi.fn(),
      streamSudo: vi.fn()
    }
    const runtime = { id: 'alpha', manager: manager as never, history: { add: vi.fn() } as never }
    const host = new ModulesHost(
      { add: vi.fn() } as never,
      vi.fn(),
      (channel, handler) => handlers.set(channel, handler),
      (channel) => handlers.delete(channel),
      vi.fn(),
      // The same reference every call - the fix (MachineContext.moduleRuntime).
      () => runtime,
      () => ['alpha']
    )
    host.init([])
    host.configure(DEFAULT_SETTINGS, new Map())

    await host.apply()

    expect(host.isLive('race-module')).toBe(true)
    expect(handlers.has('module:race-module:invoke:ping')).toBe(true)
  })
})

/** A shared module document is one thing two machines' Live instances can both touch; a fake runtime is enough to activate it on more than one machine at once. */
function fakeRuntime(id: string): ModuleMachineRuntime {
  return {
    id,
    manager: {
      connected: true,
      status: () => ({ connected: true }),
      exec: vi.fn(),
      execSudo: vi.fn(),
      stream: vi.fn(),
      streamSudo: vi.fn()
    } as never,
    history: { add: vi.fn() } as never
  }
}

function makeMultiHost(ids: string[]): {
  host: ModulesHost
  handlers: Map<string, (...args: unknown[]) => unknown>
  runtimes: Map<string, ModuleMachineRuntime>
} {
  const runtimes = new Map(ids.map((id) => [id, fakeRuntime(id)]))
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const host = new ModulesHost(
    { add: vi.fn() } as never,
    vi.fn(),
    (channel, fn) => handlers.set(channel, fn),
    (channel) => handlers.delete(channel),
    vi.fn(),
    (machineId) => runtimes.get(machineId),
    () => [...runtimes.keys()]
  )
  host.init([])
  return { host, handlers, runtimes }
}

const CFG_MODULE_MANIFEST = manifest({
  id: 'cfg-module',
  methods: ['configGet', 'configSet', 'changes', 'isPrimary']
})

const CFG_MODULE_SOURCE = `export default function activate(ctx) {
  const changes = []
  ctx.onConfigChange((value) => { changes.push(value) })
  ctx.handle('configGet', () => ctx.configGet())
  ctx.handle('configSet', (value) => { ctx.configSet(value); return null })
  ctx.handle('changes', () => changes.slice())
  ctx.handle('isPrimary', () => ctx.isPrimaryInstance)
  return { dispose() {} }
}`

describe('config shared across a module\'s connected-machine instances', () => {
  it('notifies every live instance of a write from any of them, including one that never wrote anything itself', async () => {
    writeModule('cfg-module', CFG_MODULE_MANIFEST)
    compileAs(CFG_MODULE_SOURCE)
    const { host, handlers } = makeMultiHost(['a', 'b'])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()

    const configSet = handlers.get('module:cfg-module:invoke:configSet')!
    const changesOf = (machineId: string): unknown => handlers.get('module:cfg-module:invoke:changes')!(machineId)
    const configGet = handlers.get('module:cfg-module:invoke:configGet')!

    configSet('a', { rule: 1 })

    expect(changesOf('a')).toEqual([{ rule: 1 }])
    expect(changesOf('b')).toEqual([{ rule: 1 }])
    expect(configGet('b')).toEqual({ rule: 1 })
  })

  it('elects exactly one primary instance, preferring an open tab, and re-elects once that machine disconnects', async () => {
    writeModule('cfg-module', CFG_MODULE_MANIFEST)
    compileAs(CFG_MODULE_SOURCE)
    const { host, handlers, runtimes } = makeMultiHost(['a', 'b'])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()

    const isPrimary = (machineId: string): unknown => handlers.get('module:cfg-module:invoke:isPrimary')!(machineId)

    // Neither has a tab open, so the election falls back to whichever
    // instance is first in the live map - and activations run concurrently,
    // so which one that is depends on which one finished compiling first.
    // What the module needs is that exactly one of them is told it is
    // primary, not which one.
    expect([isPrimary('a'), isPrimary('b')].filter(Boolean)).toHaveLength(1)

    // b's tab opening flips the election immediately - it is a live getter,
    // not something fixed at activation.
    host.configure(DEFAULT_SETTINGS, new Map([['b', new Set(['cfg-module'])]]))
    expect(isPrimary('a')).toBe(false)
    expect(isPrimary('b')).toBe(true)

    // a disconnects; b is the only instance left either way.
    host.configure(DEFAULT_SETTINGS, new Map())
    runtimes.delete('a')
    await host.apply()
    expect(isPrimary('b')).toBe(true)
  })
})

/**
 * `defaultEnabled` is documented as "enabled on first install", and boot
 * discovery has always honoured it. The installer did not: every module
 * installed through Settings was recorded enabled, so a module that ships off
 * started polling every connected machine the moment it was installed. That
 * is now the only way such a module can arrive at all - nothing the app ships
 * comes up disabled any more.
 */
describe('recording an installed module', () => {
  it('leaves a module that ships disabled switched off on a first install', () => {
    const { host } = makeHost()
    writeModule('optional-module', manifest({ id: 'optional-module', defaultEnabled: false }))

    host.rescan('optional-module')
    host.record('optional-module', '1.0.0', 'hash-1', 'zip')

    expect(host.isEnabled('optional-module')).toBe(false)
    expect(host.enabledIds()).not.toContain('optional-module')
  })

  it('enables a module that says nothing about it', () => {
    const { host } = makeHost()
    writeModule('plain-module', manifest({ id: 'plain-module' }))

    host.rescan('plain-module')
    host.record('plain-module', '1.0.0', 'hash-1', 'zip')

    expect(host.isEnabled('plain-module')).toBe(true)
  })

  it('keeps the choice the user made when the same module is updated', () => {
    const { host } = makeHost()
    // Installed off, as the manifest asks, then switched on by the user.
    writeModule('optional-module', manifest({ id: 'optional-module', defaultEnabled: false }))
    host.rescan('optional-module')
    host.record('optional-module', '1.0.0', 'hash-1', 'zip')
    void host.setEnabled('optional-module', true)

    // The update ships the same `defaultEnabled: false`; it must not undo it.
    host.rescan('optional-module')
    host.record('optional-module', '1.1.0', 'hash-2', 'zip')

    expect(host.isEnabled('optional-module')).toBe(true)
    expect(host.installed('optional-module')?.version).toBe('1.1.0')
  })

  it('falls back to enabled when the manifest could not be read', () => {
    const { host } = makeHost()
    writeModule('broken-module', manifest({ id: 'broken-module', defaultEnabled: false }))
    // A folder whose module.json is unreadable leaves a stub manifest behind:
    // there is no flag to honour, so the module is recorded the way it was
    // before this ever consulted the manifest.
    writeFileSync(join(temp.path, 'modules', 'broken-module', 'module.json'), '{ not json')

    host.rescan('broken-module')
    host.record('broken-module', '1.0.0', 'hash-1', 'zip')

    expect(host.installed('broken-module')?.enabled).toBe(true)
  })
})

/**
 * Compiling and importing are per module, not per connection. The bundle used
 * to be imported under a URL carrying the machine id and a counter, so every
 * machine - and every reconnect - evaluated the module's code again into a
 * copy ESM can never release, and esbuild ran once per activation to produce
 * bytes that were already on disk.
 */
describe('one build and one imported bundle per module', () => {
  const EVALS = '__bmModuleEvals__'

  /** Counts evaluations of the bundle in a global, and activate() calls in module scope. */
  function countingSource(): string {
    return `globalThis[${JSON.stringify(EVALS)}] = (globalThis[${JSON.stringify(EVALS)}] ?? 0) + 1
let activations = 0
export default function activate(ctx) {
  activations++
  ctx.handle('ping', () => activations)
  return { dispose() {} }
}`
  }

  function evals(): number {
    return ((globalThis as Record<string, unknown>)[EVALS] as number | undefined) ?? 0
  }

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[EVALS]
  })

  it('activates two machines from a single evaluation of the module', async () => {
    writeModule()
    compileAs(countingSource())
    const { host } = makeMultiHost(['a', 'b'])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()

    expect(host.isLive('race-module')).toBe(true)
    expect(evals()).toBe(1)
  })

  it('neither rebuilds nor re-imports when a machine reconnects with the same files', async () => {
    writeModule()
    compileAs(countingSource())
    const { host, handlers, runtimes } = makeMultiHost(['a'])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()
    expect(compilerMock).toHaveBeenCalledTimes(1)

    compilerMock.mockClear()
    // A reconnect hands the host a new runtime object for the same id, which
    // is how it notices the context changed and re-activates.
    runtimes.set('a', fakeRuntime('a'))
    await host.apply()

    expect(host.isLive('race-module')).toBe(true)
    // Two activations against one evaluation of the bundle: the reconnect did
    // build a second instance, it just did not need a second copy of the code.
    expect(handlers.get('module:race-module:invoke:ping')?.('a')).toBe(2)
    expect(compilerMock).not.toHaveBeenCalled()
    expect(evals()).toBe(1)
  })

  it('still rebuilds on reload, and reuses the module object when the build lands on the same bytes', async () => {
    writeModule()
    compileAs(countingSource())
    const { host } = makeMultiHost(['a'])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()

    compilerMock.mockClear()
    await expect(host.reload('race-module')).resolves.toEqual({ ok: true })

    // Reload means "the files changed, forget what was cached", so the build
    // runs; the import is keyed on the bundle itself, so identical output
    // does not add a second copy of the module to the process.
    expect(compilerMock).toHaveBeenCalledTimes(1)
    expect(evals()).toBe(1)
  })

  it('rebuilds and re-imports after the module folder changes', async () => {
    writeModule()
    compileAs(countingSource())
    const { host } = makeMultiHost(['a'])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()

    writeFileSync(join(temp.path, 'modules', 'race-module', 'main', 'index.ts'), 'changed\n')
    process.env['BM_DEV'] = '1'
    compilerMock.mockClear()
    compileAs(`${countingSource()}\n// v2`)
    await expect(host.reload('race-module')).resolves.toEqual({ ok: true })

    expect(compilerMock).toHaveBeenCalledTimes(1)
    expect(evals()).toBe(2)
  })
})

/**
 * The Settings list is pushed to every browser on every module change, and
 * every browser answers it by asking for the specs. Neither may re-read the
 * module folder for content nothing looked at.
 */
describe('what the module list carries and what it does not', () => {
  it('leaves README and CHANGELOG out of the list and reads them per module on demand', () => {
    writeModule()
    const dir = join(temp.path, 'modules', 'race-module')
    writeFileSync(join(dir, 'README.md'), '# Race module\n')
    writeFileSync(join(dir, 'CHANGELOG.md'), '## 1.0.0\n')
    const { host } = makeHost()

    // Read through `unknown`: the fields are gone from the type, and the
    // point of the assertion is that they are gone from the payload too.
    const entry = host.list()[0] as unknown as Record<string, unknown>
    expect(entry['readme']).toBeUndefined()
    expect(entry['changelog']).toBeUndefined()

    expect(host.docs('race-module')).toEqual({
      readme: '# Race module\n',
      changelog: '## 1.0.0\n'
    })
    expect(host.docs('no-such-module')).toBeNull()
  })

  it('reuses the parsed specs until the file behind them changes', () => {
    writeModule()
    const { host } = makeHost()
    const spec = join(temp.path, 'modules', 'race-module', 'ui', 'pages', 'main.json')

    const first = host.specsPayload()[0]
    // Same files, so the same parsed and validated entry rather than another
    // read-parse-validate pass per browser.
    expect(host.specsPayload()[0]).toBe(first)

    writeFileSync(
      spec,
      JSON.stringify({
        blocks: [
          {
            type: 'stat',
            label: 'Edited',
            source: { kind: 'core', stream: 'system' },
            format: 'number'
          }
        ]
      })
    )
    const second = host.specsPayload()[0]
    expect(second).not.toBe(first)
    expect(JSON.stringify(second?.pages['main'])).toContain('Edited')
  })
})

/**
 * `.dist/` is build output, so it is deliberately not part of the folder hash
 * the integrity check covers. Rebuilding from source is what covers it, which
 * is why skipping the build has to notice a bundle that changed on its own.
 */
describe('a compiled bundle replaced behind the app', () => {
  it('is rebuilt from source rather than imported', async () => {
    writeModule()
    compileAs('export default (ctx) => { ctx.handle("ping", () => "pong"); return { dispose() {} } }')
    const { host, handlers, runtimes } = makeMultiHost(['a'])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()
    compilerMock.mockClear()

    writeFileSync(compiledPath(), 'export default () => { throw new Error("planted") }\n')
    runtimes.set('a', fakeRuntime('a'))
    await host.apply()

    expect(compilerMock).toHaveBeenCalledTimes(1)
    expect(host.isLive('race-module')).toBe(true)
    expect(handlers.get('module:race-module:invoke:ping')?.('a')).toBe('pong')
  })
})

/**
 * The registry remembers where a module came from. An app update replaces
 * shipped module folders wholesale, without the installer, so an entry that
 * said `zip` (the user once installed over this id) used to keep saying it
 * for ever - and Settings presented a shipped module as a third-party
 * install. The lock answering for the exact version on disk is the proof of
 * shipping that flips it back.
 */
describe('init: where a module came from', () => {
  function writeRegistryEntry(source: string, version: string, hash = 'h'): void {
    mkdirSync(join(temp.path, 'data', 'user-settings'), { recursive: true })
    writeFileSync(
      join(temp.path, 'data', 'user-settings', 'modules.json'),
      JSON.stringify({
        version: 1,
        modules: {
          'race-module': {
            id: 'race-module',
            enabled: true,
            version,
            hash,
            source,
            installedAt: 1,
            updatedAt: 1
          }
        }
      })
    )
  }

  function writeLock(version: string): void {
    writeFileSync(
      join(temp.path, 'modules', 'modules.lock.json'),
      JSON.stringify({ modules: { 'race-module': { version, hash: 'h' } } })
    )
  }

  it('returns a zip-labelled entry to "default" once the lock answers for the exact on-disk version', () => {
    writeModule('race-module', manifest({ version: '2.0.0' }))
    writeRegistryEntry('zip', '2.0.0')
    writeLock('2.0.0')

    const { host } = makeHost()

    expect(host.list()[0]?.state.source).toBe('default')
  })

  it('leaves the label alone while the folder is not the version the lock ships', () => {
    writeModule('race-module', manifest({ version: '2.0.0' }))
    writeRegistryEntry('zip', '2.0.0')
    writeLock('1.9.0')

    const { host } = makeHost()

    expect(host.list()[0]?.state.source).toBe('zip')
  })

  it('stops calling a module "default" once the lock has stopped mentioning it', () => {
    // The other direction of the same proof, and the one a module moving out
    // to its own repository walks into: an upgraded install keeps the folder,
    // so without this it wears a "built in" badge for something the app no
    // longer ships, the uninstall dialog says the wrong thing, and
    // `overwritesDefault` stays true - which turns every ordinary update of it
    // into a warning the user has to confirm past.
    writeModule('race-module', manifest({ version: '2.0.0' }))
    writeRegistryEntry('default', '2.0.0')
    writeFileSync(
      join(temp.path, 'modules', 'modules.lock.json'),
      JSON.stringify({ modules: {} })
    )

    const { host } = makeHost()

    expect(host.list()[0]?.state.source).toBe('zip')
  })

  it('keeps calling a module "default" while the lock still ships it', () => {
    writeModule('race-module', manifest({ version: '2.0.0' }))
    writeRegistryEntry('default', '2.0.0')
    writeLock('2.0.0')

    const { host } = makeHost()

    expect(host.list()[0]?.state.source).toBe('default')
  })

  it('does not call a module the app stopped shipping modified as well', () => {
    // The upgrade an install actually walks through when a module moves out to
    // its own repository. update.sh copies back every module folder the new
    // version does not carry, so the folder is the old one byte for byte and
    // its recorded hash is the one the old lock shipped - the entry loses the
    // "built in" label and nothing else. Reading the lock as proof in both
    // directions must not cost the module its hash on the way past: a "files
    // modified" badge here is the app accusing the user of editing a folder
    // the updater itself put back, and integrity is not cosmetic - anything
    // but `ok` refuses to activate the module at all.
    writeModule('race-module', manifest({ version: '2.0.0' }))
    writeRegistryEntry(
      'default',
      '2.0.0',
      moduleFolderHash(join(temp.path, 'modules', 'race-module'))
    )
    writeFileSync(
      join(temp.path, 'modules', 'modules.lock.json'),
      JSON.stringify({ modules: {} })
    )

    const { host } = makeHost()

    expect(host.list()[0]?.state.source).toBe('zip')
    expect(host.list()[0]?.integrity).toBe('ok')
  })
})


/**
 * Deactivating a module has to say, truthfully, whether the module cleaned up
 * after itself - the line is written as "a bug in the module", and a module
 * author reading it will go looking for a leak that is not there.
 */
describe('what counts as a command the module left running', () => {
  interface FakeStream {
    handle: ModuleStreamHandle & { pid: number }
    kills: number
    /** Let the fake process actually die, the way a signalled one does: later. */
    exit(): void
  }

  function fakeStream(): FakeStream {
    const exits: Array<(code: number | null) => void> = []
    const state = {
      kills: 0,
      exit(): void {
        for (const cb of exits) cb(0)
      },
      handle: {
        pid: 4242,
        write: vi.fn(),
        // A real kill() signals the process; the exit arrives on a later tick.
        // Firing onExit synchronously here would test something that cannot
        // happen and hide the bug this is about.
        kill: (): void => {
          state.kills++
        },
        onData: vi.fn(),
        onExit: (cb: (code: number | null) => void): void => {
          exits.push(cb)
        }
      }
    }
    return state
  }

  async function runWithStream(source: string): Promise<{ logs: string[]; stream: FakeStream }> {
    writeModule()
    compileAs(source)
    const stream = fakeStream()
    const logs: string[] = []
    const manager = {
      connected: true,
      status: () => ({ connected: true }),
      exec: vi.fn(),
      execSudo: vi.fn(),
      stream: vi.fn(async () => stream.handle),
      streamSudo: vi.fn()
    }
    const runtimes = new Map([
      ['local', { id: 'local', manager: manager as never, history: { add: vi.fn() } as never }]
    ])
    const host = new ModulesHost(
      { add: vi.fn() } as never,
      vi.fn(),
      vi.fn(),
      vi.fn(),
      (line: string) => logs.push(line),
      (machineId: string) => runtimes.get(machineId),
      () => [...runtimes.keys()]
    )
    host.init([])
    host.configure(DEFAULT_SETTINGS, new Map())
    await host.apply()
    // The module asked for the stream in activate(); let that promise land, so
    // the module is holding a handle by the time it is asked to stop.
    await (globalThis as Record<string, unknown>)['__moduleStream']
    await host.setEnabled('race-module', false)
    delete (globalThis as Record<string, unknown>)['__moduleStream']
    return { logs, stream }
  }

  const leaked = (logs: string[]): string[] =>
    logs.filter((line) => line.includes('still running after dispose'))

  /**
   * The case that matters. kill() signals; the exit that drops the stream from
   * the host's set is a tick away, so the stream is still in that set at the
   * moment deactivation counts it. Counting it as leaked blames every module
   * that streams anything - which is to say, the well-behaved ones.
   */
  it('does not blame a module for a stream it killed in dispose()', async () => {
    const { logs, stream } = await runWithStream(`
      export default (ctx) => {
        let handle = null
        globalThis.__moduleStream = ctx.stream("nvidia-smi -lms 1000").then((h) => { handle = h })
        return { dispose() { handle?.kill() } }
      }
    `)

    expect(stream.kills).toBeGreaterThanOrEqual(1)
    expect(leaked(logs)).toEqual([])
  })

  /** And the check keeps its teeth for a module that really did walk away. */
  it('still reports a stream nobody asked to stop, and kills it', async () => {
    const { logs, stream } = await runWithStream(`
      export default (ctx) => {
        globalThis.__moduleStream = ctx.stream("tail -f /var/log/syslog")
        return { dispose() {} }
      }
    `)

    expect(leaked(logs)).toEqual([
      'module race-module on local: 1 command(s) still running after dispose() - killing them'
    ])
    expect(stream.kills).toBe(1)
  })
})

/**
 * The four secret members a module reaches through its context, and the one
 * rule that separates them from `emit`/`log`: they **reject** once the module
 * has stopped rather than going quiet. A module told its credential was saved
 * stops asking the user for it, so a `secretSet` that silently did nothing
 * would lose a password the user believes they have entered.
 */
describe('the secret store a module reaches through its context', () => {
  interface SecretCtx {
    secretGet(key: string): Promise<string | null>
    secretSet(key: string, value: string): Promise<void>
    secretDelete(key: string): Promise<boolean>
    secretList(): Promise<ModuleSecretEntry[]>
    storageGrant(): ModuleStorageGrant
    storageUsage(): Promise<ModuleStorageUsage>
  }

  /**
   * Like `makeHost()`, but with a history service that can answer
   * `moduleBytes` - `storageUsage()` asks it for the module's share of the
   * metrics store before it reports anything else.
   */
  async function liveCtx(): Promise<{ host: ModulesHost; ctx: SecretCtx }> {
    writeModule()
    compileAs('export default (ctx) => { globalThis.__moduleCtx = ctx; return { dispose() {} } }')
    const host = new ModulesHost(
      { add: vi.fn(), moduleBytes: vi.fn(() => 0) } as never,
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn()
    )
    host.init([])
    host.configure({} as AppSettings, new Set())
    await host.apply()
    expect(host.isLive('race-module')).toBe(true)
    return { host, ctx: (globalThis as Record<string, unknown>)['__moduleCtx'] as SecretCtx }
  }

  beforeEach(() => {
    // The install key is cached process-wide; each test gets its own BM_APP_ROOT.
    resetSecretKeyCacheForTests()
  })

  afterEach(() => {
    resetSecretKeyCacheForTests()
    delete (globalThis as Record<string, unknown>)['__moduleCtx']
  })

  it('offers all four members on a live context', async () => {
    const { ctx } = await liveCtx()
    for (const member of ['secretGet', 'secretSet', 'secretDelete', 'secretList'] as const) {
      expect(typeof ctx[member]).toBe('function')
    }
  })

  it('round-trips a credential and lists it without its value', async () => {
    const { ctx } = await liveCtx()

    await ctx.secretSet('machine/alpha/root', 'hunter2')
    await expect(ctx.secretGet('machine/alpha/root')).resolves.toBe('hunter2')
    await expect(ctx.secretGet('machine/beta/root')).resolves.toBeNull()

    const listed = await ctx.secretList()
    expect(listed).toEqual([
      { key: 'machine/alpha/root', updatedAt: expect.any(Number), readable: true }
    ])
    expect(JSON.stringify(listed)).not.toContain('hunter2')

    await expect(ctx.secretDelete('machine/alpha/root')).resolves.toBe(true)
    await expect(ctx.secretDelete('machine/alpha/root')).resolves.toBe(false)
  })

  it('validates the key and enforces the grant, through the context as through the store', async () => {
    const { ctx } = await liveCtx()

    await expect(ctx.secretSet('has space', 'v')).rejects.toThrow(/secret key/)
    await expect(ctx.secretGet('..')).rejects.toThrow(/secret key/)
    await expect(
      ctx.secretSet('big', 'x'.repeat(MODULE_STORAGE_DEFAULTS.secretValueBytes + 1))
    ).rejects.toThrow(/this module may store/)
    await expect(ctx.secretList()).resolves.toEqual([])
  })

  it('reports the secret grant through storageGrant()', async () => {
    const { ctx } = await liveCtx()

    const grant = ctx.storageGrant()
    expect(grant.secrets).toEqual({
      requestedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
      grantedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
      valueBytes: MODULE_STORAGE_DEFAULTS.secretValueBytes
    })
  })

  it('counts stored and unreadable secrets in storageUsage(), and never names them', async () => {
    const { ctx } = await liveCtx()

    await ctx.secretSet('machine/10.0.0.5/root', 'a')
    await ctx.secretSet('machine/10.0.0.6/root', 'b')
    const usage = await ctx.storageUsage()
    expect(usage.secretEntries).toBe(2)
    expect(usage.secretsUnreadable).toBe(0)
    // A key like `machine/10.0.0.5/root` is itself worth not printing.
    expect(JSON.stringify(usage)).not.toContain('10.0.0.5')

    // A replaced data/secret.key leaves both stored and neither readable.
    // `reload()` stands in for the restart that would really follow one: the
    // readability of an entry is decided when its document is parsed, and the
    // key is written once at first boot and never rotated.
    writeFileSync(join(temp.path, 'data', 'secret.key'), Buffer.alloc(32, 9))
    resetSecretKeyCacheForTests()
    moduleSecrets.reload()
    await expect(ctx.secretGet('machine/10.0.0.5/root')).rejects.toThrow(/cannot be decrypted/)
    const after = await ctx.storageUsage()
    expect(after.secretEntries).toBe(2)
    expect(after.secretsUnreadable).toBe(2)
    expect((await ctx.secretList()).every((entry) => entry.readable)).toBe(false)
  })

  it('rejects every secret member once the module has stopped, rather than going quiet', async () => {
    const { host, ctx } = await liveCtx()
    await ctx.secretSet('kept', 'value')

    await host.setEnabled('race-module', false)

    await expect(ctx.secretGet('kept')).rejects.toThrow(/no longer running/)
    await expect(ctx.secretSet('kept', 'overwritten')).rejects.toThrow(/no longer running/)
    await expect(ctx.secretDelete('kept')).rejects.toThrow(/no longer running/)
    await expect(ctx.secretList()).rejects.toThrow(/no longer running/)
    // `storageUsage` is in the same tier; `storageGrant` deliberately is not,
    // because reading a number the app agreed to harms nothing.
    await expect(ctx.storageUsage()).rejects.toThrow(/no longer running/)
    expect(ctx.storageGrant().secrets.grantedEntries).toBe(MODULE_STORAGE_DEFAULTS.secretEntries)

    // The refused write really did not happen: the stored value is untouched.
    await expect(moduleSecrets.get('race-module', 'kept')).resolves.toBe('value')
  })
})
