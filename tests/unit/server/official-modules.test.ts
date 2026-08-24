import { describe, expect, it } from 'vitest'
import type { OfficialModuleEntry, RegistryEntry } from '@shared/modules'
import { MODULE_ID_PATTERN, OFFICIAL_MODULES, RESERVED_MODULE_IDS } from '@shared/modules'
import { attachChecks, mergeListings } from '../../../server/services/official-modules'
import { isGithubRepoName } from '../../../server/services/github'
import lock from '../../../modules/modules.lock.json'

/**
 * The built-in list and the community catalog say different things, and the
 * merge is where confusing the two would start. `mergeListings` is a pure
 * function precisely so this can be checked without a network anywhere near
 * it.
 */

const official: OfficialModuleEntry = {
  id: 'gpu',
  name: 'GPU',
  description: 'Built-in blurb',
  author: 'Bored Manager',
  repo: 'owner/gpu-repo',
  homepage: 'https://github.com/owner/gpu-repo'
}

function reviewed(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id: 'gpu',
    name: 'GPU from the catalog',
    description: 'Catalog blurb',
    author: 'Reviewer',
    version: '2.3.7',
    download: 'https://github.com/owner/gpu-repo/releases/download/v2.3.7/gpu-2.3.7.zip',
    sha256: 'a'.repeat(64),
    verifiedAt: '2026-08-25',
    ...overrides
  }
}

describe('merging the built-in list with the catalog', () => {
  it('offers a built-in module on its own, with no reviewed archive behind it', () => {
    const [listing] = mergeListings([official], [])
    expect(listing).toMatchObject({
      id: 'gpu',
      origin: 'official',
      repo: 'owner/gpu-repo',
      description: 'Built-in blurb'
    })
    expect(listing?.reviewed).toBeUndefined()
  })

  it('lets the catalog restate a built-in module without losing where it lives', () => {
    const [listing] = mergeListings([official], [reviewed()])
    expect(listing).toMatchObject({
      origin: 'both',
      name: 'GPU from the catalog',
      description: 'Catalog blurb',
      // The catalog entry names no repo, so the compiled-in one still answers
      // "where do I ask about updates".
      repo: 'owner/gpu-repo'
    })
    expect(listing?.reviewed).toMatchObject({ version: '2.3.7' })
  })

  it('falls back to the built-in wording when the catalog leaves a field empty', () => {
    const [listing] = mergeListings([official], [reviewed({ description: '', author: '   ' })])
    expect(listing).toMatchObject({ description: 'Built-in blurb', author: 'Bored Manager' })
  })

  it('prefers the repository the catalog names over the compiled-in one', () => {
    const [listing] = mergeListings([official], [reviewed({ repo: 'someone/fork' })])
    expect(listing?.repo).toBe('someone/fork')
  })

  it('keeps catalog-only modules, after the built-in ones', () => {
    const listings = mergeListings([official], [reviewed({ id: 'hello', name: 'Hello' })])
    expect(listings.map((l) => l.id)).toEqual(['gpu', 'hello'])
    expect(listings[1]).toMatchObject({ origin: 'catalog' })
  })

  it('never grows a second row for one id, however many lists name it', () => {
    const listings = mergeListings(
      [official, official],
      [reviewed(), reviewed({ version: '9.9.9' })],
      [{ id: 'gpu', name: 'GPU', description: '', author: '', repo: 'owner/gpu-repo' }]
    )
    expect(listings).toHaveLength(1)
    // The catalog's own last-one-wins rule, matching how the installer
    // resolves a duplicated id.
    expect(listings[0]?.reviewed?.version).toBe('9.9.9')
  })
})

describe('what an installed module contributes', () => {
  it('asks the fork a user actually installed, not the upstream repository', () => {
    const [listing] = mergeListings(
      [official],
      [],
      [{ id: 'gpu', name: 'GPU', description: '', author: '', repo: 'someone/my-gpu' }]
    )
    // Offering the upstream release here would quietly replace their fork with
    // a different module under the same id.
    expect(listing?.repo).toBe('someone/my-gpu')
  })

  it('lists an installed module neither list knows, so it can still be updated', () => {
    const listings = mergeListings(
      [official],
      [],
      [{ id: 'thing', name: 'Thing', description: 'A find', author: 'Someone', repo: 'someone/thing' }]
    )
    expect(listings.map((l) => l.id)).toEqual(['gpu', 'thing'])
    expect(listings[1]).toMatchObject({ origin: 'installed', repo: 'someone/thing' })
  })

  it('leaves out an installed module that remembers no repository', () => {
    const listings = mergeListings(
      [],
      [],
      [{ id: 'from-a-file', name: 'Zip', description: '', author: '' }]
    )
    // There is nowhere to ask, so there is nothing to offer - the manual URL
    // box is what that module still has.
    expect(listings).toEqual([])
  })
})

describe('hanging repository answers on their modules', () => {
  it('matches a check to its module and leaves the others alone', () => {
    const listings = mergeListings([official], [reviewed({ id: 'hello' })])
    const withChecks = attachChecks(listings, [
      {
        id: 'gpu',
        repo: 'owner/gpu-repo',
        latestVersion: '2.3.7',
        installedVersion: null,
        fromRelease: true,
        action: 'install',
        checkedAt: 1
      }
    ])
    expect(withChecks[0]?.check?.action).toBe('install')
    expect(withChecks[1]?.check).toBeUndefined()
  })
})

describe('the built-in list itself', () => {
  it('names every module with an id the app would accept', () => {
    for (const entry of OFFICIAL_MODULES) {
      expect(MODULE_ID_PATTERN.test(entry.id), entry.id).toBe(true)
      expect(RESERVED_MODULE_IDS as readonly string[]).not.toContain(entry.id)
    }
  })

  it('names a real GitHub repository for every module', () => {
    for (const entry of OFFICIAL_MODULES) {
      expect(isGithubRepoName(entry.repo), entry.repo).toBe(true)
      expect(entry.name.trim()).not.toBe('')
      expect(entry.description.trim()).not.toBe('')
    }
  })

  it('claims each id exactly once', () => {
    const ids = OFFICIAL_MODULES.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('offers nothing the app already ships, bar the ones on their way out', () => {
    // A module the app both bundles and offers from a repository has two
    // sources of truth for one folder, releasing on different days. Every id
    // in the built-in list should end up out of the lock file.
    //
    // These four are mid-move: their repositories exist, the app still ships
    // the folders, and the release that stops shipping them takes them out of
    // the lock. The first loop is what keeps this honest - dropping a module
    // from the lock fails this test until its id is deleted from `movingOut`
    // too, so the rule below gets stricter instead of quietly staying put.
    const movingOut = ['bmc', 'container', 'gpu', 'service-fleet']
    const bundled = Object.keys(lock.modules)
    for (const id of movingOut) {
      expect(bundled, `"${id}" has left the lock - drop it from movingOut`).toContain(id)
    }
    for (const entry of OFFICIAL_MODULES) {
      if (movingOut.includes(entry.id)) continue
      expect(bundled, `${entry.id} is still bundled with the app`).not.toContain(entry.id)
    }
  })
})
