import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GpuService } from '../../../modules/gpu/main/service'
import { moduleHarness, type ModuleHarness } from '../../helpers/module-harness'

/**
 * How the GPU module holds a machine open, and lets go of it.
 *
 * Since 2.3.0 the metrics do not come from a poller: one long-lived
 * `nvidia-smi -lms` reads the card at its own rate and the module only parses
 * what arrives. That is one process on the target for as long as somebody is
 * looking, so every path that stops looking - a paused interval, a closed tab,
 * a disconnect, the module being switched off - has to end it, and every path
 * that starts looking again must not end up with two. The generation and
 * attempt counters exist for exactly that, and are what these tests exercise:
 * a handle from an attempt that has been superseded must go quiet rather than
 * emit over the live one.
 */

const GPU_ROW =
  '0, Test GPU, 10, 20, 100, 1000, 50, 100, 200, 50, 250, 200, 30, 1000, 2000, Enabled, 555.1'

/** What the module asks the machine for once a batch of stream rows is in. */
const PROCS = 'GPU-1, 123, worker, 64\n===UUID===\n0, GPU-1\n'

function gpu(options: Parameters<typeof moduleHarness>[2] = {}): {
  harness: ModuleHarness
  service: GpuService
} {
  const harness = moduleHarness('gpu', () => ({ stdout: PROCS, stderr: '', code: 0 }), options)
  return { harness, service: new GpuService(harness.ctx) }
}

/** The `-lms` interval of every stream this module has asked for, in order. */
function streamIntervals(harness: ModuleHarness): number[] {
  return harness.stream.start.mock.calls.map(([command]) => {
    const match = /-lms (\d+)/.exec(String(command))
    return match ? Number(match[1]) : -1
  })
}

function emitted(harness: ModuleHarness, event: string): unknown[] {
  return harness.emit.mock.calls.filter(([name]) => name === event).map(([, payload]) => payload)
}

/** Push one full reading and let the 100 ms batch window close on it. */
async function feed(harness: ModuleHarness): Promise<void> {
  harness.stream.pushData(GPU_ROW + '\n')
  await vi.advanceTimersByTimeAsync(150)
}

describe('the nvidia-smi metrics stream', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-08-24T10:00:00Z') })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens one stream at the requested rate and turns its rows into a reading', async () => {
    const { harness, service } = gpu()

    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    await feed(harness)

    expect(streamIntervals(harness)).toEqual([2_000])
    const [snapshot] = emitted(harness, 'snapshot') as Array<{ available: boolean; gpus: unknown[] }>
    expect(snapshot).toMatchObject({ available: true })
    expect(snapshot.gpus).toHaveLength(1)
    expect(emitted(harness, 'series')).toHaveLength(1)
    expect(service.history).toHaveLength(1)
  })

  /**
   * `applyPollers` runs on every settings change, tab change and machine
   * switch. Restarting the stream each time would kill and respawn
   * `nvidia-smi` on the target for a change that never touched this module.
   */
  it('leaves the stream alone when asked again for the rate it is already running at', async () => {
    const { harness, service } = gpu()

    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    service.poller.start(2_000)
    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)

    expect(streamIntervals(harness)).toEqual([2_000])
    expect(harness.stream.kill).not.toHaveBeenCalled()
  })

  it('replaces the stream when the interval changes, killing the old one first', async () => {
    const { harness, service } = gpu()

    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    service.poller.start(1_000)
    await vi.advanceTimersByTimeAsync(0)

    expect(streamIntervals(harness)).toEqual([2_000, 1_000])
    expect(harness.stream.kill).toHaveBeenCalledTimes(1)
  })

  it('ends the process when the interval is paused, and stays quiet afterwards', async () => {
    const { harness, service } = gpu()
    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    await feed(harness)

    service.poller.start(0)
    harness.emit.mockClear()
    await feed(harness)

    expect(harness.stream.kill).toHaveBeenCalled()
    expect(harness.emit).not.toHaveBeenCalled()
  })

  it('ends the process on stop, and on dispose', async () => {
    const { harness, service } = gpu()
    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)

    service.poller.stop()
    expect(harness.stream.kill).toHaveBeenCalledTimes(1)

    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    service.dispose()
    expect(harness.stream.kill).toHaveBeenCalledTimes(2)
  })

  /**
   * `nvidia-smi` exiting is normally the module's cue to start it again. Once
   * the module has ended the stream itself, the exit it caused must not read
   * as a failure - a retry there would put the process back on a machine
   * nobody is watching, and would count towards giving up on streaming for
   * the rest of the connection.
   */
  it('does not retry the stream it ended itself when the exit arrives', async () => {
    const { harness, service } = gpu()
    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)

    service.poller.stop()
    harness.stream.exit(0)
    await vi.advanceTimersByTimeAsync(30_000)

    expect(streamIntervals(harness)).toEqual([2_000])
    expect(harness.emit).not.toHaveBeenCalled()
  })

  it('retries with a growing delay when the stream will not start', async () => {
    const { harness, service } = gpu({ streamError: new Error('no such file: nvidia-smi') })

    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    expect(streamIntervals(harness)).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(999)
    expect(streamIntervals(harness)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2)
    expect(streamIntervals(harness)).toHaveLength(2)

    // The second delay is twice the first, so a target that cannot stream is
    // not asked once a second forever.
    await vi.advanceTimersByTimeAsync(1_500)
    expect(streamIntervals(harness)).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(600)
    expect(streamIntervals(harness)).toHaveLength(3)
  })

  /**
   * Some targets cannot give the module a long-lived process at all (no PTY,
   * a wrapper that refuses, a driver that exits at once). Retrying forever
   * would leave the page permanently empty, so the module gives up on the
   * stream and reads the card per tick instead - for this connection only.
   */
  it('falls back to per-tick nvidia-smi after the third failure, and says so once', async () => {
    const { harness, service } = gpu({ streamError: new Error('no pty') })
    const fallbackPoller = harness.pollers[0]

    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1_000)
    await vi.advanceTimersByTimeAsync(2_000)

    expect(fallbackPoller.start).toHaveBeenCalledWith(2_000)
    const attempts = streamIntervals(harness).length
    await vi.advanceTimersByTimeAsync(30_000)
    expect(streamIntervals(harness)).toHaveLength(attempts)
  })

  it('keeps using the per-tick fallback for the rest of the connection, then tries the stream again on the next one', async () => {
    const { harness, service } = gpu({ streamError: new Error('no pty') })

    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(3_100)
    const afterFallback = streamIntervals(harness).length
    service.poller.start(5_000)
    await vi.advanceTimersByTimeAsync(0)

    expect(streamIntervals(harness)).toHaveLength(afterFallback)
    expect(harness.pollers[0].start).toHaveBeenLastCalledWith(5_000)

    // A new connection is a new chance: reset() clears the fallback decision.
    service.reset()
    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    expect(streamIntervals(harness).length).toBeGreaterThan(afterFallback)
  })
})

describe('the auto power-cap watcher', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-08-24T10:00:00Z') })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** What `ctx.hostDataSet` wrote the last time this machine had caps set. */
  const saved = {
    enabled: true,
    intervalSec: 30,
    trigger: 'docker',
    gpus: { '0': { idleCap: 100, runningCap: 250 } }
  }

  it('does not run for a machine with nothing saved, but still publishes its status', () => {
    const { harness, service } = gpu()
    const watcher = harness.pollers[1]

    service.applyAutoCap()

    expect(watcher.start).not.toHaveBeenCalled()
    expect(emitted(harness, 'autocap')).toHaveLength(1)
  })

  it('picks the saved caps back up for the machine that just connected', () => {
    const { harness, service } = gpu({ hostData: saved })
    const watcher = harness.pollers[1]

    service.applyAutoCap()

    expect(watcher.start).toHaveBeenCalledWith(30_000)
    expect(service.getAutoCapStatus()).toMatchObject({ enabled: true, intervalSec: 30 })
  })

  /**
   * applyPollers runs on every tab and settings change, and starting a poller
   * ticks it immediately - so re-applying an unchanged watcher would query the
   * GPUs every time anybody clicked anything.
   */
  it('does not restart the watcher when nothing about it moved', () => {
    const { harness, service } = gpu({ hostData: saved })
    const watcher = harness.pollers[1]

    service.applyAutoCap()
    service.applyAutoCap()
    service.applyAutoCap()

    expect(watcher.start).toHaveBeenCalledTimes(1)
  })

  it('stops watching once the last GPU is cleared', async () => {
    const { harness, service } = gpu({ hostData: saved })
    const watcher = harness.pollers[1]
    service.applyAutoCap()

    await service.autoCapClear(0)
    service.applyAutoCap()

    expect(watcher.stop).toHaveBeenCalled()
    expect(service.getAutoCapStatus()).toMatchObject({ enabled: false })
  })

  /**
   * A disconnect is not a decision to stop watching: the caps belong to the
   * machine, and it is the same machine when it comes back.
   */
  it('stops the watcher on reset but keeps the saved caps for the reconnect', () => {
    const { harness, service } = gpu({ hostData: saved })
    const watcher = harness.pollers[1]
    service.applyAutoCap()

    service.reset()

    expect(watcher.stop).toHaveBeenCalled()
    expect(service.history).toEqual([])

    service.applyAutoCap()
    expect(watcher.start).toHaveBeenLastCalledWith(30_000)
  })

  it('leaves nothing running after dispose', async () => {
    const { harness, service } = gpu({ hostData: saved })
    service.poller.start(2_000)
    await vi.advanceTimersByTimeAsync(0)
    service.applyAutoCap()

    service.dispose()
    harness.revoke()
    harness.emit.mockClear()
    await vi.advanceTimersByTimeAsync(60_000)

    expect(harness.pollers[1].stop).toHaveBeenCalled()
    expect(harness.stream.kill).toHaveBeenCalled()
    expect(harness.afterStopCalls).toEqual([])
  })
})
