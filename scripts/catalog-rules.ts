/**
 * What an entry of registry/modules.json has to meet. Shared by the unit test
 * that checks the file and by catalog-entry.mjs, which writes an entry.
 */
import { isDeepStrictEqual } from 'node:util'
import { getCatalog } from '../server/services/registry'
import { OFFICIAL_MODULE_OWNERS, compareVersions, type RegistryEntry } from '../shared/modules'
import { isRecord } from '../shared/validation'

const RELEASE_ASSET =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/releases\/download\/[^/?#]+\/([^/?#]+)$/

export function releaseAsset(url: unknown): { owner: string; repo: string; file: string } | null {
  // A URL that is not written the way it resolves ("/../", a space) can name
  // another repository than the one it seems to.
  if (typeof url !== 'string' || !URL.canParse(url) || new URL(url).href !== url) return null
  const match = RELEASE_ASSET.exec(url)
  return match && { owner: match[1]!, repo: `${match[1]}/${match[2]}`, file: match[3]! }
}

function isDate(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
}

function fieldProblems(entry: Record<string, unknown>, appVersion: string): string[] {
  const { id, repo, version, minAppVersion, download, sha256, verifiedAt } = entry
  const problems: string[] = []
  if (id === 'service-fleet') {
    problems.push('service-fleet is left out of the catalog on purpose (docs/RELEASE.md §5.2)')
  }
  if (typeof minAppVersion !== 'string') {
    problems.push('minAppVersion is missing')
  } else if (compareVersions(minAppVersion, appVersion) > 0) {
    problems.push(`minAppVersion is above the app version ${appVersion}`)
  }
  const asset = releaseAsset(download)
  if (!asset) {
    problems.push('download is not a plain GitHub release asset URL')
  } else {
    if (!OFFICIAL_MODULE_OWNERS.includes(asset.owner)) {
      problems.push(`download owner "${asset.owner}" is not first-party`)
    }
    if (asset.file !== `${id}-${version}.zip`) {
      problems.push(`download must end in ${id}-${version}.zip`)
    }
    if (repo !== undefined && repo !== asset.repo) {
      problems.push('repo and download name different repositories')
    }
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    problems.push('sha256 is not 64 lowercase hex digits')
  }
  if (!isDate(verifiedAt)) problems.push('verifiedAt is not a YYYY-MM-DD date')
  return problems
}

/**
 * The entries the app keeps of this catalog. Its parser is only reachable
 * through getCatalog, so fetch hands it the catalog in place of the network.
 */
async function entriesTheAppKeeps(catalog: unknown): Promise<RegistryEntry[]> {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => Response.json(catalog)
  try {
    return (await getCatalog('local/check', true)).entries
  } finally {
    globalThis.fetch = realFetch
  }
}

/** Point BM_APP_ROOT at a scratch folder first: getCatalog writes its cache there. */
export async function catalogProblems(catalog: unknown, appVersion: string): Promise<string[]> {
  if (!isRecord(catalog) || !Array.isArray(catalog['modules'])) {
    return ['the catalog has no list of modules']
  }
  const entries: unknown[] = catalog['modules']
  const kept: unknown[] = JSON.parse(JSON.stringify(await entriesTheAppKeeps(catalog)))
  const seen = new Set<unknown>()
  return entries.flatMap((entry, index) => {
    const fields = isRecord(entry) ? entry : {}
    const problems = fieldProblems(fields, appVersion)
    if (!kept.some((item) => isDeepStrictEqual(item, entry))) {
      problems.push('the app drops this entry or changes a field')
    }
    if (seen.has(fields['id'])) problems.push('id is used twice')
    seen.add(fields['id'])
    return problems.map((problem) => `${fields['id'] ?? `entry ${index}`}: ${problem}`)
  })
}
