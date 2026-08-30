import { appendFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MODULE_RECORD_APPEND_MAX,
  MODULE_STORAGE_CEILINGS,
  MODULE_STORAGE_DEFAULTS,
  type ModuleManifest,
  type ModuleRecordSetDecl
} from '@shared/modules'

vi.mock('../../../server/log', () => ({ log: vi.fn() }))

import { ModuleStorage, grantFor } from '../../../server/services/module-storage'
import { moduleDataPath } from '../../../server/services/store'

const DAY_MS = 86_400_000

function manifest(id: string, records: ModuleRecordSetDecl[] = []): ModuleManifest {
  return {
    apiVersion: 2,
    id,
    name: id,
    version: '1.0.0',
    description: 'test',
    author: 'test',
    entries: { main: 'main/index.ts' },
    storage: records.length ? { records } : undefined
  }
}

const daily: ModuleRecordSetDecl = {
  id: 'daily',
  label: 'Daily rollups',
  maxMB: 1,
  retentionDays: 30
}

function setDir(id: string, setId: string): string {
  return join(moduleDataPath(id), 'records', setId)
}

describe('grantFor: a module asks, the app decides', () => {
  it('gives an undeclared module exactly the caps it had before storage was declarable', () => {
    const grant = grantFor(manifest('plain'))
    expect(grant.config.grantedBytes).toBe(MODULE_STORAGE_DEFAULTS.configBytes)
    expect(grant.hostData.grantedBytes).toBe(MODULE_STORAGE_DEFAULTS.hostDataBytes)
    expect(grant.history.grantedBytes).toBe(MODULE_STORAGE_DEFAULTS.historyBytes)
    expect(grant.records).toEqual([])
    // The stream it may write defaults to its own id, so an undeclared module
    // is still accounted against something rather than against nothing.
    expect(grant.history.streams).toEqual(['plain'])
  })

  it('clamps a request over the ceiling instead of refusing it, and says so', () => {
    const greedy = manifest('greedy')
    greedy.storage = { config: { maxKB: 1024 * 1024 } }
    const grant = grantFor(greedy)
    expect(grant.config.grantedBytes).toBe(MODULE_STORAGE_CEILINGS.configBytes)
    expect(grant.config.requestedBytes).toBeGreaterThan(grant.config.grantedBytes)
    expect(grant.config.clampedBy).toBe('ceiling')
  })

  it('leaves a modest request alone and marks it unclamped', () => {
    const modest = manifest('modest')
    modest.storage = { config: { maxKB: 64 } }
    const grant = grantFor(modest)
    expect(grant.config.grantedBytes).toBe(64 * 1024)
    expect(grant.config.clampedBy).toBeUndefined()
  })

  it('caps the record sets together, so many generous sets cannot outgrow the module budget', () => {
    const perSetMB = MODULE_STORAGE_CEILINGS.recordSetBytes / (1024 * 1024)
    const sets: ModuleRecordSetDecl[] = Array.from({ length: 8 }, (_, i) => ({
      id: `set-${i}`,
      label: `Set ${i}`,
      maxMB: perSetMB,
      retentionDays: 10
    }))
    const grant = grantFor(manifest('hungry', sets))
    const total = grant.records.reduce((sum, r) => sum + r.grantedBytes, 0)
    expect(total).toBeLessThanOrEqual(MODULE_STORAGE_CEILINGS.recordTotalBytes)
    // The later sets are the ones squeezed, and they are told about it.
    expect(grant.records.at(-1)?.grantedBytes).toBeLessThan(
      grant.records[0]?.grantedBytes as number
    )
  })

  it('defaults overflow to evicting the oldest rather than failing the write', () => {
    expect(grantFor(manifest('m', [daily])).records[0].overflow).toBe('evict-oldest')
  })

  /**
   * The secret store is budgeted by entry count rather than by bytes, so its
   * half of the grant looks nothing like the others - but it clamps by the
   * same rule, and an undeclared module still gets a small store so a first
   * `secretSet` does not fail on a manifest field its author never knew about.
   */
  it('gives an undeclared module the default secret store', () => {
    const grant = grantFor(manifest('plain'))
    expect(grant.secrets).toEqual({
      requestedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
      grantedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
      valueBytes: MODULE_STORAGE_DEFAULTS.secretValueBytes
    })
  })

  it('grants a declared secret store what it asked for, up to the ceiling', () => {
    const modest = manifest('modest')
    modest.storage = { secrets: { maxEntries: 4, maxValueKB: 1 } }
    expect(grantFor(modest).secrets).toEqual({
      requestedEntries: 4,
      grantedEntries: 4,
      valueBytes: 1024
    })

    const greedy = manifest('greedy')
    greedy.storage = { secrets: { maxEntries: 100_000 } }
    const grant = grantFor(greedy).secrets
    expect(grant.grantedEntries).toBe(MODULE_STORAGE_CEILINGS.secretEntries)
    expect(grant.requestedEntries).toBeGreaterThan(grant.grantedEntries)
    expect(grant.clampedBy).toBe('ceiling')
  })
})

describe('ModuleStorage: records', () => {
  let storage: ModuleStorage

  beforeEach(() => {
    storage = new ModuleStorage()
    rmSync(moduleDataPath('fleet'), { recursive: true, force: true })
    storage.setManifests([manifest('fleet', [daily])])
  })

  afterEach(() => {
    storage.dispose()
    rmSync(moduleDataPath('fleet'), { recursive: true, force: true })
  })

  it('round-trips rows through a flush', async () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [
      { t: now - 1000, key: 'a', rx: 10 },
      { t: now, key: 'b', rx: 20 }
    ])
    const page = storage.query('fleet', 'daily')
    expect(page.rows).toHaveLength(2)
    expect(page.rows[0].rx).toBe(10)
    expect(page.rows[1].key).toBe('b')
  })

  it('refuses a set the manifest never declared, naming the module', () => {
    expect(() => storage.append('fleet', 'ghost', [{ t: Date.now() }])).toThrow(
      /did not declare a record set "ghost"/
    )
  })

  it('refuses a module it has no grant for at all', () => {
    expect(() => storage.append('stranger', 'daily', [{ t: Date.now() }])).toThrow(
      /has no storage grant/
    )
  })

  it('rejects a row with no usable timestamp', () => {
    expect(() => storage.append('fleet', 'daily', [{ t: NaN }])).toThrow(/numeric `t`/)
    expect(() =>
      storage.append('fleet', 'daily', [{ t: '2026-01-01' } as unknown as { t: number }])
    ).toThrow(/numeric `t`/)
  })

  it('rejects a timestamp far in the future, which would poison every later sweep', () => {
    expect(() => storage.append('fleet', 'daily', [{ t: Date.now() + 10 * DAY_MS }])).toThrow(
      /in the future/
    )
  })

  it('rejects a batch bigger than one append may carry', () => {
    const rows = Array.from({ length: MODULE_RECORD_APPEND_MAX + 1 }, () => ({ t: Date.now() }))
    expect(() => storage.append('fleet', 'daily', rows)).toThrow(/more than one append may carry/)
  })

  it('files rows into one bucket per UTC day', () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [
      { t: now },
      { t: now - DAY_MS },
      { t: now - 2 * DAY_MS }
    ])
    storage.flush()
    expect(readdirSync(setDir('fleet', 'daily')).sort()).toHaveLength(3)
  })

  it('filters by time window and by key', () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [
      { t: now - 2 * DAY_MS, key: 'a' },
      { t: now - DAY_MS, key: 'b' },
      { t: now, key: 'a' }
    ])
    expect(storage.query('fleet', 'daily', { key: 'a' }).rows).toHaveLength(2)
    const windowed = storage.query('fleet', 'daily', { from: now - DAY_MS - 1000 })
    expect(windowed.rows).toHaveLength(2)
  })

  it('reads newest first when asked, and pages with a cursor', () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [
      { t: now - 2000, n: 1 },
      { t: now - 1000, n: 2 },
      { t: now, n: 3 }
    ])
    expect(storage.query('fleet', 'daily', { order: 'desc' }).rows.map((r) => r.n)).toEqual([
      3, 2, 1
    ])

    const first = storage.query('fleet', 'daily', { limit: 2 })
    expect(first.rows.map((r) => r.n)).toEqual([1, 2])
    expect(first.next).toBeDefined()
    const second = storage.query('fleet', 'daily', { limit: 2, cursor: first.next })
    expect(second.rows.map((r) => r.n)).toEqual([3])
    expect(second.next).toBeUndefined()
  })

  it('deletes only the rows a query names, and answers how many went', () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [
      { t: now - DAY_MS, key: 'a' },
      { t: now, key: 'a' },
      { t: now, key: 'b' }
    ])
    expect(storage.remove('fleet', 'daily', { key: 'a' })).toBe(2)
    const left = storage.query('fleet', 'daily').rows
    expect(left).toHaveLength(1)
    expect(left[0].key).toBe('b')
  })

  it('sweeps buckets past their retention, and keeps today', () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [{ t: now }, { t: now - 60 * DAY_MS }])
    storage.flush()
    expect(readdirSync(setDir('fleet', 'daily'))).toHaveLength(2)
    storage.sweep()
    const left = readdirSync(setDir('fleet', 'daily'))
    expect(left).toHaveLength(1)
    expect(storage.query('fleet', 'daily').rows).toHaveLength(1)
  })

  it('evicts the oldest bucket when a set outgrows its grant', () => {
    const tiny: ModuleRecordSetDecl = { ...daily, maxMB: 1, retentionDays: 3650 }
    storage.setManifests([manifest('fleet', [tiny])])
    const now = Date.now()
    const filler = 'x'.repeat(2000)
    // Three days, each well over a third of the 1 MB grant.
    for (const daysAgo of [2, 1, 0]) {
      storage.append(
        'fleet',
        'daily',
        Array.from({ length: 300 }, (_, i) => ({
          t: now - daysAgo * DAY_MS + i,
          filler
        }))
      )
      storage.flush()
    }
    const left = readdirSync(setDir('fleet', 'daily'))
    expect(left.length).toBeLessThan(3)
    // Whatever survived is the newest, never the oldest.
    const oldestKept = left.sort()[0]
    const twoDaysAgoKey = new Date(now - 2 * DAY_MS).toISOString().slice(0, 10).replace(/-/g, '')
    expect(oldestKept > twoDaysAgoKey).toBe(true)
  })

  it('fails the append instead when the set is declared overflow: refuse', () => {
    const strict: ModuleRecordSetDecl = {
      id: 'audit',
      label: 'Audit trail',
      maxMB: 1,
      retentionDays: 3650,
      overflow: 'refuse'
    }
    storage.setManifests([manifest('fleet', [strict])])
    const now = Date.now()
    const filler = 'x'.repeat(4000)
    let refused: Error | null = null
    for (let batch = 0; batch < 20 && !refused; batch++) {
      try {
        storage.append(
          'fleet',
          'audit',
          Array.from({ length: 100 }, (_, i) => ({ t: now + batch * 100 + i, filler }))
        )
        storage.flush()
      } catch (err) {
        refused = err as Error
      }
    }
    expect(refused?.message).toMatch(/is full .* overflow: "refuse"/)
    // And it refused rather than quietly dropping the oldest day.
    expect(existsSync(setDir('fleet', 'audit'))).toBe(true)
  })

  it('drops buffered rows for a module that was uninstalled before the flush', () => {
    storage.append('fleet', 'daily', [{ t: Date.now() }])
    storage.setManifests([])
    storage.flush()
    expect(existsSync(setDir('fleet', 'daily'))).toBe(false)
  })

  it('reports usage per set, with the row count and the span it covers', () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [{ t: now - DAY_MS }, { t: now }])
    const usage = storage.usage('fleet')
    expect(usage.sets).toHaveLength(1)
    expect(usage.sets[0].rows).toBe(2)
    expect(usage.sets[0].oldestMs).toBe(now - DAY_MS)
    expect(usage.sets[0].newestMs).toBe(now)
    expect(usage.recordBytes).toBeGreaterThan(0)
    expect(usage.totalBytes).toBeGreaterThanOrEqual(usage.recordBytes)
  })

  it('clears every set of one module', () => {
    storage.append('fleet', 'daily', [{ t: Date.now() }])
    storage.flush()
    expect(existsSync(setDir('fleet', 'daily'))).toBe(true)
    storage.clear('fleet')
    expect(existsSync(setDir('fleet', 'daily'))).toBe(false)
  })

  it('survives a torn line without losing the rest of the day', () => {
    const now = Date.now()
    storage.append('fleet', 'daily', [{ t: now, n: 1 }])
    storage.flush()
    const file = join(setDir('fleet', 'daily'), readdirSync(setDir('fleet', 'daily'))[0])
    // A crash mid-append leaves half a line behind.
    appendFileSync(file, '{"t":123,"n":2')
    expect(storage.query('fleet', 'daily').rows.map((r) => r.n)).toEqual([1])
  })
})
