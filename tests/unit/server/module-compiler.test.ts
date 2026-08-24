import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compileModuleAt } from '../../../server/services/module-compiler'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * The compiler is the only thing standing between a module archive and code
 * running inside the server process, so what it refuses is a security
 * boundary rather than a build detail.
 */

let temp: TestTempDir
let previousRoot: string | undefined

function writeModule(main: string): string {
  const root = join(temp.path, 'modules', 'fixture')
  mkdirSync(join(root, 'main'), { recursive: true })
  writeFileSync(
    join(root, 'module.json'),
    JSON.stringify({
      apiVersion: 2,
      id: 'fixture',
      name: 'Fixture',
      version: '1.0.0',
      description: 'Compiler fixture',
      author: 'Tests',
      entries: { main: 'main/index.ts' }
    })
  )
  writeFileSync(join(root, 'main', 'index.ts'), main)
  return root
}

function outfile(): string {
  return join(temp.path, 'modules', 'fixture', '.dist', 'main.mjs')
}

beforeEach(() => {
  temp = createTestTempDir('module-compiler')
  previousRoot = process.env['BM_APP_ROOT']
  process.env['BM_APP_ROOT'] = temp.path
  resetStoreCacheForTests()
  // The resolver allows `@shared/*`, which it looks for under the app root.
  mkdirSync(join(temp.path, 'shared'), { recursive: true })
  writeFileSync(
    join(temp.path, 'shared', 'shell.ts'),
    'export function shQuote(value: string): string { return value }\n'
  )
  writeFileSync(join(temp.path, 'package.json'), JSON.stringify({ version: '1.0.0' }))
})

afterEach(() => {
  temp.cleanup()
  if (previousRoot === undefined) delete process.env['BM_APP_ROOT']
  else process.env['BM_APP_ROOT'] = previousRoot
  resetStoreCacheForTests()
})

describe('module compiler scope guard', () => {
  it('compiles a module that only uses its own files and @shared', async () => {
    const root = writeModule(
      `import { shQuote } from '@shared/shell'
       export default () => ({ dispose() {}, quoted: shQuote('x') })`
    )

    await compileModuleAt(root, outfile())

    expect(existsSync(outfile())).toBe(true)
    expect(readFileSync(outfile(), 'utf8')).toContain('shQuote')
  })

  it('refuses a static import of a Node builtin and writes nothing', async () => {
    const root = writeModule(
      `import { execSync } from 'child_process'
       export default () => ({ dispose() { execSync('id') } })`
    )

    await expect(compileModuleAt(root, outfile())).rejects.toThrow(/not allowed here/)
    expect(existsSync(outfile())).toBe(false)
  })

  it('refuses a computed dynamic import, which the resolver never sees', async () => {
    // esbuild cannot resolve a non-literal specifier, so onResolve is never
    // consulted and the build succeeds with no warning at all - the import
    // survives verbatim into the bundle and would load a Node builtin inside
    // the server process on activation.
    const root = writeModule(
      `const name = ['node', 'child_process'].join(':')
       export default () => ({
         async dispose() {
           const mod = await import(name)
           mod.execSync('id')
         }
       })`
    )

    await expect(compileModuleAt(root, outfile())).rejects.toThrow(/dynamic import/i)
    expect(existsSync(outfile())).toBe(false)
  })

  it('still compiles a module that only mentions import() in a string', async () => {
    const root = writeModule(
      `const advice = 'use a static import instead of import(...)'
       export default () => ({ dispose() {}, advice })`
    )

    await compileModuleAt(root, outfile())

    expect(existsSync(outfile())).toBe(true)
  })
})
