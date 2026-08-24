import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Every check the installer can put in the result panel has to be in the table
 * in MODULE-RULESET.md.
 *
 * That table is what somebody reads when an install stops with a line they
 * have not seen before, so a check that exists only in the code is a dead end
 * exactly when it matters. Three of them had drifted out of the docs this way
 * (`validator`, `tree-digest`, `compiled-output`) - all error-path checks,
 * which are the least likely to be noticed and the most likely to be looked
 * up.
 *
 * The ids are read out of the source rather than imported: they live in object
 * literals pushed onto a result, not in an exported list, and inventing an
 * export just so a test can see them would be the test shaping the code.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const installerFile = join(root, 'server', 'services', 'module-installer.ts')
const rulesetFile = join(root, 'docs', 'MODULE-RULESET.md')

/** Check ids in the installer: `id: 'x'` immediately followed by its level. */
function installerCheckIds(): Set<string> {
  const source = readFileSync(installerFile, 'utf8')
  const ids = new Set<string>()
  for (const match of source.matchAll(/id: '([A-Za-z-]+)',\s*level:/g)) ids.add(match[1])
  return ids
}

/** The rows of the "checks the installer runs" table, by check id. */
function documentedCheckIds(): Set<string> {
  const lines = readFileSync(rulesetFile, 'utf8').split(/\r?\n/)
  const start = lines.findIndex((line) => line.startsWith('| Check id |'))
  expect(start, 'the check table is still in MODULE-RULESET.md').toBeGreaterThan(-1)
  const ids = new Set<string>()
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('|')) break
    const match = /^\|\s*`([A-Za-z-]+)`\s*\|/.exec(line)
    if (match) ids.add(match[1])
  }
  return ids
}

describe('the installer checks the docs describe', () => {
  it('is every check the installer can report, and nothing else', () => {
    const inCode = installerCheckIds()
    const inDocs = documentedCheckIds()

    // Guard the extraction itself: a rename that broke the regex would
    // otherwise make both sets empty and the comparison vacuously true.
    expect(inCode.size).toBeGreaterThan(10)

    expect([...inCode].sort()).toEqual([...inDocs].sort())
  })
})
