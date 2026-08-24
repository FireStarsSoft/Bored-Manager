import { describe, expect, it, vi } from 'vitest'
import { moduleHarness } from '../../helpers/module-harness'
import { withFakeClock } from '../../helpers/fake-clock'
import activateNetwork from '../../../modules/network/main/index'
import { effectiveNetRules } from '../../../modules/network/main/rules'
import { planFor, TUNABLE_KEYS } from '../../../modules/network/main/tunables'
import type { ProcNetUsage } from '@shared/types'

const CURRENT = {
  'net.ipv4.neigh.default.gc_thresh3': '64',
  'net.ipv4.neigh.default.gc_thresh2': '32',
  'net.ipv4.neigh.default.gc_thresh1': '16',
  'fs.file-max': '1000',
  'fs.nr_open': '1024',
  'fs.inotify.max_user_watches': '100',
  'fs.inotify.max_user_instances': '128',
  'net.core.somaxconn': '128'
}

describe('planFor', () => {
  it('raises neighbour and file limits for 100 addresses and leaves conntrack alone', () => {
    const planned = planFor(100, CURRENT)
    expect(Number(planned['net.ipv4.neigh.default.gc_thresh3'])).toBe(256)
    expect(Number(planned['fs.file-max'])).toBeGreaterThan(1000)
    expect(planned['net.netfilter.nf_conntrack_max']).toBeUndefined()
  })

  it('raises conntrack only at 1000 addresses when the kernel has that key', () => {
    const planned = planFor(1000, { ...CURRENT, 'net.netfilter.nf_conntrack_max': '1000' })
    expect(Number(planned['net.netfilter.nf_conntrack_max'])).toBeGreaterThanOrEqual(262144)
  })

  it('proposes nothing when the kernel reported no keys', () => {
    expect(planFor(100, {})).toEqual({})
  })

  it('keeps a current value that is already higher than the formula', () => {
    const planned = planFor(100, { ...CURRENT, 'net.ipv4.neigh.default.gc_thresh3': '4096' })
    expect(planned['net.ipv4.neigh.default.gc_thresh3']).toBe('4096')
  })
})

describe('effectiveNetRules', () => {
  it('ignores unknown keys and non-numeric overrides', () => {
    const harness = moduleHarness('network', () => ({ stdout: '', stderr: '', code: 0 }))
    harness.ctx.configGet = () => ({ rules: { maxGcThresh3: 'nope', unknown: 1, maxFileMax: 99 } })
    expect(effectiveNetRules(harness.ctx)).toMatchObject({
      maxGcThresh3: 1_000_000,
      maxFileMax: 99
    })
  })
})

describe('Host tuning form', () => {
  /** What the machine answers PROBE_CMD with: sudo available, keys present. */
  const probeAnswer = (): { stdout: string; stderr: string; code: number } => ({
    stdout: [
      '===SYSCTLKEYS===',
      ...Object.entries(CURRENT).map(([key, value]) => `${key}=${value}`),
      'net.ipv4.ip_local_port_range=32768 60999',
      '===FILENR===',
      '480 0 1000',
      '===NEIGH4===',
      '4',
      '===NEIGH6===',
      '0',
      '===CONNTRACK===',
      '',
      '===ULIMIT===',
      '1024',
      '===PERSISTED===',
      ''
    ].join('\n'),
    stderr: '',
    code: 0
  })

  it('accepts a form where only one field was filled in', async () => {
    // The page says "leave a field empty to keep whatever the kernel has". The
    // renderer used to send an untouched number field as 0, so every one of
    // the other thirteen failed its bounds check and the form could never be
    // applied at all - see coerceFormValues.
    const harness = moduleHarness('network', probeAnswer, { hasSudo: true })
    activateNetwork(harness.ctx)
    const check = harness.handlers.get('tunablesCheck')!

    const values: Record<string, unknown> = {}
    for (const key of TUNABLE_KEYS) values[key] = ''
    values['fs.file-max'] = 65536

    const report = (await check(values)) as { ok: boolean; token?: string; findings: unknown[] }

    expect(report.ok).toBe(true)
    expect(report.token).toBeTruthy()
  })

  it('still refuses a value outside its bounds', async () => {
    const harness = moduleHarness('network', probeAnswer, { hasSudo: true })
    activateNetwork(harness.ctx)
    const check = harness.handlers.get('tunablesCheck')!

    const values: Record<string, unknown> = {}
    for (const key of TUNABLE_KEYS) values[key] = ''
    values['fs.file-max'] = 4

    const report = (await check(values)) as { ok: boolean; findings: Array<{ level: string }> }

    expect(report.ok).toBe(false)
    expect(report.findings.some((finding) => finding.level === 'error')).toBe(true)
  })

  it('refuses a manual key this kernel does not report, before a token is ever issued', async () => {
    // conntrack has no line in CURRENT/probeAnswer, so `current[key]` is
    // undefined for it - the same shape a real target with the module
    // unloaded reports.
    const harness = moduleHarness('network', probeAnswer, { hasSudo: true })
    activateNetwork(harness.ctx)
    const check = harness.handlers.get('tunablesCheck')!

    const values: Record<string, unknown> = {}
    for (const key of TUNABLE_KEYS) values[key] = ''
    values['net.netfilter.nf_conntrack_max'] = 262144

    const report = (await check(values)) as {
      ok: boolean
      token?: string
      findings: Array<{ level: string; label: string }>
    }

    expect(report.ok).toBe(false)
    expect(report.token).toBeUndefined()
    expect(
      report.findings.some(
        (f) => f.level === 'error' && f.label.includes('net.netfilter.nf_conntrack_max')
      )
    ).toBe(true)
  })
})

describe('tunablesApply / write()', () => {
  const answer = (command: string): { stdout: string; stderr: string; code: number } => {
    if (command.startsWith('sysctl -w')) {
      // fs.nr_open is the one key this fake kernel refuses.
      return command.includes('fs.nr_open')
        ? { stdout: '', stderr: 'sysctl: setting key "fs.nr_open": Invalid argument', code: 255 }
        : { stdout: '', stderr: '', code: 0 }
    }
    if (command.startsWith('tee ') || command.startsWith('sysctl -p')) return { stdout: '', stderr: '', code: 0 }
    return {
      stdout: [
        '===SYSCTLKEYS===',
        ...Object.entries(CURRENT).map(([key, value]) => `${key}=${value}`),
        'net.ipv4.ip_local_port_range=32768 60999',
        '===FILENR===',
        '480 0 1000',
        '===NEIGH4===',
        '4',
        '===NEIGH6===',
        '0',
        '===CONNTRACK===',
        '',
        '===ULIMIT===',
        '1024',
        '===PERSISTED===',
        ''
      ].join('\n'),
      stderr: '',
      code: 0
    }
  }

  it('writes only the keys sysctl -w actually accepted, and reports the rest as failed', async () => {
    const harness = moduleHarness('network', answer, { hasSudo: true })
    activateNetwork(harness.ctx)
    const check = harness.handlers.get('tunablesCheck')!
    const apply = harness.handlers.get('tunablesApply')!

    const values: Record<string, unknown> = {}
    for (const key of TUNABLE_KEYS) values[key] = ''
    values['fs.file-max'] = 65536
    values['fs.nr_open'] = 2097152

    const checked = (await check(values)) as { ok: boolean; token: string }
    expect(checked.ok).toBe(true)

    const applied = (await apply({ token: checked.token, values })) as { ok: boolean; error?: string }
    expect(applied.ok).toBe(false)
    expect(applied.error).toContain('fs.nr_open')

    const teeCall = harness.exec.mock.calls.find(([command]) => String(command).startsWith('tee '))
    expect(teeCall).toBeTruthy()
    const stdin = (teeCall?.[1] as { stdin?: string } | undefined)?.stdin ?? ''
    expect(stdin).toContain('fs.file-max = 65536')
    expect(stdin).not.toContain('fs.nr_open')
  })

  it('skips writing the file at all when every key was refused', async () => {
    const harness = moduleHarness(
      'network',
      (command) =>
        command.startsWith('sysctl -w')
          ? { stdout: '', stderr: 'sysctl: permission denied', code: 255 }
          : answer(command),
      { hasSudo: true }
    )
    activateNetwork(harness.ctx)
    const check = harness.handlers.get('tunablesCheck')!
    const apply = harness.handlers.get('tunablesApply')!

    const values: Record<string, unknown> = {}
    for (const key of TUNABLE_KEYS) values[key] = ''
    values['fs.file-max'] = 65536

    const checked = (await check(values)) as { ok: boolean; token: string }
    const applied = (await apply({ token: checked.token, values })) as { ok: boolean; error?: string }

    expect(applied.ok).toBe(false)
    expect(harness.exec.mock.calls.some(([command]) => String(command).startsWith('tee '))).toBe(false)
    expect(harness.exec.mock.calls.some(([command]) => String(command).startsWith('sysctl -p'))).toBe(false)
  })
})

/** One `ss -Htunapi` record line, in the shape parseSs expects. */
function ssLine(pid: number, process: string, local: string, peer: string, acked: number, received: number): string {
  return (
    `tcp   ESTAB      0      0      ${local}     ${peer}    ` +
    `users:(("${process}",pid=${pid},fd=5)) bytes_acked:${acked} bytes_received:${received}`
  )
}

function fastStdout(ssLines: string[]): { stdout: string; stderr: string; code: number } {
  return {
    stdout: [
      '===DEV===',
      '',
      '===SS===',
      ...ssLines,
      '',
      '===SNMP===',
      '',
      '===ADDR===',
      '[]',
      '===LINKS===',
      '',
      '===ROUTE===',
      '',
      '===DNS===',
      ''
    ].join('\n'),
    stderr: '',
    code: 0
  }
}

function processesOf(lifecycle: { snapshots?(): Record<string, unknown> }): ProcNetUsage[] {
  const snap = lifecycle.snapshots?.() as { snapshot?: { processes: ProcNetUsage[] } | null } | undefined
  return snap?.snapshot?.processes ?? []
}

describe('sessionByPid aging', () => {
  it("drops a pid's session total once its last live socket has been gone for 5 minutes, but not before", async () => {
    await withFakeClock(1_000, async () => {
      let ss: string[] = []
      const harness = moduleHarness('network', () => fastStdout(ss))
      const lifecycle = activateNetwork(harness.ctx)
      const tick = harness.ticks[0]

      // Tick 1: the socket appears, but with no prior byte counter there is
      // nothing yet to diff a rate or a session delta from.
      ss = [ssLine(100, 'curl', '10.0.0.5:41000', '93.184.216.34:443', 1000, 500)]
      await tick()

      // Tick 2, one second later: the same socket moved bytes, so pid 100
      // gets a session total.
      vi.setSystemTime(2_000)
      ss = [ssLine(100, 'curl', '10.0.0.5:41000', '93.184.216.34:443', 3000, 1500)]
      await tick()
      expect(processesOf(lifecycle).find((p) => p.pid === 100)).toMatchObject({
        process: 'curl',
        rxSession: 1000,
        txSession: 2000
      })

      // Tick 3: the socket is gone, but well inside the 5-minute grace window.
      vi.setSystemTime(2_000 + 60_000)
      ss = []
      await tick()
      expect(processesOf(lifecycle).find((p) => p.pid === 100)).toMatchObject({
        rxSession: 1000,
        txSession: 2000
      })

      // Tick 4: past the grace window with still no socket - it ages out.
      vi.setSystemTime(2_000 + 5 * 60_000 + 1_000)
      ss = []
      await tick()
      expect(processesOf(lifecycle).find((p) => p.pid === 100)).toBeUndefined()
    })
  })

  it('starts a pid fresh instead of inheriting totals when it comes back under a different name', async () => {
    await withFakeClock(1_000, async () => {
      let ss: string[] = []
      const harness = moduleHarness('network', () => fastStdout(ss))
      const lifecycle = activateNetwork(harness.ctx)
      const tick = harness.ticks[0]

      ss = [ssLine(200, 'old-proc', '10.0.0.5:41000', '93.184.216.34:443', 1000, 500)]
      await tick()
      vi.setSystemTime(2_000)
      ss = [ssLine(200, 'old-proc', '10.0.0.5:41000', '93.184.216.34:443', 3000, 1500)]
      await tick()
      expect(processesOf(lifecycle).find((p) => p.pid === 200)).toMatchObject({
        process: 'old-proc',
        rxSession: 1000,
        txSession: 2000
      })

      // old-proc's last socket closes...
      vi.setSystemTime(3_000)
      ss = []
      await tick()

      // ...and the kernel later hands pid 200 to an unrelated process.
      vi.setSystemTime(4_000)
      ss = [ssLine(200, 'new-proc', '10.0.0.7:5000', '1.2.3.4:80', 10, 20)]
      await tick()
      expect(processesOf(lifecycle).find((p) => p.pid === 200)).toMatchObject({
        process: 'new-proc',
        rxSession: 0,
        txSession: 0
      })
    })
  })
})

describe('slow refresh (interface inventory)', () => {
  const stdout = `===DEV===

===SS===

===SNMP===

===ADDR===
[]
===LINKS===

===ROUTE===

===DNS===
`

  it('declares "network" as its slow target and forces a fresh inventory read on refreshSlow, bypassing the TTL', async () => {
    const harness = moduleHarness('network', () => ({ stdout, stderr: '', code: 0 }))
    const lifecycle = activateNetwork(harness.ctx)
    expect(lifecycle.slowTargets?.()).toEqual(['network'])

    // First tick has no cached inventory yet, so it reads it; the second
    // tick runs immediately after, well inside the 60s TTL, so it must not.
    await harness.ticks[0]()
    await harness.ticks[0]()
    harness.exec.mockClear()

    await lifecycle.refreshSlow?.('network')

    expect(harness.exec).toHaveBeenCalledTimes(1)
    expect(harness.exec.mock.calls[0][0]).toContain('ip -j addr')
  })
})

describe('network handlers', () => {
  it('refuses planCheck when targetIps is missing or below 1', async () => {
    const harness = moduleHarness('network', () => ({ stdout: '', stderr: '', code: 0 }))
    activateNetwork(harness.ctx)
    const planCheck = harness.handlers.get('planCheck')!
    await expect(planCheck({ targetIps: 0 })).resolves.toMatchObject({ ok: false })
    await expect(planCheck({})).resolves.toMatchObject({ ok: false })
    await expect(planCheck({ targetIps: Number.NaN })).resolves.toMatchObject({ ok: false })
    expect(harness.exec).not.toHaveBeenCalled()
  })

  it('refuses planApply without a token', async () => {
    const harness = moduleHarness('network', () => ({ stdout: '', stderr: '', code: 0 }))
    activateNetwork(harness.ctx)
    const result = await harness.handlers.get('planApply')!({})
    expect(result).toMatchObject({ ok: false })
    expect(harness.exec.mock.calls.some(([cmd]) => String(cmd).includes('sysctl'))).toBe(false)
  })

  it('refuses killProcess for pid 1, 0 and a fraction', async () => {
    const harness = moduleHarness('network', () => ({ stdout: '', stderr: '', code: 0 }))
    activateNetwork(harness.ctx)
    const kill = harness.handlers.get('killProcess')!
    await expect(kill(1)).resolves.toEqual({ ok: false, error: 'invalid pid' })
    await expect(kill(0)).resolves.toEqual({ ok: false, error: 'invalid pid' })
    await expect(kill(1.2)).resolves.toEqual({ ok: false, error: 'invalid pid' })
    expect(harness.exec).not.toHaveBeenCalled()
  })

  it('emits kill -TERM for a valid pid', async () => {
    const harness = moduleHarness('network', () => ({ stdout: '', stderr: '', code: 0 }))
    activateNetwork(harness.ctx)
    await expect(harness.handlers.get('killProcess')!(9)).resolves.toEqual({ ok: true })
    expect(harness.exec).toHaveBeenCalledWith('kill -TERM 9')
  })
})

describe('sockets ss could not attribute to a process', () => {
  /**
   * modules-basic#17: they were bucketed under pid -1 and published as a row
   * called "(no process info)" with a pid like any other, so the Bandwidth by
   * process table offered a Terminate button that could only ever answer
   * "invalid pid". The bucket is not a process - it is every socket at once -
   * so it goes out without one.
   */
  it('publishes them as one row with no pid at all', async () => {
    const harness = moduleHarness('network', () =>
      fastStdout([
        'tcp   ESTAB      0      0      10.0.0.5:41000     93.184.216.34:443    bytes_acked:1000 bytes_received:500',
        'tcp   ESTAB      0      0      10.0.0.5:41002     1.1.1.1:443    bytes_acked:20 bytes_received:10',
        ssLine(4242, 'curl', '10.0.0.5:41001', '1.0.0.1:443', 1, 1)
      ])
    )
    const lifecycle = activateNetwork(harness.ctx)

    await harness.ticks[0]()

    const rows = processesOf(lifecycle)
    expect(rows.some((row) => row.pid === -1)).toBe(false)
    const unattributed = rows.find((row) => row.pid === null)
    // Both unowned sockets on the one row, and named as a bucket rather than
    // as a process.
    expect(unattributed).toMatchObject({ process: '(sockets with no process info)', connections: 2 })
    expect(rows.find((row) => row.pid === 4242)).toMatchObject({ process: 'curl' })
  })
})
