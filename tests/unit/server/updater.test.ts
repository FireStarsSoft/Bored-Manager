import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  digestUpdateTree,
  REQUIRED_UPDATE_ENTRIES,
  validateUpdateTree
} from '../../../server/services/update-archive'
import {
  cleanupStaleUpdateWorkspaces,
  launchUpdateScript,
  UPDATE_WORKSPACE_PREFIX,
  type UpdateLauncher,
  UpdaterService
} from '../../../server/services/updater'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const updaterMocks = vi.hoisted(() => ({
  extractZip: vi.fn()
}))

vi.mock('../../../server/services/zip', () => ({
  extractZip: updaterMocks.extractZip
}))

let temp: TestTempDir
let fixtureRoot: string
let previousRoot: string | undefined
let previousDev: string | undefined
let previousInvocation: string | undefined

function writeValidTree(root: string, version = '2.0.0'): void {
  for (const entry of REQUIRED_UPDATE_ENTRIES) {
    const path = join(root, ...entry.path.split('/'))
    if (entry.directory) mkdirSync(path, { recursive: true })
    else {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `${entry.path}\n`)
    }
  }
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'bored-manager',
      version,
      scripts: { build: 'vite build' },
      devDependencies: { vite: '1.0.0', typescript: '1.0.0' }
    })
  )
}

beforeEach(() => {
  temp = createTestTempDir('updater')
  fixtureRoot = join(temp.path, 'fixture')
  writeValidTree(fixtureRoot)
  previousRoot = process.env['BM_APP_ROOT']
  previousDev = process.env['BM_DEV']
  previousInvocation = process.env['INVOCATION_ID']
  process.env['BM_APP_ROOT'] = temp.path
  delete process.env['BM_DEV']
  delete process.env['INVOCATION_ID']
  resetStoreCacheForTests()
  updaterMocks.extractZip.mockReset()
  updaterMocks.extractZip.mockImplementation(async (_archive, destination) => {
    cpSync(fixtureRoot, destination, { recursive: true })
  })
})

afterEach(() => {
  temp.cleanup()
  if (previousRoot === undefined) delete process.env['BM_APP_ROOT']
  else process.env['BM_APP_ROOT'] = previousRoot
  if (previousDev === undefined) delete process.env['BM_DEV']
  else process.env['BM_DEV'] = previousDev
  if (previousInvocation === undefined) delete process.env['INVOCATION_ID']
  else process.env['INVOCATION_ID'] = previousInvocation
  resetStoreCacheForTests()
  vi.restoreAllMocks()
})

describe('structural update validation helper', () => {
  it('requires exact semver, identity, files, and build toolchain', () => {
    writeValidTree(fixtureRoot, '2.0.0-beta')
    const result = validateUpdateTree(fixtureRoot, { currentVersion: '1.0.0' })
    expect(result.provenance).toBe('structural-only')
    expect(result.validation.status).toBe('error')
    expect(result.validation.checks.find((check) => check.id === 'version')?.ok).toBe(false)
    expect(result.validation.warnings.join(' ')).toMatch(/does not prove publisher identity/)
  })

  it('compares the Node.js the new version needs with the one that runs here', () => {
    const grade = (engines: unknown, nodeVersion: string) => {
      const file = join(fixtureRoot, 'package.json')
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), engines }))
      const { validation } = validateUpdateTree(fixtureRoot, { currentVersion: '1.0.0', nodeVersion })
      return { ...validation, node: validation.checks.find((check) => check.id === 'node') }
    }

    const old = grade({ node: '>=22.12.0' }, '20.19.4')
    expect(old.status).toBe('error')
    expect(old.node?.label).toBe('Node.js on this server is 22.12.0 or newer')
    // An install outside the default folder has to be named, or the command makes a second one.
    expect(old.node?.detail).toMatch(
      /^This server runs 20\.19\.4\. Nothing was changed\. .*README.*bash -s -- --dir <folder>/
    )
    expect(grade({ node: '>=22.12.0' }, '22.11.0').status).toBe('error')

    for (const nodeVersion of ['22.12.0', '22.20.1', '24.0.0']) {
      const { status, node } = grade({ node: '>=22.12.0' }, nodeVersion)
      expect({ status, ok: node?.ok }).toEqual({ status: 'pass', ok: true })
    }
  })

  it('leaves the check out for a version that names no Node.js minimum, and says when it cannot read one', () => {
    const without = validateUpdateTree(fixtureRoot, { currentVersion: '1.0.0' }).validation
    expect(without.status).toBe('pass')
    expect(without.checks.map((check) => check.id)).not.toContain('node')

    const file = join(fixtureRoot, 'package.json')
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), engines: { node: '^22 || 24' } }))
    const odd = validateUpdateTree(fixtureRoot, { currentVersion: '1.0.0' }).validation
    expect(odd.status).toBe('pass')
    expect(odd.warnings).toContain('The Node.js version this archive needs ("^22 || 24") could not be checked')
  })

  it('digests exact bytes, including carriage returns', async () => {
    const first = await digestUpdateTree(fixtureRoot)
    writeFileSync(join(fixtureRoot, 'server', 'index.ts'), 'server/index.ts\r\n')
    const second = await digestUpdateTree(fixtureRoot)
    expect(second).not.toBe(first)
  })
})

describe('UpdaterService operation safety', () => {
  it('does not let a concurrent check reuse or remove active staging', async () => {
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'fixture')
    let started!: () => void
    let release!: () => void
    const extracting = new Promise<void>((resolve) => {
      started = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    updaterMocks.extractZip.mockImplementation(async (_archive, destination) => {
      started()
      await gate
      cpSync(fixtureRoot, destination, { recursive: true })
    })
    const service = new UpdaterService(() => undefined)
    const first = service.checkFile(upload)
    await extracting
    const activeWorkspace = (service as unknown as { workspace: string }).workspace
    await expect(service.checkFile(upload)).resolves.toMatchObject({
      error: 'An update check is already running'
    })
    expect(
      (service as unknown as { workspace: string }).workspace
    ).toBe(activeWorkspace)
    expect(existsSync(activeWorkspace)).toBe(true)
    release()
    await first
    await service.cancel()
  })

  it('uses a unique private workspace for every completed check', async () => {
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'fixture')
    const service = new UpdaterService(() => undefined)
    await expect(service.checkFile(upload)).resolves.toMatchObject({ phase: 'ready' })
    const first = (service as unknown as { workspace: string }).workspace
    expect(existsSync(first)).toBe(true)

    await expect(service.checkFile(upload)).resolves.toMatchObject({ phase: 'ready' })
    const second = (service as unknown as { workspace: string }).workspace
    expect(second).not.toBe(first)
    expect(existsSync(first)).toBe(false)
    expect(existsSync(second)).toBe(true)
    await service.cancel()
  })

  it('awaits extraction cancellation before cleaning and returning idle', async () => {
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'fixture')
    let started!: () => void
    const extracting = new Promise<void>((resolve) => {
      started = resolve
    })
    let stabilized = false
    updaterMocks.extractZip.mockImplementation(
      async (_archive: string, _destination: string, options: { signal?: AbortSignal }) => {
        started()
        await new Promise<void>((_resolve, reject) => {
          options.signal?.addEventListener(
            'abort',
            () => {
              setTimeout(() => {
                stabilized = true
                reject(new Error('cancelled'))
              }, 10)
            },
            { once: true }
          )
        })
      }
    )
    const service = new UpdaterService(() => undefined)
    const checking = service.checkFile(upload)
    await extracting
    const cancelled = await service.cancel()
    await checking
    expect(stabilized).toBe(true)
    expect(cancelled.phase).toBe('idle')
    expect((service as unknown as { workspace: string | null }).workspace).toBeNull()
  })

  it('detects staged tree changes immediately before handoff', async () => {
    const upload = join(temp.path, 'upload.zip')
    writeFileSync(upload, 'fixture')
    const service = new UpdaterService(() => undefined)
    await service.checkFile(upload)
    const staged = (service as unknown as { stagedRoot: string }).stagedRoot
    writeFileSync(join(staged, 'server', 'index.ts'), 'modified after validation\n')
    await expect(service.apply()).resolves.toEqual({
      ok: false,
      error: 'The staged update changed; check the archive again'
    })
    await service.cancel()
  })
})

describe('systemd update handoff', () => {
  it('does not fall back to an in-cgroup detached child when systemd-run fails', async () => {
    process.env['INVOCATION_ID'] = 'service-invocation'
    const launcher = {
      spawn: vi.fn(),
      spawnSync: vi.fn(() => ({
        pid: 0,
        output: [],
        stdout: '',
        stderr: 'failed',
        status: 1,
        signal: null
      }))
    } as unknown as UpdateLauncher
    await expect(
      launchUpdateScript('/tmp/update.sh', [], temp.path, launcher)
    ).rejects.toThrow(/systemd-run/)
    expect(launcher.spawn).not.toHaveBeenCalled()
  })

  it('requires systemctl to confirm the transient unit is active', async () => {
    process.env['INVOCATION_ID'] = 'service-invocation'
    const spawnSyncMock = vi
      .fn()
      .mockReturnValueOnce({
        pid: 1,
        output: [],
        stdout: '',
        stderr: '',
        status: 0,
        signal: null
      })
      .mockReturnValueOnce({
        pid: 2,
        output: [],
        stdout: 'failed\n',
        stderr: '',
        status: 0,
        signal: null
      })
    const launcher = {
      spawn: vi.fn(),
      spawnSync: spawnSyncMock
    } as unknown as UpdateLauncher
    await expect(
      launchUpdateScript('/tmp/update.sh', [], temp.path, launcher)
    ).rejects.toThrow(/confirmed active/)
    expect(launcher.spawn).not.toHaveBeenCalled()
  })
})

describe('stale update-workspace sweep', () => {
  let sweepDir: TestTempDir

  beforeEach(() => {
    sweepDir = createTestTempDir('updater-sweep')
  })

  afterEach(() => {
    sweepDir.cleanup()
  })

  it('removes only workspaces past maxAgeMs that carry the update prefix', () => {
    const baseDir = sweepDir.path
    const now = Date.now()
    const hourMs = 60 * 60 * 1000
    const stale = join(baseDir, `${UPDATE_WORKSPACE_PREFIX}stale`)
    const fresh = join(baseDir, `${UPDATE_WORKSPACE_PREFIX}fresh`)
    const other = join(baseDir, 'not-ours')
    mkdirSync(stale)
    mkdirSync(fresh)
    mkdirSync(other)
    const old = new Date(now - 2 * hourMs)
    utimesSync(stale, old, old)
    utimesSync(other, old, old)

    cleanupStaleUpdateWorkspaces(baseDir, now, hourMs)

    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  it('runs the sweep once when UpdaterService is constructed', () => {
    const baseDir = sweepDir.path
    const stale = join(baseDir, `${UPDATE_WORKSPACE_PREFIX}stale`)
    mkdirSync(stale)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(stale, old, old)

    new UpdaterService(() => undefined, baseDir)

    expect(existsSync(stale)).toBe(false)
  })
})

describe('pending update result', () => {
  function writeResultFile(result: Record<string, unknown>): void {
    const dir = join(temp.path, 'data')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'update-result.json'), JSON.stringify(result))
  }

  it('loads the result written by update.sh into memory at construction', () => {
    writeResultFile({ ok: true, version: '2.0.0' })

    const service = new UpdaterService(() => undefined)

    expect(service.getPendingResult()).toEqual({ ok: true, version: '2.0.0' })
  })

  it('keeps returning the pending result until it is acknowledged, unlike a one-shot read', () => {
    writeResultFile({ ok: true, version: '2.0.0' })
    const service = new UpdaterService(() => undefined)

    // Every socket that connects while it is pending asks independently -
    // asking does not consume it the way the old disk-read-and-delete did.
    expect(service.getPendingResult()).toEqual({ ok: true, version: '2.0.0' })
    expect(service.getPendingResult()).toEqual({ ok: true, version: '2.0.0' })

    expect(service.consumeResult()).toEqual({ ok: true, version: '2.0.0' })
    expect(service.getPendingResult()).toBeNull()
    expect(service.consumeResult()).toBeNull()
    expect(existsSync(join(temp.path, 'data', 'update-result.json'))).toBe(false)
  })

  it('treats a corrupt result file as absent and removes it', () => {
    const dir = join(temp.path, 'data')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'update-result.json'), '{not json')

    const service = new UpdaterService(() => undefined)

    expect(service.getPendingResult()).toBeNull()
    expect(existsSync(join(dir, 'update-result.json'))).toBe(false)
  })

  it('has nothing pending when no result file was left behind', () => {
    const service = new UpdaterService(() => undefined)

    expect(service.getPendingResult()).toBeNull()
    expect(service.consumeResult()).toBeNull()
  })
})


describe('checkRepo release lookup', () => {
  const ASSET = 'https://example.test/bored-manager-0.4.0.zip'

  function releaseResponse(): Response {
    return new Response(
      JSON.stringify({
        tag_name: 'v0.4.0',
        body: 'release notes',
        assets: [
          { name: 'bored-manager-0.4.0.zip', browser_download_url: ASSET },
          { name: 'bored-manager-0.4.0.zip.sha256', browser_download_url: `${ASSET}.sha256` }
        ]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }

  it('resolves the asset from one API call and does not ask for the branch fallback', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/releases/latest')) return releaseResponse()
        throw new Error(`unexpected request: ${url}`)
      })

    const info = await new UpdaterService(() => undefined, temp.path).checkRepo(
      'FireStarsSoft/Bored-Manager'
    )

    expect(info.latestVersion).toBe('0.4.0')
    expect(info.assetUrl).toBe(ASSET)
    // Documented as "when there is no matching asset", and the renderer only
    // falls back to it when assetUrl is missing.
    expect(info.fallbackUrl).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('still reports the release when repository metadata is rate limited', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/releases/latest')) return releaseResponse()
      return new Response('{"message":"API rate limit exceeded"}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0' }
      })
    })

    await expect(
      new UpdaterService(() => undefined, temp.path).checkRepo('FireStarsSoft/Bored-Manager')
    ).resolves.toMatchObject({ latestVersion: '0.4.0', assetUrl: ASSET })
  })
})
