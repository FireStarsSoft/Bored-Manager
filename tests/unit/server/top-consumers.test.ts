import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionConfig, TopConsumersSnapshot } from '@shared/types'
import { ConnectionManager } from '../../../server/connection'
import type { ExecResult } from '../../../server/executors/types'
import { TopConsumersService, type TopProbes } from '../../../server/services/top'
import { FakeExecutor } from '../../helpers/fake-executor'

function result(partial: Partial<ExecResult> = {}): ExecResult {
  return { stdout: '', stderr: '', code: 0, ...partial }
}

interface Tick {
  /** `pid rss comm` rows, as `ps axo pid,rss,comm --no-headers` prints them. */
  ps: string
  /** `pid jiffies` rows, as the /proc/PID/stat sweep prints them. */
  cpu: string
  /** What `getconf CLK_TCK` says, on a tick that asks. */
  clk?: string
}

/** The machine, answering whatever the composite command asked for this tick. */
function target(next: () => Tick): { manager: Promise<ConnectionManager>; commands: string[] } {
  const commands: string[] = []
  const executor = new FakeExecutor((command) => {
    if (command === 'id -u && uname -s') return result({ stdout: '1000\nLinux\n' })
    // Refused, so the collector talks through plain exec and the command it
    // built is the command asserted below.
    if (command === 'sudo -n true') return result({ code: 1 })
    commands.push(command)
    const tick = next()
    const out = ['===PS===', tick.ps, '===CPU===', tick.cpu]
    if (command.includes('getconf CLK_TCK')) out.push('===CLK===', tick.clk ?? '')
    return result({ stdout: out.join('\n') + '\n' })
  }, 'ssh')
  const manager = new ConnectionManager({ createSsh: () => executor })
  const config: ConnectionConfig = { mode: 'ssh', host: 'box', port: 22, username: 'tester' }
  return { manager: manager.connect(config).then(() => manager), commands }
}

/**
 * The elapsed time between two ticks, which every rate divides by. The
 * service reads it from a monotonic clock, so a test that wants a two-second
 * gap moves this rather than the wall clock.
 */
const clock = { mono: 10_000 }

beforeEach(() => {
  clock.mono = 10_000
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function service(
  ticks: Tick[]
): Promise<{ svc: TopConsumersService; snaps: TopConsumersSnapshot[]; commands: string[] }> {
  const queue = [...ticks]
  const { manager, commands } = target(() => queue.shift() ?? { ps: '', cpu: '' })
  const snaps: TopConsumersSnapshot[] = []
  const svc = new TopConsumersService(
    (snap) => snaps.push(snap),
    await manager,
    'top-test',
    () => clock.mono
  )
  svc.configure({ perProcessIo: false, perProcessNet: false })
  return { svc, snaps, commands }
}

interface DeferredService {
  svc: TopConsumersService
  snaps: TopConsumersSnapshot[]
  /** Answers the tick that is currently waiting on the machine. */
  deliver: (res: ExecResult) => void
  clock: { mono: number }
}

/**
 * A machine that answers only when the test says so. `service()` above
 * answers every command on the spot, which is the wrong shape for asking what
 * happens to a tick that is still in flight while the service is reset or
 * reconfigured underneath it.
 */
async function deferredService(probes: TopProbes): Promise<DeferredService> {
  let pending!: (res: ExecResult) => void
  const executor = new FakeExecutor((command) => {
    if (command === 'id -u && uname -s') return result({ stdout: '1000\nLinux\n' })
    if (command === 'sudo -n true') return result({ code: 1 })
    return new Promise<ExecResult>((resolve) => {
      pending = resolve
    })
  }, 'ssh')
  const manager = new ConnectionManager({ createSsh: () => executor })
  await manager.connect({ mode: 'ssh', host: 'box', port: 22, username: 'tester' })
  const snaps: TopConsumersSnapshot[] = []
  const svc = new TopConsumersService(
    (snap) => snaps.push(snap),
    manager,
    'top-test',
    () => clock.mono
  )
  svc.configure(probes)
  return { svc, snaps, deliver: (res) => pending(res), clock }
}

describe('TopConsumersService: CPU ranking', () => {
  /**
   * A rate needs two readings. The disk and network lists already work this
   * way; CPU used to be exempt only because `ps pcpu` hands out a number on
   * the very first tick - a lifetime average, which is the wrong number.
   */
  it('lists no CPU consumer on the first tick, but does list memory', async () => {
    const { svc, snaps } = await service([
      { ps: '  10 2048 busy\n  11 1024 idle', cpu: '10 5000\n11 90000', clk: '100' }
    ])

    await svc.sample()

    expect(snaps[0].cpu).toEqual([])
    expect(snaps[0].memory).toEqual([
      { pid: 10, name: 'busy', value: 2048 * 1024 },
      { pid: 11, name: 'idle', value: 1024 * 1024 }
    ])
  })

  /**
   * The regression this replaces: `ps pcpu` is cputime/elapsed, so on a host
   * with days of uptime the top of the CPU card was whichever daemon had
   * burned the most time since boot - a backup job that ran hard last night
   * outranking the worker pinning a core right now - and it disagreed with
   * the headline % on the same card, which is a /proc/stat delta per tick.
   */
  it('ranks by what a process burned this tick, not by what it burned since boot', async () => {
    const { svc, snaps } = await service([
      // The veteran has 900 000 jiffies (2.5 hours of CPU), the worker 12.
      { ps: '  10 2048 worker\n  11 1024 veteran', cpu: '10 12\n11 900000', clk: '100' },
      // Two seconds later the veteran has not moved and the worker has run
      // flat out: 200 jiffies at 100 Hz over 2 s is one core, 100%.
      { ps: '  10 2048 worker\n  11 1024 veteran', cpu: '10 212\n11 900000' }
    ])

    await svc.sample()
    clock.mono += 2000
    await svc.sample()

    expect(snaps[1].cpu).toEqual([{ pid: 10, name: 'worker', value: 100 }])
  })

  it('reports over 100% for a process spread across cores', async () => {
    const { svc, snaps } = await service([
      { ps: '  10 2048 render', cpu: '10 0', clk: '100' },
      { ps: '  10 2048 render', cpu: '10 350' }
    ])

    await svc.sample()
    clock.mono += 1000
    await svc.sample()

    expect(snaps[1].cpu).toEqual([{ pid: 10, name: 'render', value: 350 }])
  })

  it('takes the tick rate from the machine and asks for it only once', async () => {
    const { svc, snaps, commands } = await service([
      { ps: '  10 2048 worker', cpu: '10 0', clk: '250' },
      { ps: '  10 2048 worker', cpu: '10 250' }
    ])

    await svc.sample()
    clock.mono += 1000
    await svc.sample()

    // 250 jiffies in a second at 250 Hz is one core, not two and a half.
    expect(snaps[1].cpu).toEqual([{ pid: 10, name: 'worker', value: 100 }])
    expect(commands[0]).toContain('getconf CLK_TCK')
    expect(commands[1]).not.toContain('getconf CLK_TCK')
  })

  it('falls back to 100 Hz when the machine has no getconf, and still stops asking', async () => {
    const { svc, snaps, commands } = await service([
      { ps: '  10 2048 worker', cpu: '10 0', clk: '' },
      { ps: '  10 2048 worker', cpu: '10 50' }
    ])

    await svc.sample()
    clock.mono += 1000
    await svc.sample()

    expect(snaps[1].cpu).toEqual([{ pid: 10, name: 'worker', value: 50 }])
    expect(commands[1]).not.toContain('getconf CLK_TCK')
  })

  /**
   * /proc/PID/stat wraps comm in parentheses and it may contain spaces, so
   * the sweep takes the pid from the path and drops `pid (comm)` before it
   * counts columns. `ps` keeps comm last for the same reason.
   */
  it('handles a command name with spaces in it', async () => {
    const { svc, snaps } = await service([
      { ps: '  10 2048 we (are) busy', cpu: '10 0', clk: '100' },
      { ps: '  10 2048 we (are) busy', cpu: '10 100' }
    ])

    await svc.sample()
    clock.mono += 1000
    await svc.sample()

    expect(snaps[1].cpu).toEqual([{ pid: 10, name: 'we (are) busy', value: 100 }])
    expect(snaps[1].memory[0].name).toBe('we (are) busy')
  })

  it('does not invent usage when a pid has been recycled under a smaller counter', async () => {
    const { svc, snaps } = await service([
      { ps: '  10 2048 old', cpu: '10 5000', clk: '100' },
      { ps: '  10 2048 new', cpu: '10 3' }
    ])

    await svc.sample()
    clock.mono += 1000
    await svc.sample()

    expect(snaps[1].cpu).toEqual([])
  })

  /**
   * `SystemMetricsService` was moved onto a monotonic clock for the
   * machine-wide rates; the per-process lists on the same cards divide by an
   * elapsed time too, and would otherwise report a thousandfold spike for the
   * one tick that straddles an NTP correction or a `date -s`.
   */
  it('is not thrown off by the machine clock being stepped between two ticks', async () => {
    const { svc, snaps } = await service([
      { ps: '  10 2048 worker', cpu: '10 0', clk: '100' },
      { ps: '  10 2048 worker', cpu: '10 100' }
    ])
    const wall = vi.spyOn(Date, 'now')

    wall.mockReturnValue(1_700_000_000_000)
    await svc.sample()
    // A second of real time passes; the wall clock jumps ten minutes back.
    clock.mono += 1000
    wall.mockReturnValue(1_700_000_000_000 - 600_000)
    await svc.sample()

    expect(snaps[1].cpu).toEqual([{ pid: 10, name: 'worker', value: 100 }])
  })

  /**
   * A tick holds a 20-second timeout, so the answer about the machine that
   * just went away routinely lands after the machine that replaced it is up.
   * What it carries is the old machine's processes: written back, they became
   * the baseline the next tick subtracted from, and `latest` - which is what
   * `metrics:history` hands a browser that reconnects or switches machines.
   */
  it('drops a tick that was already in flight when the machine changed', async () => {
    const { svc, snaps, deliver, clock: mono } = await deferredService({
      perProcessIo: false,
      perProcessNet: false
    })

    const inFlight = svc.sample()
    svc.reset()
    deliver(result({ stdout: `===PS===\n  10 2048 worker\n===CPU===\n10 5000\n===CLK===\n100\n` }))
    await inFlight

    expect(snaps).toEqual([])
    expect(svc.latest).toBeNull()

    // And it left no counter behind either: the first tick of the new
    // connection has nothing to subtract from, so it lists no CPU at all
    // rather than the difference between two different machines.
    const next = svc.sample()
    mono.mono += 1000
    deliver(result({ stdout: `===PS===\n  10 2048 worker\n===CPU===\n10 5100\n===CLK===\n100\n` }))
    await next

    expect(snaps).toHaveLength(1)
    expect(snaps[0].cpu).toEqual([])
  })

  /**
   * The two extra sweeps are switched off with the module whose card they
   * feed, and back on when it returns - possibly hours later. They read
   * absolute byte totals, so a counter kept across that gap meets the first
   * tick back as a whole afternoon of writes divided by one interval.
   */
  it('does not carry a byte counter across the time its sweep was switched off', async () => {
    const { svc, snaps, deliver, clock: mono } = await deferredService({
      perProcessIo: true,
      perProcessNet: false
    })
    const written = (bytes: number): string =>
      `===PS===\n  10 2048 writer\n===CPU===\n10 0\n===CLK===\n100\n===PIO===\n10 0 ${bytes}\n`

    const first = svc.sample()
    deliver(result({ stdout: written(1_000) }))
    await first

    svc.configure({ perProcessIo: false, perProcessNet: false })
    svc.configure({ perProcessIo: true, perProcessNet: false })

    const back = svc.sample()
    mono.mono += 1000
    deliver(result({ stdout: written(4_000_000_000) }))
    await back

    expect(snaps[1].disk).toEqual([])
  })

  /**
   * The other half of the same race: the sweep is switched off while a tick
   * that still carries it is in flight. Clearing the counter is not enough on
   * its own - that tick's answer arrives afterwards and writes the old
   * counter straight back, so switching the module on again later still meets
   * a stale baseline.
   */
  it('does not let a tick from before the switch-off restore the counter it cleared', async () => {
    const { svc, snaps, deliver, clock: mono } = await deferredService({
      perProcessIo: true,
      perProcessNet: false
    })
    const written = (bytes: number): string =>
      `===PS===\n  10 2048 writer\n===CPU===\n10 0\n===CLK===\n100\n===PIO===\n10 0 ${bytes}\n`

    // In flight when the Disk module is switched off and on again.
    const inFlight = svc.sample()
    svc.configure({ perProcessIo: false, perProcessNet: false })
    svc.configure({ perProcessIo: true, perProcessNet: false })
    deliver(result({ stdout: written(1_000) }))
    await inFlight

    expect(snaps).toEqual([])

    const back = svc.sample()
    mono.mono += 1000
    deliver(result({ stdout: written(4_000_000_000) }))
    await back

    expect(snaps).toHaveLength(1)
    expect(snaps[0].disk).toEqual([])
  })

  it('starts over after a reset, because the next connection is another machine', async () => {
    const { svc, snaps, commands } = await service([
      { ps: '  10 2048 worker', cpu: '10 0', clk: '100' },
      { ps: '  10 2048 worker', cpu: '10 100', clk: '100' }
    ])

    await svc.sample()
    svc.reset()
    clock.mono += 1000
    await svc.sample()

    expect(svc.latest?.cpu).toEqual([])
    expect(snaps[1].cpu).toEqual([])
    expect(commands[1]).toContain('getconf CLK_TCK')
  })
})
