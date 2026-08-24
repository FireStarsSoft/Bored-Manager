import { describe, expect, it } from 'vitest'
import { moduleHarness, sharedModuleConfig } from '../../helpers/module-harness'
import activateNetwork from '../../../modules/network/main/index'
import activateSensors from '../../../modules/sensors/main/index'

const EMPTY_TUNABLES_PROBE = [
  '===SYSCTLKEYS===',
  '===FILENR===',
  '',
  '===NEIGH4===',
  '0',
  '===NEIGH6===',
  '0',
  '===CONNTRACK===',
  '',
  '===ULIMIT===',
  '1024',
  '===PERSISTED==='
].join('\n')

describe('module read coalescing', () => {
  it('reads Host tuning from one poller tick instead of a probe per open binding', async () => {
    // The settings page used to bind ~14 blocks straight to a `netTunables`
    // invoke; a shared cache kept concurrent reads within one tick down to a
    // single probe, but each open Host tuning tab still ran its own poller.
    // It is a single `tunables` stream fed by one poller now, so N blocks (or
    // N open tabs) reading it cost the one probe the tick already did.
    const harness = moduleHarness('network', () => ({ stdout: EMPTY_TUNABLES_PROBE, stderr: '', code: 0 }))
    const instance = activateNetwork(harness.ctx)
    instance.applyPollers?.()
    // pollers[0]/ticks[0] is the module's own byte-counter/socket collector
    // (created inside NetworkService's constructor); the Host tuning probe is
    // the poller activate() creates right after it.
    await harness.ticks[1]()
    await harness.ticks[1]()

    expect(harness.exec).toHaveBeenCalledTimes(2)
    expect(harness.emit).toHaveBeenCalledWith('tunables', expect.objectContaining({ sudo: false }))
  })

  it('does not run the Host tuning poller once every Network tab is closed', () => {
    const harness = moduleHarness('network', () => ({ stdout: EMPTY_TUNABLES_PROBE, stderr: '', code: 0 }), {
      mode: 'always',
      tabActive: false
    })
    activateNetwork(harness.ctx).applyPollers?.()
    // pollers[0] is the always-on detail collector; only the tuning probe is tab-gated.
    expect(harness.pollers[0].start).toHaveBeenCalled()
    expect(harness.pollers[1].start).not.toHaveBeenCalled()
    expect(harness.pollers[1].stop).toHaveBeenCalled()
  })

  it('pushes the network rules-in-force stream the moment rulesApply changes them, instead of polling for it', async () => {
    const harness = moduleHarness('network', () => ({ stdout: '', stderr: '', code: 0 }), {
      config: sharedModuleConfig()
    })
    activateNetwork(harness.ctx)
    const rulesCheck = harness.handlers.get('rulesCheck')!
    const rulesApply = harness.handlers.get('rulesApply')!

    const checked = (await rulesCheck({ maxFileMax: 99_999_999 })) as { ok: boolean; token: string }
    expect(checked.ok).toBe(true)
    harness.emit.mockClear()

    const applied = await rulesApply({ token: checked.token, values: { maxFileMax: 99_999_999 } })
    expect(applied).toEqual({ ok: true })
    expect(harness.emit).toHaveBeenCalledWith(
      'rules',
      expect.objectContaining({ maxFileMax: '99999999 (custom)' })
    )
  })

})

describe('module visibility gating', () => {
  it('stops hidden fast metrics but leaves slow and automation pollers independent', () => {
    // Container and GPU made the other half of this case - a hidden tab must
    // stop the fast poller without touching the slow or automation ones. Both
    // assert it in their own repositories now, against their own module.
    const answer = () => ({ stdout: '', stderr: '', code: 0 })

    const sensors = moduleHarness('sensors', answer, { mode: 'tab', tabActive: false })
    activateSensors(sensors.ctx).applyPollers?.()
    expect(sensors.pollers[0].start).not.toHaveBeenCalled()
    expect(sensors.pollers[0].stop).toHaveBeenCalled()
  })
})
