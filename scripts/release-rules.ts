/**
 * What release-check.mjs decides without running another command. It stands
 * apart from that script so the unit tests can import it.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { OFFICIAL_MODULES } from '../shared/modules'

export interface ReleaseFacts {
  packageJson: { version: string }
  packageLock: { version?: string; packages?: Record<string, { version?: string }> }
  /** docs/CHANGELOGS.MD */
  changelog: string
  /** The tag being released; absent on a branch and on a developer's machine. */
  tag?: string
}

/** Everything that has to name the version in package.json, and does not. */
export function versionProblems({ packageJson, packageLock, changelog, tag }: ReleaseFacts): string[] {
  const { version } = packageJson
  const problems: string[] = []
  const locked = [packageLock.version, packageLock.packages?.['']?.version]
  if (locked.some((value) => value !== version)) {
    problems.push(
      `package-lock.json is at ${locked.map((value) => value ?? 'no version').join(' / ')}, package.json at ${version}: run npm install --package-lock-only`
    )
  }
  const headings = changelog.split(/\r?\n/).filter((line) => line.startsWith('## '))
  if (!headings.some((line) => line.split(/\s+/)[1] === version)) {
    problems.push(`docs/CHANGELOGS.MD has no "## ${version}" entry`)
  }
  if (tag !== undefined && tag !== `v${version}`) {
    problems.push(`the tag is ${tag}, package.json says v${version}: delete the tag, fix the version, tag again`)
  }
  return problems
}

/**
 * The module folders (each holds a module.json) at or below `root`. Two levels
 * down is a folder that holds the module repositories side by side.
 */
export function moduleFolders(root: string, levels = 2): string[] {
  if (existsSync(join(root, 'module.json'))) return [root]
  if (levels === 0) return []
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
    .flatMap((entry) => moduleFolders(join(root, entry.name), levels - 1))
}

/** The ids of the first-party modules that are not among `checked`. */
export function uncheckedModules(checked: string[]): string[] {
  // Services is first-party too, and left out of OFFICIAL_MODULES on purpose (docs/MAINTENANCE.md).
  return [...OFFICIAL_MODULES.map((entry) => entry.id), 'service-fleet'].filter((id) => !checked.includes(id))
}

/** What result.json of check-module-consumers.mjs says about a check that failed. */
export interface ConsumerReport {
  error?: string
  sourceUnchanged?: boolean
  modules: { typecheck?: boolean; specs: { file: string; problems: string[] }[] }[]
}

/**
 * The reasons for a failed consumer check that its script writes to its output
 * folder and does not print. `typesLog` reads the type errors of one module.
 */
export function consumerProblems(report: ConsumerReport, typesLog: (index: number) => string): string[] {
  const problems: string[] = []
  if (report.error) problems.push(report.error)
  if (report.sourceUnchanged === false) {
    problems.push('a file of the app or of a module changed during the check')
  }
  report.modules.forEach((row, index) => {
    if (row.typecheck === false) problems.push(typesLog(index))
    for (const spec of row.specs) problems.push(...spec.problems.map((problem) => `${spec.file}: ${problem}`))
  })
  return problems
}
