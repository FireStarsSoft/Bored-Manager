import { describe, expect, it, vi } from 'vitest'
import type { HistoryPoint } from '@shared/types'

vi.mock('../../../server/log', () => ({ log: vi.fn() }))

import { downsample } from '../../../server/services/history'

// Points as `readFiles` hands them over after JSON.parse: a key can be absent
// or null where a value was not read.
const pts = (...list: Array<Record<string, number | null | undefined>>): HistoryPoint[] =>
  list as unknown as HistoryPoint[]

describe('history downsample', () => {
  it('returns the same array when there are already few enough points', () => {
    const points = pts({ t: 1, cpu: 1 }, { t: 2, cpu: 2 })
    expect(downsample(points, 10)).toBe(points)
    expect(downsample(points, 0)).toBe(points)
  })

  it('keeps the tail when every point shares the same t', () => {
    const points = pts({ t: 10, cpu: 1 }, { t: 10, cpu: 2 }, { t: 10, cpu: 3 })
    expect(downsample(points, 2)).toEqual([
      { t: 10, cpu: 2 },
      { t: 10, cpu: 3 }
    ])
  })

  it('caps a long series and keeps the last timestamp of each bucket', () => {
    const points = pts(...Array.from({ length: 720 }, (_, i) => ({ t: i * 60_000, cpu: i })))
    const out = downsample(points, 600)
    expect(out.length).toBeLessThanOrEqual(600)
    for (let i = 1; i < out.length; i++) expect(out[i].t).toBeGreaterThan(out[i - 1].t)
    expect(out.at(-1)?.t).toBe(719 * 60_000)
  })

  it('averages every key over the bucket and rounds to two places', () => {
    const points = pts({ t: 0, cpu: 1, mem: 10 }, { t: 10, cpu: 2, mem: 11 }, { t: 1000, cpu: 9, mem: 9 })
    expect(downsample(points, 2)[0]).toEqual({ t: 10, cpu: 1.5, mem: 10.5 })
    const thirds = pts({ t: 0, cpu: 1 }, { t: 5, cpu: 1 }, { t: 10, cpu: 2 }, { t: 1000, cpu: 0 })
    expect(downsample(thirds, 2)[0]).toEqual({ t: 10, cpu: 1.33 })
  })

  // Unread data is not zero (BoredManager-BMC writes `watts` only when a
  // controller reported a draw).
  it('does not halve a reading followed by an unread point', () => {
    const points = pts({ t: 0, watts: 300 }, { t: 10 }, { t: 1000, watts: 100 })
    expect(downsample(points, 2)[0]).toEqual({ t: 10, watts: 300 })
  })

  it('keeps a reading that follows an unread point', () => {
    const points = pts({ t: 0, cpu: 1 }, { t: 10, cpu: 3, watts: 300 }, { t: 1000, cpu: 1, watts: 100 })
    expect(downsample(points, 2)[0]).toEqual({ t: 10, cpu: 2, watts: 300 })
  })

  it('treats a null value as unread, not as zero', () => {
    const points = pts({ t: 0, watts: 400 }, { t: 10, watts: null }, { t: 1000, watts: 100 })
    expect(downsample(points, 2)[0]).toEqual({ t: 10, watts: 400 })
  })

  it('leaves a key out of a bucket where no point read it', () => {
    const points = pts({ t: 0, cpu: 1, watts: null }, { t: 10, cpu: 3 }, { t: 1000, cpu: 5, watts: 100 })
    const out = downsample(points, 2)
    expect(out[0]).toEqual({ t: 10, cpu: 2 })
    expect(out[0]).not.toHaveProperty('watts')
    expect(out[1]).toEqual({ t: 1000, cpu: 5, watts: 100 })
  })
})
