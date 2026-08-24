/**
 * Asking a module's own repository what its latest release is.
 *
 * The community catalog (services/registry.ts) answers "which archive did a
 * maintainer review", which is a different question and deliberately a slower
 * moving one. Once a module lives in a repository of its own and releases on
 * its own schedule, the only thing that can answer "is there something newer"
 * is that repository - so this asks it directly, and the answer is a fact
 * about a release, never a statement about whether its bytes are trusted.
 *
 * Everything here is on a budget. Unauthenticated GitHub allows 60 requests an
 * hour per address, shared with the app's own update check, so:
 *
 *  - nothing here ever runs by itself. `readUpdateChecks` touches only the
 *    disk, and opening Settings costs zero requests; `refreshUpdateChecks` is
 *    reached only by the user pressing the button.
 *  - answers are cached on disk, so a restart does not throw them away.
 *  - one repository failing leaves every other row alone, and leaves its own
 *    last known answer in place rather than replacing "1.0.8" with "unknown".
 *  - at most three requests are in flight at a time.
 *  - when GitHub says the limit is spent, the reset time is recorded and no
 *    request is made until it passes.
 */
import { join } from 'path'
import type { ModuleUpdateAction, ModuleUpdateCheck } from '@shared/modules'
import { compareVersions } from '@shared/modules'
import { isFiniteNumber, isRecord } from '@shared/validation'
import { log } from '../log'
import { isGithubRepoName, isModuleZipAsset, latestReleaseZip } from './github'
import { readPrivateJson, writeAtomicPrivateJson } from './private-file'
import { dataDir } from './store'

/** How old an answer may be before the UI calls the row stale. */
export const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000

const CACHE_VERSION = 1

/** Requests in flight at once. Five repositories is not a reason to burst. */
const MAX_CONCURRENT_CHECKS = 3

/**
 * `githubFailure` in services/github.ts renders an exhausted limit as
 * "rate limit exhausted; reset <epoch-seconds>". Reading the reset back out
 * is what lets this stop asking instead of spending the next hour retrying.
 */
const RATE_LIMIT_RESET = /rate limit exhausted; reset (\d{1,15})/i

/** What one repository last answered, independent of what is installed. */
interface ReleaseRecord {
  repo: string
  /** Latest release tag without its leading "v"; null when there is none. */
  latestVersion: string | null
  downloadUrl?: string
  /** True when the URL is a release asset rather than a branch source zip. */
  fromRelease: boolean
  /** Why the last attempt failed. The fields above are then the older answer. */
  error?: string
  /** When the fields above were obtained - not when they were last attempted. */
  checkedAt: number
}

interface UpdatesCache {
  version: typeof CACHE_VERSION
  /** The last time a refresh ran, successful or not. */
  checkedAt: number
  /** Epoch ms GitHub's limit resets at; absent when it is not exhausted. */
  rateLimitedUntil?: number
  releases: Record<string, ReleaseRecord>
}

/** One module an answer is wanted for. */
export interface UpdateTarget {
  id: string
  repo: string
  /** Read fresh by the caller, never from this cache - see `assemble`. */
  installedVersion: string | null
}

export interface UpdateChecks {
  checks: ModuleUpdateCheck[]
  /** When the repositories were last asked; null when they never have been. */
  checkedAt: number | null
  /** True when something is missing, failed, or older than the TTL. */
  stale: boolean
}

function cacheFile(): string {
  return join(dataDir(), 'module-updates-cache.json')
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseRecord(repo: string, raw: unknown): ReleaseRecord | null {
  if (!isRecord(raw)) return null
  if (!isFiniteNumber(raw['checkedAt']) || raw['checkedAt'] < 0) return null
  const latest = raw['latestVersion']
  if (latest !== null && typeof latest !== 'string') return null
  return {
    repo,
    latestVersion: latest,
    downloadUrl: typeof raw['downloadUrl'] === 'string' ? raw['downloadUrl'] : undefined,
    fromRelease: raw['fromRelease'] === true,
    error: typeof raw['error'] === 'string' && raw['error'] ? raw['error'] : undefined,
    checkedAt: raw['checkedAt']
  }
}

function parseCache(raw: unknown): UpdatesCache {
  if (!isRecord(raw)) throw new Error('cache is not an object')
  if (raw['version'] !== CACHE_VERSION) throw new Error('cache version is unsupported')
  if (!isFiniteNumber(raw['checkedAt']) || raw['checkedAt'] < 0) {
    throw new Error('cache timestamp is invalid')
  }
  if (!isRecord(raw['releases'])) throw new Error('cache releases is not an object')
  const releases: Record<string, ReleaseRecord> = {}
  for (const [repo, value] of Object.entries(raw['releases'])) {
    // A repository name that is no longer valid is dropped rather than fatal:
    // the cache is a convenience, and one bad key must not cost the rest.
    if (!isGithubRepoName(repo)) continue
    const record = parseRecord(repo, value)
    if (record) releases[repo] = record
  }
  const rateLimitedUntil = raw['rateLimitedUntil']
  return {
    version: CACHE_VERSION,
    checkedAt: raw['checkedAt'],
    rateLimitedUntil:
      isFiniteNumber(rateLimitedUntil) && rateLimitedUntil > 0 ? rateLimitedUntil : undefined,
    releases
  }
}

function readCache(): UpdatesCache | null {
  try {
    const result = readPrivateJson(cacheFile(), parseCache, 'module update cache')
    return result.kind === 'missing' ? null : result.value
  } catch (error) {
    log(`[module-updates] ignored an invalid update cache: ${message(error)}`)
    return null
  }
}

function writeCache(cache: UpdatesCache): void {
  try {
    writeAtomicPrivateJson(cacheFile(), cache)
  } catch (error) {
    log(`[module-updates] could not persist the update cache: ${message(error)}`)
  }
}

/**
 * What the button next to this module should offer.
 *
 * A failed read reports `unknown` rather than `no-release`: the two look the
 * same from here - neither produced a version - but telling a user their
 * module has no release when GitHub simply timed out is a claim this cannot
 * back up.
 */
function actionFor(
  record: ReleaseRecord | undefined,
  installedVersion: string | null
): ModuleUpdateAction {
  if (!record) return 'unknown'
  if (record.latestVersion == null) return record.error ? 'unknown' : 'no-release'
  if (installedVersion == null) return 'install'
  return compareVersions(record.latestVersion, installedVersion) > 0 ? 'update' : 'up-to-date'
}

/**
 * Turn cached repository answers into per-module verdicts.
 *
 * `installedVersion` comes from the caller on every assembly and is never
 * cached, so a module installed a second ago moves from "install" to
 * "up-to-date" without anyone spending a request to find out.
 */
function assemble(
  cache: UpdatesCache | null,
  targets: readonly UpdateTarget[],
  now: number
): UpdateChecks {
  const checks: ModuleUpdateCheck[] = []
  let stale = cache == null
  for (const target of targets) {
    const record = cache?.releases[target.repo]
    if (!record) {
      stale = true
      continue
    }
    if (record.error || now - record.checkedAt > UPDATE_CHECK_TTL_MS) stale = true
    checks.push({
      id: target.id,
      repo: target.repo,
      latestVersion: record.latestVersion,
      installedVersion: target.installedVersion,
      downloadUrl: record.downloadUrl,
      fromRelease: record.fromRelease,
      action: actionFor(record, target.installedVersion),
      error: record.error,
      checkedAt: record.checkedAt
    })
  }
  return { checks, checkedAt: cache?.checkedAt ?? null, stale }
}

/** The cached answers, with no network access of any kind. */
export function readUpdateChecks(targets: readonly UpdateTarget[]): UpdateChecks {
  return assemble(readCache(), targets, Date.now())
}

async function fetchRelease(repo: string, now: number): Promise<ReleaseRecord> {
  const release = await latestReleaseZip(repo, isModuleZipAsset)
  if (!release) {
    return { repo, latestVersion: null, fromRelease: false, checkedAt: now }
  }
  return {
    repo,
    // An empty tag cannot be compared against anything, so it counts as no
    // release rather than as version "".
    latestVersion: release.version || null,
    downloadUrl: release.url,
    fromRelease: release.matched,
    checkedAt: now
  }
}

/** Run `work` over `items` with at most `limit` of them outstanding. */
async function pooled<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length)
  let next = 0
  const runner = async (): Promise<void> => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      results[index] = await work(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner))
  return results
}

/**
 * Ask every distinct repository behind `targets` and write the answers down.
 *
 * Only reached from `modules:updatesRefresh`, which is only reached by a user
 * pressing Check for updates.
 */
export async function refreshUpdateChecks(
  targets: readonly UpdateTarget[]
): Promise<UpdateChecks> {
  const now = Date.now()
  const cache = readCache()
  const repos = [...new Set(targets.map((t) => t.repo))].filter(isGithubRepoName)

  // Nothing is asked while GitHub's limit is spent: the requests would only be
  // refused, and each refusal is itself a request.
  if (cache?.rateLimitedUntil != null && cache.rateLimitedUntil > now) {
    const waitFor = new Date(cache.rateLimitedUntil).toISOString()
    const held: UpdatesCache = {
      ...cache,
      releases: Object.fromEntries(
        Object.entries(cache.releases).map(([repo, record]) => [
          repo,
          repos.includes(repo)
            ? {
                ...record,
                error: `GitHub API rate limit is exhausted; not asking again until ${waitFor}`
              }
            : record
        ])
      )
    }
    return { ...assemble(held, targets, now), stale: true }
  }

  let rateLimitedUntil = cache?.rateLimitedUntil
  const fetched = await pooled(repos, MAX_CONCURRENT_CHECKS, async (repo) => {
    try {
      return await fetchRelease(repo, now)
    } catch (error) {
      const detail = message(error)
      const reset = RATE_LIMIT_RESET.exec(detail)
      if (reset) {
        const until = Number(reset[1]) * 1000
        // Whichever repository hit it first speaks for all of them: the limit
        // is per address, not per repository.
        if (Number.isSafeInteger(until) && until > now) {
          rateLimitedUntil = Math.max(rateLimitedUntil ?? 0, until)
        }
      }
      log(`[module-updates] could not read the latest release of ${repo}: ${detail}`)
      const previous = cache?.releases[repo]
      // Keep what was known. Replacing a real 1.0.8 with "unknown" because one
      // request timed out loses information the user had a moment ago.
      return previous
        ? { ...previous, error: detail }
        : {
            repo,
            latestVersion: null,
            fromRelease: false,
            error: detail,
            checkedAt: now
          }
    }
  })

  const releases: Record<string, ReleaseRecord> = { ...(cache?.releases ?? {}) }
  for (const record of fetched) releases[record.repo] = record
  const updated: UpdatesCache = {
    version: CACHE_VERSION,
    checkedAt: now,
    ...(rateLimitedUntil != null && rateLimitedUntil > now ? { rateLimitedUntil } : {}),
    releases
  }
  writeCache(updated)
  return assemble(updated, targets, now)
}
