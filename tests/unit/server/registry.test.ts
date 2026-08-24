import { mkdirSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REGISTRY_VERSION } from '@shared/modules'
import {
  getCatalog,
  REGISTRY_CACHE_TTL_MS
} from '../../../server/services/registry'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const entry = {
  id: 'test-module',
  name: 'Test',
  description: 'Fixture',
  author: 'Tests',
  version: '1.0.0',
  download: 'https://github.com/owner/repo/releases/download/v1/test.zip',
  sha256: 'a'.repeat(64),
  verifiedAt: '2026-08-22'
}

let temp: TestTempDir
let previousRoot: string | undefined

function catalog(modules: unknown[] = [entry]): Response {
  return Response.json({ registryVersion: REGISTRY_VERSION, modules })
}

beforeEach(() => {
  temp = createTestTempDir('registry')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  resetStoreCacheForTests()
  mkdirSync(temp.path, { recursive: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  temp.cleanup()
  if (previousRoot === undefined) delete process.env['BM_APP_ROOT']
  else process.env['BM_APP_ROOT'] = previousRoot
  resetStoreCacheForTests()
})

describe('source-bound module registry cache', () => {
  it('never serves a different repository cache after a fetch failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(catalog())
      .mockRejectedValueOnce(new Error('offline'))
    vi.stubGlobal('fetch', fetchMock)

    const first = await getCatalog('owner/one')
    expect(first.entries).toHaveLength(1)
    expect(first.sourceRepo).toBe('owner/one')

    const second = await getCatalog('owner/two')
    expect(second).toMatchObject({
      entries: [],
      sourceRepo: 'owner/two',
      sourceUrl: 'https://raw.githubusercontent.com/owner/two/main/registry/modules.json',
      fetchedAt: null,
      stale: true
    })
  })

  it('shows a stale same-source cache but marks it untrusted', async () => {
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const fetchMock = vi.fn().mockResolvedValueOnce(catalog())
    vi.stubGlobal('fetch', fetchMock)
    await getCatalog('owner/repo')

    clock.mockReturnValue(now + REGISTRY_CACHE_TTL_MS + 1)
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    const stale = await getCatalog('owner/repo')
    expect(stale.entries).toHaveLength(1)
    expect(stale.stale).toBe(true)
    expect(stale.fetchedAt).toBe(now)
  })

  it('uses only an exact fresh cache and retains provenance', async () => {
    const fetchMock = vi.fn().mockResolvedValue(catalog())
    vi.stubGlobal('fetch', fetchMock)
    const first = await getCatalog('owner/repo')
    const second = await getCatalog('owner/repo')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(second).toEqual(first)
    expect(second).toMatchObject({
      sourceRepo: 'owner/repo',
      sourceUrl: 'https://raw.githubusercontent.com/owner/repo/main/registry/modules.json',
      stale: false
    })
  })

  it('drops removed entries after a successful forced refresh', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(catalog([]))
    vi.stubGlobal('fetch', fetchMock)
    expect((await getCatalog('owner/repo')).entries).toHaveLength(1)
    expect((await getCatalog('owner/repo', true)).entries).toEqual([])
    expect((await getCatalog('owner/repo')).entries).toEqual([])
  })
  it('keeps a repository an entry names, so its updates can be checked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => catalog([{ ...entry, repo: 'owner/test-module' }])))

    const result = await getCatalog('owner/one')
    expect(result.entries[0]).toMatchObject({ repo: 'owner/test-module' })
  })

  it('drops a malformed repository but keeps the entry it was on', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => catalog([{ ...entry, repo: 'https://evil.test/x' }])))

    // `repo` is discovery, never verification: the fields an entry is actually
    // checked against - download and sha256 - are still all there, and losing
    // the whole entry over a bad signpost would be the worse trade.
    const result = await getCatalog('owner/one')
    expect(result.entries).toHaveLength(1)
    expect(result.entries[0]?.repo).toBeUndefined()
    expect(result.entries[0]).toMatchObject({ download: entry.download, sha256: entry.sha256 })
  })

  it('refuses a catalog body over the byte cap instead of buffering it', async () => {
    // The catalog is a remote document nobody here controls; response.json()
    // would happily buffer whatever arrives.
    const huge = 'x'.repeat(5 * 1024 * 1024)
    const oversized = new Response(huge, {
      headers: { 'content-type': 'application/json' }
    })
    const fetchMock = vi.fn().mockResolvedValueOnce(oversized)
    vi.stubGlobal('fetch', fetchMock)

    const result = await getCatalog('owner/repo')

    expect(result).toMatchObject({ entries: [], fetchedAt: null, stale: true })
  })

  it('refuses a catalog that a redirect served from another host', async () => {
    const redirected = Response.json(
      { registryVersion: REGISTRY_VERSION, modules: [entry] }
    )
    Object.defineProperty(redirected, 'url', {
      value: 'https://evil.example/owner/repo/main/registry/modules.json'
    })
    const fetchMock = vi.fn().mockResolvedValueOnce(redirected)
    vi.stubGlobal('fetch', fetchMock)

    const result = await getCatalog('owner/repo')

    expect(result).toMatchObject({ entries: [], fetchedAt: null, stale: true })
  })
})
