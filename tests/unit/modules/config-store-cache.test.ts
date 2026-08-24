import { describe, expect, it } from 'vitest'
import { moduleHarness, sharedModuleConfig, type SharedModuleConfig } from '../../helpers/module-harness'
import { ConfigStore as BmcConfigStore } from '../../../modules/bmc/main/config'
import { ConfigStore as OwrtConfigStore } from '../../../modules/openwrt/main/config'

/**
 * modules-fleet-bmc#12 / module-openwrt#8: both stores re-read and
 * re-validated their whole config document on every call - several times per
 * sweep for the BMC machine list, and once per rule number, per batch and per
 * table poll for the OpenWRT rules. They read it fresh for a reason (the
 * document is shared by every connected machine's instance of the module, so
 * a stale copy could overwrite somebody else's edit), which is what
 * `onConfigChange` is for: keep the parsed document until any instance
 * writes.
 */

function counting(seed: unknown): { config: SharedModuleConfig; reads: () => number } {
  const inner = sharedModuleConfig(seed)
  let reads = 0
  return {
    reads: () => reads,
    config: {
      ...inner,
      get: () => {
        reads++
        return inner.get()
      }
    }
  }
}

function bmcDoc(ip: string): unknown {
  return {
    version: 1,
    machines: [
      { id: 'm1', revision: 'r1', name: 'Chassis', ip, port: 623, username: 'admin', password: 'secret' }
    ]
  }
}

describe('BMC config store', () => {
  it('parses the document once and hands the same one back', () => {
    const { config, reads } = counting(bmcDoc('10.0.0.1'))
    const harness = moduleHarness('bmc', () => ({ stdout: '', stderr: '', code: 0 }), { config })
    const store = new BmcConfigStore(harness.ctx)

    expect(store.read().machines).toHaveLength(1)
    store.read()
    store.read()

    expect(reads()).toBe(1)
  })

  it('drops it the moment any instance writes, including one on another machine', () => {
    const { config, reads } = counting(bmcDoc('10.0.0.1'))
    const harness = moduleHarness('bmc', () => ({ stdout: '', stderr: '', code: 0 }), { config })
    const store = new BmcConfigStore(harness.ctx)
    expect(store.read().machines[0].ip).toBe('10.0.0.1')

    // What another connected machine's instance of this module writing looks
    // like from here.
    config.set(bmcDoc('10.0.0.9'))

    expect(store.read().machines[0].ip).toBe('10.0.0.9')
    expect(reads()).toBe(2)
  })

  it('keeps what it just wrote itself', () => {
    const { config, reads } = counting(bmcDoc('10.0.0.1'))
    const harness = moduleHarness('bmc', () => ({ stdout: '', stderr: '', code: 0 }), { config })
    const store = new BmcConfigStore(harness.ctx)
    store.read()

    store.update((doc) => {
      doc.machines[0].name = 'Renamed'
    })

    expect(store.read().machines[0].name).toBe('Renamed')
    expect(reads()).toBe(1)
    store.dispose()
  })
})

describe('OpenWRT config store', () => {
  it('resolves the effective rules once per document', () => {
    const { config, reads } = counting({ version: 1, rules: { maxBatchRows: 1234 }, ui: { showHints: true } })
    const harness = moduleHarness('openwrt', () => ({ stdout: '', stderr: '', code: 0 }), { config })
    const store = new OwrtConfigStore(harness.ctx)

    expect(store.effectiveRules().maxBatchRows).toBe(1234)
    // Defaults still fill in everything the document does not override.
    expect(store.effectiveRules().ifacePrefix).toBe('pd')
    store.effectiveRules()

    expect(reads()).toBe(1)
  })

  it('re-resolves them after another router instance changes them', () => {
    const { config, reads } = counting({ version: 1, rules: {}, ui: { showHints: true } })
    const harness = moduleHarness('openwrt', () => ({ stdout: '', stderr: '', code: 0 }), { config })
    const store = new OwrtConfigStore(harness.ctx)
    expect(store.effectiveRules().maxBatchRows).toBe(5000)

    config.set({ version: 1, rules: { maxBatchRows: 2000 }, ui: { showHints: true } })

    expect(store.effectiveRules().maxBatchRows).toBe(2000)
    expect(reads()).toBe(2)
    store.dispose()
  })

  it('reflects its own write without going back to the file', () => {
    const { config, reads } = counting({ version: 1, rules: {}, ui: { showHints: true } })
    const harness = moduleHarness('openwrt', () => ({ stdout: '', stderr: '', code: 0 }), { config })
    const store = new OwrtConfigStore(harness.ctx)
    store.effectiveRules()

    store.setRules({ maxBatchRows: 3000 })

    expect(store.effectiveRules().maxBatchRows).toBe(3000)
    expect(reads()).toBe(1)
  })
})
