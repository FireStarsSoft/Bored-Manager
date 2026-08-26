#!/usr/bin/env node
// Compile every module in the repository with the app's own compiler, so a
// disallowed import or a syntax error shows up here instead of at activation.
//
// Usage: npx tsx scripts/compile-modules.mjs
import { existsSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, relative, resolve, sep } from 'path'
import { fileURLToPath } from 'url'
import { compileModuleAt } from '../server/services/module-compiler.ts'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// Same list as check-specs.mjs: whatever is under modules/ - nothing in a clean
// checkout since 0.4.3 - plus the worked example under docs/examples that people
// are told to copy.
function moduleFolders() {
  const folders = []
  for (const root of [join(repoRoot, 'modules'), join(repoRoot, 'docs', 'examples')]) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(root, entry.name)
      if (existsSync(join(dir, 'module.json'))) folders.push(dir)
    }
  }
  return folders
}

const scratch = join(tmpdir(), 'bored-manager-compile-check')
let failed = 0
for (const dir of moduleFolders()) {
  const label = relative(repoRoot, dir).split(sep).join('/')
  // A built-in's bundle belongs next to it (.dist is gitignored and is what the
  // host loads anyway); the example lives under docs/, which ships verbatim, so
  // its bundle goes to a temp file instead of leaving a .dist folder in there.
  const out = label.startsWith('modules/')
    ? join(dir, '.dist', 'main.mjs')
    : join(scratch, `${label.split('/').join('-')}.mjs`)
  try {
    await compileModuleAt(dir, out)
    console.log(`ok ${label}`)
  } catch (err) {
    failed++
    console.error(`${label}: ${err instanceof Error ? err.message : String(err)}`)
  }
}
rmSync(scratch, { recursive: true, force: true })

if (failed) process.exit(1)
