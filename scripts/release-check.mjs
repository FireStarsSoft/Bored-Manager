#!/usr/bin/env node
// Every gate a release has to pass. GATES below is the only list of them:
// ci.yml, release.yml and docs/RELEASE.md run this script and name no gate.
//
// Usage: npm run release:check
//        npm run release:check -- --only versions,module-consumers
//
// The gates run in order and the first failure ends the run. --only is for
// working on a failed gate; a run with it is never a release check.
//
// Environment:
//   BM_MODULE_REPOS     a folder that holds the module repositories. Without it
//                       the module-consumers gate checks the example module
//                       only, and the run ends by naming what it did not check.
//   VITEST_MAX_WORKERS  test workers, 1 when unset (vitest.config.ts)
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { consumerProblems, moduleFolders, uncheckedModules, versionProblems } from './release-rules.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (path) => readFileSync(join(root, path), 'utf8')
const onGithub = process.env.GITHUB_ACTIONS === 'true'

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${[command, ...args].join(' ')}: ${result.signal ?? `exit code ${result.status}`}`)
  }
}

const npm = (script) => () => run('npm', ['run', script], { shell: process.platform === 'win32' })
const bash = (...args) => Object.assign(() => run('bash', args), { posix: true })

function versions() {
  const problems = versionProblems({
    packageJson: JSON.parse(read('package.json')),
    packageLock: JSON.parse(read('package-lock.json')),
    changelog: read('docs/CHANGELOGS.MD'),
    tag: process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined
  })
  if (problems.length) throw new Error(problems.join('\n'))
}

/** Returns what was not checked, for the end of the run; null when nothing was left out. */
function moduleConsumers() {
  const repos = process.env.BM_MODULE_REPOS
  const found = repos ? moduleFolders(resolve(repos)) : []
  if (repos && !found.length) throw new Error(`BM_MODULE_REPOS: no module.json in ${repos}`)

  const scratch = mkdtempSync(join(tmpdir(), 'bored-manager-consumers-'))
  const out = join(scratch, 'result')
  try {
    // The example is always there, so this gate never passes on an empty list.
    const modules = [join(root, 'docs', 'examples', 'hello'), ...found]
    try {
      run(process.execPath, [
        '--import', 'tsx', join(root, 'scripts', 'check-module-consumers.mjs'),
        ...modules.flatMap((folder) => ['--module', folder]), '--out', out
      ])
    } catch (error) {
      // The checker leaves the reasons in its output folder, which goes away.
      const result = join(out, 'result.json')
      const report = existsSync(result) ? JSON.parse(readFileSync(result, 'utf8')) : { modules: [] }
      const typesLog = (index) => readFileSync(join(out, `${index}-types.log`), 'utf8')
      for (const problem of consumerProblems(report, typesLog)) console.error(problem)
      throw new Error('not every module above passed', { cause: error })
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }

  const missing = uncheckedModules(found.map((folder) => JSON.parse(readFileSync(join(folder, 'module.json'), 'utf8')).id))
  return missing.length
    ? `these first-party modules against this app's shared/: ${missing.join(', ')}. Set BM_MODULE_REPOS to a folder that holds their repositories.`
    : null
}

/** `means`: what a failure usually says about the release, printed with it. */
const GATES = [
  { id: 'versions', run: versions, means: 'the files that carry the version disagree' },
  { id: 'check', run: npm('check'), means: 'types or tests fail: read the failure before retrying' },
  { id: 'build', run: npm('build'), means: 'the app does not build' },
  // Before the archive: packaging rewrites the lock, so a stale committed lock
  // would be right in the archive and stay wrong in the repository.
  { id: 'module-lock', run: npm('modules:verify'), means: 'modules.lock.json is stale: npm run modules:lock, then commit it' },
  { id: 'module-specs', run: npm('modules:specs'), means: 'the example module, or one in modules/, breaks the UI spec rules' },
  { id: 'module-compile', run: npm('modules:compile'), means: "the example module, or one in modules/, fails the app's module compiler" },
  { id: 'module-consumers', run: moduleConsumers, means: "a module no longer fits this app's shared/, its compiler or its spec rules" },
  { id: 'package', run: bash('scripts/package.sh', '--check'), means: 'the archive would miss a file, or a new top-level file is not classified in scripts/package.sh' },
  { id: 'lifecycle', run: bash('scripts/verify-lifecycle.sh'), means: 'install, update or uninstall broke: the archive would strand people mid-update' },
  // Leaves the archive in dist/. release.yml publishes that one, so what was
  // installed here is what people download.
  { id: 'install-archive', run: bash('scripts/verify-archive.sh', 'dist'), means: 'the archive cannot be installed' }
]

const { values } = parseArgs({ options: { only: { type: 'string' } } })
const only = values.only?.split(',')
const unknown = only?.filter((id) => !GATES.some((gate) => gate.id === id)) ?? []
if (unknown.length) {
  console.error(`No gate named ${unknown.join(', ')}. The gates: ${GATES.map((gate) => gate.id).join(', ')}`)
  process.exit(2)
}
const selected = GATES.filter((gate) => !only || only.includes(gate.id))
if (process.platform === 'win32' && selected.some((gate) => gate.run.posix)) {
  console.error('The packaging and installer gates are bash scripts: run the release check on Linux or WSL2.')
  process.exit(2)
}

const lines = []
const notChecked = []
let failed = false
for (const gate of GATES) {
  if (failed || !selected.includes(gate)) {
    lines.push(`not run  ${gate.id}`)
    continue
  }
  console.log(onGithub ? `::group::${gate.id}` : `\n==> ${gate.id}`)
  const started = Date.now()
  let reason
  try {
    const left = gate.run()
    if (left) notChecked.push(left)
  } catch (error) {
    failed = true
    reason = error.message
  }
  if (onGithub) console.log('::endgroup::')
  if (failed) {
    console.error(`${onGithub ? '::error::' : ''}${gate.id} failed: ${reason}`)
    console.error(`This usually means: ${gate.means}.`)
  }
  lines.push(`${failed ? 'FAILED ' : 'ok     '}  ${gate.id} (${Math.round((Date.now() - started) / 1000)} s)`)
}

console.log(`\n${lines.join('\n')}`)
for (const left of notChecked) console.log(`${onGithub ? '::warning::' : ''}NOT CHECKED: ${left}`)
if (failed) {
  console.error('\nRelease check failed.')
  process.exitCode = 1
} else if (only) {
  console.log('\nThe named gates passed. This was not a release check: run it without --only.')
} else {
  console.log(`\nRelease check passed${notChecked.length ? ', except for what is NOT CHECKED above' : ''}.`)
}
