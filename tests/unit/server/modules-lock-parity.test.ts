import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { moduleFolderHash } from '../../../server/services/modules-host'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * modules.lock.json is written by scripts/modules-lock.mjs and verified at
 * runtime by moduleFolderHash(). If the two ever hash the same folder
 * differently, every shipped module reads as 'modified' on a first start and
 * the host refuses to activate it unless BM_DEV=1.
 *
 * The folder built here is deliberately awkward: a text file with CRLF endings
 * and a binary file with 0x0d in the middle of it. Both used to be mangled by
 * the script (it dropped CR bytes) and never by the host.
 *
 * The script's folderHash() is called in a child `node` rather than imported:
 * scripts/*.mjs open with a shebang, which vitest's module loader rejects
 * ("SyntaxError: Invalid or unexpected token"). Running the real file is worth
 * the process - a copy of the algorithm here could drift from the one that
 * actually writes the lock, which is the very thing this test exists to catch.
 */

const scriptPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts/modules-lock.mjs')

/** The hash `node scripts/modules-lock.mjs` would record for this folder. */
function lockScriptHash(dir: string): string {
  const source = [
    `const { folderHash } = await import(${JSON.stringify(pathToFileURL(scriptPath).href)})`,
    'process.stdout.write(folderHash(process.env.BM_TEST_HASH_DIR))'
  ].join('\n')
  return execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8',
    env: { ...process.env, BM_TEST_HASH_DIR: dir }
  }).trim()
}

let temp: TestTempDir | null = null

afterEach(() => {
  temp?.cleanup()
  temp = null
})

function buildModule(): string {
  temp = createTestTempDir('modules-lock-parity')
  const dir = join(temp.path, 'demo')
  mkdirSync(join(dir, 'main'), { recursive: true })
  mkdirSync(join(dir, '.dist'), { recursive: true })
  writeFileSync(join(dir, 'module.json'), '{\r\n  "id": "demo",\r\n  "version": "1.0.0"\r\n}\r\n')
  writeFileSync(join(dir, 'main', 'index.ts'), 'export const a = 1\r\nexport const b = 2\r\n')
  // A lone CR, not part of a line ending - nothing may "normalise" this away.
  writeFileSync(join(dir, 'main', 'icon.bin'), Buffer.from([0x00, 0x0d, 0xff, 0x0d, 0x0a, 0x7f]))
  // Build output: neither side hashes it.
  writeFileSync(join(dir, '.dist', 'main.mjs'), 'ignored\r\n')
  return dir
}

/** What the script used to do, kept only to prove the difference is real. */
function crStrippedHash(dir: string): string {
  const files: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.dist') continue
      const path = join(current, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) files.push(relative(dir, path).split(sep).join('/'))
    }
  }
  walk(dir)
  const hash = createHash('sha256')
  for (const rel of files.sort()) {
    hash.update(rel)
    hash.update('\0')
    const buf = readFileSync(join(dir, rel))
    hash.update(buf.includes(0x0d) ? Buffer.from(buf.filter((b) => b !== 0x0d)) : buf)
  }
  return hash.digest('hex')
}

describe('modules.lock.json hash parity', () => {
  it('hashes a CRLF module folder exactly like the host does', () => {
    const dir = buildModule()
    expect(lockScriptHash(dir)).toBe(moduleFolderHash(dir))
  })

  it('does not normalise CR bytes away', () => {
    const dir = buildModule()
    expect(moduleFolderHash(dir)).not.toBe(crStrippedHash(dir))
    expect(lockScriptHash(dir)).not.toBe(crStrippedHash(dir))
  })

  it('agrees with the host that a changed file is a different module', () => {
    const dir = buildModule()
    const before = moduleFolderHash(dir)
    writeFileSync(join(dir, 'main', 'index.ts'), 'export const a = 1\r\nexport const b = 3\r\n')
    expect(moduleFolderHash(dir)).not.toBe(before)
    expect(lockScriptHash(dir)).toBe(moduleFolderHash(dir))
  })

  it('ignores .dist/ on both sides', () => {
    const dir = buildModule()
    const before = moduleFolderHash(dir)
    writeFileSync(join(dir, '.dist', 'main.mjs'), 'rebuilt at runtime\r\n')
    expect(moduleFolderHash(dir)).toBe(before)
    expect(lockScriptHash(dir)).toBe(before)
  })
})
