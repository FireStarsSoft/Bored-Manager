import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ModuleManifest } from '@shared/modules'
import { moduleHarness } from '../../helpers/module-harness'
import hello from '../../../docs/examples/hello/main/index'

/**
 * The one module still in this repository, and the two things that would
 * otherwise stop being checked here at all.
 *
 * `docs/examples/hello/` is what MODULE-RULESET.md tells people to copy, so a
 * broken example is a broken module in everyone's first attempt. `npm run
 * modules:specs` and `npm run modules:compile` already walk it, but neither
 * ever runs it: a page whose button names a method `main/` does not register
 * validates, renders, and answers METHOD_NOT_FOUND the first time somebody
 * presses it. That is the shape of every "the page is there but nothing works"
 * report this project has had, and until 0.4.3 the app's own
 * tests/unit/modules/spec-contract.test.ts caught it for the four modules the
 * app shipped. It ships none now; this keeps the same check over the example.
 *
 * It is also the only thing left in this suite that exercises
 * tests/helpers/module-harness.ts, which is not merely a test helper: every
 * first-party module repository vendors it through its own sdk.lock.json and
 * writes its tests against it. A harness that quietly stopped working here
 * would be discovered in nine repositories at once, at their next re-pin.
 */

const DIR = join(__dirname, '../../../docs/examples/hello')
const manifest = JSON.parse(readFileSync(join(DIR, 'module.json'), 'utf8')) as ModuleManifest

const PROBE_OUTPUT = [
  '===UPTIME===',
  '90061.5 350000.0',
  '===KERNEL===',
  '6.8.0-generic',
  '===HOST===',
  'example-host',
  '===WHO===',
  '2'
].join('\n')

/** Every object anywhere in a spec, however it is nested. */
function everyObject(value: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const pending: unknown[] = [value]
  const seen = new Set<object>()
  while (pending.length > 0) {
    const next = pending.pop()
    if (typeof next !== 'object' || next === null) continue
    if (seen.has(next)) continue
    seen.add(next)
    if (!Array.isArray(next)) out.push(next as Record<string, unknown>)
    for (const item of Array.isArray(next) ? next : Object.values(next)) pending.push(item)
  }
  return out
}

/**
 * Walked rather than enumerated per block type: a method can be named by an
 * `invoke` source, a button, a row action, a bulk action, a form's submit, a
 * check/apply pair or a log block's start/stop.
 */
const METHOD_KEYS = ['method', 'checkMethod', 'applyMethod', 'startMethod', 'stopMethod']

function specsOf(): Array<{ where: string; spec: unknown }> {
  const out: Array<{ where: string; spec: unknown }> = []
  for (const page of manifest.pages ?? []) {
    out.push({
      where: `pages/${page.id}.json`,
      spec: JSON.parse(readFileSync(join(DIR, 'ui', 'pages', `${page.id}.json`), 'utf8'))
    })
  }
  for (const widget of manifest.widgets ?? []) {
    out.push({
      where: `widgets/${widget.id}.json`,
      spec: JSON.parse(readFileSync(join(DIR, 'ui', 'widgets', `${widget.id}.json`), 'utf8'))
    })
  }
  return out
}

function namesIn(spec: unknown, keys: string[]): Set<string> {
  const out = new Set<string>()
  for (const object of everyObject(spec)) {
    for (const key of keys) {
      const value = object[key]
      if (typeof value === 'string' && value.length > 0) out.add(value)
    }
  }
  return out
}

/**
 * Only `{kind: 'stream'}` sources and a history source's `liveEvent`. A `log`
 * block's bare `event` is deliberately excluded: it may tail something the
 * manifest does not declare (see the note in modules-host's `emit`).
 */
function streamsReadBy(spec: unknown): Set<string> {
  const out = new Set<string>()
  for (const object of everyObject(spec)) {
    if (object['kind'] === 'stream' && typeof object['event'] === 'string') out.add(object['event'])
    if (object['kind'] === 'history' && typeof object['liveEvent'] === 'string') {
      out.add(object['liveEvent'] as string)
    }
  }
  return out
}

/** Activate for real and collect what the main half registered. */
function registeredMethods(): Set<string> {
  const harness = moduleHarness('hello', () => ({ stdout: '', stderr: '', code: 0 }))
  const instance = hello(harness.ctx)
  const registered = new Set(harness.handlers.keys())
  instance.dispose?.()
  harness.revoke()
  return registered
}

describe('the worked example: what its two halves promise each other', () => {
  const specs = specsOf()

  it('registers exactly the methods its manifest declares', () => {
    expect([...registeredMethods()].sort()).toEqual([...(manifest.methods ?? [])].sort())
  })

  it('calls only methods it registered, from every page and widget', () => {
    const registered = registeredMethods()
    const missing: string[] = []
    for (const { where, spec } of specs) {
      for (const method of namesIn(spec, METHOD_KEYS)) {
        if (!registered.has(method)) missing.push(`${where} calls ${method}`)
      }
    }

    expect(missing).toEqual([])
  })

  it('reads only streams its manifest declares, from every page and widget', () => {
    const declared = new Set((manifest.streams ?? []).map((stream) => stream.event))
    const missing: string[] = []
    for (const { where, spec } of specs) {
      for (const event of streamsReadBy(spec)) {
        if (!declared.has(event)) missing.push(`${where} reads ${event}`)
      }
    }

    expect(missing).toEqual([])
  })

  it('ships a spec for every page and widget it declares', () => {
    expect(specs).toHaveLength((manifest.pages ?? []).length + (manifest.widgets ?? []).length)
  })
})

describe('the worked example: running it on the harness', () => {
  it('probes once per tick and emits both streams from that one roundtrip', async () => {
    const harness = moduleHarness('hello', () => ({ stdout: PROBE_OUTPUT, stderr: '', code: 0 }))
    const instance = hello(harness.ctx)
    instance.applyPollers?.()
    await harness.ticks[0]()

    expect(harness.exec).toHaveBeenCalledTimes(1)
    expect(harness.emit).toHaveBeenCalledWith(
      'snapshot',
      expect.objectContaining({ kernel: '6.8.0-generic', hostname: 'example-host', loggedIn: 2 })
    )
    expect(harness.emit).toHaveBeenCalledWith(
      'series',
      expect.objectContaining({ uptime: 90061.5 / 3600 })
    )
    instance.dispose?.()
  })

  it('seeds a freshly connected renderer from the same ring it charts', async () => {
    const harness = moduleHarness('hello', () => ({ stdout: PROBE_OUTPUT, stderr: '', code: 0 }))
    const instance = hello(harness.ctx)
    instance.applyPollers?.()
    await harness.ticks[0]()

    const seeded = instance.snapshots?.() as { snapshot: unknown; series: unknown[] }
    expect(seeded.snapshot).toMatchObject({ uptimeLabel: '1d 1h 1m' })
    expect(seeded.series).toHaveLength(1)

    // Connecting to a second machine must never show the first one's readings.
    instance.reset?.()
    expect((instance.snapshots?.() as { snapshot: unknown }).snapshot).toBeNull()
    instance.dispose?.()
  })

  it('reports a failed reboot rather than claiming it worked', async () => {
    const harness = moduleHarness('hello', () => ({
      stdout: '',
      stderr: 'Interactive authentication required.',
      code: 1
    }))
    const instance = hello(harness.ctx)
    const reboot = harness.handlers.get('reboot')!

    expect(await reboot()).toEqual({ ok: false, error: 'Interactive authentication required.' })
    instance.dispose?.()
  })

  it('leaves nothing running on the target once it is disposed', async () => {
    const harness = moduleHarness('hello', () => ({ stdout: PROBE_OUTPUT, stderr: '', code: 0 }))
    const instance = hello(harness.ctx)
    instance.applyPollers?.()
    instance.dispose?.()
    harness.revoke()

    expect(harness.pollers[0].stop).toHaveBeenCalled()
    expect(harness.afterStopCalls).toEqual([])
  })
})
