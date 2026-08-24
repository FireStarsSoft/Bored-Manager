#!/usr/bin/env node
// `npm run dev:server` used to be the script line `BM_DEV=1 tsx watch ...`,
// which only a POSIX shell can parse - under PowerShell or cmd the assignment
// is a parse error and the dev server never starts, leaving the module
// integrity gate armed on a Windows checkout. Setting the variable here works
// from any shell, and resolving tsx through require pins the copy this
// checkout installed instead of whatever a PATH lookup finds.
import { spawn } from 'child_process'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const child = spawn(
  process.execPath,
  [require.resolve('tsx/cli'), 'watch', '--tsconfig', 'tsconfig.node.json', 'server/index.ts'],
  { stdio: 'inherit', env: { ...process.env, BM_DEV: '1' } }
)
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 0)))
