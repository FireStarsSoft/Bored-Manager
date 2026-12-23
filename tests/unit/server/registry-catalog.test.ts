import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REGISTRY_VERSION } from '@shared/modules'
import { catalogProblems } from '../../../scripts/catalog-rules'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const root = resolve(__dirname, '../../..')
const readJson = (path: string) => JSON.parse(readFileSync(join(root, path), 'utf8'))
const appVersion: string = readJson('package.json').version
const catalog = readJson('registry/modules.json')

const releases = 'https://github.com/FireStarsSoft/Bored-Manager-Disk/releases/download'
const valid = {
  id: 'disk',
  name: 'Disk',
  description: 'Fixture',
  author: 'Tests',
  homepage: 'https://github.com/FireStarsSoft/Bored-Manager-Disk',
  repo: 'FireStarsSoft/Bored-Manager-Disk',
  version: '2.1.2',
  minAppVersion: '0.4.0',
  download: `${releases}/v2.1.2/disk-2.1.2.zip`,
  sha256: 'a'.repeat(64),
  verifiedAt: '2026-08-29'
}

let temp: TestTempDir

beforeEach(() => {
  temp = createTestTempDir('registry-catalog')
  vi.stubEnv('BM_APP_ROOT', temp.path)
  resetStoreCacheForTests()
})

afterEach(() => {
  temp.cleanup()
  resetStoreCacheForTests()
})

/** Through JSON, as in the file: a field set to undefined is a field left out. */
function problemsOf(...entries: unknown[]): Promise<string[]> {
  const file = JSON.stringify({ registryVersion: REGISTRY_VERSION, modules: entries })
  return catalogProblems(JSON.parse(file), appVersion)
}

describe('registry/modules.json', () => {
  it('meets every rule', async () => {
    expect(catalog.modules).not.toHaveLength(0)
    expect(await catalogProblems(catalog, appVersion)).toEqual([])
  })
})

describe('the catalog rules', () => {
  it('accept a valid entry, with or without a repo, up to the app version itself', async () => {
    expect(await problemsOf(valid)).toEqual([])
    expect(
      await problemsOf({
        ...valid,
        repo: undefined,
        minAppVersion: appVersion,
        download: `${releases}/v0.1.0/disk-2.1.2.zip`
      })
    ).toEqual([])
  })

  const parser = /the app drops this entry or changes a field/
  const url = /download is not a plain GitHub release asset URL/
  it.each<[string, Record<string, unknown>, RegExp]>([
    ['an id the app refuses', { id: 'Disk', download: `${releases}/v2.1.2/Disk-2.1.2.zip` }, parser],
    ['a malformed repo', { repo: 'https://github.com/x/y' }, parser],
    ['a malformed minAppVersion', { minAppVersion: '0.4' }, parser],
    ['a missing author', { author: undefined }, parser],
    ['a field the app does not know', { note: 'x' }, parser],
    [
      'service-fleet',
      { id: 'service-fleet', download: `${releases}/v2.1.2/service-fleet-2.1.2.zip` },
      /service-fleet is left out/
    ],
    ['a short sha256', { sha256: 'a'.repeat(63) }, /sha256 is not/],
    ['an uppercase sha256', { sha256: 'A'.repeat(64) }, /sha256 is not/],
    ['a day that does not exist', { verifiedAt: '2026-02-30' }, /verifiedAt is not/],
    ['a month that does not exist', { verifiedAt: '2026-13-01' }, /verifiedAt is not/],
    ['a date without a day', { verifiedAt: '2026-08' }, /verifiedAt is not/],
    ['another date format', { verifiedAt: '29/08/2026' }, /verifiedAt is not/],
    ['http', { download: valid.download.replace('https:', 'http:') }, url],
    ['another host', { download: valid.download.replace('github.com', 'github.example') }, url],
    ['a query', { download: `${valid.download}?raw=1` }, url],
    ['credentials', { download: valid.download.replace('//', '//user:pass@') }, url],
    ['a path that resolves elsewhere', { download: valid.download.replace('Bored-Manager-Disk', '..') }, url],
    ['a source archive', { download: `${valid.homepage}/archive/refs/tags/v2.1.2.zip` }, url],
    [
      'an owner that is not first-party',
      { repo: undefined, download: valid.download.replace('FireStarsSoft', 'somebody') },
      /owner "somebody" is not first-party/
    ],
    ['the file of another version', { version: '2.1.3' }, /download must end in disk-2\.1\.3\.zip/],
    ['the file of another module', { id: 'network' }, /download must end in network-2\.1\.2\.zip/],
    ['another repository', { repo: 'FireStarsSoft/Bored-Manager-GPU' }, /repo and download name different/],
    ['no minAppVersion', { minAppVersion: undefined }, /minAppVersion is missing/],
    ['a minAppVersion above the app', { minAppVersion: '999.0.0' }, /minAppVersion is above/]
  ])('refuse %s', async (_name, change, problem) => {
    expect(await problemsOf({ ...valid, ...change })).toContainEqual(expect.stringMatching(problem))
  })

  it('refuse an id used twice', async () => {
    expect(await problemsOf(valid, valid)).toEqual([expect.stringMatching(/id is used twice/)])
  })

  it('refuse a catalog version the app does not speak', async () => {
    const problems = await catalogProblems({ registryVersion: 2, modules: [valid] }, appVersion)
    expect(problems).toEqual([expect.stringMatching(parser)])
  })
})

describe('scripts/catalog-entry.mjs', { timeout: 60_000 }, () => {
  const assetUrl =
    'https://github.com/FireStarsSoft/Bored-Manager/releases/download/v0.1.0/hello-2.0.0.zip'

  function run(...args: string[]) {
    return spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' })
  }

  function catalogEntry(...args: string[]) {
    return run('--import', 'tsx', 'scripts/catalog-entry.mjs', ...args)
  }

  function packHello(): string {
    const packed = run('scripts/package-module.mjs', 'docs/examples/hello', temp.path)
    expect(packed.status, packed.stderr).toBe(0)
    return join(temp.path, 'hello-2.0.0.zip')
  }

  it('prints the entry of a packed module, in the field order of the catalog', () => {
    const archive = packHello()
    const manifest = readJson('docs/examples/hello/module.json')

    const result = catalogEntry(archive, '--url', assetUrl, '--date', '2026-08-14')
    expect(result.status, result.stderr).toBe(0)
    const entry = JSON.parse(result.stdout)
    expect(entry).toEqual({
      id: 'hello',
      name: manifest.name,
      description: manifest.description,
      author: manifest.author,
      homepage: 'https://github.com/FireStarsSoft/Bored-Manager',
      repo: 'FireStarsSoft/Bored-Manager',
      version: '2.0.0',
      minAppVersion: manifest.minAppVersion,
      download: assetUrl,
      sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'),
      verifiedAt: '2026-08-14'
    })
    expect(Object.keys(entry)).toEqual(Object.keys(catalog.modules[0]))
  })

  it('dates the entry today when no date is given', () => {
    const today = () => new Date().toLocaleDateString('sv-SE')
    const before = today()
    const result = catalogEntry(packHello(), '--url', assetUrl)
    expect([before, today()]).toContain(JSON.parse(result.stdout).verifiedAt)
  })

  it('prints no entry when the URL names another file', () => {
    const result = catalogEntry(packHello(), '--url', assetUrl.replace('2.0.0', '2.0.1'))
    expect(result).toMatchObject({ status: 1, stdout: '' })
    expect(result.stderr).toMatch(/download must end in hello-2\.0\.0\.zip/)
  })

  it('prints no entry for an archive without a manifest', () => {
    const archive = packHello()
    const bytes = readFileSync(archive, 'latin1').replaceAll('hello/module.json', 'hello/nodule.json')
    writeFileSync(archive, bytes, 'latin1')

    const result = catalogEntry(archive, '--url', assetUrl)
    expect(result).toMatchObject({ status: 1, stdout: '' })
    expect(result.stderr).toMatch(/no module\.json/)
  })
})
