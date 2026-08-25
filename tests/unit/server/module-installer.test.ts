import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ModuleCatalog,
  ModuleInstallState,
  ModuleRuntimeState,
  ModuleSource
} from '@shared/modules'
import { MODULE_API_VERSION } from '@shared/modules'
import {
  cleanupStaleModuleWorkspaces,
  MAX_LOG_LINES,
  ModuleInstallerService,
  WORK_PREFIX
} from '../../../server/services/module-installer'
import type { ModulesHost } from '../../../server/services/modules-host'
import { moduleFolderHash } from '../../../server/services/modules-host'
import { backupFile } from '../../../server/services/private-file'
import {
  deleteModuleConfig,
  deleteModuleData,
  moduleConfigPath,
  moduleDataPath,
  readModuleConfig,
  readModuleData,
  readModuleRegistry,
  resetStoreCacheForTests,
  writeModuleConfig,
  writeModuleData,
  writeModuleRegistry
} from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const serviceMocks = vi.hoisted(() => ({
  archiveTree: '',
  extractZip: vi.fn(),
  compileModuleAt: vi.fn(),
  getCatalog: vi.fn(),
  downloadFile: vi.fn()
}))

// Only the transfer itself is faked. `assertSafeDownloadUrl`, `findArchiveRoot`
// and the allowed-host list stay real, because those are what decide whether a
// URL is one the installer should have followed at all.
vi.mock('../../../server/services/download', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../server/services/download')>()),
  downloadFile: serviceMocks.downloadFile
}))

vi.mock('../../../server/services/zip', () => ({
  extractZip: serviceMocks.extractZip
}))

vi.mock('../../../server/services/module-compiler', () => ({
  compileModuleAt: serviceMocks.compileModuleAt
}))

vi.mock('../../../server/services/registry', () => ({
  getCatalog: serviceMocks.getCatalog
}))

class FakeModulesHost {
  readonly stopped: string[] = []
  readonly rescanned: string[] = []
  readonly unusable = new Map<string, string>()
  reloadHandler: (id: string) => Promise<{ ok: true } | { ok: false; error: string }> =
    async () => ({ ok: true })

  constructor(readonly states = new Map<string, ModuleRuntimeState>()) {}

  installed(id: string): ModuleRuntimeState | null {
    return this.states.get(id) ?? null
  }

  /** Stands in for whatever a live instance does on its way out - see `stopHandler`. */
  stopHandler: (id: string) => void = () => {}

  stop(id: string): void {
    this.stopped.push(id)
    this.stopHandler(id)
  }

  rescan(id: string): void {
    this.rescanned.push(id)
  }

  markUnusable(id: string, problem: string): void {
    this.unusable.set(id, problem)
  }

  record(id: string, version: string, hash: string, source: ModuleSource, repo?: string): void {
    const previous = this.states.get(id)
    const now = Date.now()
    this.states.set(id, {
      id,
      enabled: previous?.enabled ?? this.defaultEnabled(id),
      version,
      hash,
      source,
      // Mirrors ModulesHost.record: an install that came from nowhere in
      // particular leaves the known repository alone.
      repo: repo ?? previous?.repo,
      installedAt: previous?.installedAt ?? now,
      updatedAt: now
    })
    writeModuleRegistry(this.moduleRegistrySnapshot())
  }

  /**
   * Mirrors ModulesHost.record: an update keeps whatever the user chose, a
   * first install follows the manifest. The real host reads it from the
   * manifest it rescanned a moment earlier; this reads the folder the
   * installer has just promoted, which is the same bytes.
   */
  private defaultEnabled(id: string): boolean {
    try {
      const raw = readFileSync(join(process.env['BM_APP_ROOT'] ?? '', 'modules', id, 'module.json'), 'utf8')
      return (JSON.parse(raw) as { defaultEnabled?: unknown }).defaultEnabled !== false
    } catch {
      return true
    }
  }

  forget(id: string): void {
    this.states.delete(id)
    writeModuleRegistry(this.moduleRegistrySnapshot())
  }

  reload(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    return this.reloadHandler(id)
  }

  moduleRegistrySnapshot(): Record<string, ModuleRuntimeState> {
    return Object.fromEntries(
      [...this.states].map(([id, state]) => [id, { ...state }])
    )
  }

  restoreModuleRegistrySnapshot(snapshot: Record<string, ModuleRuntimeState>): void {
    this.states.clear()
    for (const [id, state] of Object.entries(snapshot)) this.states.set(id, { ...state })
    writeModuleRegistry(this.moduleRegistrySnapshot())
  }
}

function asHost(host: FakeModulesHost): ModulesHost {
  return host as unknown as ModulesHost
}

function moduleState(id: string, version: string, hash: string): ModuleRuntimeState {
  return {
    id,
    enabled: true,
    version,
    hash,
    source: 'zip',
    installedAt: 1_000,
    updatedAt: 2_000
  }
}

function writeModuleTree(root: string, id: string, version: string, marker: string): void {
  mkdirSync(join(root, 'main'), { recursive: true })
  writeFileSync(
    join(root, 'module.json'),
    JSON.stringify({
      apiVersion: MODULE_API_VERSION,
      id,
      name: 'Transaction fixture',
      version,
      description: 'Installer transaction fixture',
      author: 'Tests',
      entries: { main: 'main/index.ts' }
    }),
    'utf8'
  )
  writeFileSync(join(root, 'main', 'index.ts'), `export default ${JSON.stringify(marker)}\n`, 'utf8')
  writeFileSync(join(root, 'marker.txt'), marker, 'utf8')
}

function transactionPaths(root: string, id: string, transactionId: string) {
  const transactions = join(root, 'data', 'module-transactions')
  return {
    transactions,
    journal: join(transactions, `${transactionId}.json`),
    snapshot: join(transactions, `${transactionId}.snapshot`),
    candidate: join(root, 'modules', `${id}.candidate-${transactionId}`),
    backup: join(root, 'modules', `${id}.backup-${transactionId}`),
    target: join(root, 'modules', id)
  }
}

function writeInterruptedJournal(
  root: string,
  id: string,
  transactionId: string,
  operation: 'install' | 'uninstall',
  phase: 'updating-state' | 'committed',
  registry: Record<string, ModuleRuntimeState>
): void {
  const paths = transactionPaths(root, id, transactionId)
  mkdirSync(paths.transactions, { recursive: true })
  writeFileSync(
    paths.journal,
    JSON.stringify({
      version: 1,
      transactionId,
      operation,
      id,
      phase,
      hadTarget: true,
      registry,
      configPrimary: true,
      configBackup: true,
      moduleData: true
    }),
    'utf8'
  )
}

function snapshotPersistentState(root: string, id: string, transactionId: string): void {
  const paths = transactionPaths(root, id, transactionId)
  mkdirSync(paths.snapshot, { recursive: true })
  const config = moduleConfigPath(id)
  copyFileSync(config, join(paths.snapshot, 'config.primary'))
  copyFileSync(backupFile(config), join(paths.snapshot, 'config.backup'))
  cpSync(moduleDataPath(id), join(paths.snapshot, 'module-data'), { recursive: true })
}

describe.sequential('ModuleInstaller transaction safety', () => {
  const id = 'fixture-module'
  let temp: TestTempDir

  beforeEach(() => {
    temp = createTestTempDir('module-installer')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    writeFileSync(
      join(temp.path, 'package.json'),
      JSON.stringify({ name: 'bored-manager', version: '0.3.2' }),
      'utf8'
    )
    serviceMocks.extractZip.mockImplementation(async (_archive: string, destination: string) => {
      cpSync(serviceMocks.archiveTree, destination, { recursive: true })
    })
    serviceMocks.compileModuleAt.mockImplementation(async (_root: string, outfile: string) => {
      mkdirSync(dirname(outfile), { recursive: true })
      writeFileSync(outfile, 'export default () => ({ dispose() {} })\n', 'utf8')
    })
    serviceMocks.getCatalog.mockResolvedValue({
      entries: [],
      sourceRepo: 'owner/repo',
      sourceUrl: 'https://raw.githubusercontent.com/owner/repo/main/registry/modules.json',
      fetchedAt: Date.now(),
      stale: false
    } satisfies ModuleCatalog)
  })

  afterEach(() => {
    resetStoreCacheForTests()
    temp.cleanup()
    vi.clearAllMocks()
  })

  it('restores registry, config, host data, and old code after activation fails', async () => {
    const target = join(temp.path, 'modules', id)
    writeModuleTree(target, id, '1.0.0', 'old-code')
    const oldState = moduleState(id, '1.0.0', moduleFolderHash(target))
    writeModuleRegistry({ [id]: oldState })
    writeModuleConfig(id, { owner: 'old-config' })
    writeModuleData(id, 'local', { owner: 'old-data' })

    const archiveTree = join(temp.path, 'fixture-archive')
    writeModuleTree(archiveTree, id, '2.0.0', 'candidate-code')
    serviceMocks.archiveTree = archiveTree
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'test archive bytes', 'utf8')

    const host = new FakeModulesHost(new Map([[id, { ...oldState }]]))
    let reloads = 0
    host.reloadHandler = async () => {
      reloads++
      if (reloads === 1) {
        writeModuleConfig(id, { owner: 'candidate-config' })
        writeModuleData(id, 'local', { owner: 'candidate-data' })
        return {
          ok: false,
          error: `activation failed at ${join(temp.path, 'private', 'candidate.mjs')}`
        }
      }
      return { ok: true }
    }
    const service = new ModuleInstallerService(asHost(host), () => {}, () => {}, () => 'owner/repo')

    const checked = await service.checkFile(upload)
    expect(checked).toMatchObject({ phase: 'ready' })
    const result = await service.install(checked.confirmation?.token)

    expect(result).toMatchObject({
      phase: 'error',
      error: expect.stringContaining('previous module')
    })
    expect(JSON.stringify(result)).not.toContain(temp.path)
    expect(readFileSync(join(target, 'marker.txt'), 'utf8')).toBe('old-code')
    expect(readModuleRegistry()).toEqual({ [id]: oldState })
    expect(readModuleConfig(id)).toEqual({ owner: 'old-config' })
    expect(readModuleData(id, 'local')).toEqual({ owner: 'old-data' })
    expect(reloads).toBe(2)
    const transactionRoot = join(temp.path, 'data', 'module-transactions')
    expect(
      existsSync(transactionRoot)
        ? readdirSync(transactionRoot).filter((name) => name.endsWith('.json'))
        : []
    ).toEqual([])
  })

  it('refuses a formerly verified install when its catalog binding is stale', async () => {
    const archiveTree = join(temp.path, 'fixture-archive')
    writeModuleTree(archiveTree, id, '2.0.0', 'candidate-code')
    serviceMocks.archiveTree = archiveTree
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'catalog archive bytes', 'utf8')
    const host = new FakeModulesHost()
    const service = new ModuleInstallerService(asHost(host), () => {}, () => {}, () => 'owner/repo')
    const checked = await service.checkFile(upload)
    expect(checked).toMatchObject({ phase: 'ready' })

    const internal = service as unknown as {
      staged: {
        catalogBinding: {
          repo: string
          sourceUrl: string
          expectedId: string
          expectedVersion: string
          expectedSha256: string
          fetchedAt: number
        } | null
      } | null
    }
    expect(internal.staged).not.toBeNull()
    internal.staged!.catalogBinding = {
      repo: 'owner/repo',
      sourceUrl: 'https://github.com/owner/repo/releases/download/v2/fixture.zip',
      expectedId: id,
      expectedVersion: '2.0.0',
      expectedSha256: 'a'.repeat(64),
      fetchedAt: Date.now()
    }
    serviceMocks.getCatalog.mockResolvedValue({
      entries: [],
      sourceRepo: 'owner/repo',
      sourceUrl: 'https://raw.githubusercontent.com/owner/repo/main/registry/modules.json',
      fetchedAt: Date.now() - 48 * 60 * 60 * 1000,
      stale: true
    } satisfies ModuleCatalog)

    const result = await service.install(checked.confirmation?.token)
    expect(result).toMatchObject({
      phase: 'error',
      error: expect.stringContaining('catalog')
    })
    expect(existsSync(join(temp.path, 'modules', id))).toBe(false)
    expect(readModuleRegistry()).toEqual({})
  })

  it('does not trust an exact entry returned with wrong catalog provenance', async () => {
    const archiveUrl = 'https://github.com/owner/repo/releases/download/v2/fixture.zip'
    const sha256 = 'b'.repeat(64)
    serviceMocks.getCatalog.mockResolvedValue({
      entries: [
        {
          id,
          name: 'Fixture',
          description: 'Fixture',
          author: 'Tests',
          version: '2.0.0',
          download: archiveUrl,
          sha256,
          verifiedAt: '2026-08-22'
        }
      ],
      sourceRepo: 'other/repo',
      sourceUrl: 'https://raw.githubusercontent.com/other/repo/main/registry/modules.json',
      fetchedAt: Date.now(),
      stale: false
    } satisfies ModuleCatalog)
    const service = new ModuleInstallerService(
      asHost(new FakeModulesHost()),
      () => {},
      () => {},
      () => 'owner/repo'
    )
    const internal = service as unknown as {
      catalogBindingFor(
        manifest: { id: string; version: string },
        archiveSha256: string,
        sourceUrl: string
      ): Promise<unknown>
    }
    await expect(
      internal.catalogBindingFor({ id, version: '2.0.0' }, sha256, archiveUrl)
    ).resolves.toBeNull()
  })

  it('still verifies an exact entry whose repo field points somewhere else', async () => {
    const archiveUrl = 'https://github.com/owner/repo/releases/download/v2/fixture.zip'
    const sha256 = 'c'.repeat(64)
    serviceMocks.getCatalog.mockResolvedValue({
      entries: [
        {
          id,
          name: 'Fixture',
          description: 'Fixture',
          author: 'Tests',
          // Discovery only. What an entry vouches for is the id, the version,
          // the hash and the download URL - adding `repo` to that set would
          // quietly turn a wrong signpost into a failed verification.
          repo: 'somewhere/else',
          version: '2.0.0',
          download: archiveUrl,
          sha256,
          verifiedAt: '2026-08-25'
        }
      ],
      sourceRepo: 'owner/repo',
      sourceUrl: 'https://raw.githubusercontent.com/owner/repo/main/registry/modules.json',
      fetchedAt: Date.now(),
      stale: false
    } satisfies ModuleCatalog)
    const service = new ModuleInstallerService(
      asHost(new FakeModulesHost()),
      () => {},
      () => {},
      () => 'owner/repo'
    )
    const internal = service as unknown as {
      catalogBindingFor(
        manifest: { id: string; version: string },
        archiveSha256: string,
        sourceUrl: string
      ): Promise<unknown>
    }
    await expect(
      internal.catalogBindingFor({ id, version: '2.0.0' }, sha256, archiveUrl)
    ).resolves.toMatchObject({ expectedSha256: sha256 })
  })

  it('remembers the repository an install was resolved from', async () => {
    const archiveTree = join(temp.path, 'fixture-repo')
    writeModuleTree(archiveTree, id, '2.0.0', 'candidate-code')
    serviceMocks.archiveTree = archiveTree
    const upload = join(temp.path, 'from-repo.zip')
    writeFileSync(upload, 'repo archive bytes', 'utf8')
    const host = new FakeModulesHost()
    const service = new ModuleInstallerService(asHost(host), () => {}, () => {}, () => 'owner/repo')

    const checked = await service.checkFile(upload)
    // Stands in for the `owner/repo` branch of checkUrl, which resolves the
    // repository before the archive is ever fetched.
    const internal = service as unknown as { staged: { sourceRepo: string | null } | null }
    internal.staged!.sourceRepo = 'someone/their-module'
    await service.install(checked.confirmation?.token)

    // Without this the Update button has nowhere to ask, and a module the user
    // installed from a repository can only ever be updated by retyping it.
    expect(readModuleRegistry()[id]).toMatchObject({ repo: 'someone/their-module' })
  })

  it('does not forget the repository when a later build is installed from a file', async () => {
    const target = join(temp.path, 'modules', id)
    writeModuleTree(target, id, '1.0.0', 'old-code')
    writeModuleRegistry({
      [id]: { ...moduleState(id, '1.0.0', moduleFolderHash(target)), repo: 'someone/their-module' }
    })
    const archiveTree = join(temp.path, 'fixture-file')
    writeModuleTree(archiveTree, id, '2.0.0', 'candidate-code')
    serviceMocks.archiveTree = archiveTree
    const upload = join(temp.path, 'local-build.zip')
    writeFileSync(upload, 'local build bytes', 'utf8')
    const host = new FakeModulesHost(
      new Map([[id, { ...moduleState(id, '1.0.0', ''), repo: 'someone/their-module' }]])
    )
    const service = new ModuleInstallerService(asHost(host), () => {}, () => {}, () => 'owner/repo')

    const checked = await service.checkFile(upload)
    await service.install(checked.confirmation?.token)

    // Installing one build from disk is not a decision to stop tracking the
    // repository - it would cost the module its Update button for good.
    expect(readModuleRegistry()[id]).toMatchObject({
      version: '2.0.0',
      repo: 'someone/their-module'
    })
  })

  it('requires a fresh matching one-use confirmation token for install', async () => {
    const archiveTree = join(temp.path, 'fixture-token')
    writeModuleTree(archiveTree, id, '2.0.0', 'candidate-code')
    serviceMocks.archiveTree = archiveTree
    const upload = join(temp.path, 'token.zip')
    writeFileSync(upload, 'token archive bytes', 'utf8')
    const service = new ModuleInstallerService(
      asHost(new FakeModulesHost()),
      () => {},
      () => {},
      () => 'owner/repo'
    )

    const first = await service.checkFile(upload)
    expect(first.confirmation?.token).toBeTruthy()
    await expect(service.install(undefined)).resolves.toMatchObject({
      phase: 'ready',
      error: expect.stringContaining('token')
    })
    await expect(service.install('mismatched-confirmation-token-value-000000')).resolves.toMatchObject(
      {
        phase: 'ready',
        error: expect.stringContaining('does not match')
      }
    )
    expect(existsSync(join(temp.path, 'modules', id))).toBe(false)

    const clock = vi.spyOn(Date, 'now').mockReturnValue((first.confirmation?.expiresAt ?? 0) + 1)
    await expect(service.install(first.confirmation?.token)).resolves.toMatchObject({
      phase: 'error',
      error: expect.stringContaining('expired')
    })
    clock.mockRestore()

    const second = await service.checkFile(upload)
    const staleOperationToken = second.confirmation?.token
    const third = await service.checkFile(upload)
    await expect(service.install(staleOperationToken)).resolves.toMatchObject({
      phase: 'ready',
      error: expect.stringContaining('does not match')
    })
    const stagedRoot = (
      service as unknown as { staged: { root: string } | null }
    ).staged?.root
    expect(stagedRoot).toBeTruthy()
    writeFileSync(join(stagedRoot!, 'marker.txt'), 'changed after check')
    await expect(service.install(third.confirmation?.token)).resolves.toMatchObject({
      phase: 'error',
      error: expect.stringContaining('staged module changed')
    })

    const fourth = await service.checkFile(upload)
    const token = fourth.confirmation?.token
    expect(token).toBeTruthy()
    await expect(service.install(token)).resolves.toMatchObject({ phase: 'done' })
    await expect(service.install(token)).resolves.toMatchObject({
      error: expect.stringContaining('No inspected module')
    })
  })

  it('rolls an interrupted update back from its journal on startup', () => {
    const transactionId = 'a'.repeat(32)
    const paths = transactionPaths(temp.path, id, transactionId)
    writeModuleTree(paths.target, id, '1.0.0', 'old-code')
    const oldState = moduleState(id, '1.0.0', moduleFolderHash(paths.target))
    writeModuleRegistry({ [id]: oldState })
    writeModuleConfig(id, { owner: 'old-config' })
    writeModuleData(id, 'local', { owner: 'old-data' })
    snapshotPersistentState(temp.path, id, transactionId)

    renameSync(paths.target, paths.backup)
    writeModuleTree(paths.target, id, '2.0.0', 'candidate-code')
    writeModuleConfig(id, { owner: 'candidate-config' })
    writeModuleData(id, 'local', { owner: 'candidate-data' })
    writeModuleRegistry({ [id]: moduleState(id, '2.0.0', moduleFolderHash(paths.target)) })
    writeInterruptedJournal(
      temp.path,
      id,
      transactionId,
      'install',
      'updating-state',
      { [id]: oldState }
    )

    const host = new FakeModulesHost()
    const service = new ModuleInstallerService(asHost(host), () => {}, () => {}, () => 'owner/repo')
    expect(service.recoverPendingTransactions()).toBe(1)

    expect(readFileSync(join(paths.target, 'marker.txt'), 'utf8')).toBe('old-code')
    expect(readModuleRegistry()).toEqual({ [id]: oldState })
    expect(readModuleConfig(id)).toEqual({ owner: 'old-config' })
    expect(readModuleData(id, 'local')).toEqual({ owner: 'old-data' })
    expect(existsSync(paths.backup)).toBe(false)
    expect(existsSync(paths.snapshot)).toBe(false)
    expect(existsSync(paths.journal)).toBe(false)
  })

  it('finishes cleanup without rolling back a committed update', () => {
    const transactionId = 'b'.repeat(32)
    const paths = transactionPaths(temp.path, id, transactionId)
    writeModuleTree(paths.target, id, '1.0.0', 'old-code')
    const oldState = moduleState(id, '1.0.0', moduleFolderHash(paths.target))
    writeModuleRegistry({ [id]: oldState })
    writeModuleConfig(id, { owner: 'old-config' })
    writeModuleData(id, 'local', { owner: 'old-data' })
    snapshotPersistentState(temp.path, id, transactionId)

    renameSync(paths.target, paths.backup)
    writeModuleTree(paths.target, id, '2.0.0', 'candidate-code')
    const newState = moduleState(id, '2.0.0', moduleFolderHash(paths.target))
    writeModuleConfig(id, { owner: 'candidate-config' })
    writeModuleData(id, 'local', { owner: 'candidate-data' })
    writeModuleRegistry({ [id]: newState })
    writeInterruptedJournal(
      temp.path,
      id,
      transactionId,
      'install',
      'committed',
      { [id]: oldState }
    )

    const service = new ModuleInstallerService(
      asHost(new FakeModulesHost()),
      () => {},
      () => {},
      () => 'owner/repo'
    )
    expect(service.recoverPendingTransactions()).toBe(1)

    expect(readFileSync(join(paths.target, 'marker.txt'), 'utf8')).toBe('candidate-code')
    expect(readModuleRegistry()).toEqual({ [id]: newState })
    expect(readModuleConfig(id)).toEqual({ owner: 'candidate-config' })
    expect(readModuleData(id, 'local')).toEqual({ owner: 'candidate-data' })
    expect(existsSync(paths.backup)).toBe(false)
    expect(existsSync(paths.journal)).toBe(false)
  })

  it('recovers an uninstall interrupted after deleting module-owned state', () => {
    const transactionId = 'c'.repeat(32)
    const paths = transactionPaths(temp.path, id, transactionId)
    writeModuleTree(paths.target, id, '1.0.0', 'old-code')
    const oldState = moduleState(id, '1.0.0', moduleFolderHash(paths.target))
    writeModuleRegistry({ [id]: oldState })
    writeModuleConfig(id, { owner: 'old-config' })
    writeModuleData(id, 'local', { owner: 'old-data' })
    snapshotPersistentState(temp.path, id, transactionId)

    renameSync(paths.target, paths.backup)
    deleteModuleConfig(id)
    deleteModuleData(id)
    writeModuleRegistry({})
    writeInterruptedJournal(
      temp.path,
      id,
      transactionId,
      'uninstall',
      'updating-state',
      { [id]: oldState }
    )

    const service = new ModuleInstallerService(
      asHost(new FakeModulesHost()),
      () => {},
      () => {},
      () => 'owner/repo'
    )
    expect(service.recoverPendingTransactions()).toBe(1)

    expect(readFileSync(join(paths.target, 'marker.txt'), 'utf8')).toBe('old-code')
    expect(readModuleRegistry()).toEqual({ [id]: oldState })
    expect(readModuleConfig(id)).toEqual({ owner: 'old-config' })
    expect(readModuleData(id, 'local')).toEqual({ owner: 'old-data' })
    expect(existsSync(paths.backup)).toBe(false)
    expect(existsSync(paths.journal)).toBe(false)
  })

  /**
   * The snapshot is a plain file copy, and a module's config document lives in
   * memory until something flushes it - so the order of these two steps is the
   * whole of what makes a rollback trustworthy. Stop first and the snapshot
   * contains everything the instance had; snapshot first and a module writing
   * on its way out (or on its next tick) leaves a copy that rollback would
   * restore over the newer file, silently losing an edit the user made just
   * before the install.
   *
   * Nothing in the installer names this ordering, so this pins it: the
   * transaction directory holds no snapshot yet at the moment stop() runs, and
   * what an instance flushes while stopping is what a rollback puts back.
   */
  it('stops the module before copying its state, so a departing instance cannot write behind the snapshot', async () => {
    const target = join(temp.path, 'modules', id)
    writeModuleTree(target, id, '1.0.0', 'old-code')
    const oldState = moduleState(id, '1.0.0', moduleFolderHash(target))
    writeModuleRegistry({ [id]: oldState })
    writeModuleConfig(id, { owner: 'still-only-in-memory' })
    writeModuleData(id, 'local', { owner: 'old-data' })

    const archiveTree = join(temp.path, 'fixture-archive')
    writeModuleTree(archiveTree, id, '2.0.0', 'candidate-code')
    serviceMocks.archiveTree = archiveTree
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'ordering archive bytes', 'utf8')

    const transactions = join(temp.path, 'data', 'module-transactions')
    const host = new FakeModulesHost(new Map([[id, { ...oldState }]]))
    let snapshotsWhenStopped: string[] | null = null
    host.stopHandler = (stoppedId) => {
      if (snapshotsWhenStopped !== null) return
      snapshotsWhenStopped = existsSync(transactions)
        ? readdirSync(transactions).filter((name) => name.endsWith('.snapshot'))
        : []
      // A live instance flushing its cached config as the host stops it.
      writeModuleConfig(stoppedId, { owner: 'flushed-while-stopping' })
    }
    // The new version writes its own config before failing to activate, so the
    // file on disk at rollback time is not the one the snapshot holds. The
    // second reload is the restored old version coming back up, and succeeds.
    let reloads = 0
    host.reloadHandler = async () => {
      reloads++
      if (reloads > 1) return { ok: true }
      writeModuleConfig(id, { owner: 'candidate-config' })
      return { ok: false, error: 'activation failed' }
    }

    const service = new ModuleInstallerService(asHost(host), () => {}, () => {}, () => 'owner/repo')
    const checked = await service.checkFile(upload)
    expect(checked).toMatchObject({ phase: 'ready' })
    const result = await service.install(checked.confirmation?.token)

    expect(result).toMatchObject({ phase: 'error' })
    expect(host.stopped).toContain(id)
    expect(snapshotsWhenStopped).toEqual([])
    expect(readModuleConfig(id)).toEqual({ owner: 'flushed-while-stopping' })
  })
})


/**
 * What happens when recovery *cannot* finish. This used to throw out of
 * registerRpc before the HTTP listener existed, so the service restarted every
 * few seconds and the only way out was deleting files under data/ by hand.
 */
describe.sequential('ModuleInstaller recovery that cannot finish', () => {
  const id = 'fixture-module'
  let temp: TestTempDir

  beforeEach(() => {
    temp = createTestTempDir('module-recovery')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    writeFileSync(
      join(temp.path, 'package.json'),
      JSON.stringify({ name: 'bored-manager', version: '0.3.2' }),
      'utf8'
    )
  })

  afterEach(() => {
    resetStoreCacheForTests()
    temp.cleanup()
    vi.clearAllMocks()
  })

  /** An interrupted update that recovery can put back, exactly like the passing case. */
  function recoverableTransaction(moduleId: string, transactionId: string): void {
    const paths = transactionPaths(temp.path, moduleId, transactionId)
    writeModuleTree(paths.target, moduleId, '1.0.0', 'old-code')
    const oldState = moduleState(moduleId, '1.0.0', moduleFolderHash(paths.target))
    writeModuleRegistry({ ...readModuleRegistry(), [moduleId]: oldState })
    writeModuleConfig(moduleId, { owner: 'old-config' })
    writeModuleData(moduleId, 'local', { owner: 'old-data' })
    snapshotPersistentState(temp.path, moduleId, transactionId)
    renameSync(paths.target, paths.backup)
    writeModuleTree(paths.target, moduleId, '2.0.0', 'candidate-code')
    writeInterruptedJournal(temp.path, moduleId, transactionId, 'install', 'updating-state', {
      [moduleId]: oldState
    })
  }

  /**
   * The same interrupted update with a piece missing, which is what an
   * in-process rollback that already failed once leaves behind: `snapshot`
   * drops the config/module-data copies, `folder` drops both the module folder
   * and the backup it would be restored from.
   */
  function damagedTransaction(
    moduleId: string,
    transactionId: string,
    missing: 'snapshot' | 'folder'
  ): void {
    recoverableTransaction(moduleId, transactionId)
    const paths = transactionPaths(temp.path, moduleId, transactionId)
    if (missing === 'snapshot') rmSync(paths.snapshot, { recursive: true, force: true })
    else {
      rmSync(paths.backup, { recursive: true, force: true })
      rmSync(paths.target, { recursive: true, force: true })
    }
  }

  function newService(host: FakeModulesHost, onState: (s: ModuleInstallState) => void = () => {}) {
    return new ModuleInstallerService(asHost(host), onState, () => {}, () => 'owner/repo')
  }

  it('recovers what it can, reports what it cannot, and never throws', () => {
    recoverableTransaction(id, 'a'.repeat(32))
    damagedTransaction('broken-module', 'b'.repeat(32), 'folder')
    const host = new FakeModulesHost()
    const pushed: ModuleInstallState[] = []
    const service = newService(host, (s) => pushed.push(s))

    expect(service.recoverPendingTransactions()).toBe(1)

    const good = transactionPaths(temp.path, id, 'a'.repeat(32))
    const bad = transactionPaths(temp.path, 'broken-module', 'b'.repeat(32))
    expect(readFileSync(join(good.target, 'marker.txt'), 'utf8')).toBe('old-code')
    expect(existsSync(good.journal)).toBe(false)
    // Kept: it is what blocks the next operation, and renaming it aside would
    // unblock the app while the module may be half rolled back.
    expect(existsSync(bad.journal)).toBe(true)

    const state = service.getState()
    expect(state.phase).toBe('error')
    expect(state.recoveryFailures).toEqual([
      {
        transactionId: 'b'.repeat(32),
        moduleId: 'broken-module',
        operation: 'install',
        reason: expect.stringContaining('backup')
      }
    ])
    expect(pushed.at(-1)?.recoveryFailures).toHaveLength(1)
    expect(JSON.stringify(state)).not.toContain(temp.path)
    // Nothing may start out of a folder that is half of one version and half
    // of another.
    expect(host.unusable.get('broken-module')).toContain('could not be recovered')
    expect(host.unusable.has(id)).toBe(false)
  })

  /**
   * The pass now runs from `modules:recover` too, long after ModulesHost.init()
   * has read the registry into memory - so writing the rolled-back registry
   * straight to disk is not enough. The host would keep the version the
   * interrupted update had already recorded: the module would read as "files
   * modified" against a hash for a version no longer on disk, refuse to
   * reload, and the next persist() from anywhere would put that entry back.
   */
  it("puts the host's own view of the registry back, not just the file", () => {
    const transactionId = 'a'.repeat(32)
    recoverableTransaction(id, transactionId)
    const paths = transactionPaths(temp.path, id, transactionId)
    const old = readModuleRegistry()[id]!
    // What the interrupted update had already recorded before it died.
    const host = new FakeModulesHost(
      new Map([[id, moduleState(id, '2.0.0', moduleFolderHash(paths.target))]])
    )
    const service = newService(host)

    expect(service.recoverPendingTransactions()).toBe(1)

    expect(readModuleRegistry()).toEqual({ [id]: old })
    expect(host.states.get(id)).toEqual(old)
  })

  it('names no module for a journal too damaged to say which one it was', async () => {
    const transactionId = 'c'.repeat(32)
    const paths = transactionPaths(temp.path, id, transactionId)
    mkdirSync(paths.transactions, { recursive: true })
    writeFileSync(paths.journal, '{ "transactionId": "', 'utf8')
    const host = new FakeModulesHost()
    const service = newService(host)

    expect(service.recoverPendingTransactions()).toBe(0)

    expect(service.getState().recoveryFailures).toEqual([
      { transactionId, moduleId: null, operation: null, reason: expect.any(String) }
    ])
    expect(host.unusable.size).toBe(0)
    expect(existsSync(paths.journal)).toBe(true)
    // And the block it implies is still in force.
    await expect(service.checkUrl('https://example.com/module.zip')).resolves.toMatchObject({
      phase: 'error',
      error: expect.stringContaining('interrupted module operation')
    })
  })

  it('finishes on a retry once the missing snapshot is back, without a restart', () => {
    const transactionId = 'd'.repeat(32)
    damagedTransaction(id, transactionId, 'snapshot')
    const paths = transactionPaths(temp.path, id, transactionId)
    const service = newService(new FakeModulesHost())

    expect(service.recoverPendingTransactions()).toBe(0)
    expect(service.getState().recoveryFailures).toHaveLength(1)

    // Whatever stopped it is dealt with - here the operator puts back a data/
    // directory they had restored without the snapshot.
    snapshotPersistentState(temp.path, id, transactionId)
    const recovered = service.recover()

    expect(recovered.recoveryFailures).toBeUndefined()
    expect(recovered.phase).toBe('idle')
    expect(recovered.error).toBeUndefined()
    expect(readFileSync(join(paths.target, 'marker.txt'), 'utf8')).toBe('old-code')
    expect(readModuleConfig(id)).toEqual({ owner: 'old-config' })
    expect(existsSync(paths.journal)).toBe(false)
  })

  it('discards one operation without deleting anything, and unblocks the rest', async () => {
    const transactionId = 'e'.repeat(32)
    const paths = transactionPaths(temp.path, id, transactionId)
    // A journal whose registry snapshot did not survive - a data/ directory
    // put back by hand. It says which module it belongs to but cannot be
    // rolled back from, and it fails before recovery moves any folder, so both
    // the candidate and the previous version are still on disk.
    mkdirSync(paths.transactions, { recursive: true })
    writeFileSync(
      paths.journal,
      JSON.stringify({
        version: 1,
        transactionId,
        operation: 'install',
        id,
        phase: 'updating-state',
        hadTarget: true,
        registry: null,
        configPrimary: true,
        configBackup: true,
        moduleData: true
      }),
      'utf8'
    )
    mkdirSync(paths.snapshot, { recursive: true })
    writeFileSync(join(paths.snapshot, 'config.primary'), '{"owner":"old-config"}', 'utf8')
    // Build output, and the one thing discard removes: installing again makes another.
    writeModuleTree(paths.candidate, id, '2.0.0', 'candidate-code')
    // The previous version, which it must not remove.
    writeModuleTree(paths.backup, id, '1.0.0', 'old-code')
    const host = new FakeModulesHost()
    const service = newService(host)
    expect(service.recoverPendingTransactions()).toBe(0)
    expect(service.getState().recoveryFailures).toHaveLength(1)

    const after = service.discardTransaction(transactionId)

    expect(after.recoveryFailures).toBeUndefined()
    expect(after.phase).toBe('idle')
    expect(existsSync(paths.journal)).toBe(false)
    expect(existsSync(`${paths.journal}.discarded`)).toBe(true)
    expect(existsSync(paths.candidate)).toBe(false)
    // Out of modules/ so the host cannot discover it as a broken module, but
    // still on disk for whoever wants the previous version back.
    expect(existsSync(paths.backup)).toBe(false)
    const parked = join(paths.transactions, `${transactionId}.backup`)
    expect(readFileSync(join(parked, 'marker.txt'), 'utf8')).toBe('old-code')
    expect(existsSync(paths.snapshot)).toBe(true)
    expect(host.rescanned).toContain(id)
    // Unblocking module operations is not the same as trusting this module:
    // its folder still holds whatever the interrupted install left.
    expect(host.unusable.get(id)).toContain('discarded')

    // The block is gone: this gets as far as complaining about the URL.
    await expect(service.checkUrl('   ')).resolves.toMatchObject({
      error: expect.stringContaining('Paste a module')
    })
  })

  it('refuses to discard a transaction that is not on disk', () => {
    const service = newService(new FakeModulesHost())

    expect(service.discardTransaction('f'.repeat(32))).toMatchObject({
      phase: 'error',
      error: expect.stringContaining('not on disk')
    })
  })

  /**
   * The other way a cleanup that could not finish gets out: a committed
   * transaction is done, whatever the folder looks like by the time anyone
   * comes back to it.
   *
   * An uninstall writes 'committed' once the folder is aside, the config and
   * module-data are deleted and the registry is written - and only then tries
   * to remove its artefacts. A locked backup folder is enough to leave the
   * journal at 'committed' with the previous version still sitting in
   * `modules/<id>.backup-<txid>`. If the module folder was back before the
   * next start - an app update re-extracting the shipped modules is enough -
   * recovery read the missing-folder test as "this uninstall did not finish"
   * and rolled it back: the module the user removed returned, with the config
   * and module-data they had removed it with.
   */
  it('does not resurrect a module whose committed uninstall left a backup behind', () => {
    const transactionId = 'a'.repeat(32)
    const paths = transactionPaths(temp.path, id, transactionId)
    writeModuleTree(paths.target, id, '1.0.0', 'old-code')
    const oldState = moduleState(id, '1.0.0', moduleFolderHash(paths.target))
    writeModuleRegistry({ [id]: oldState })
    writeModuleConfig(id, { owner: 'old-config' })
    writeModuleData(id, 'local', { owner: 'old-data' })
    snapshotPersistentState(temp.path, id, transactionId)

    // What uninstall() does before it commits, and the artefact its cleanup
    // then failed to remove.
    renameSync(paths.target, paths.backup)
    deleteModuleConfig(id)
    deleteModuleData(id)
    writeModuleRegistry({})
    writeInterruptedJournal(temp.path, id, transactionId, 'uninstall', 'committed', {
      [id]: oldState
    })
    // ... and the folder is there again by the time the app restarts.
    writeModuleTree(paths.target, id, '1.0.0', 'shipped-again')

    const host = new FakeModulesHost()
    const service = newService(host)

    expect(service.recoverPendingTransactions()).toBe(1)

    // The uninstall stands: nothing of the module's own state comes back.
    expect(readModuleRegistry()).toEqual({})
    expect(host.states.size).toBe(0)
    expect(readModuleConfig(id)).toBeNull()
    expect(readModuleData(id, 'local')).toBeNull()
    // The folder that was put back is left exactly as it was found.
    expect(readFileSync(join(paths.target, 'marker.txt'), 'utf8')).toBe('shipped-again')
    // And the cleanup the transaction was waiting for is done.
    expect(existsSync(paths.backup)).toBe(false)
    expect(existsSync(paths.snapshot)).toBe(false)
    expect(existsSync(paths.journal)).toBe(false)
    // Nothing for an operator to act on: the operation finished, and there is
    // no journal left to offer them a discard button for.
    expect(service.getState().recoveryFailures).toBeUndefined()
    expect(host.unusable.size).toBe(0)
  })

  /** The same rule the other way round: a committed install is not undone either. */
  it('does not undo a committed install whose module folder has since gone', () => {
    const transactionId = 'b'.repeat(32)
    const paths = transactionPaths(temp.path, id, transactionId)
    writeModuleTree(paths.target, id, '1.0.0', 'old-code')
    const oldState = moduleState(id, '1.0.0', moduleFolderHash(paths.target))
    writeModuleRegistry({ [id]: oldState })
    writeModuleConfig(id, { owner: 'old-config' })
    writeModuleData(id, 'local', { owner: 'old-data' })
    snapshotPersistentState(temp.path, id, transactionId)

    renameSync(paths.target, paths.backup)
    writeModuleTree(paths.target, id, '2.0.0', 'candidate-code')
    const newState = moduleState(id, '2.0.0', moduleFolderHash(paths.target))
    writeModuleConfig(id, { owner: 'candidate-config' })
    writeModuleRegistry({ [id]: newState })
    writeInterruptedJournal(temp.path, id, transactionId, 'install', 'committed', {
      [id]: oldState
    })
    // Somebody deleted the folder between the failed cleanup and the restart.
    rmSync(paths.target, { recursive: true, force: true })

    const host = new FakeModulesHost(new Map([[id, { ...newState }]]))
    const service = newService(host)

    expect(service.recoverPendingTransactions()).toBe(1)

    // Not put back to 1.0.0 out of the backup, and not restored to the config
    // 1.0.0 was running with.
    expect(existsSync(paths.target)).toBe(false)
    expect(readModuleRegistry()).toEqual({ [id]: newState })
    expect(readModuleConfig(id)).toEqual({ owner: 'candidate-config' })
    expect(existsSync(paths.backup)).toBe(false)
    expect(existsSync(paths.journal)).toBe(false)
    expect(service.getState().recoveryFailures).toBeUndefined()
  })
})

/**
 * What Settings shows in its collapsed console. The transcript is one running
 * account of the whole operation rather than whichever phase happens to be
 * current: the sequence - resolved, downloaded, unpacked, graded, compiled -
 * is the part worth reading, and a `log` replaced per phase threw all of it
 * away on every step.
 */
describe.sequential('the installer transcript', () => {
  const id = 'fixture-module'
  let temp: TestTempDir

  beforeEach(() => {
    temp = createTestTempDir('module-installer-transcript')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    writeFileSync(
      join(temp.path, 'package.json'),
      JSON.stringify({ name: 'bored-manager', version: '0.4.2' }),
      'utf8'
    )
    serviceMocks.extractZip.mockImplementation(async (_archive: string, destination: string) => {
      cpSync(serviceMocks.archiveTree, destination, { recursive: true })
    })
    serviceMocks.compileModuleAt.mockImplementation(async (_root: string, outfile: string) => {
      mkdirSync(dirname(outfile), { recursive: true })
      writeFileSync(outfile, 'export default () => ({ dispose() {} })\n', 'utf8')
    })
    serviceMocks.getCatalog.mockResolvedValue({
      entries: [],
      sourceRepo: 'owner/repo',
      sourceUrl: 'https://raw.githubusercontent.com/owner/repo/main/registry/modules.json',
      fetchedAt: Date.now(),
      stale: false
    } satisfies ModuleCatalog)
    serviceMocks.downloadFile.mockImplementation((_url: string, dest: string) => ({
      abort: () => {},
      done: (async () => {
        writeFileSync(dest, 'downloaded archive bytes', 'utf8')
      })()
    }))
  })

  afterEach(() => {
    resetStoreCacheForTests()
    temp.cleanup()
    vi.clearAllMocks()
  })

  /** A fixture archive on disk plus the service that will grade it. */
  function fixture(version = '2.0.0') {
    const archiveTree = join(temp.path, 'fixture-archive')
    writeModuleTree(archiveTree, id, version, 'candidate-code')
    serviceMocks.archiveTree = archiveTree
    const host = new FakeModulesHost()
    const pushed: ModuleInstallState[] = []
    const service = new ModuleInstallerService(
      asHost(host),
      (s) => pushed.push(s),
      () => {},
      () => 'owner/repo'
    )
    return { host, service, pushed }
  }

  it('keeps every phase of one operation, in the order they happened', async () => {
    const { service } = fixture()
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'test archive bytes', 'utf8')

    const checked = await service.checkFile(upload)
    expect(checked).toMatchObject({ phase: 'ready' })
    const done = await service.install(checked.confirmation?.token)
    expect(done).toMatchObject({ phase: 'done' })

    const log = done.log ?? []
    const said = (needle: string): number => log.findIndex((line) => line.includes(needle))
    const order = [
      'reading the picked file',
      'staged ',
      'unpacking',
      'checking against the module rules',
      `graded ${id}@2.0.0:`,
      `copying into modules/${id}`,
      `compiling ${id}@2.0.0`,
      'activating',
      `${id}@2.0.0 compiled and running`
    ].map(said)

    expect(order.every((at) => at >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // The grade line carries the verdict, not just the fact that it ran.
    expect(log.some((line) => /^graded .+: \d+ passed, \d+ warnings?, \d+ errors?$/.test(line)))
      .toBe(true)
  })

  it('never shortens the transcript while one operation is running', async () => {
    const { service, pushed } = fixture()
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'test archive bytes', 'utf8')

    const checked = await service.checkFile(upload)
    await service.install(checked.confirmation?.token)

    const lengths = pushed.map((s) => s.log?.length ?? 0)
    expect(lengths.at(-1)).toBeGreaterThan(5)
    for (const [i, length] of lengths.entries()) {
      if (i > 0) expect(length).toBeGreaterThanOrEqual(lengths[i - 1])
    }
  })

  it('starts a fresh transcript for the next operation rather than appending to it', async () => {
    const { service } = fixture()
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'test archive bytes', 'utf8')

    const first = await service.checkFile(upload)
    const firstLength = first.log?.length ?? 0
    expect(firstLength).toBeGreaterThan(0)

    const second = await service.checkFile(upload)
    expect(second.log?.length).toBe(firstLength)
  })

  it('says what failed, and leaves the failure as the last thing in the transcript', async () => {
    const { host, service } = fixture()
    host.reloadHandler = async () => ({ ok: false, error: 'candidate exploded on import' })
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'test archive bytes', 'utf8')

    const checked = await service.checkFile(upload)
    const failed = await service.install(checked.confirmation?.token)

    expect(failed).toMatchObject({ phase: 'error' })
    const log = failed.log ?? []
    expect(log.some((line) => line.includes('candidate exploded on import'))).toBe(true)
    expect(log.at(-1)).toMatch(/^!! /)
    // Still the same transcript: the download and the grade are still in it.
    expect(log.some((line) => line.includes('unpacking'))).toBe(true)
  })

  it('names the module from the staged manifest, whatever the client asked for', async () => {
    const { service } = fixture()

    const checked = await service.checkUrl(
      'https://github.com/owner/repo/releases/download/v2.0.0/fixture-module-2.0.0.zip',
      'some-other-module'
    )

    expect(checked).toMatchObject({ phase: 'ready', moduleId: id })
    expect(checked.log?.[0]).toMatch(/^downloading github\.com\/fixture-module-2\.0\.0\.zip/)
    expect(checked.log?.some((line) => /^downloaded \d+ bytes$/.test(line))).toBe(true)
  })

  it('carries the id the client asked for until the manifest can correct it', async () => {
    const { service, pushed } = fixture()

    await service.checkUrl(
      'https://github.com/owner/repo/releases/download/v2.0.0/fixture-module-2.0.0.zip',
      'some-other-module'
    )

    // The panel has to be anchored from the first frame, or it jumps rows
    // halfway through the download.
    expect(pushed[0]).toMatchObject({ phase: 'downloading', moduleId: 'some-other-module' })
    expect(pushed.at(-1)).toMatchObject({ moduleId: id })
  })

  it('forgets which module a finished operation was about when it is discarded', async () => {
    const { service } = fixture()
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'test archive bytes', 'utf8')

    await service.checkFile(upload)
    const idle = service.cancel()

    expect(idle).toMatchObject({ phase: 'idle', moduleId: undefined, log: undefined })
  })

  /**
   * Reached through the seam rather than through an install, because nothing a
   * user can do produces four hundred lines: the one unbounded source is a
   * compiler's diagnostics, and those are cut to 2000 characters by
   * `redactPaths` long before the transcript sees them. The cap is a backstop,
   * and which end it trims from is the part that matters - the newest line is
   * the one someone opens the console to read.
   */
  it('keeps the newest lines when it has to drop some', () => {
    const { service } = fixture()
    const internal = service as unknown as { say(...lines: string[]): void }

    for (let i = 0; i < MAX_LOG_LINES + 50; i++) internal.say(`line ${i}`)

    const log = service.getState().log ?? []
    expect(log).toHaveLength(MAX_LOG_LINES)
    expect(log.at(-1)).toBe(`line ${MAX_LOG_LINES + 49}`)
    expect(log[0]).toBe('line 50')
  })

  it('drops blank lines rather than padding the console with them', () => {
    const { service } = fixture()
    const internal = service as unknown as { say(...lines: string[]): void }

    internal.say('first', '   ', '', 'second\n\nthird')

    expect(service.getState().log).toEqual(['first', 'second', 'third'])
  })
})

describe('stale module-workspace sweep', () => {
  let sweepDir: TestTempDir

  beforeEach(() => {
    sweepDir = createTestTempDir('module-installer-sweep')
  })

  afterEach(() => {
    sweepDir.cleanup()
  })

  it('removes only workspaces past maxAgeMs that carry the module-install prefix', () => {
    const baseDir = sweepDir.path
    const now = Date.now()
    const hourMs = 60 * 60 * 1000
    const stale = join(baseDir, `${WORK_PREFIX}stale`)
    const fresh = join(baseDir, `${WORK_PREFIX}fresh`)
    const other = join(baseDir, 'not-ours')
    mkdirSync(stale)
    mkdirSync(fresh)
    mkdirSync(other)
    const old = new Date(now - 2 * hourMs)
    utimesSync(stale, old, old)
    utimesSync(other, old, old)

    cleanupStaleModuleWorkspaces(baseDir, now, hourMs)

    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  it('runs the sweep once when ModuleInstallerService is constructed', () => {
    const baseDir = sweepDir.path
    const stale = join(baseDir, `${WORK_PREFIX}stale`)
    mkdirSync(stale)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(stale, old, old)

    new ModuleInstallerService(
      asHost(new FakeModulesHost()),
      () => {},
      () => {},
      () => 'owner/repo',
      baseDir
    )

    expect(existsSync(stale)).toBe(false)
  })
})
