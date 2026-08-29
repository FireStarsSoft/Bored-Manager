import { describe, expect, it } from 'vitest'
import {
  OFFICIAL_MODULES,
  OFFICIAL_MODULE_OWNERS,
  isOfficialModuleRepo
} from '@shared/modules'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

describe('isOfficialModuleRepo', () => {
  it('accepts a repository under a first-party owner', () => {
    expect(isOfficialModuleRepo('FireStarsSoft/Bored-Manager-Services')).toBe(true)
  })

  it('ignores the case of the owner, because GitHub does', () => {
    expect(isOfficialModuleRepo('firestarssoft/Bored-Manager-Services')).toBe(true)
    expect(isOfficialModuleRepo('FIRESTARSSOFT/anything')).toBe(true)
  })

  it('rejects anybody else, including a lookalike owner', () => {
    expect(isOfficialModuleRepo('someone/Bored-Manager-Services')).toBe(false)
    // The owner is matched whole. A name that merely starts with ours is not
    // ours, and this is the case an attacker would actually register.
    expect(isOfficialModuleRepo('FireStarsSoftware/Bored-Manager-Services')).toBe(false)
    expect(isOfficialModuleRepo('NotFireStarsSoft/x')).toBe(false)
  })

  it('rejects anything that is not an owner/repo string', () => {
    expect(isOfficialModuleRepo(undefined)).toBe(false)
    expect(isOfficialModuleRepo(null)).toBe(false)
    expect(isOfficialModuleRepo('')).toBe(false)
    expect(isOfficialModuleRepo('   ')).toBe(false)
    expect(isOfficialModuleRepo('/leading-slash')).toBe(false)
  })

  it('covers every module still in the built-in list', () => {
    for (const entry of OFFICIAL_MODULES) {
      expect(isOfficialModuleRepo(entry.repo)).toBe(true)
    }
    expect(OFFICIAL_MODULE_OWNERS.length).toBeGreaterThan(0)
  })
})

describe('Services is off both lists, on purpose', () => {
  it('is not in the compiled-in built-in list', () => {
    expect(OFFICIAL_MODULES.some((entry) => entry.id === 'service-fleet')).toBe(false)
  })

  it('is not in the community catalog either', () => {
    // Removing it from OFFICIAL_MODULES alone would not have taken it off the
    // page: mergeListings folds catalog entries into the same list, so an
    // entry here would keep offering it.
    const catalog = JSON.parse(
      readFileSync(join(root, 'registry', 'modules.json'), 'utf8')
    ) as { modules: Array<{ id: string }> }
    expect(catalog.modules.some((entry) => entry.id === 'service-fleet')).toBe(false)
  })

  it('is still reachable as a first-party repository', () => {
    expect(isOfficialModuleRepo('FireStarsSoft/Bored-Manager-Services')).toBe(true)
  })
})
