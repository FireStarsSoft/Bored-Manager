import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HistorySettings } from '@shared/types'

vi.mock('../../../server/log', () => ({ log: vi.fn() }))

import { MetricsHistoryService } from '../../../server/services/history'
import { dataDir } from '../../../server/services/store'

const settings: HistorySettings = { enabled: true, retentionHours: 24, maxStorageMB: 100 }

/** `<stream>-<YYYYMMDDHH>.jsonl` in the layout enforceLimits walks. */
function writeBucket(host: string, hoursAgo: number): string {
  const d = new Date(Date.now() - hoursAgo * 3600_000)
  const p = (n: number): string => String(n).padStart(2, '0')
  const key = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}`
  const dir = join(dataDir(), 'metrics', host)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `system-${key}.jsonl`)
  writeFileSync(file, `{"t":${Date.now()},"cpu":1}\n`)
  return file
}

describe('MetricsHistoryService: retention sweeps', () => {
  let svc: MetricsHistoryService

  afterEach(() => {
    svc?.close()
  })

  it('prunes on the first configure, skips the walk while the limits stay the same, and sweeps again when they change', () => {
    svc = new MetricsHistoryService('retention-host')

    // Startup: whatever expired while the server was down goes now.
    const first = writeBucket('retention-host', 100)
    svc.configure(settings)
    expect(existsSync(first)).toBe(false)

    // Every tab click, socket close and machine switch re-configures this
    // service with the settings already in force. Re-walking data/metrics
    // there is the cost this skip exists to avoid, so an expired bucket
    // surviving an unchanged configure is the observable proof it was skipped.
    const untouched = writeBucket('retention-host', 100)
    svc.configure({ ...settings })
    expect(existsSync(untouched)).toBe(true)

    // A real settings change still sweeps.
    svc.configure({ ...settings, retentionHours: 12 })
    expect(existsSync(untouched)).toBe(false)
  })
})
