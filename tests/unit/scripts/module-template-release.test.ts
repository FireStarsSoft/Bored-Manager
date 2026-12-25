import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * The script is the last gate before a module release is published, and every
 * module repository runs a copy of it. Their CI only ever shows the path that
 * passes, so what it refuses is stated here, beside its source.
 */
const script = resolve(__dirname, '../../../docs/module-template/scripts/release-module.mjs')

let temp: TestTempDir
let repo: string

beforeEach(() => {
  temp = createTestTempDir('module-release')
  repo = temp.path
  for (const folder of ['scripts', 'demo', 'dist']) mkdirSync(join(repo, folder))
  cpSync(script, join(repo, 'scripts', 'release-module.mjs'))
  writeFileSync(join(repo, 'package.json'), '{"boredManager":{"moduleId":"demo"}}')
  writeFileSync(join(repo, 'demo', 'module.json'), '{"version":"1.2.3"}')
  writeFileSync(join(repo, 'dist', 'demo-1.2.3.zip'), 'zip')
  const sha256 = createHash('sha256').update('zip').digest('hex')
  writeFileSync(join(repo, 'dist', 'demo-1.2.3.zip.sha256'), `${sha256}  demo-1.2.3.zip\n`)
})

afterEach(() => temp.cleanup())

function run(...args: string[]) {
  const { status, stderr } = spawnSync(process.execPath, [join(repo, 'scripts', 'release-module.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REPOSITORY: 'owner/name' }
  })
  return { status, stderr }
}

/** Exit 1 alone would also be a crash; the message says which rule refused. */
const refusal = (message: string) => ({ status: 1, stderr: expect.stringContaining(`ERROR: ${message}`) })

describe('docs/module-template/scripts/release-module.mjs', () => {
  it('accepts only the tag of the version in module.json', () => {
    expect(run('tag', 'v1.2.3')).toEqual({ status: 0, stderr: '' })
    expect(run('tag', 'v1.2.4')).toEqual(refusal('tag v1.2.4 does not match demo/module.json version 1.2.3'))
    expect(run('tag', '1.2.3')).toEqual(refusal('tag 1.2.3 does not match'))
  }, 60_000)

  it('writes the notes for one zip with the right hash', () => {
    const notes = join(repo, 'notes.md')
    expect(run('notes', notes)).toEqual({ status: 0, stderr: '' })
    const text = readFileSync(notes, 'utf8')
    expect(text).toContain('`owner/name`')
    expect(text).toContain(createHash('sha256').update('zip').digest('hex'))
  }, 60_000)

  it('refuses any other content of dist/', () => {
    const notes = join(repo, 'notes.md')
    const zip = join(repo, 'dist', 'demo-1.2.3.zip')
    writeFileSync(zip, 'other')
    expect(run('notes', notes)).toEqual(refusal('demo-1.2.3.zip.sha256 does not match demo-1.2.3.zip'))
    writeFileSync(join(repo, 'dist', 'demo-1.2.4.zip'), 'zip')
    expect(run('notes', notes)).toEqual(refusal('expected exactly demo-1.2.3.zip in dist/, got demo-1.2.'))
    rmSync(zip)
    expect(run('notes', notes)).toEqual(refusal('expected exactly demo-1.2.3.zip in dist/, got demo-1.2.4.zip'))
    rmSync(join(repo, 'dist'), { recursive: true })
    expect(run('notes', notes)).toEqual(refusal('expected exactly demo-1.2.3.zip in dist/, got nothing'))
  }, 60_000)

  it('stops when package.json names no module', () => {
    writeFileSync(join(repo, 'package.json'), '{}')
    expect(run('tag', 'v1.2.3')).toEqual(refusal('package.json has no boredManager.moduleId.'))
  }, 60_000)
})
