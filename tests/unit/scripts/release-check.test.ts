import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  consumerProblems,
  moduleFolders,
  uncheckedModules,
  versionProblems,
  type ReleaseFacts
} from '../../../scripts/release-rules'
import { OFFICIAL_MODULES } from '../../../shared/modules'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const root = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

const facts: ReleaseFacts = {
  packageJson: { version: '1.2.3' },
  packageLock: { version: '1.2.3', packages: { '': { version: '1.2.3' } } },
  changelog: '# Changelog\r\n\r\n## 1.2.3 — Unreleased\r\n\r\n- A change.\r\n\r\n## 1.2.2\r\n'
}

describe('the version a release carries', () => {
  it('accepts one version everywhere, with and without a tag', () => {
    expect(versionProblems(facts)).toEqual([])
    expect(versionProblems({ ...facts, tag: 'v1.2.3' })).toEqual([])
  })

  it('refuses a package-lock.json left behind, in either of its two places', () => {
    const top = { ...facts.packageLock, version: '1.2.2' }
    const rootPackage = { ...facts.packageLock, packages: { '': { version: '1.2.2' } } }
    for (const packageLock of [top, rootPackage, {}]) {
      expect(versionProblems({ ...facts, packageLock })).toEqual([
        expect.stringContaining('package-lock.json')
      ])
    }
  })

  it('refuses a changelog without an entry for exactly this version', () => {
    for (const changelog of ['## 1.2.2\n', '## 1.2.30\n', '### 1.2.3\n', 'Notes for 1.2.3\n']) {
      expect(versionProblems({ ...facts, changelog })).toEqual([
        expect.stringContaining('CHANGELOGS.MD')
      ])
    }
  })

  it('refuses a tag for another version', () => {
    expect(versionProblems({ ...facts, tag: 'v1.2.4' })).toEqual([
      expect.stringContaining('the tag is v1.2.4')
    ])
  })

  it('takes the tag of a release run from the environment', () => {
    const run = spawnSync(
      process.execPath,
      ['--import', 'tsx', join(root, 'scripts', 'release-check.mjs'), '--only', 'versions'],
      { cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.0.0' } }
    )
    expect(run.stderr).toContain('the tag is v0.0.0')
    expect(run.status).toBe(1)
  }, 60_000)
})

describe('finding the module repositories', () => {
  let temp: TestTempDir
  beforeEach(() => {
    temp = createTestTempDir('release-check')
  })
  afterEach(() => temp.cleanup())

  function addModule(...path: string[]): string {
    const folder = join(temp.path, ...path)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'module.json'), '{}')
    return folder
  }

  it('takes a module, its repository, or a folder of repositories', () => {
    const disk = addModule('Disk', 'disk')
    const gpu = addModule('GPU', 'gpu')
    addModule('Disk', 'node_modules', 'other')
    addModule('GPU', '.dist')
    expect(moduleFolders(temp.path).sort()).toEqual([disk, gpu])
    expect(moduleFolders(join(temp.path, 'Disk'))).toEqual([disk])
    expect(moduleFolders(disk)).toEqual([disk])
  })

  it('finds nothing in a folder without modules', () => {
    expect(moduleFolders(temp.path)).toEqual([])
  })
})

describe('the first-party modules a run did not check', () => {
  const official = OFFICIAL_MODULES.map((entry) => entry.id)

  it('names Services too, which OFFICIAL_MODULES leaves out', () => {
    expect(uncheckedModules(['hello', ...official])).toEqual(['service-fleet'])
    expect(uncheckedModules([])).toEqual([...official, 'service-fleet'])
  })

  it('names none when all of them were checked', () => {
    expect(uncheckedModules(['service-fleet', ...official])).toEqual([])
  })
})

describe('why the consumer check failed', () => {
  const noLog = (): string => {
    throw new Error('no type errors to read')
  }

  it('says what stopped the check before it reached a module', () => {
    expect(consumerProblems({ error: 'tsconfig.node.json: bad target', modules: [] }, noLog)).toEqual([
      'tsconfig.node.json: bad target'
    ])
  })

  it('says that a file changed during the check', () => {
    const modules = [{ typecheck: true, specs: [] }]
    expect(consumerProblems({ sourceUnchanged: false, modules }, noLog)).toEqual([
      expect.stringContaining('changed during the check')
    ])
    expect(consumerProblems({ sourceUnchanged: true, modules }, noLog)).toEqual([])
  })

  it('gives the type errors and the spec problems of each module', () => {
    const modules = [
      { typecheck: true, specs: [{ file: 'a.json', problems: [] }] },
      { typecheck: false, specs: [{ file: 'b.json', problems: ['one', 'two'] }] }
    ]
    expect(consumerProblems({ modules }, (index) => `types of ${index}`)).toEqual([
      'types of 1',
      'b.json: one',
      'b.json: two'
    ])
  })
})

/** The gates are listed in scripts/release-check.mjs and nowhere else. */
describe('one list of release gates', () => {
  const gate = /npm (?:test|run (?!release:check\b)[\w:]+)|scripts\/(?:package|verify-\w+)\.sh/g

  it.each(['.github/workflows/ci.yml', '.github/workflows/release.yml'])('%s', (path) => {
    const commands = read(path).split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n')
    // The whole command: with --only it passes after the gates it names.
    expect(commands).toMatch(/^ +- run: npm run release:check$/m)
    expect(commands.match(gate) ?? []).toEqual([])
  })

  it('the commands docs/RELEASE.md gives for releasing the app', () => {
    const section = /\n## 2\. [\s\S]*?(?=\n## 3\. )/.exec(read('docs/RELEASE.md'))?.[0] ?? ''
    const commands = (section.match(/```bash[\s\S]*?```/g) ?? []).join('\n')
    expect(commands).toContain('npm run release:check')
    expect(commands.match(gate) ?? []).toEqual([])
  })
})
