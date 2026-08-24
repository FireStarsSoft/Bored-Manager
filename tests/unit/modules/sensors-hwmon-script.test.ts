import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { HWMON_CMD, parseSensors } from '../../../modules/sensors/main/probe'
import { createTestTempDir } from '../../helpers/temp-dir'

/**
 * The hwmon fallback runs on the target machine, so nothing else in the suite
 * proves the shell one-liner itself ever emits a bus-qualified chip name -
 * every other sensors test hands parseSensors already-formatted text. This
 * runs the real command against a fixture /sys/class/hwmon tree (via
 * TM_HWMON_GLOB, a test-only override the production default ignores) so a
 * regression in the shell quoting shows up here rather than only on a target
 * with two same-named chips. Skipped where there is no POSIX shell to run it
 * in.
 */
const hasPosixShell = ((): boolean => {
  try {
    execFileSync('sh', ['-c', 'command -v cat >/dev/null'], { stdio: 'ignore', timeout: 10_000 })
    return true
  } catch {
    return false
  }
})()

function hwmonChip(root: string, dir: string, name: string, temps: Record<string, { input: number; label?: string }>): void {
  const path = join(root, dir)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'name'), `${name}\n`, 'utf8')
  for (const [key, reading] of Object.entries(temps)) {
    writeFileSync(join(path, `${key}_input`), `${reading.input}\n`, 'utf8')
    if (reading.label) writeFileSync(join(path, `${key}_label`), `${reading.label}\n`, 'utf8')
  }
}

function runHwmonFallback(root: string): string {
  return execFileSync('sh', ['-c', HWMON_CMD], {
    cwd: root,
    env: { ...process.env, TM_HWMON_GLOB: 'hwmon*' },
    encoding: 'utf8',
    timeout: 10_000
  })
}

describe.skipIf(!hasPosixShell)('the hwmon fallback, run through a real shell', () => {
  it('bus-qualifies the chip name so two hwmon devices sharing a name stay distinct', () => {
    const temp = createTestTempDir('sensors-hwmon')
    try {
      hwmonChip(temp.path, 'hwmon0', 'nvme', { temp1: { input: 40000, label: 'Composite' } })
      hwmonChip(temp.path, 'hwmon1', 'nvme', { temp1: { input: 41000, label: 'Composite' } })
      const stdout = runHwmonFallback(temp.path)

      const lines = stdout.trim().split('\n').sort()
      expect(lines).toEqual(['nvme-hwmon0|temp1|Composite|40000||', 'nvme-hwmon1|temp1|Composite|41000||'])

      const rows = parseSensors('', stdout)
      expect(rows.map((r) => r.label).sort()).toEqual(['nvme-hwmon0 Composite', 'nvme-hwmon1 Composite'])
    } finally {
      temp.cleanup()
    }
  })

  it('leaves a single hwmon device unqualified in its short label', () => {
    const temp = createTestTempDir('sensors-hwmon')
    try {
      hwmonChip(temp.path, 'hwmon0', 'coretemp', { temp1: { input: 47000, label: 'Package id 0' } })
      const stdout = runHwmonFallback(temp.path)
      const rows = parseSensors('', stdout)
      expect(rows).toEqual([
        expect.objectContaining({ chip: 'coretemp-hwmon0', label: 'Package id 0', value: 47 })
      ])
    } finally {
      temp.cleanup()
    }
  })
})
