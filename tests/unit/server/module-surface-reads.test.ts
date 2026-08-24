import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/types'
import type { ModuleManifest } from '@shared/modules'
import { specStreamEvents } from '@shared/module-ui'
import {
  moduleSurfaceActive,
  moduleSurfaceReads,
  type SurfaceEvents
} from '../../../server/services/modules-host'

/**
 * Which collectors an open surface actually justifies.
 *
 * "Somebody is looking at this module" is the right question for delivering
 * its events and the wrong one for deciding what to collect. The Disk module
 * is the case that made it matter: its Overview card and its File systems page
 * read only the slow `storage` stream, while the fast stream beside it costs a
 * walk of every `/proc/<pid>/io` on the target every couple of seconds. Both
 * answered "yes" to `tabActive`, so the expensive sweep ran for a card showing
 * disk usage.
 *
 * The rule these pin down: narrower where the host knows, never narrower where
 * it does not.
 */

const manifest = {
  id: 'disk',
  pages: [
    { id: 'devices', label: 'Devices' },
    { id: 'filesystems', label: 'File systems' }
  ],
  widgets: [{ id: 'filesystems', label: 'File systems', defaultEnabled: true }]
} as ModuleManifest

/** What the host derives from disk's real specs. */
const surfaces: SurfaceEvents = {
  pages: new Map([
    ['devices', new Set(['snapshot', 'series'])],
    ['filesystems', new Set(['storage'])]
  ]),
  widgets: new Map([['filesystems', new Set(['storage'])]])
}

function settings(): AppSettings {
  return structuredClone(DEFAULT_SETTINGS)
}

describe('what an open page is asking to be collected', () => {
  it('says yes only for the streams that page reads', () => {
    const tabs = new Set(['disk/devices'])

    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'snapshot', surfaces)).toBe(true)
    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'series', surfaces)).toBe(true)
    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'storage', surfaces)).toBe(false)
  })

  /** The regression: this page shows file systems, not per-process I/O. */
  it('does not ask for the fast stream because a slow page is open', () => {
    const tabs = new Set(['disk/filesystems'])

    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'storage', surfaces)).toBe(true)
    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'snapshot', surfaces)).toBe(false)
    // The coarse question still says yes, which is why it was the wrong one.
    expect(moduleSurfaceActive(tabs, 'disk', manifest, settings())).toBe(true)
  })

  it('adds up the pages when more than one is open', () => {
    const tabs = new Set(['disk/devices', 'disk/filesystems'])

    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'snapshot', surfaces)).toBe(true)
    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'storage', surfaces)).toBe(true)
  })

  /** The bare module id predates per-page routes and does not say which page. */
  it('assumes any page for the legacy bare module id', () => {
    const tabs = new Set(['disk'])

    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'snapshot', surfaces)).toBe(true)
    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'storage', surfaces)).toBe(true)
    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'nothing', surfaces)).toBe(false)
  })
})

describe('what an Overview card is asking to be collected', () => {
  it('says yes only for the streams that card reads, and only while it is enabled', () => {
    const overview = new Set(['overview'])
    const on = settings()

    expect(moduleSurfaceReads(overview, 'disk', manifest, on, 'storage', surfaces)).toBe(true)
    expect(moduleSurfaceReads(overview, 'disk', manifest, on, 'snapshot', surfaces)).toBe(false)

    on.overviewWidgets['disk.filesystems'] = false
    expect(moduleSurfaceReads(overview, 'disk', manifest, on, 'storage', surfaces)).toBe(false)
  })

  it('says no for every stream when the Overview is not the open tab', () => {
    const tabs = new Set(['settings'])

    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'storage', surfaces)).toBe(false)
    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'snapshot', surfaces)).toBe(false)
  })
})

/**
 * The safe direction. A collector that runs when it did not need to is the bug
 * this whole thing fixes; a collector that stops because a spec could not be
 * read is a page that never fills in, which is worse.
 */
describe('what it does when it cannot tell', () => {
  it('falls back to the coarse answer before the specs have been read at all', () => {
    const tabs = new Set(['disk/filesystems'])

    expect(moduleSurfaceReads(tabs, 'disk', manifest, settings(), 'snapshot', null)).toBe(true)
    expect(moduleSurfaceReads(new Set(['settings']), 'disk', manifest, settings(), 'x', null)).toBe(
      false
    )
  })

  it('assumes a page whose spec failed to load reads everything', () => {
    const partial: SurfaceEvents = {
      pages: new Map([['devices', new Set(['snapshot'])]]),
      widgets: new Map()
    }

    expect(
      moduleSurfaceReads(new Set(['disk/filesystems']), 'disk', manifest, settings(), 'storage', partial)
    ).toBe(true)
    expect(
      moduleSurfaceReads(new Set(['overview']), 'disk', manifest, settings(), 'storage', partial)
    ).toBe(true)
  })
})

/**
 * The other half of the contract: what the host reads out of a spec. A source
 * it fails to notice narrows a gate that should have stayed open.
 */
describe('reading the streams out of a spec', () => {
  it('finds stream sources however deeply they are nested', () => {
    const spec = {
      blocks: [
        {
          type: 'section',
          slowAt: { kind: 'stream', event: 'storage', path: 't' },
          blocks: [
            {
              type: 'table',
              source: { kind: 'stream', event: 'rows' },
              rowDetail: [
                { type: 'stat', source: { kind: 'stream', event: 'detail', path: 'a.b' } }
              ]
            },
            {
              type: 'conditional',
              when: { source: { kind: 'stream', event: 'gate' }, op: 'exists' },
              blocks: [],
              else: [{ type: 'stat', source: { kind: 'stream', event: 'fallback' } }]
            }
          ]
        }
      ]
    }

    expect([...specStreamEvents(spec)].sort()).toEqual([
      'detail',
      'fallback',
      'gate',
      'rows',
      'storage'
    ])
  })

  it('counts a history block by the live stream that fills its tail', () => {
    const spec = {
      blocks: [
        {
          type: 'chart',
          kind: 'area',
          source: { kind: 'history', stream: 'disk', keys: ['read'], liveEvent: 'series' }
        }
      ]
    }

    expect([...specStreamEvents(spec)]).toEqual(['series'])
  })

  /**
   * A log block holds its own stream through module:logs:start/stop, which is
   * ref-counted per client - nothing about it is poller-gated.
   */
  it('ignores a log block, whose stream is not one a poller feeds', () => {
    const spec = { blocks: [{ type: 'log', event: 'lines', startMethod: 'start' }] }

    expect([...specStreamEvents(spec)]).toEqual([])
  })

  it('ignores invoke and core sources, which no stream of this module feeds', () => {
    const spec = {
      blocks: [
        { type: 'stat', source: { kind: 'invoke', method: 'list' } },
        { type: 'stat', source: { kind: 'core', stream: 'system', path: 'cpu' } }
      ]
    }

    expect([...specStreamEvents(spec)]).toEqual([])
  })
})
