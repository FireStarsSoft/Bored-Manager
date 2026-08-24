import { describe, expect, it } from 'vitest'
import { pruneByAge } from '@/lib/utils'

describe('pruneByAge', () => {
  it('keeps every sample within maxAgeMs of the ring\'s own newest sample by default', () => {
    // The newest sample is 10 minutes behind Date.now() (a stalled feed, or a
    // browser clock running fast) - relative to itself nothing here is stale.
    const tenMinutesAgo = Date.now() - 10 * 60_000
    const arr = [
      { t: tenMinutesAgo - 120_000 },
      { t: tenMinutesAgo - 30_000 },
      { t: tenMinutesAgo }
    ]
    expect(pruneByAge(arr, 60_000)).toEqual([{ t: tenMinutesAgo - 30_000 }, { t: tenMinutesAgo }])
  })

  it('drops nothing when every sample is within maxAgeMs of a browser clock running 10 minutes fast', () => {
    // Same ring as above, but explicitly measured against a wall clock that
    // is 10 minutes ahead of every timestamp in it - the old default would
    // have called all of it stale and pruned the entire ring.
    const now = Date.now()
    const tenMinutesAgo = now - 10 * 60_000
    const arr = [{ t: tenMinutesAgo - 30_000 }, { t: tenMinutesAgo }]
    expect(pruneByAge(arr, 60_000)).toEqual(arr)
  })

  it('still honours an explicit `now`, for a caller cutting against something other than its own tail', () => {
    const arr = [{ t: 0 }, { t: 500 }, { t: 1_500 }]
    expect(pruneByAge(arr, 1_000, 1_500)).toEqual([{ t: 500 }, { t: 1_500 }])
  })

  it('returns the same array reference when nothing is dropped', () => {
    const arr = [{ t: 100 }, { t: 200 }]
    expect(pruneByAge(arr, 10_000)).toBe(arr)
  })

  it('returns an empty array unchanged', () => {
    const arr: Array<{ t: number }> = []
    expect(pruneByAge(arr, 60_000)).toEqual([])
  })
})
