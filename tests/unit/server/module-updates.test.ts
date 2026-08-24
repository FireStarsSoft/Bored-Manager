import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  readUpdateChecks,
  refreshUpdateChecks,
  UPDATE_CHECK_TTL_MS,
  type UpdateTarget
} from '../../../server/services/module-updates'
import { dataDir, resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * Asking five repositories what they have released, on 60 unauthenticated
 * requests an hour. Almost every case here is about what happens when one of
 * those asks does not come back: the answer that matters is that the other
 * four rows, and the last thing this one said, are still there.
 */

let temp: TestTempDir
let previousRoot: string | undefined

const gpu: UpdateTarget = { id: 'gpu', repo: 'owner/gpu', installedVersion: null }
const bmc: UpdateTarget = { id: 'bmc', repo: 'owner/bmc', installedVersion: null }

/** A `/releases/latest` body with one module zip attached. */
function release(tag: string, assetName = 'gpu-1.0.0.zip'): Response {
  return Response.json({
    tag_name: tag,
    assets: [
      {
        name: assetName,
        browser_download_url: `https://github.com/owner/gpu/releases/download/${tag}/${assetName}`
      }
    ]
  })
}

function failure(status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ message: 'nope' }), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  })
}

function routed(byRepo: Record<string, () => Response | Promise<Response>>) {
  return vi.fn(async (url: string) => {
    const repo = /repos\/([^/]+\/[^/]+)\//.exec(String(url))?.[1]
    const answer = repo ? byRepo[repo] : undefined
    if (!answer) throw new Error(`unexpected fetch for ${String(url)}`)
    return answer()
  })
}

beforeEach(() => {
  temp = createTestTempDir('module-updates')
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

describe('what a repository answered', () => {
  it('offers an install for a module that is not there yet', async () => {
    vi.stubGlobal('fetch', routed({ 'owner/gpu': () => release('v2.3.7') }))

    const { checks } = await refreshUpdateChecks([gpu])
    expect(checks[0]).toMatchObject({
      id: 'gpu',
      latestVersion: '2.3.7',
      action: 'install',
      fromRelease: true
    })
    expect(checks[0]?.downloadUrl).toContain('/releases/download/v2.3.7/')
  })

  it('tells the three version relations apart', async () => {
    vi.stubGlobal('fetch', routed({ 'owner/gpu': () => release('v2.3.7') }))
    await refreshUpdateChecks([gpu])

    const older = readUpdateChecks([{ ...gpu, installedVersion: '2.3.6' }])
    expect(older.checks[0]?.action).toBe('update')

    const same = readUpdateChecks([{ ...gpu, installedVersion: '2.3.7' }])
    expect(same.checks[0]?.action).toBe('up-to-date')

    // Someone running a build newer than the last release is not behind.
    const newer = readUpdateChecks([{ ...gpu, installedVersion: '2.4.0' }])
    expect(newer.checks[0]?.action).toBe('up-to-date')
  })

  it('reports a repository with no release as no-release rather than as an error', async () => {
    // This is where every one of these modules starts, and installing from the
    // default branch of a repository laid out like this cannot work - so the
    // UI has to be able to disable the button rather than guess.
    vi.stubGlobal('fetch', routed({ 'owner/gpu': () => failure(404) }))

    const { checks } = await refreshUpdateChecks([gpu])
    expect(checks[0]).toMatchObject({ action: 'no-release', latestVersion: null })
    expect(checks[0]?.error).toBeUndefined()
  })

  it('treats a release with no usable tag as having nothing to compare', async () => {
    // No tag and no asset: the default-branch fallback still resolves a URL,
    // but there is no version, so there is nothing to offer an update against.
    const fetchMock = vi.fn(async (url: string) =>
      String(url).endsWith('/releases/latest')
        ? Response.json({ tag_name: '', assets: [] })
        : Response.json({ default_branch: 'main' })
    )
    vi.stubGlobal('fetch', fetchMock)

    const { checks } = await refreshUpdateChecks([gpu])
    expect(checks[0]).toMatchObject({ latestVersion: null, action: 'no-release' })
  })

  it('ignores the release zips the app publishes for itself', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).endsWith('/releases/latest')
          ? Response.json({
              tag_name: 'v1.0.8',
              assets: [
                {
                  name: 'bored-manager-0.4.2.zip',
                  browser_download_url: 'https://example.invalid/app.zip'
                },
                {
                  name: 'gpu-1.0.8.zip',
                  browser_download_url: 'https://example.invalid/gpu.zip'
                }
              ]
            })
          : Response.json({ default_branch: 'main' })
      )
    )

    const { checks } = await refreshUpdateChecks([gpu])
    // Picking the wrong one here is a lie the user sees: Settings offering
    // 1.0.8 while Install fetches the app instead of the module.
    expect(checks[0]?.downloadUrl).toBe('https://example.invalid/gpu.zip')
  })
})

describe('one repository failing', () => {
  it('leaves the other rows untouched', async () => {
    vi.stubGlobal(
      'fetch',
      routed({ 'owner/gpu': () => release('v2.3.7'), 'owner/bmc': () => failure(500) })
    )

    const { checks } = await refreshUpdateChecks([gpu, bmc])
    expect(checks.find((c) => c.id === 'gpu')).toMatchObject({
      latestVersion: '2.3.7',
      action: 'install'
    })
    const failed = checks.find((c) => c.id === 'bmc')
    expect(failed?.action).toBe('unknown')
    expect(failed?.error).toContain('500')
  })

  it('keeps the version it already knew instead of forgetting it', async () => {
    const answers = routed({ 'owner/gpu': () => release('v2.3.7') })
    vi.stubGlobal('fetch', answers)
    await refreshUpdateChecks([gpu])

    vi.stubGlobal('fetch', routed({ 'owner/gpu': () => failure(503) }))
    const { checks, stale } = await refreshUpdateChecks([gpu])

    // Replacing a real 2.3.7 with "unknown" because one request timed out
    // takes away something the user could see a second ago.
    expect(checks[0]).toMatchObject({ latestVersion: '2.3.7', action: 'install' })
    expect(checks[0]?.error).toContain('503')
    expect(stale).toBe(true)
  })
})

describe('the API budget', () => {
  it('stops asking once GitHub says the limit is spent', async () => {
    const reset = Math.floor(Date.now() / 1000) + 600
    const exhausted = routed({
      'owner/gpu': () =>
        failure(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })
    })
    vi.stubGlobal('fetch', exhausted)
    await refreshUpdateChecks([gpu])
    expect(exhausted).toHaveBeenCalledTimes(1)

    const shouldNotRun = vi.fn(async () => release('v2.3.7'))
    vi.stubGlobal('fetch', shouldNotRun)
    const { checks, stale } = await refreshUpdateChecks([gpu])

    // Each refusal is itself a request, so retrying inside the window is the
    // one thing that keeps the limit spent.
    expect(shouldNotRun).not.toHaveBeenCalled()
    expect(stale).toBe(true)
    expect(checks[0]?.error).toContain('rate limit is exhausted')
  })

  it('asks again once the reset has passed', async () => {
    const reset = Math.floor(Date.now() / 1000) - 10
    vi.stubGlobal(
      'fetch',
      routed({
        'owner/gpu': () =>
          failure(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })
      })
    )
    await refreshUpdateChecks([gpu])

    const again = routed({ 'owner/gpu': () => release('v2.3.7') })
    vi.stubGlobal('fetch', again)
    const { checks } = await refreshUpdateChecks([gpu])
    expect(again).toHaveBeenCalledTimes(1)
    expect(checks[0]?.latestVersion).toBe('2.3.7')
  })

  it('reads the cache without going near the network', async () => {
    vi.stubGlobal('fetch', routed({ 'owner/gpu': () => release('v2.3.7') }))
    await refreshUpdateChecks([gpu])

    const shouldNotRun = vi.fn()
    vi.stubGlobal('fetch', shouldNotRun)
    const { checks } = readUpdateChecks([gpu])

    // Opening Settings must cost nothing: this is the whole reason the check
    // is on a button rather than on a page load.
    expect(shouldNotRun).not.toHaveBeenCalled()
    expect(checks[0]?.latestVersion).toBe('2.3.7')
  })

  it('calls an answer older than the TTL stale without throwing it away', async () => {
    const start = Date.UTC(2026, 0, 1)
    vi.spyOn(Date, 'now').mockReturnValue(start)
    vi.stubGlobal('fetch', routed({ 'owner/gpu': () => release('v2.3.7') }))
    await refreshUpdateChecks([gpu])

    expect(readUpdateChecks([gpu]).stale).toBe(false)
    vi.spyOn(Date, 'now').mockReturnValue(start + UPDATE_CHECK_TTL_MS + 1)
    const aged = readUpdateChecks([gpu])
    expect(aged.stale).toBe(true)
    expect(aged.checks[0]?.latestVersion).toBe('2.3.7')
  })
})

describe('a cache that cannot be read', () => {
  it('is ignored rather than fatal', () => {
    // ModulesHost.init reads no further than this, but the Settings page does,
    // and a corrupt convenience file must never be the reason it cannot.
    mkdirSync(dataDir(), { recursive: true })
    writeFileSync(join(dataDir(), 'module-updates-cache.json'), '{ not json', 'utf8')
    expect(() => readUpdateChecks([gpu])).not.toThrow()
    expect(readUpdateChecks([gpu])).toMatchObject({ checks: [], checkedAt: null, stale: true })
  })

  it('reports a module nobody has asked about yet as stale, with no row', () => {
    const answer = readUpdateChecks([gpu])
    expect(answer.checks).toEqual([])
    expect(answer.checkedAt).toBeNull()
    expect(answer.stale).toBe(true)
  })
})
