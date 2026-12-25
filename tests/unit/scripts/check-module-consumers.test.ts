import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const root = resolve(__dirname, '../../..')
const example = join(root, 'docs', 'examples', 'hello')

let temp: TestTempDir
let out: string

beforeEach(() => {
  temp = createTestTempDir('module-consumers')
  out = join(temp.path, 'result')
})

afterEach(() => temp.cleanup())

function check(...modules: string[]) {
  const args = ['--import', 'tsx', join(root, 'scripts', 'check-module-consumers.mjs')]
  const run = spawnSync(
    process.execPath,
    [...args, ...modules.flatMap((folder) => ['--module', folder]), '--out', out],
    { cwd: root, encoding: 'utf8' }
  )
  const file = join(out, 'result.json')
  return { status: run.status, stderr: run.stderr, result: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null }
}

/** The example module with one more line at the end of main/index.ts. */
function exampleWith(line: string): string {
  const folder = join(temp.path, 'hello')
  cpSync(example, folder, { recursive: true })
  const main = join(folder, 'main', 'index.ts')
  writeFileSync(main, `${readFileSync(main, 'utf8')}\n${line}\n`)
  return folder
}

describe('scripts/check-module-consumers.mjs', () => {
  it('passes a module that fits the SDK', () => {
    const { status, result } = check(example)
    expect(result.modules).toMatchObject([{ id: 'hello', passed: true, typecheck: true, compile: true }])
    expect(result.modules[0].specs).toHaveLength(3)
    expect(result.complete).toBe(true)
    expect(status).toBe(0)
  }, 60_000)

  it('fails a module that breaks a rule of tsconfig.node.json', () => {
    // An unused local is an error only because that file says so.
    const { status, result } = check(exampleWith('const unused = 1'))
    expect(result.modules).toMatchObject([{ id: 'hello', passed: false, typecheck: false }])
    expect(readFileSync(join(out, '0-types.log'), 'utf8')).toContain('TS6133')
    expect(Object.keys(result.inputs)).toContain(join(root, 'tsconfig.node.json'))
    expect(result.complete).toBe(false)
    expect(status).toBe(1)
  }, 60_000)

  it('has no compiler options of its own', () => {
    const script = readFileSync(join(root, 'scripts', 'check-module-consumers.mjs'), 'utf8')
    expect(script).toContain('const options = compilerOptions()')
    expect(script).not.toMatch(/ScriptTarget|noUnusedLocals/)
  })

  it('refuses to run on no module at all', () => {
    const { status, stderr, result } = check()
    expect(stderr).toContain('--module and --out required')
    expect(result).toBeNull()
    expect(status).not.toBe(0)
  }, 60_000)
})
