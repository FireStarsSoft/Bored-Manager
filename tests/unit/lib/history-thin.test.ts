// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
})

import { thin } from '@/lib/history'

describe('thin', () => {
  it('returns the same array when there are already few enough points', () => {
    const points = [
      { t: 1, cpu: 1 },
      { t: 2, cpu: 2 }
    ]
    expect(thin(points, 10)).toBe(points)
  })

  it('returns the same array when maxPoints is zero or negative', () => {
    const points = [
      { t: 1, cpu: 1 },
      { t: 2, cpu: 2 },
      { t: 3, cpu: 3 }
    ]
    expect(thin(points, 0)).toBe(points)
    expect(thin(points, -4)).toBe(points)
  })

  it('keeps the tail without averaging when every point shares the same t', () => {
    const points = [
      { t: 10, cpu: 1 },
      { t: 10, cpu: 2 },
      { t: 10, cpu: 3 },
      { t: 10, cpu: 4 }
    ]
    expect(thin(points, 2)).toEqual([
      { t: 10, cpu: 3 },
      { t: 10, cpu: 4 }
    ])
  })

  it('reduces a long evenly spaced series and keeps times increasing', () => {
    const points = Array.from({ length: 1000 }, (_, i) => ({ t: i * 1000, cpu: i }))
    const out = thin(points, 10)
    expect(out.length).toBeLessThanOrEqual(10)
    expect(out.length).toBeGreaterThan(1)
    for (let i = 1; i < out.length; i++) {
      expect(out[i].t).toBeGreaterThan(out[i - 1].t)
    }
  })

  it('averages numeric keys independently inside a bucket', () => {
    const points = [
      { t: 0, cpu: 10, mem: 100 },
      { t: 10, cpu: 30, mem: 200 },
      { t: 1000, cpu: 1, mem: 1 }
    ]
    const out = thin(points, 2)
    expect(out[0]).toEqual({ t: 10, cpu: 20, mem: 150 })
    expect(out[1]).toEqual({ t: 1000, cpu: 1, mem: 1 })
  })

  it('averages a key only over the points that read it, not as zero', () => {
    const points = [
      { t: 0, cpu: 10 },
      { t: 10, cpu: 10, extra: 20 },
      { t: 1000, cpu: 1 }
    ]
    const out = thin(points, 2)
    expect(out[0]).toEqual({ t: 10, cpu: 10, extra: 20 })
  })

  // Unread data is not zero: a [read, unread] bucket must not halve the
  // reading, an [unread, read] one must not lose it, and a bucket nobody read
  // must leave the key out so the chart draws a gap.
  it('keeps a reading followed by an unread point at its full value', () => {
    const points: Array<{ t: number; watts?: number }> = [
      { t: 0, watts: 300 },
      { t: 10 },
      { t: 1000, watts: 100 }
    ]
    expect(thin(points, 2)[0]).toEqual({ t: 10, watts: 300 })
  })

  it('keeps a reading that follows an unread point', () => {
    const points: Array<{ t: number; watts?: number }> = [
      { t: 0 },
      { t: 10, watts: 300 },
      { t: 1000, watts: 100 }
    ]
    expect(thin(points, 2)[0]).toEqual({ t: 10, watts: 300 })
  })

  it('takes keys from every point of the bucket, not only the last', () => {
    const points: Array<{ t: number; cpu: number; watts?: number }> = [
      { t: 0, cpu: 1, watts: 200 },
      { t: 5, cpu: 2, watts: 400 },
      { t: 10, cpu: 3 },
      { t: 1000, cpu: 4 }
    ]
    expect(thin(points, 2)[0]).toEqual({ t: 10, cpu: 2, watts: 300 })
  })

  it('leaves a key out of a bucket where no point read it', () => {
    const points: Array<{ t: number; cpu: number; watts?: number | null }> = [
      { t: 0, cpu: 1 },
      { t: 10, cpu: 3, watts: null },
      { t: 1000, cpu: 5, watts: 100 }
    ]
    const out = thin(points, 2)
    expect(out[0]).toEqual({ t: 10, cpu: 2 })
    expect(out[0]).not.toHaveProperty('watts')
    expect(out[1]).toEqual({ t: 1000, cpu: 5, watts: 100 })
  })

  it('drops keys that no point in the bucket holds as a finite number', () => {
    const points = [
      { t: 0, cpu: 10, label: 'a', gap: Number.NaN },
      { t: 10, cpu: 20, label: 'b', gap: Number.NaN },
      { t: 1000, cpu: 1 }
    ]
    const out = thin(points, 2)
    expect(out[0]).toEqual({ t: 10, cpu: 15 })
    expect(out[0]).not.toHaveProperty('label')
    expect(out[0]).not.toHaveProperty('gap')
  })

  it('flushes a leftover point after the last full bucket', () => {
    const points = [
      { t: 0, cpu: 1 },
      { t: 1, cpu: 3 },
      { t: 10, cpu: 9 }
    ]
    const out = thin(points, 2)
    expect(out.at(-1)).toEqual({ t: 10, cpu: 9 })
  })
})
