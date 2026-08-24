import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExecResult } from '../../../server/executors/types'

function result(partial: Partial<ExecResult> = {}): ExecResult {
  return { stdout: '', stderr: '', code: 0, ...partial }
}

/**
 * Stands in for the executor the tracker builds itself, so the default path -
 * "measure our own pids on our own host" - can be asserted without a real
 * `ps` (which the Windows dev box does not have) and without any way for a
 * connected machine's executor to sneak back in.
 */
const local = vi.hoisted(() => ({
  built: 0,
  exec: vi.fn(async (_command: string, _opts?: unknown) => ({
    stdout: '',
    stderr: '',
    code: 1
  }))
}))

vi.mock('../../../server/executors/local', () => ({
  LocalExecutor: class {
    readonly kind = 'local' as const
    readonly exec = local.exec
    constructor() {
      local.built += 1
    }
  }
}))

import { ServicesTracker } from '../../../server/services/services-tracker'

/** A pid nothing can plausibly own, for the real `process.kill(pid, 0)` path. */
const DEAD_PID = 2_147_483_646

beforeEach(() => {
  local.built = 0
  local.exec.mockClear()
})

describe('ServicesTracker', () => {
  /**
   * A tracked pid is always a child of this server, so the sweep belongs on
   * this server's host. It used to be run through whichever machine was
   * connected - on an SSH-only setup, asking a remote host about pids that
   * only exist here, which found nothing and retired every entry.
   */
  it('sweeps through an executor of its own, never one belonging to a connected machine', async () => {
    const tracker = new ServicesTracker({ isAlive: () => true })
    tracker.registerShell('terminal:remote-box', 'bash', 4242)

    await tracker.snapshot()

    expect(local.built).toBe(1)
    expect(local.exec).toHaveBeenCalledTimes(1)
    expect(local.exec.mock.calls[0]![0]).toBe('ps -o pid=,pcpu=,rss= -p 4242')

    // The second tick reuses it rather than spawning a new executor per sweep.
    await tracker.snapshot()
    expect(local.built).toBe(1)
    expect(local.exec).toHaveBeenCalledTimes(2)
  })

  it('asks the local host about the pids it tracks, and reports what ps measured', async () => {
    const exec = vi.fn(async (_command: string) => result({ stdout: '4242  12.5   2048\n' }))
    const tracker = new ServicesTracker({ exec, isAlive: () => true })
    tracker.registerShell('terminal:local', 'bash', 4242)

    const snap = await tracker.snapshot()

    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec.mock.calls[0]![0]).toBe('ps -o pid=,pcpu=,rss= -p 4242')
    const entry = snap.entries.find((e) => e.pid === 4242)
    expect(entry).toMatchObject({ kind: 'shell', owner: 'terminal:local', cpu: 12.5, memBytes: 2048 * 1024 })
  })

  /**
   * The executor asks for `LC_ALL=C`, so this row should not arrive - but a
   * sudoers file is free to drop `LC_*` on the way to a privileged command,
   * and the whole reading is lost if one comma can fail the match: `ps` prints
   * every row in the same locale, so it is never one row, it is all of them.
   */
  it('reads a CPU percentage a comma-decimal locale printed', async () => {
    const exec = vi.fn(async (_command: string) => result({ stdout: '4242  12,5   2048\n' }))
    const tracker = new ServicesTracker({ exec, isAlive: () => true })
    tracker.registerShell('terminal:local', 'bash', 4242)

    const snap = await tracker.snapshot()

    expect(snap.entries.find((e) => e.pid === 4242)).toMatchObject({
      cpu: 12.5,
      memBytes: 2048 * 1024
    })
  })

  /**
   * The failure this guards is not `ps` reporting nothing - procps exits 1
   * with an empty list when every pid asked about is gone, which is a real
   * answer. It is the sweep never running: the 5 s timeout firing under load
   * (code 124), no shell to spawn (127), a disposed executor (255). One such
   * tick used to delete every tracked stream and shell that had a pid, and
   * nothing ever put them back while the processes kept running.
   */
  it('keeps every tracked process when the ps sweep itself fails', async () => {
    const exec = vi.fn(async (_command: string) => result({ stdout: '', code: 124 }))
    const tracker = new ServicesTracker({ exec, isAlive: () => true })
    tracker.registerShell('terminal:local', 'bash', 4242)
    tracker.registerStream('docker', 'docker logs -f abc', 77)

    const first = await tracker.snapshot()
    expect(first.entries.filter((e) => e.kind === 'shell' || e.kind === 'stream')).toHaveLength(2)
    // Listed, but honestly: no reading was taken this tick.
    const shell = first.entries.find((e) => e.pid === 4242)
    expect(shell).toBeDefined()
    expect(shell).not.toHaveProperty('cpu')
    expect(shell).not.toHaveProperty('memBytes')

    // And they are still there on the next tick - the entry was not consumed.
    const second = await tracker.snapshot()
    expect(second.entries.filter((e) => e.kind === 'shell' || e.kind === 'stream')).toHaveLength(2)
  })

  it('keeps a process ps missed even when the sweep ran fine', async () => {
    // procps exits 1 when one of the pids is gone, printing the live ones.
    const exec = vi.fn(async (_command: string) => result({ stdout: '77  1.0   1024\n', code: 1 }))
    const tracker = new ServicesTracker({ exec, isAlive: () => true })
    tracker.registerShell('terminal:local', 'bash', 4242)
    tracker.registerStream('docker', 'docker logs -f abc', 77)

    const snap = await tracker.snapshot()

    expect(snap.entries.find((e) => e.pid === 77)).toMatchObject({ cpu: 1, memBytes: 1024 * 1024 })
    const missed = snap.entries.find((e) => e.pid === 4242)
    expect(missed).toMatchObject({ label: 'bash' })
    expect(missed).not.toHaveProperty('cpu')
  })

  it('retires an entry on the liveness probe, not on whether ps printed a row', async () => {
    const exec = vi.fn(async (_command: string) => result({ stdout: '', code: 1 }))
    const alive = new Set([77])
    const tracker = new ServicesTracker({ exec, isAlive: (pid) => alive.has(pid) })
    tracker.registerShell('terminal:local', 'bash', 4242)
    tracker.registerStream('docker', 'docker logs -f abc', 77)

    const snap = await tracker.snapshot()

    expect(snap.entries.find((e) => e.pid === 4242)).toBeUndefined()
    expect(snap.entries.find((e) => e.pid === 77)).toBeDefined()
    // Gone for good: the next sweep no longer asks about the dead pid.
    await tracker.snapshot()
    expect(exec.mock.calls[1]![0]).toBe('ps -o pid=,pcpu=,rss= -p 77')
  })

  it('runs no sweep at all when nothing tracked has a pid', async () => {
    const exec = vi.fn(async (_command: string) => result())
    const tracker = new ServicesTracker({ exec, isAlive: () => true })
    tracker.registerStream('gpu', 'nvidia-smi -l')

    const snap = await tracker.snapshot()

    expect(exec).not.toHaveBeenCalled()
    expect(snap.entries.find((e) => e.kind === 'stream')).toMatchObject({
      label: 'nvidia-smi -l',
      command: 'nvidia-smi -l'
    })
  })

  it('uses process.kill(pid, 0) by default, so a live server process survives and a dead pid does not', async () => {
    const exec = vi.fn(async (_command: string) => result({ stdout: '', code: 1 }))
    const tracker = new ServicesTracker({ exec })
    tracker.registerShell('terminal:local', 'this process', process.pid)
    tracker.registerShell('terminal:local', 'long gone', DEAD_PID)

    const snap = await tracker.snapshot()

    expect(snap.entries.find((e) => e.pid === process.pid && e.kind === 'shell')).toBeDefined()
    expect(snap.entries.find((e) => e.pid === DEAD_PID)).toBeUndefined()
  })

  /**
   * A tick is only reported once it has finished, so the quiet between two
   * reports is the interval plus the tick. A sweep that takes longer than its
   * own interval - a fleet fan-out over slow SSH, a `ps` on a loaded box -
   * therefore looked stale on every single pass: it vanished from Sub
   * services and came back a moment later, on and on, while running fine.
   */
  it('keeps a poller whose tick runs longer than its own interval', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const tracker = new ServicesTracker({ isAlive: () => true })
    tracker.noteTick('service-fleet:sweep', 8_000, 5_000)

    // Next report is one interval plus one 8 s sweep away.
    clock.mockReturnValue(1_000 + 13_000)
    const snap = await tracker.snapshot()

    expect(snap.entries.map((e) => e.label)).toContain('service-fleet:sweep')
  })

  /**
   * The other half of the same rule: a poller that really has stopped - its
   * module switched off, its machine disconnected - still has to leave the
   * list, because nothing else removes it.
   */
  it('drops a poller that has gone quiet for good', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
    const tracker = new ServicesTracker({ isAlive: () => true })
    tracker.noteTick('service-fleet:sweep', 8_000, 5_000)

    clock.mockReturnValue(1_000 + 60_000)
    const snap = await tracker.snapshot()

    expect(snap.entries.map((e) => e.kind)).toEqual(['self'])
  })

  it('still counts pollers and the server itself while the sweep is failing', async () => {
    const exec = vi.fn(async (_command: string) => result({ stdout: '', code: 255 }))
    const tracker = new ServicesTracker({ exec, isAlive: () => true })
    tracker.registerShell('terminal:local', 'bash', 4242)
    tracker.noteTick('gpu:sample', 12, 2_000)

    const snap = await tracker.snapshot()

    expect(snap.entries.map((e) => e.kind).sort()).toEqual(['poller', 'self', 'shell'])
    expect(snap.count).toBe(3)
    expect(snap.selfMemBytes).toBeGreaterThan(0)
  })
})
