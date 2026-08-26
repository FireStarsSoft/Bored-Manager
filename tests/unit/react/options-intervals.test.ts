/**
 * A module the curated INTERVAL_GROUPS list does not know about (a
 * third-party install, or one added after this list was last touched) still
 * declares fastInterval/slowInterval keys it wants a settings row for -
 * without one, its interval defaults to `normal` (modules-host's
 * fastIntervalMs) with no way to change or pause it. extraIntervalGroups
 * synthesizes that row from the manifest, deduping by the settings key
 * itself so a curated group that covers a key without listing the module as
 * its moduleId (Processes) doesn't get a duplicate synthesized alongside it.
 */

import { describe, expect, it } from 'vitest'
import { extraIntervalGroups, INTERVAL_GROUPS } from '@/tabs/settings/options'

describe('extraIntervalGroups', () => {
  it('synthesizes a group for a module not covered by the curated list', () => {
    const extras = extraIntervalGroups([
      {
        manifest: { id: 'custom-thing', name: 'Custom Thing', fastInterval: 'custom-thing', slowInterval: 'custom-thing' }
      }
    ])

    expect(extras).toHaveLength(1)
    expect(extras[0]).toMatchObject({
      label: 'Custom Thing',
      moduleId: 'custom-thing',
      fast: { key: 'custom-thing' },
      slow: { key: 'custom-thing' }
    })
  })

  it('skips a key already covered by a curated group, even one with no moduleId', () => {
    // Processes has no moduleId (its key also drives an app-owned Overview
    // card), but its fast key is still "covered" and must not be duplicated.
    const extras = extraIntervalGroups([
      { manifest: { id: 'processes', name: 'Processes', fastInterval: 'processes' } }
    ])

    expect(extras).toHaveLength(0)
  })

  it('skips a curated key claimed by a module that is not the one it was written for', () => {
    // The curated list is the app's own two keys since 0.4.3, and a module is
    // free to declare one of them rather than an id of its own. Dedupe is by
    // the key, so it makes no difference which module asks.
    const covered = INTERVAL_GROUPS.map((g) => g.fast?.key).filter(Boolean)
    expect(covered).toContain('system')

    const extras = extraIntervalGroups([
      { manifest: { id: 'some-other-id', name: 'Should not appear', fastInterval: 'system' } }
    ])

    expect(extras).toHaveLength(0)
  })

  it('skips a module that declares neither interval key', () => {
    const extras = extraIntervalGroups([{ manifest: { id: 'quiet-module', name: 'Quiet' } }])
    expect(extras).toHaveLength(0)
  })

  it('only builds the fast or slow half a module actually declares', () => {
    const extras = extraIntervalGroups([
      { manifest: { id: 'fast-only', name: 'Fast Only', fastInterval: 'fast-only' } }
    ])

    expect(extras[0].fast).toBeTruthy()
    expect(extras[0].slow).toBeUndefined()
  })

  it('still synthesizes the slow half when only that key is uncovered', () => {
    const extras = extraIntervalGroups([
      {
        manifest: {
          id: 'half-covered',
          name: 'Half Covered',
          fastInterval: 'processes', // covered by the curated Processes group
          slowInterval: 'half-covered' // not covered anywhere
        }
      }
    ])

    expect(extras).toHaveLength(1)
    expect(extras[0].fast).toBeUndefined()
    expect(extras[0].slow).toEqual({ key: 'half-covered', desc: 'How often Half Covered sweeps in the background' })
  })
})
