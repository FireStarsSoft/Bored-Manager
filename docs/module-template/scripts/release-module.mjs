#!/usr/bin/env node
// The parts of release.yml that can be wrong without a tag to show it. They
// live here so that ci.yml runs them on every pull request.
//
// Usage:
//   node scripts/release-module.mjs tag <tag>      is <tag> v<version of module.json>?
//   node scripts/release-module.mjs notes <file>   one zip in dist/, its .sha256 is
//                                                  right -> write the release notes
import { createHash } from 'crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (path) => JSON.parse(readFileSync(join(repoRoot, path), 'utf8'))
function die(message) {
  console.error(`ERROR: ${message}`)
  process.exit(1)
}

const id = readJson('package.json').boredManager?.moduleId
if (!id) die('package.json has no boredManager.moduleId.')
const { version } = readJson(`${id}/module.json`)
const [command, value] = process.argv.slice(2)
if (!value) die('usage: release-module.mjs tag <tag> | notes <file>')

if (command === 'tag') {
  // module.json is the only place the version lives - the app reads it from
  // there, so the tag has to agree with it rather than the other way round.
  if (value !== `v${version}`) die(`tag ${value} does not match ${id}/module.json version ${version}`)
  console.log(`tag ${value} matches ${id}/module.json`)
} else if (command === 'notes') {
  const repository = process.env.GITHUB_REPOSITORY
  if (!repository) die('GITHUB_REPOSITORY is not set (owner/name of this repository).')
  // Exactly one .zip may be attached: the app picks a module archive by "the
  // only zip asset attached", so a second one turns every install into an
  // error rather than a guess.
  const dist = join(repoRoot, 'dist')
  const zips = existsSync(dist) ? readdirSync(dist).filter((name) => name.endsWith('.zip')) : []
  const zip = `${id}-${version}.zip`
  if (zips.length !== 1 || zips[0] !== zip) die(`expected exactly ${zip} in dist/, got ${zips.join(', ') || 'nothing'}`)
  const sha256 = createHash('sha256').update(readFileSync(join(dist, zip))).digest('hex')
  if (readFileSync(join(dist, `${zip}.sha256`), 'utf8') !== `${sha256}  ${zip}\n`) die(`${zip}.sha256 does not match ${zip}`)
  writeFileSync(
    resolve(value),
    [
      'Install from **Settings → Modules** in Bored Manager: the catalog entry,',
      `the repository \`${repository}\`, or the archive below.`,
      '',
      `sha256 of \`${zip}\`:`,
      '',
      '```',
      sha256,
      '```',
      ''
    ].join('\n')
  )
  console.log(`${value} written for ${zip}`)
} else die(`unknown command ${command}`)
