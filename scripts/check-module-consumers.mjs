#!/usr/bin/env node
// Run with node --import tsx. Compile/typecheck consumers against THIS app SDK.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { specProblems } from '../shared/module-ui.ts'
import { MODULE_API_VERSION, manifestProblems } from '../shared/modules.ts'

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { values } = parseArgs({ options: { module: { type: 'string', multiple: true }, out: { type: 'string' }, help: { type: 'boolean' } } })
if (values.help) {
  console.log('node --import tsx scripts/check-module-consumers.mjs --module /frozen/module [--module /frozen/other] --out /private/new-evidence')
  process.exit(0)
}
if (!values.module?.length || !values.out) throw Error('--module and --out required')
// The app typechecks its own main halves with this file, so consumers get its rules too.
const tsconfig = path.join(app, 'tsconfig.node.json')
function compilerOptions() {
  const { config, error } = ts.readConfigFile(tsconfig, ts.sys.readFile)
  const parsed = error ? null : ts.parseJsonConfigFileContent(config, ts.sys, app, undefined, tsconfig)
  const problem = error ?? parsed.errors[0]
  if (problem) throw Error(`tsconfig.node.json: ${ts.flattenDiagnosticMessageText(problem.messageText, '\n')}`)
  return parsed.options
}
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function files(root) {
  const result = []
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (['.git', '.dist', 'node_modules'].includes(item.name)) continue
    if (item.isSymbolicLink()) throw Error('Consumer input must not be a symbolic link')
    const child = path.join(root, item.name)
    if (item.isDirectory()) result.push(...files(child))
    else if (item.isFile()) result.push(child)
  }
  return result.sort()
}
const modules = values.module.map(value => fs.realpathSync(value)), out = path.resolve(values.out)
for (const root of [app, ...modules]) {
  const relative = path.relative(root, out)
  if (!relative || (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) throw Error('Output must be outside app and consumers')
}
const sourceHashes = () => Object.fromEntries([...new Set([...files(path.join(app, 'shared')), ...files(path.join(app, 'server')),
  fileURLToPath(import.meta.url), tsconfig, path.join(app, 'package-lock.json'),
  path.join(app, 'node_modules', '.package-lock.json'), ...modules.flatMap(files)])].sort().map(file => [file, hash(file)]))
const before = sourceHashes()
fs.mkdirSync(out, { recursive: false, mode: 0o700 })
const report = { schema: 1, complete: false, appRoot: app, moduleApiVersion: MODULE_API_VERSION,
  startedAt: new Date().toISOString(), inputs: before, modules: [],
  scope: 'Consumer TypeScript, actual host compiler and UI spec compatibility; not module runtime or hardware acceptance' }
const save = () => fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n')
process.env.BM_APP_ROOT = app
const ids = new Set()
try {
  save()
  const { compileModuleAt } = await import('../server/services/module-compiler.ts')
  const options = compilerOptions()
  for (const root of modules) {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'module.json'), 'utf8'))
    const index = report.modules.length, row = { root, id: manifest.id, passed: false, problems: [], specs: [] }
    report.modules.push(row)
    try {
      const problems = manifestProblems(manifest)
      if (problems.length) throw Error(problems.join('\n'))
      if (ids.has(manifest.id)) throw Error('Duplicate consumer id')
      ids.add(manifest.id)
      const names = files(path.join(root, 'main')).filter(file => /\.tsx?$/.test(file))
      if (!names.length) throw Error('No consumer TypeScript main files')
      const program = ts.createProgram(names, options), diagnostics = ts.getPreEmitDiagnostics(program)
      const log = ts.formatDiagnostics(diagnostics, { getCanonicalFileName: name => name, getCurrentDirectory: () => app, getNewLine: () => '\n' })
      fs.writeFileSync(path.join(out, `${index}-types.log`), log)
      row.typecheck = diagnostics.length === 0
      row.typecheckLogSha256 = hash(path.join(out, `${index}-types.log`))
      for (const kind of ['pages', 'widgets']) {
        const directory = path.join(root, 'ui', kind)
        if (!fs.existsSync(directory)) continue
        for (const file of files(directory).filter(file => file.endsWith('.json'))) {
          const problems = specProblems(JSON.parse(fs.readFileSync(file, 'utf8')), manifest)
          row.specs.push({ file, problems })
        }
      }
      const bundle = path.join(out, `${index}-main.mjs`)
      await compileModuleAt(root, bundle)
      row.compile = true; row.bundleSha256 = hash(bundle)
      row.passed = row.typecheck && row.specs.every(spec => !spec.problems.length)
    } catch (error) { row.problems.push(error.message) }
    save(); console.log(JSON.stringify({ id: row.id, passed: row.passed, typecheck: row.typecheck, compile: row.compile, specs: row.specs.length, problems: row.problems }))
  }
  report.sourceUnchanged = JSON.stringify(before) === JSON.stringify(sourceHashes())
  report.complete = report.sourceUnchanged && report.modules.length === modules.length && report.modules.every(row => row.passed)
} catch (error) { report.error = error.message }
finally { report.finishedAt = new Date().toISOString(); save() }
if (!report.complete) process.exitCode = 1
