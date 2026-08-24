import type { CollectorSettings, SystemSnapshot } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/types'
import { PHYSICAL_DISK, splitSections } from '@shared/shell'
import { connection, type ConnectionManager } from '../connection'
import { Poller } from './poller'

const HISTORY_MS = 5 * 60 * 1000

interface CpuTimes {
  busy: number
  total: number
}

interface RawSample {
  t: number
  /** Monotonic counterpart to `t` (ms, from performance.now()), used only for rate math - see the comment on `dt` below. */
  mono: number
  cpus: Map<string, CpuTimes>
  netRxBytes: number
  netTxBytes: number
  diskReadBytes: number
  diskWriteBytes: number
}

interface FileSection {
  name: string
  path: string
}

export class SystemMetricsService {
  history: SystemSnapshot[] = []
  private prev: RawSample | null = null
  private hostname: string | null = null
  private collectors: CollectorSettings = DEFAULT_SETTINGS.collectors
  private collectorsRevision = 0
  private suppressCpuRate = false
  private suppressNetworkRate = false
  private suppressDiskRate = false
  /** Reused verbatim when `dt` cannot be trusted for a tick - see below. */
  private lastRates = { netRx: 0, netTx: 0, diskRead: 0, diskWrite: 0 }
  readonly poller: Poller

  constructor(
    private emit: (snap: SystemSnapshot) => void,
    private readonly target: ConnectionManager = connection,
    pollerName = 'system-metrics',
    /**
     * Monotonic clock for rate math - see the comment on `dt` in `sample()`.
     * Overridable because neither `performance.now()` nor
     * `process.hrtime.bigint()` advance under `vi.useFakeTimers()`/
     * `vi.setSystemTime()`, so a test simulating elapsed time for a rate has
     * to drive this instead of the wall clock.
     */
    private readonly monoNow: () => number = () => performance.now()
  ) {
    this.poller = new Poller(pollerName, () => this.sample())
  }

  /** Only the sections whose collector is enabled are read on the target. */
  configure(collectors: CollectorSettings): void {
    const changed =
      this.collectors.cpu !== collectors.cpu ||
      this.collectors.memory !== collectors.memory ||
      this.collectors.network !== collectors.network ||
      this.collectors.disk !== collectors.disk
    if (!this.collectors.cpu && collectors.cpu) this.suppressCpuRate = true
    if (!this.collectors.network && collectors.network) this.suppressNetworkRate = true
    if (!this.collectors.disk && collectors.disk) this.suppressDiskRate = true
    this.collectors = collectors
    if (changed) this.collectorsRevision++
  }

  /** False when every section this service could collect is disabled. */
  hasEnabledSections(): boolean {
    const c = this.collectors
    return c.cpu || c.memory || c.network || c.disk
  }

  private compositeCmd(c: CollectorSettings = this.collectors): string {
    const parts: string[] = []
    if (c.cpu) parts.push(`echo '===STAT==='; cat /proc/stat`)
    if (c.memory) parts.push(`echo '===MEM==='; cat /proc/meminfo`)
    if (c.network) parts.push(`echo '===NET==='; cat /proc/net/dev`)
    if (c.disk) parts.push(`echo '===DISK==='; cat /proc/diskstats`)
    parts.push(
      `echo '===UPTIME==='; cat /proc/uptime`,
      `echo '===LOAD==='; cat /proc/loadavg`,
      `echo '===HOST==='; hostname`
    )
    return parts.join('; ')
  }

  private fileSections(c: CollectorSettings): FileSection[] {
    const sections: FileSection[] = []
    if (c.cpu) sections.push({ name: 'STAT', path: '/proc/stat' })
    if (c.memory) sections.push({ name: 'MEM', path: '/proc/meminfo' })
    if (c.network) sections.push({ name: 'NET', path: '/proc/net/dev' })
    if (c.disk) sections.push({ name: 'DISK', path: '/proc/diskstats' })
    sections.push(
      { name: 'UPTIME', path: '/proc/uptime' },
      { name: 'LOAD', path: '/proc/loadavg' }
    )
    return sections
  }

  reset(): void {
    this.collectorsRevision++
    this.history = []
    this.prev = null
    this.hostname = null
    this.suppressCpuRate = false
    this.suppressNetworkRate = false
    this.suppressDiskRate = false
    this.lastRates = { netRx: 0, netTx: 0, diskRead: 0, diskWrite: 0 }
  }

  private async compositeSections(
    collectors: CollectorSettings
  ): Promise<Map<string, string> | null> {
    const res = await this.target.exec(this.compositeCmd(collectors), {
      timeoutMs: 15000
    })
    if (res.code !== 0 && !res.stdout) return null
    return splitSections(res.stdout)
  }

  private async sampleSections(
    collectors: CollectorSettings
  ): Promise<Map<string, string> | null> {
    const wanted = this.fileSections(collectors)
    const files = await this.target.readFiles(wanted.map((section) => section.path))
    if (files === null || files.some((file) => !file.ok)) {
      return this.compositeSections(collectors)
    }

    const sections = new Map<string, string>()
    for (let index = 0; index < wanted.length; index++) {
      sections.set(wanted[index].name, files[index]?.text ?? '')
    }
    // A hostname is effectively immutable during one connection. Cache the
    // one shell lookup so local /proc sampling remains zero-process thereafter.
    if (this.hostname === null) {
      const host = await this.target.exec('hostname', {
        timeoutMs: 15_000,
        maxOutputBytes: 64 * 1024
      })
      // Only an answer is cacheable. A run that timed out, was cut short by a
      // disconnect, or found no `hostname` on the target returns an empty
      // string, and caching that pins every later snapshot of this connection
      // to a blank host - the header included - with nothing to retry it.
      const name = host.stdout.trim()
      if (host.code === 0 && name) this.hostname = name
    }
    sections.set('HOST', this.hostname ?? '')
    return sections
  }

  private async sample(): Promise<void> {
    if (!this.target.connected) return
    const collectors = this.collectors
    const revision = this.collectorsRevision
    const sec = await this.sampleSections(collectors)
    if (revision !== this.collectorsRevision) return
    if (!sec) return
    const t = Date.now()
    const mono = this.monoNow()

    // --- CPU ---
    const cpus = new Map<string, CpuTimes>()
    for (const line of (sec.get('STAT') ?? '').split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (!parts[0]?.startsWith('cpu')) continue
      const nums = parts.slice(1).map((n) => parseInt(n, 10) || 0)
      const idle = (nums[3] ?? 0) + (nums[4] ?? 0)
      const total = nums.reduce((a, b) => a + b, 0)
      cpus.set(parts[0], { busy: total - idle, total })
    }

    // --- Network (sum all non-lo interfaces) ---
    let netRxBytes = 0
    let netTxBytes = 0
    for (const line of (sec.get('NET') ?? '').split('\n')) {
      const m = line.match(/^\s*([^\s:]+):\s*(.*)$/)
      if (!m || m[1] === 'lo') continue
      const f = m[2].trim().split(/\s+/)
      netRxBytes += parseInt(f[0], 10) || 0
      netTxBytes += parseInt(f[8], 10) || 0
    }

    // --- Disk I/O (sectors are 512 bytes) ---
    let diskReadBytes = 0
    let diskWriteBytes = 0
    for (const line of (sec.get('DISK') ?? '').split('\n')) {
      const f = line.trim().split(/\s+/)
      if (f.length < 14 || !PHYSICAL_DISK.test(f[2])) continue
      diskReadBytes += (parseInt(f[5], 10) || 0) * 512
      diskWriteBytes += (parseInt(f[9], 10) || 0) * 512
    }

    const raw: RawSample = { t, mono, cpus, netRxBytes, netTxBytes, diskReadBytes, diskWriteBytes }
    const prev = this.prev
    this.prev = raw
    const suppressCpuRate = this.suppressCpuRate
    const suppressNetworkRate = this.suppressNetworkRate
    const suppressDiskRate = this.suppressDiskRate
    if (this.collectors.cpu) this.suppressCpuRate = false
    if (this.collectors.network) this.suppressNetworkRate = false
    if (this.collectors.disk) this.suppressDiskRate = false
    if (!prev) return // need two samples for rates

    // Monotonic, unlike `t`: a byte-rate divides by this, and `t - prev.t`
    // would go wrong (a spike, or a negative dt) the moment the system clock
    // is stepped - NTP correcting drift, or someone running `date -s` - even
    // though no real time jumped for the process. `validDt` false keeps
    // whatever rate was last computed rather than trust a bogus one.
    const dt = (mono - prev.mono) / 1000
    const validDt = dt > 0

    const cpuPct = (key: string): number => {
      if (suppressCpuRate) return 0
      const a = prev.cpus.get(key)
      const b = cpus.get(key)
      if (!a || !b) return 0
      const dTotal = b.total - a.total
      if (dTotal <= 0) return 0
      return Math.min(100, Math.max(0, ((b.busy - a.busy) / dTotal) * 100)) 
    }
    // Whatever /proc/stat listed, in numeric order. Walking `cpu0, cpu1, ...`
    // until one is missing stops at the first gap, and a gap is normal: an
    // offline or hot-unplugged core prints no line at all, so a box with cpu3
    // parked reported three cores out of sixteen - and a box whose cpu0 was
    // parked reported none, leaving the card on skeletons for good.
    const perCore = [...cpus.keys()]
      .filter((key) => /^cpu\d+$/.test(key))
      .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
      .map((key) => cpuPct(key))

    // --- Memory ---
    const memVals: Record<string, number> = {}
    for (const line of (sec.get('MEM') ?? '').split('\n')) {
      const m = line.match(/^(\w+):\s+(\d+)/)
      if (m) memVals[m[1]] = parseInt(m[2], 10) * 1024
    }
    const memTotal = memVals.MemTotal ?? 0
    const memAvail = memVals.MemAvailable ?? 0
    const swapTotal = memVals.SwapTotal ?? 0
    const swapFree = memVals.SwapFree ?? 0

    // --- Load / uptime / hostname ---
    const loadParts = (sec.get('LOAD') ?? '').trim().split(/\s+/)
    const load: [number, number, number] = [
      parseFloat(loadParts[0]) || 0,
      parseFloat(loadParts[1]) || 0,
      parseFloat(loadParts[2]) || 0
    ]
    const uptimeSec = parseFloat((sec.get('UPTIME') ?? '0').trim().split(/\s+/)[0]) || 0
    const hostname = (sec.get('HOST') ?? '').trim()

    const snap: SystemSnapshot = {
      t,
      cpu: { total: cpuPct('cpu'), perCore },
      mem: {
        total: memTotal,
        used: memTotal - memAvail,
        available: memAvail,
        swapTotal,
        swapUsed: swapTotal - swapFree
      },
      netRx: suppressNetworkRate
        ? 0
        : validDt
          ? Math.max(0, (netRxBytes - prev.netRxBytes) / dt)
          : this.lastRates.netRx,
      netTx: suppressNetworkRate
        ? 0
        : validDt
          ? Math.max(0, (netTxBytes - prev.netTxBytes) / dt)
          : this.lastRates.netTx,
      diskRead: suppressDiskRate
        ? 0
        : validDt
          ? Math.max(0, (diskReadBytes - prev.diskReadBytes) / dt)
          : this.lastRates.diskRead,
      diskWrite: suppressDiskRate
        ? 0
        : validDt
          ? Math.max(0, (diskWriteBytes - prev.diskWriteBytes) / dt)
          : this.lastRates.diskWrite,
      load,
      uptimeSec,
      hostname
    }
    this.lastRates = {
      netRx: snap.netRx,
      netTx: snap.netTx,
      diskRead: snap.diskRead,
      diskWrite: snap.diskWrite
    }

    this.history.push(snap)
    const cutoff = t - HISTORY_MS
    while (this.history.length && this.history[0].t < cutoff) this.history.shift()
    this.emit(snap)
  }
}
