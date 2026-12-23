#!/usr/bin/env node
// Print the registry/modules.json entry for one published module archive.
//
// Usage: npx tsx scripts/catalog-entry.mjs <archive.zip> --url <download URL> [--date YYYY-MM-DD]
//
// The archive must be the file downloaded from that URL, not a local build:
// its sha256 is what every install compares its own download with.
import { createHash } from 'crypto'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parseArgs } from 'util'
import { findArchiveRoot } from '../server/services/download.ts'
import { extractZip } from '../server/services/zip.ts'
import { MODULE_MANIFEST_FILE, REGISTRY_VERSION } from '../shared/modules.ts'
import { catalogProblems, releaseAsset } from './catalog-rules.ts'

const app = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

function today() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

const scratch = mkdtempSync(join(tmpdir(), 'bored-manager-catalog-'))
process.env.BM_APP_ROOT = scratch
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { url: { type: 'string' }, date: { type: 'string', default: today() } }
  })
  const [archive] = positionals
  if (positionals.length !== 1 || !values.url) {
    throw new Error('usage: catalog-entry.mjs <archive.zip> --url <download URL> [--date YYYY-MM-DD]')
  }

  const unpacked = join(scratch, 'archive')
  await extractZip(archive, unpacked)
  const root = findArchiveRoot(unpacked, MODULE_MANIFEST_FILE)
  if (!root) throw new Error(`${archive} has no ${MODULE_MANIFEST_FILE}`)
  const manifest = JSON.parse(readFileSync(join(root, MODULE_MANIFEST_FILE), 'utf8'))

  const repo = releaseAsset(values.url)?.repo
  const entry = {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    author: manifest.author,
    homepage: `https://github.com/${repo}`,
    repo,
    version: manifest.version,
    minAppVersion: manifest.minAppVersion,
    download: values.url,
    sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'),
    verifiedAt: values.date
  }
  const problems = await catalogProblems(
    { registryVersion: REGISTRY_VERSION, modules: [entry] },
    app.version
  )
  if (problems.length) throw new Error(problems.join('\n       '))
  console.log(JSON.stringify(entry, null, 2))
} catch (err) {
  console.error(`ERROR: ${err.message}`)
  process.exitCode = 1
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
