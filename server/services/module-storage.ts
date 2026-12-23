/**
 * Storage the app keeps on behalf of a module, and the accounting that decides
 * how much of it there may be.
 *
 * Three things already existed and are only *metered* here: a module's config
 * document, its per-machine data documents, and the metrics history it writes
 * with `addHistory`. The fourth is new. A **record set** is an append-only run
 * of dated rows - a daily rollup, an incident log, an audit trail - and it
 * exists because nothing else could hold one. History is a downsampled numeric
 * series swept at `HistorySettings.retentionHours`, which tops out at 48 hours;
 * config and per-host data are single JSON documents sized for settings. A row
 * that has to be readable in a year had nowhere to live.
 *
 * The shape is deliberately the same as `history.ts`, because that file already
 * solved this problem once: rows buffer in RAM and are flushed on a timer, one
 * file per set per UTC day, names that sort chronologically, and a sweep that
 * runs at startup as well as on a timer so a server that was down still prunes.
 * The differences are all consequences of the longer horizon - day buckets
 * rather than hour buckets, a byte ledger so Settings does not stat the tree on
 * every render, and an explicit answer for what happens at the cap.
 *
 * Everything lives under `moduleDataPath(id)`, which is not an implementation
 * detail: the install transaction already snapshots, restores and deletes that
 * folder (module-installer.ts), so a record set is rolled back with a failed
 * upgrade and removed with an uninstall without a line of new transaction code.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync
} from 'fs'
import { join } from 'path'
import {
  MODULE_RECORD_APPEND_MAX,
  MODULE_RECORD_PAGE_MAX,
  MODULE_STORAGE_CEILINGS,
  MODULE_STORAGE_DEFAULTS,
  type ModuleManifest,
  type ModuleRecord,
  type ModuleRecordGrant,
  type ModuleRecordPage,
  type ModuleRecordQuery,
  type ModuleStorageAllowance,
  type ModuleStorageGrant,
  type ModuleStorageUsage
} from '@shared/modules'
import { log } from '../log'
import { moduleSecrets, secretGrantFor } from './module-secrets'
import { dataDir, moduleConfigPath, moduleDataPath, setModuleJsonLimits } from './store'
import { writeAtomicPrivateJson } from './private-file'

/** One file per set per UTC day: `20260829.jsonl`, which sorts chronologically. */
const DAY_FILE_RE = /^(\d{8})\.jsonl$/

const DAY_MS = 86_400_000

/** Buffered rows are written no less often than this, so a crash loses seconds. */
const FLUSH_MS = 5_000

/** How often retention runs after the first sweep at startup. */
const SWEEP_MS = 15 * 60_000

/**
 * A row this far ahead of the server's clock cannot be real. The same guard
 * history.ts uses: a module that computes a timestamp wrongly would otherwise
 * push the newest bucket years out and make every later sweep drop live rows.
 */
const FUTURE_GRACE_MS = 3_600_000

/** Separates the two halves of a pending-batch key; neither half may contain it. */
const KEY_SEP = '\0'

function dayKey(t: number): string {
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
}

function dayKeyToMs(key: string): number {
  return Date.UTC(Number(key.slice(0, 4)), Number(key.slice(4, 6)) - 1, Number(key.slice(6, 8)))
}

function clamp(requested: number, ceiling: number): ModuleStorageAllowance {
  const granted = Math.min(requested, ceiling)
  return granted < requested
    ? { requestedBytes: requested, grantedBytes: granted, clampedBy: 'ceiling' }
    : { requestedBytes: requested, grantedBytes: granted }
}

/**
 * What the app will keep for this module. A request over the ceiling is cut
 * down rather than refused - see the note on MODULE_STORAGE_CEILINGS - and the
 * module is told through `clampedBy`, so it can say so in its own UI instead of
 * silently believing it has room it does not have.
 */
export function grantFor(manifest: ModuleManifest): ModuleStorageGrant {
  const decl = manifest.storage
  const config = clamp(
    decl?.config ? decl.config.maxKB * 1024 : MODULE_STORAGE_DEFAULTS.configBytes,
    MODULE_STORAGE_CEILINGS.configBytes
  )
  const hostData = clamp(
    decl?.hostData ? decl.hostData.maxKB * 1024 : MODULE_STORAGE_DEFAULTS.hostDataBytes,
    MODULE_STORAGE_CEILINGS.hostDataBytes
  )
  const history = clamp(
    decl?.history ? decl.history.maxMB * 1024 * 1024 : MODULE_STORAGE_DEFAULTS.historyBytes,
    MODULE_STORAGE_CEILINGS.historyBytes
  )

  const records: ModuleRecordGrant[] = []
  let spent = 0
  for (const set of decl?.records ?? []) {
    if (records.length >= MODULE_STORAGE_CEILINGS.recordSets) break
    const requested = set.maxMB * 1024 * 1024
    // Each set is capped on its own, and then again by what the module's whole
    // record budget has left - so ten generous sets cannot add up to more than
    // one module is allowed, however each was declared.
    const room = Math.max(0, MODULE_STORAGE_CEILINGS.recordTotalBytes - spent)
    const allowance = clamp(requested, Math.min(MODULE_STORAGE_CEILINGS.recordSetBytes, room))
    spent += allowance.grantedBytes
    records.push({
      id: set.id,
      label: set.label,
      retentionDays: Math.min(set.retentionDays, MODULE_STORAGE_CEILINGS.retentionDays),
      overflow: set.overflow ?? 'evict-oldest',
      ...allowance
    })
  }

  return {
    moduleId: manifest.id,
    config,
    hostData,
    history: { ...history, streams: decl?.history?.streams ?? [manifest.id] },
    records,
    secrets: secretGrantFor(manifest)
  }
}

function recordsRoot(moduleId: string): string {
  return join(moduleDataPath(moduleId), 'records')
}

function setDir(moduleId: string, setId: string): string {
  return join(recordsRoot(moduleId), setId)
}

function ledgerFile(): string {
  return join(dataDir(), 'module-data', 'usage.json')
}

interface DayFile {
  key: string
  file: string
  bytes: number
}

function dayFiles(dir: string): DayFile[] {
  if (!existsSync(dir)) return []
  const out: DayFile[] = []
  for (const name of readdirSync(dir)) {
    const match = DAY_FILE_RE.exec(name)
    if (!match) continue
    const file = join(dir, name)
    try {
      out.push({ key: match[1], file, bytes: statSync(file).size })
    } catch {
      // A file that vanished between readdir and stat is not worth failing a
      // whole query over - the sweep may have just taken it.
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key))
}

function parseRows(file: string): ModuleRecord[] {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const rows: ModuleRecord[] = []
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed && typeof parsed === 'object' && typeof (parsed as ModuleRecord).t === 'number') {
        rows.push(parsed as ModuleRecord)
      }
    } catch {
      // One torn line - a crash mid-append - must not make the rest of the day
      // unreadable. Skipping it loses that row and nothing else.
    }
  }
  return rows
}

function rowBytes(row: ModuleRecord): number {
  return Buffer.byteLength(JSON.stringify(row), 'utf8') + 1
}

export class ModuleStorage {
  private readonly grants = new Map<string, ModuleStorageGrant>()
  private readonly pending = new Map<string, ModuleRecord[]>()
  private flushTimer: NodeJS.Timeout | null = null
  private sweepTimer: NodeJS.Timeout | null = null
  private swept = false

  /** Called whenever the set of installed modules changes. */
  setManifests(manifests: readonly ModuleManifest[]): void {
    this.grants.clear()
    for (const manifest of manifests) this.grants.set(manifest.id, grantFor(manifest))
    // The secret store enforces its own grant at the write, so it needs the
    // same list. Handed over here rather than read from this map, so the two
    // cannot disagree about what a module was allowed.
    moduleSecrets.setGrants(
      new Map([...this.grants].map(([moduleId, grant]) => [moduleId, grant.secrets]))
    )
    // The config and per-host JSON stores are capped at the write in store.ts,
    // for the same reason and the same way: a declared `maxKB` above the
    // default only works if the writer is told about it.
    setModuleJsonLimits(
      new Map(
        [...this.grants].map(([moduleId, grant]) => [
          moduleId,
          { configBytes: grant.config.grantedBytes, hostDataBytes: grant.hostData.grantedBytes }
        ])
      )
    )
    if (!this.swept) {
      this.swept = true
      this.sweep()
    }
    this.ensureTimers()
  }

  grant(moduleId: string): ModuleStorageGrant | null {
    return this.grants.get(moduleId) ?? null
  }

  private setGrant(moduleId: string, setId: string): ModuleRecordGrant {
    const grant = this.grants.get(moduleId)
    if (!grant) throw new Error(`module "${moduleId}" has no storage grant`)
    const set = grant.records.find((r) => r.id === setId)
    if (!set) {
      throw new Error(
        `module "${moduleId}" did not declare a record set "${setId}" - add it to storage.records in module.json`
      )
    }
    return set
  }

  private ensureTimers(): void {
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => this.flush(), FLUSH_MS)
      this.flushTimer.unref?.()
    }
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => this.sweep(), SWEEP_MS)
      this.sweepTimer.unref?.()
    }
  }

  append(moduleId: string, setId: string, rows: readonly ModuleRecord[]): void {
    const set = this.setGrant(moduleId, setId)
    if (rows.length > MODULE_RECORD_APPEND_MAX) {
      throw new Error(
        `${rows.length} rows is more than one append may carry (${MODULE_RECORD_APPEND_MAX})`
      )
    }
    if (!rows.length) return

    const horizon = Date.now() + FUTURE_GRACE_MS
    for (const row of rows) {
      if (!row || typeof row.t !== 'number' || !Number.isFinite(row.t)) {
        throw new Error('every record needs a numeric `t` in epoch milliseconds')
      }
      if (row.t > horizon) throw new Error(`record timestamp ${row.t} is in the future`)
      if (row.key != null && typeof row.key !== 'string') {
        throw new Error('a record `key` must be a string when it is set')
      }
    }

    // `refuse` is the only mode that has to answer before the write: eviction
    // can decide after the fact, but a set the module asked to be told about
    // must fail the call that would have overrun it.
    if (set.overflow === 'refuse') {
      const used = this.setBytes(moduleId, setId)
      const adding = rows.reduce((sum, row) => sum + rowBytes(row), 0)
      if (used + adding > set.grantedBytes) {
        throw new Error(
          `record set "${setId}" is full (${used + adding} bytes against a grant of ${set.grantedBytes}) and is declared overflow: "refuse"`
        )
      }
    }

    const key = `${moduleId}${KEY_SEP}${setId}`
    const queued = this.pending.get(key)
    if (queued) queued.push(...rows)
    else this.pending.set(key, [...rows])
    this.ensureTimers()
  }

  /** Write everything buffered. Called on the timer, and before any read. */
  flush(): void {
    if (!this.pending.size) return
    const batches = [...this.pending.entries()]
    this.pending.clear()
    for (const [key, rows] of batches) {
      const [moduleId, setId] = key.split(KEY_SEP)
      // A module uninstalled between the append and this flush no longer has a
      // grant. Writing its rows anyway would recreate the folder the uninstall
      // just removed, so the batch is dropped instead.
      if (!this.grants.get(moduleId)?.records.some((r) => r.id === setId)) continue
      const byDay = new Map<string, string[]>()
      for (const row of rows) {
        const day = dayKey(row.t)
        const lines = byDay.get(day)
        if (lines) lines.push(JSON.stringify(row))
        else byDay.set(day, [JSON.stringify(row)])
      }
      const dir = setDir(moduleId, setId)
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        for (const [day, lines] of byDay) {
          appendFileSync(join(dir, `${day}.jsonl`), `${lines.join('\n')}\n`, { mode: 0o600 })
        }
      } catch (err) {
        log(`module storage: ${moduleId}/${setId} could not be written: ${String(err)}`)
        continue
      }
      this.enforceCap(moduleId, setId)
    }
    this.writeLedger()
  }

  /**
   * Drop whole day buckets from the old end until the set is inside its grant.
   * Bucket granularity is on purpose: trimming a file line by line would mean
   * rewriting it while something may be reading it, and losing the oldest day
   * of a telemetry set is the loss the user would have chosen anyway.
   */
  private enforceCap(moduleId: string, setId: string): void {
    const set = this.grants.get(moduleId)?.records.find((r) => r.id === setId)
    if (!set || set.overflow === 'refuse') return
    const files = dayFiles(setDir(moduleId, setId))
    let total = files.reduce((sum, f) => sum + f.bytes, 0)
    // Never drop the last bucket: a set holding only today is already as small
    // as eviction can make it, and emptying it would lose the live rows too.
    while (total > set.grantedBytes && files.length > 1) {
      const oldest = files.shift()
      if (!oldest) break
      try {
        rmSync(oldest.file, { force: true })
      } catch {
        break
      }
      total -= oldest.bytes
      log(
        `module storage: ${moduleId}/${setId} is over its ${set.grantedBytes}-byte grant, dropped ${oldest.key}`
      )
    }
  }

  /** Retention by age, for every set of every installed module. */
  sweep(): void {
    const now = Date.now()
    for (const grant of this.grants.values()) {
      for (const set of grant.records) {
        const cutoff = now - set.retentionDays * DAY_MS
        for (const file of dayFiles(setDir(grant.moduleId, set.id))) {
          // A bucket goes only once its *last* moment is older than the cutoff,
          // so today's is never swept for being stamped at midnight.
          if (dayKeyToMs(file.key) + DAY_MS > cutoff) continue
          try {
            rmSync(file.file, { force: true })
          } catch {
            // Nothing to do about a file we cannot remove; the next sweep retries.
          }
        }
        this.enforceCap(grant.moduleId, set.id)
      }
    }
    this.writeLedger()
  }

  query(moduleId: string, setId: string, query: ModuleRecordQuery = {}): ModuleRecordPage {
    this.setGrant(moduleId, setId)
    this.flush()
    const limit = Math.min(Math.max(1, query.limit ?? 500), MODULE_RECORD_PAGE_MAX)
    const desc = query.order === 'desc'
    const from = query.from ?? -Infinity
    const to = query.to ?? Infinity
    const after = query.cursor != null && query.cursor !== '' ? Number(query.cursor) : null

    let files = dayFiles(setDir(moduleId, setId))
    // Whole buckets outside the window never need opening.
    files = files.filter((f) => {
      const start = dayKeyToMs(f.key)
      return start + DAY_MS > from && start < to
    })
    if (desc) files.reverse()

    const rows: ModuleRecord[] = []
    for (const file of files) {
      const day = parseRows(file.file).filter((row) => {
        if (row.t < from || row.t >= to) return false
        if (query.key != null && row.key !== query.key) return false
        if (after != null && (desc ? row.t >= after : row.t <= after)) return false
        return true
      })
      day.sort((a, b) => (desc ? b.t - a.t : a.t - b.t))
      for (const row of day) {
        rows.push(row)
        if (rows.length > limit) break
      }
      if (rows.length > limit) break
    }

    // One row past the limit is read only to learn whether a next page exists,
    // and is not returned. The cursor is the last returned row's timestamp, so
    // rows sharing it are skipped - which is why a set that writes many rows at
    // one instant should carry them in a single page rather than page through.
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    return hasMore && last ? { rows: page, next: String(last.t) } : { rows: page }
  }

  remove(moduleId: string, setId: string, query: ModuleRecordQuery = {}): number {
    this.setGrant(moduleId, setId)
    this.flush()
    const from = query.from ?? -Infinity
    const to = query.to ?? Infinity
    let removed = 0
    for (const file of dayFiles(setDir(moduleId, setId))) {
      const rows = parseRows(file.file)
      const keep = rows.filter((row) => {
        const matched = row.t >= from && row.t < to && (query.key == null || row.key === query.key)
        if (matched) removed++
        return !matched
      })
      if (keep.length === rows.length) continue
      try {
        rmSync(file.file, { force: true })
        if (keep.length) {
          appendFileSync(file.file, `${keep.map((r) => JSON.stringify(r)).join('\n')}\n`, {
            mode: 0o600
          })
        }
      } catch (err) {
        log(`module storage: ${moduleId}/${setId} could not be rewritten: ${String(err)}`)
      }
    }
    this.writeLedger()
    return removed
  }

  private setBytes(moduleId: string, setId: string): number {
    return dayFiles(setDir(moduleId, setId)).reduce((sum, f) => sum + f.bytes, 0)
  }

  private fileBytes(file: string): number {
    try {
      return statSync(file).size
    } catch {
      return 0
    }
  }

  usage(moduleId: string, historyBytes = 0): ModuleStorageUsage {
    this.flush()
    const grant = this.grants.get(moduleId)
    const root = moduleDataPath(moduleId)
    // Per-host documents are the `<hostKey>.json` files at the root of the
    // module's folder; `records/` is a directory and is counted separately.
    const hostDataBytes = existsSync(root)
      ? readdirSync(root)
          .filter((name) => name.endsWith('.json'))
          .reduce((sum, name) => sum + this.fileBytes(join(root, name)), 0)
      : 0

    const sets: ModuleStorageUsage['sets'] = []
    let recordBytes = 0
    for (const set of grant?.records ?? []) {
      const files = dayFiles(setDir(moduleId, set.id))
      const bytes = files.reduce((sum, f) => sum + f.bytes, 0)
      recordBytes += bytes
      let rows = 0
      let oldestMs: number | null = null
      let newestMs: number | null = null
      for (const file of files) {
        for (const row of parseRows(file.file)) {
          rows++
          if (oldestMs == null || row.t < oldestMs) oldestMs = row.t
          if (newestMs == null || row.t > newestMs) newestMs = row.t
        }
      }
      sets.push({
        id: set.id,
        label: set.label,
        bytes,
        grantedBytes: set.grantedBytes,
        rows,
        oldestMs,
        newestMs
      })
    }

    const configBytes = this.fileBytes(moduleConfigPath(moduleId))
    // Secrets are reported as a count and never as bytes or names. How much
    // room a handful of encrypted passwords takes is not a number anyone acts
    // on, and a key like `machine/10.0.0.5/root` is itself worth not printing.
    const secrets = moduleSecrets.count(moduleId)
    return {
      moduleId,
      configBytes,
      hostDataBytes,
      historyBytes,
      recordBytes,
      totalBytes: configBytes + hostDataBytes + historyBytes + recordBytes,
      secretEntries: secrets.entries,
      secretsUnreadable: secrets.unreadable,
      sets
    }
  }

  /** Every installed module's footprint, for Settings. */
  usageAll(historyBytesFor?: (moduleId: string) => number): ModuleStorageUsage[] {
    return [...this.grants.keys()].map((id) => this.usage(id, historyBytesFor?.(id) ?? 0))
  }

  /** Remove every record set of one module - uninstall, or the user asking. */
  clear(moduleId: string): void {
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(`${moduleId}${KEY_SEP}`)) this.pending.delete(key)
    }
    try {
      rmSync(recordsRoot(moduleId), { recursive: true, force: true })
    } catch (err) {
      log(`module storage: could not clear ${moduleId}: ${String(err)}`)
    }
    this.writeLedger()
  }

  /**
   * A cheap summary Settings can read without walking every bucket. It is a
   * cache, not a source of truth: every figure in it can be recomputed, and a
   * stale or missing ledger costs a slower render, never a wrong decision.
   */
  private writeLedger(): void {
    try {
      const modules: Record<string, { records: number; sets: number }> = {}
      for (const grant of this.grants.values()) {
        modules[grant.moduleId] = {
          records: grant.records.reduce(
            (sum, set) => sum + this.setBytes(grant.moduleId, set.id),
            0
          ),
          sets: grant.records.length
        }
      }
      writeAtomicPrivateJson(ledgerFile(), { version: 1, at: Date.now(), modules })
    } catch {
      // The ledger is a cache; failing to write it must never fail an append.
    }
  }

  dispose(): void {
    this.flush()
    if (this.flushTimer) clearInterval(this.flushTimer)
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.flushTimer = null
    this.sweepTimer = null
  }
}

export const moduleStorage = new ModuleStorage()
