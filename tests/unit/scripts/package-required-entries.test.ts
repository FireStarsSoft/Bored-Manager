import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REQUIRED_UPDATE_ENTRIES } from '../../../server/services/update-archive'

const PACKAGE_SCRIPT = join(__dirname, '../../../scripts/package.sh')

/** scripts/package.sh has no importable exports, so its REQUIRED_ENTRIES array is read as text. */
function packageRequiredEntries(): string[] {
  const script = readFileSync(PACKAGE_SCRIPT, 'utf8')
  const match = script.match(/\nREQUIRED_ENTRIES=\(([\s\S]*?)\)/)
  if (!match) throw new Error('scripts/package.sh has no REQUIRED_ENTRIES array')
  return match[1].split(/\s+/).map((entry) => entry.trim()).filter(Boolean)
}

describe('the two REQUIRED-entries lists (docs/MAINTENANCE.md)', () => {
  it("package.sh's REQUIRED_ENTRIES is a superset of the in-app updater's REQUIRED_UPDATE_ENTRIES", () => {
    const packaged = new Set(packageRequiredEntries())
    const missing = REQUIRED_UPDATE_ENTRIES.map((entry) => entry.path).filter(
      (path) => !packaged.has(path)
    )
    expect(missing).toEqual([])
  })
})
