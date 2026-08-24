/**
 * The one list Settings offers modules from, built out of sources that mean
 * very different things.
 *
 * `OFFICIAL_MODULES` is compiled into the app: it is always there, it works
 * offline, and it says where a first-party module lives. `registry/modules.json`
 * is fetched (services/registry.ts): it changes without an app release, and an
 * entry in it vouches for one exact archive by hash. Installed modules
 * contribute a third, narrower thing - the repository each copy actually came
 * from.
 *
 * They are merged here rather than inside `getCatalog` on purpose. Folding
 * built-in entries into `ModuleCatalog.entries` would put them in the very
 * array `exactCatalogMatches` searches when it decides whether an install is
 * `catalog-verified`, and the app would end up vouching for its own downloads.
 * A `ModuleListing` keeps the two apart by construction: `repo` is where to
 * look, `reviewed` is what somebody checked, and only the second can ever earn
 * verification.
 */
import type {
  ModuleListing,
  ModuleUpdateCheck,
  OfficialModuleEntry,
  RegistryEntry
} from '@shared/modules'

/** An installed module, as far as building this list is concerned. */
export interface InstalledModuleInfo {
  id: string
  name: string
  description: string
  author: string
  /** Where this copy came from, when that was a GitHub repository. */
  repo?: string
}

/** Prefer remote text when it says something, so wording can be fixed without an app release. */
function pick(remote: string | undefined, builtIn: string): string {
  const trimmed = remote?.trim()
  return trimmed ? trimmed : builtIn
}

function fromOfficial(entry: OfficialModuleEntry): ModuleListing {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    author: entry.author,
    homepage: entry.homepage,
    origin: 'official',
    repo: entry.repo
  }
}

function fromCatalog(entry: RegistryEntry): ModuleListing {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    author: entry.author,
    homepage: entry.homepage,
    origin: 'catalog',
    repo: entry.repo,
    reviewed: {
      version: entry.version,
      download: entry.download,
      minAppVersion: entry.minAppVersion,
      verifiedAt: entry.verifiedAt
    }
  }
}

/**
 * One row per module id. Built-in entries come first and in their declared
 * order - they are the ones the app is opinionated about - then anything the
 * catalog names that the app does not, then installed modules neither list
 * mentions but which remember a repository of their own.
 *
 * Where both lists describe the same id the catalog wins on wording and is the
 * only source of `reviewed`, while `repo` falls back to the built-in name so a
 * catalog entry written before that field existed still gets an Update button.
 *
 * An installed module's own `repo` overrides both, and that is the point of
 * recording it: someone running their own fork of GPU must be told about their
 * fork's releases, not offered an "update" that would quietly replace it with
 * the upstream build.
 */
export function mergeListings(
  official: readonly OfficialModuleEntry[],
  catalogEntries: readonly RegistryEntry[],
  installed: readonly InstalledModuleInfo[] = []
): ModuleListing[] {
  const remoteById = new Map<string, RegistryEntry>()
  // Last entry wins, matching how the installer resolves a duplicated id.
  for (const entry of catalogEntries) remoteById.set(entry.id, entry)
  const installedById = new Map(installed.map((entry) => [entry.id, entry]))

  const listings: ModuleListing[] = []
  const claimed = new Set<string>()

  for (const entry of official) {
    if (claimed.has(entry.id)) continue
    claimed.add(entry.id)
    const remote = remoteById.get(entry.id)
    if (!remote) {
      listings.push(fromOfficial(entry))
      continue
    }
    const merged = fromCatalog(remote)
    listings.push({
      ...merged,
      name: pick(merged.name, entry.name),
      description: pick(merged.description, entry.description),
      author: pick(merged.author, entry.author),
      homepage: merged.homepage ?? entry.homepage,
      origin: 'both',
      repo: merged.repo ?? entry.repo
    })
  }

  for (const entry of catalogEntries) {
    if (claimed.has(entry.id)) continue
    claimed.add(entry.id)
    listings.push(fromCatalog(entry))
  }

  for (const entry of installed) {
    if (claimed.has(entry.id) || !entry.repo) continue
    claimed.add(entry.id)
    listings.push({
      id: entry.id,
      name: entry.name,
      description: entry.description,
      author: entry.author,
      origin: 'installed',
      repo: entry.repo
    })
  }

  return listings.map((listing) => {
    const own = installedById.get(listing.id)?.repo
    return own ? { ...listing, repo: own } : listing
  })
}

/** Hang each repository's latest answer on the module it belongs to. */
export function attachChecks(
  listings: readonly ModuleListing[],
  checks: readonly ModuleUpdateCheck[]
): ModuleListing[] {
  const byId = new Map(checks.map((check) => [check.id, check]))
  return listings.map((listing) => {
    const check = byId.get(listing.id)
    return check ? { ...listing, check } : listing
  })
}
