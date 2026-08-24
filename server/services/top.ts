import type { TopConsumersSnapshot, TopProcEntry } from '@shared/types'
import { splitSections } from '@shared/shell'
import { SS_CMD, parseSs } from '@shared/ss'
import { connection, type ConnectionManager } from '../connection'
import { roundSample } from './history'
import { Poller } from './poller'

/** How many processes each Overview card can possibly want to show. */
const TOP_N = 10

/**
 * Names and resident memory. `comm` is last so a command name containing
 * spaces ("Web Content") cannot shift the numeric column. CPU deliberately
 * does not come from here - see CPU_CMD.
 */
const PS_CMD = `ps axo pid,rss,comm --no-headers 2>/dev/null`

/**
 * Reads `pid utime+stime` (jiffies) out of every `/proc/PID/stat` handed to
 * it. Exported without its file list so a test can run the real thing over a
 * fixture tree - there is no other way to find out whether a command that
 * only ever executes on the target machine works.
 *
 * `ps pcpu` would be one column cheaper but answers a different question -
 * cputime/elapsed, an average over the whole life of the process. On a host
 * with days of uptime that ranks the daemon that ran hard last night above
 * the worker that is pinning a core right now, and it disagrees with the
 * headline % on the same card, which is a /proc/stat delta per tick. A
 * jiffies delta is the same measure as that headline.
 *
 * Each file is read with `getline` rather than left to awk to open as input.
 * A pid can exit between the shell expanding the glob and awk reaching its
 * file, and an input file awk cannot open is *fatal* - gawk and mawk both
 * stop there, dropping every process that sorted after it, and nothing shows:
 * the message goes to /dev/null and the exit status belongs to whichever
 * command ends the composite. A `getline` that cannot open just returns -1.
 * On a busy host - the one this card exists for - that is most ticks.
 *
 * The `pid (comm)` prefix is dropped before splitting, because comm may
 * contain spaces and parentheses ("(sd-pam)"); awk matches leftmost-longest,
 * so `\(.*\) ` ends at the last `) `, which is where comm really ends. The
 * pid comes from the path (its second-to-last component) for the same reason.
 */
export const CPU_SWEEP_AWK =
  `awk 'BEGIN { for (i = 1; i < ARGC; i++) { path = ARGV[i]; ` +
  `if ((getline line < path) <= 0) { close(path); continue } close(path); ` +
  `n = split(path, p, "/"); sub(/^[0-9]+ \\(.*\\) /, "", line); ` +
  `if (split(line, f, " ") >= 13) print p[n - 1], f[12] + f[13] } exit }'`

const CPU_CMD = `${CPU_SWEEP_AWK} /proc/[0-9]*/stat 2>/dev/null`

/** Jiffies per second, when `getconf CLK_TCK` cannot say. 100 on every mainstream Linux. */
const DEFAULT_CLK_TCK = 100

/**
 * Reads `read_bytes` and `write_bytes` out of every `/proc/PID/io` handed to
 * it, printing `pid read write`. Exported without its file list for the same
 * reason as CPU_SWEEP_AWK above, and reading each file the same way, for the
 * same reason: this sweep prints from a loop rather than an END block now, but
 * either way one unopenable input file ends the whole run, and a pid exiting
 * between the shell expanding the glob and awk reaching its file is the normal
 * case on a busy host. It printed nothing at all on those ticks - not a short
 * list, an empty one - and said nothing about why.
 *
 * `find -readable` used to keep unreadable files out of that list: without
 * sudo only the connecting user's processes can be read, and every other
 * process was a fatal open. `getline` returns -1 for those too, so the sweep
 * now uses the same `/proc/[0-9]*` glob as the CPU one - which also spares a
 * `find` process per tick and a predicate busybox does not have. The trailing
 * `/dev/null` went with it: it was there so an empty file list could not leave
 * awk reading the shell's stdin, and `exit` from BEGIN never reads input.
 */
export const PIO_SWEEP_AWK =
  `awk 'BEGIN { for (i = 1; i < ARGC; i++) { path = ARGV[i]; r = ""; w = ""; ` +
  `while ((getline line < path) > 0) { split(line, f, " "); ` +
  `if (f[1] == "read_bytes:") r = f[2]; else if (f[1] == "write_bytes:") w = f[2] } ` +
  `close(path); if (r == "") continue; ` +
  `n = split(path, p, "/"); print p[n - 1], r, w + 0 } exit }'`

/** Same /proc/PID/io sweep the disk collector uses; one awk, one roundtrip. */
const PIO_CMD = `${PIO_SWEEP_AWK} /proc/[0-9]*/io 2>/dev/null`

interface IoCounters {
  read: number
  write: number
}

function topBy(entries: TopProcEntry[]): TopProcEntry[] {
  return entries
    .filter((e) => e.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, TOP_N)
}

/**
 * Which of the two extra sweeps this tick includes. Both are expensive (a
 * /proc walk and an `ss` dump), and both only feed the per-process line
 * inside a card - the Disk I/O and Network cards themselves belong to the app
 * and are fed by the `system` stream, so they keep their headline rates
 * either way. The sweeps are skipped when the module that line links to is
 * not running (`applyPollers` in ipc.ts is where that is decided).
 */
export interface TopProbes {
  /** /proc/PID/io, for the "busiest processes" line on the Disk I/O card. */
  perProcessIo: boolean
  /** ss byte counters, for the same line on the Network card. */
  perProcessNet: boolean
}

/**
 * Which process is eating each resource right now. The Overview cards show
 * the top few per card, so all four answers come from one tick instead of
 * four separate polls.
 */
export class TopConsumersService {
  latest: TopConsumersSnapshot | null = null
  private probes: TopProbes = { perProcessIo: true, perProcessNet: true }
  /** Monotonic reading (ms) of the previous tick - see the comment on `dt` in sample(). */
  private prevMono = 0
  private prevCpu = new Map<number, number>()
  private prevIo = new Map<number, IoCounters>()
  private prevSock = new Map<string, { acked: number; received: number }>()
  /** 0 until the target has answered `getconf CLK_TCK`; asked once per connection. */
  private clkTck = 0
  /**
   * Bumped whenever the counters below stop describing the same thing: a
   * reset (this machine disconnected, or the poller was switched off), or a
   * change to which sweeps run. A tick can be twenty seconds in flight, so
   * without this its answer lands after the reset and re-seeds every counter
   * - and `latest` - with the previous connection's processes.
   */
  private revision = 0
  readonly poller: Poller

  constructor(
    private emit: (snap: TopConsumersSnapshot) => void,
    private readonly target: ConnectionManager = connection,
    pollerName = 'top-consumers',
    /**
     * Monotonic clock for the rate math - see the comment on `dt` in
     * `sample()`, and `SystemMetricsService`, which takes the same argument
     * for the same reason. Overridable because `performance.now()` does not
     * advance under `vi.setSystemTime()`, so a test simulating the time
     * between two ticks has to drive this rather than the wall clock.
     */
    private readonly monoNow: () => number = () => performance.now()
  ) {
    this.poller = new Poller(pollerName, () => this.sample())
  }

  configure(probes: TopProbes): void {
    const changed =
      this.probes.perProcessIo !== probes.perProcessIo ||
      this.probes.perProcessNet !== probes.perProcessNet
    this.probes = probes
    if (!changed) return
    // A counter nobody reads still ages. Kept across a switch-off, it would
    // meet the first tick after switching back on as an hours-old baseline
    // divided by one interval - a process that wrote a gigabyte overnight
    // arriving as a gigabyte per second.
    if (!probes.perProcessIo) this.prevIo = new Map()
    if (!probes.perProcessNet) this.prevSock = new Map()
    this.revision++
  }

  reset(): void {
    this.latest = null
    this.prevMono = 0
    this.prevCpu = new Map()
    this.prevIo = new Map()
    this.prevSock = new Map()
    this.clkTck = 0
    this.revision++
  }

  private compositeCmd(): string {
    const parts = [`echo '===PS==='; ${PS_CMD}`, `echo '===CPU==='; ${CPU_CMD}`]
    if (!this.clkTck) parts.push(`echo '===CLK==='; getconf CLK_TCK 2>/dev/null`)
    if (this.probes.perProcessIo) parts.push(`echo '===PIO==='; ${PIO_CMD}`)
    if (this.probes.perProcessNet) parts.push(`echo '===SS==='; ${SS_CMD}`)
    return parts.join('; ')
  }

  /** One tick. Public so a caller - and a test - can force a reading. */
  async sample(): Promise<void> {
    if (!this.target.connected) return
    const useSudo = this.target.status().hasSudo === true
    const cmd = this.compositeCmd()
    const revision = this.revision
    const res = useSudo
      ? await this.target.execSudo(cmd, { timeoutMs: 20000 })
      : await this.target.exec(cmd, { timeoutMs: 20000 })
    // Whatever this measured belongs to a machine, or a set of sweeps, that
    // is no longer the current one. Everything below writes to state shared
    // with the next tick, so the only safe thing to do with it is drop it.
    if (revision !== this.revision) return
    if (res.code !== 0 && !res.stdout) return
    const t = Date.now()
    const mono = this.monoNow()
    const sec = splitSections(res.stdout)
    // Monotonic, unlike `t`: every rate below divides by this, and a wall
    // clock delta would spike (or go negative) the moment the system clock is
    // stepped - NTP correcting drift, someone running `date -s` - though no
    // real time passed for this process. A tick with no sane elapsed time
    // lists no rates at all rather than inventing them.
    const elapsedMs = this.prevMono ? mono - this.prevMono : 0
    const dt = elapsedMs > 0 ? elapsedMs / 1000 : 0

    // Asked for only while unknown, so a machine without `getconf` settles on
    // the default instead of paying for the probe on every tick.
    if (sec.has('CLK')) {
      const clk = parseInt((sec.get('CLK') ?? '').trim(), 10)
      this.clkTck = clk > 0 ? clk : DEFAULT_CLK_TCK
    }
    const clkTck = this.clkTck || DEFAULT_CLK_TCK

    // --- Names and memory (a single ps) ---
    const names = new Map<number, string>()
    const memory: TopProcEntry[] = []
    for (const line of (sec.get('PS') ?? '').split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
      if (!m) continue
      const pid = parseInt(m[1], 10)
      const name = m[3].trim()
      names.set(pid, name)
      memory.push({ pid, name, value: (parseInt(m[2], 10) || 0) * 1024 })
    }

    // --- CPU per process (jiffies deltas) ---
    const nextCpu = new Map<number, number>()
    const cpu: TopProcEntry[] = []
    for (const line of (sec.get('CPU') ?? '').split('\n')) {
      const f = line.trim().split(/\s+/)
      if (f.length < 2) continue
      const pid = parseInt(f[0], 10)
      const jiffies = parseInt(f[1], 10)
      if (!Number.isFinite(pid) || !Number.isFinite(jiffies)) continue
      nextCpu.set(pid, jiffies)
      const prev = this.prevCpu.get(pid)
      // Nothing to compare against yet - the first tick after a connect or
      // reset, or a process younger than one tick. Same as disk and network
      // below: a rate needs two readings, so this one is simply not listed.
      if (prev == null || !dt) continue
      // max(0, ...) because a recycled pid can read lower than its predecessor.
      const pct = (Math.max(0, jiffies - prev) / clkTck / dt) * 100
      // Over 100 is honest for a multi-threaded process on several cores.
      if (pct > 0) cpu.push({ pid, name: names.get(pid) ?? `pid ${pid}`, value: roundSample(pct, 1) })
    }
    this.prevCpu = nextCpu

    // --- Disk I/O per process (counter deltas) ---
    const nextIo = new Map<number, IoCounters>()
    const disk: TopProcEntry[] = []
    for (const line of (sec.get('PIO') ?? '').split('\n')) {
      const f = line.trim().split(/\s+/)
      if (f.length < 3) continue
      const pid = parseInt(f[0], 10)
      if (!Number.isFinite(pid)) continue
      const read = parseInt(f[1], 10) || 0
      const write = parseInt(f[2], 10) || 0
      nextIo.set(pid, { read, write })
      const prev = this.prevIo.get(pid)
      if (!prev || !dt) continue
      const readRate = Math.max(0, read - prev.read) / dt
      const writeRate = Math.max(0, write - prev.write) / dt
      const rate = readRate + writeRate
      if (rate > 0) {
        disk.push({
          pid,
          name: names.get(pid) ?? `pid ${pid}`,
          value: rate,
          read: readRate,
          write: writeRate
        })
      }
    }
    this.prevIo = nextIo

    // --- Network per process (ss byte counters, TCP only) ---
    const nextSock = new Map<string, { acked: number; received: number }>()
    const netByPid = new Map<number, TopProcEntry>()
    for (const r of parseSs(sec.get('SS') ?? '')) {
      if (r.bytesAcked == null && r.bytesReceived == null) continue
      const key = `${r.proto}|${r.local}|${r.peer}`
      const cur = { acked: r.bytesAcked ?? 0, received: r.bytesReceived ?? 0 }
      const prev = this.prevSock.get(key)
      nextSock.set(key, cur)
      if (!prev || !dt || r.pid == null) continue
      const rxRate = Math.max(0, cur.received - prev.received) / dt
      const txRate = Math.max(0, cur.acked - prev.acked) / dt
      if (rxRate + txRate <= 0) continue
      const entry = netByPid.get(r.pid) ?? {
        pid: r.pid,
        name: r.process || names.get(r.pid) || `pid ${r.pid}`,
        value: 0,
        rx: 0,
        tx: 0
      }
      entry.value += rxRate + txRate
      entry.rx = (entry.rx ?? 0) + rxRate
      entry.tx = (entry.tx ?? 0) + txRate
      netByPid.set(r.pid, entry)
    }
    this.prevSock = nextSock

    this.prevMono = mono

    const snap: TopConsumersSnapshot = {
      t,
      sudo: useSudo,
      cpu: topBy(cpu),
      memory: topBy(memory),
      disk: topBy(disk),
      network: topBy([...netByPid.values()])
    }
    this.latest = snap
    this.emit(snap)
  }
}
