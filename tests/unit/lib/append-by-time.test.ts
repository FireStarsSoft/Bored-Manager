import { describe, expect, it } from 'vitest'
import { appendByTime } from '../../../src/lib/utils'

/**
 * The live rings (store.system, module-bus series) append every pushed sample.
 * pruneByAge only trims the old end, so a server clock stepped backwards left
 * newer-then-older runs in the array and the charts drew them as a zig-zag
 * across the plot. appendByTime is the fix these tests pin.
 */
describe('appendByTime', () => {
  const p = (t: number): { t: number } => ({ t })

  it('appends a normal, newer sample as a plain push', () => {
    expect(appendByTime([p(1), p(2)], p(3))).toEqual([p(1), p(2), p(3)])
  })

  it('starts an empty series', () => {
    expect(appendByTime([], p(5))).toEqual([p(5)])
  })

  it('rewrites the stretch a backward clock step landed inside', () => {
    // Server clock stepped back 30s: the new sample is older than the tail.
    const arr = [p(100), p(200), p(300)]
    expect(appendByTime(arr, p(150))).toEqual([p(100), p(150)])
  })

  it('replaces a sample with the exact same timestamp instead of doubling it', () => {
    const late = { t: 200, v: 'new' } as { t: number }
    expect(appendByTime([p(100), p(200)], late)).toEqual([p(100), late])
  })

  it('does not mutate its input', () => {
    const arr = [p(1), p(2)]
    appendByTime(arr, p(0))
    expect(arr).toEqual([p(1), p(2)])
  })
})
