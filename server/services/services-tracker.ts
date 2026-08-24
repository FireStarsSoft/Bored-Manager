import { parseDecimal } from '@shared/shell'
import type { ServiceEntry, ServicesSnapshot } from '@shared/types'
import { LocalExecutor } from '../executors/local'
import type { ExecOptions, ExecResult } from '../executors/types'
import { roundSample } from './history'

type ExecFn = (command: string, opts?: ExecOptions) => Promise<ExecResult>

/** A poller's entry ages out after this many missed intervals (see stalenessWindow). */
const POLLER_STALE_FACTOR = 2

/**
 * Exit codes an executor reports about itself rather than about the command:
 * a timed-out (124) or over-long (125) run, a shell that could not be spawned
 * (127), a cancelled/disposed operation (130), a dead or disconnected
 * executor (255). `ps` itself only exits 0 (every pid found) or 1 (some pid
 * missing - the live ones are still printed), so any of these means the sweep
 * never ran and its empty output says nothing about the tracked processes.
 */
const EXEC_FAILURE_CODES = new Set([124, 125, 127, 130, 255])

const SELF_STARTED_AT = Date.now()

/**
 * Is the process behind a tracked pid still there? Every pid this file sees
 * is a child of this server (see ServiceEntry.pid), so the kernel answers
 * directly instead of the answer being inferred from whether `ps` printed a
 * row - one failed sweep must not retire every live terminal and stream.
 * EPERM means alive but not ours to signal; only ESRCH means gone.
 */
function pidAlive(pid: number): boolean {
  // 0 and negatives address a process *group* in POSIX - never something this
  // tracker holds, and not something to go signalling by accident.
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export interface ServicesTrackerOptions {
  /**
   * Runs the `ps` sweep. Defaults to a private local executor, because a
   * tracked pid is always a child of this server: `ps`-ing it on whichever
   * SSH target happens to be connected reads an unrelated process, or none.
   */
  exec?: ExecFn
  /** Liveness probe for a tracked pid. Injectable for tests. */
  isAlive?: (pid: number) => boolean
}

interface LiveEntry {
  id: string
  kind: 'stream' | 'shell'
  owner: string
  label: string
  pid?: number
  startedAt: number
}

interface PollerEntry {
  owner: string
  intervalMs: number
  lastTickMs: number
  startedAt: number
  /**
   * Last time noteTick() saw this poller, as `performance.now()` (ms) - how
   * staleness is detected. Monotonic on purpose: a wall-clock step (NTP, a
   * manual `date -s`) must not make every poller look stale (clock jumped
   * forward) or immortal (clock jumped back) for one tick.
   */
  lastSeenAt: number
}

/** `docker:local:containers` -> `docker`, `core:top-consumers:local` -> `core`; a name with no `:` at all is the app's own. */
function ownerFromPollerName(name: string): string {
  const i = name.indexOf(':')
  return i > 0 ? name.slice(0, i) : 'core'
}

function clampPct(v: number): number {
  return Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : 0
}

/**
 * Registry of everything the app itself runs, so a snapshot can answer "what
 * is Bored Manager costing" alongside "what is the target machine doing".
 * One instance for the whole process - there is only ever one server.
 */
export class ServicesTracker {
  private live = new Map<string, LiveEntry>()
  private pollers = new Map<string, PollerEntry>()
  private counter = 0
  private prevCpuUsage: NodeJS.CpuUsage | null = null
  /** Monotonic (performance.now(), ms), for the same reason as PollerEntry.lastSeenAt. */
  private prevCpuAtMono = performance.now()
  /** Created on the first sweep that needs it, kept for the process lifetime. */
  private localExecutor: LocalExecutor | null = null

  constructor(private readonly options: ServicesTrackerOptions = {}) {}

  /** A long-running command with a live output stream (module `ctx.stream`, package actions, ...). */
  registerStream(owner: string, command: string, pid?: number): () => void {
    return this.registerLive('stream', owner, command, pid)
  }

  /** An interactive PTY (a terminal tab). */
  registerShell(owner: string, label: string, pid?: number): () => void {
    return this.registerLive('shell', owner, label, pid)
  }

  private registerLive(kind: 'stream' | 'shell', owner: string, label: string, pid?: number): () => void {
    const id = `${kind}-${++this.counter}`
    this.live.set(id, { id, kind, owner, label, pid, startedAt: Date.now() })
    return () => {
      this.live.delete(id)
    }
  }

  /**
   * Called from every `Poller` tick, whether or not it belongs to this
   * tracker's own `core:services` poller - that is how a module's poller
   * shows up here without the module knowing this file exists. A poller that
   * stops calling this (switched off, its module disabled) is not removed
   * here: it just ages out of `snapshot()` once it goes quiet for too long.
   */
  noteTick(pollerName: string, durationMs: number, intervalMs: number): void {
    const prev = this.pollers.get(pollerName)
    this.pollers.set(pollerName, {
      owner: ownerFromPollerName(pollerName),
      intervalMs,
      lastTickMs: durationMs,
      startedAt: prev?.startedAt ?? Date.now(),
      lastSeenAt: performance.now()
    })
  }

  /** Node's own cost: CPU from the delta since the last snapshot, RSS as of now. */
  private selfEntry(nowMono: number): ServiceEntry {
    const usage = process.cpuUsage()
    let cpu = 0
    if (this.prevCpuUsage) {
      const dtMs = nowMono - this.prevCpuAtMono
      const busyMs = (usage.user - this.prevCpuUsage.user + (usage.system - this.prevCpuUsage.system)) / 1000
      cpu = dtMs > 0 ? clampPct((busyMs / dtMs) * 100) : 0
    }
    this.prevCpuUsage = usage
    this.prevCpuAtMono = nowMono
    return {
      id: 'self',
      kind: 'self',
      owner: 'core',
      label: 'node server',
      pid: process.pid,
      startedAt: SELF_STARTED_AT,
      cpu: roundSample(cpu),
      memBytes: process.memoryUsage().rss
    }
  }

  /**
   * How long a poller may go unheard from before it counts as gone. A tick is
   * only reported once it finishes, so the gap between two reports is the
   * interval plus the tick itself - and a poller whose tick outlasts its own
   * interval (a fleet sweep over slow SSH, a `ps` on a loaded box) would
   * otherwise pass this line while running perfectly well, disappearing from
   * Sub services and coming back a second later on every sweep.
   */
  private stalenessWindow(p: PollerEntry): number {
    return Math.max(p.intervalMs * POLLER_STALE_FACTOR, p.intervalMs + p.lastTickMs * 2)
  }

  private prunePollers(nowMono: number): void {
    for (const [name, p] of this.pollers) {
      const idleMs = nowMono - p.lastSeenAt
      if (idleMs > this.stalenessWindow(p)) this.pollers.delete(name)
    }
  }

  private exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    if (this.options.exec) return this.options.exec(command, opts)
    this.localExecutor ??= new LocalExecutor()
    return this.localExecutor.exec(command, opts)
  }

  /**
   * `ps` fields are KB for rss; everything else in this file works in bytes.
   * Returns null when the sweep itself failed: "the reading is unavailable"
   * is a different answer from "no process matched", and only the latter says
   * anything about the pids that were asked about.
   */
  private async readProcStats(
    pids: number[]
  ): Promise<Map<number, { cpu: number; memBytes: number }> | null> {
    const res = await this.exec(`ps -o pid=,pcpu=,rss= -p ${pids.join(',')}`, { timeoutMs: 5000 })
    if (res.signal || EXEC_FAILURE_CODES.has(res.code)) return null
    const out = new Map<number, { cpu: number; memBytes: number }>()
    for (const line of res.stdout.split('\n')) {
      // The comma is not expected - commands go out under `LC_ALL=C` - but a
      // sudoers file that drops `LC_*` would otherwise cost every row here.
      const m = line.trim().match(/^(\d+)\s+([\d.,]+)\s+(\d+)$/)
      if (!m) continue
      out.set(Number(m[1]), { cpu: parseDecimal(m[2]), memBytes: Number(m[3]) * 1024 })
    }
    return out
  }

  /**
   * One reading of everything the app is running right now. The `ps` sweep
   * runs on this server's own host (see ServicesTrackerOptions.exec) - a pid
   * is only ever captured for a local child/node-pty (see ServiceEntry.pid),
   * never for a process on a connected target.
   */
  async snapshot(): Promise<ServicesSnapshot> {
    const now = Date.now()
    const nowMono = performance.now()
    const self = this.selfEntry(nowMono)
    const entries: ServiceEntry[] = [self]
    const isAlive = this.options.isAlive ?? pidAlive

    const withPid = [...this.live.values()].filter((e): e is LiveEntry & { pid: number } => e.pid != null)
    const stats = withPid.length ? await this.readProcStats(withPid.map((e) => e.pid)) : null

    for (const e of this.live.values()) {
      // Only a `stream` entry's label doubles as its command - a `shell`'s is
      // a display title (the terminal tab name), not something to run.
      const command = e.kind === 'stream' ? e.label : undefined
      if (e.pid == null) {
        entries.push({ id: e.id, kind: e.kind, owner: e.owner, label: e.label, command, startedAt: e.startedAt })
        continue
      }
      if (!isAlive(e.pid)) {
        // The process behind this entry is gone but nothing told us - drop it.
        this.live.delete(e.id)
        continue
      }
      // Still running, so it stays listed even without a cost reading: `ps`
      // may have printed no row for it (started after the snapshot ps takes)
      // or may not have run at all this tick.
      const s = stats?.get(e.pid)
      entries.push({
        id: e.id,
        kind: e.kind,
        owner: e.owner,
        label: e.label,
        command,
        pid: e.pid,
        startedAt: e.startedAt,
        ...(s ? { cpu: s.cpu, memBytes: s.memBytes } : {})
      })
    }

    this.prunePollers(nowMono)
    for (const [name, p] of this.pollers) {
      entries.push({
        id: `poller:${name}`,
        kind: 'poller',
        owner: p.owner,
        label: name,
        startedAt: p.startedAt,
        intervalMs: p.intervalMs,
        lastTickMs: p.lastTickMs,
        estCostPct: p.intervalMs > 0 ? roundSample((p.lastTickMs / p.intervalMs) * 100) : 0
      })
    }

    let totalCpu = 0
    let totalMemBytes = 0
    for (const e of entries) {
      if (typeof e.cpu === 'number') totalCpu += e.cpu
      if (typeof e.memBytes === 'number') totalMemBytes += e.memBytes
    }
    return {
      t: now,
      totalCpu: roundSample(totalCpu),
      totalMemBytes,
      count: entries.length,
      selfCpu: self.cpu ?? 0,
      selfMemBytes: self.memBytes ?? 0,
      entries
    }
  }
}

export const tracker = new ServicesTracker()
