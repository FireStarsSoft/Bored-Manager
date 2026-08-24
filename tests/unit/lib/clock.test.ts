import { afterEach, describe, expect, it, vi } from 'vitest'
import { now, setServerOffset } from '@/lib/clock'

afterEach(() => setServerOffset(0))

describe('clock', () => {
  it('now() matches Date.now() until an offset is learned', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      expect(now()).toBe(Date.now())
    } finally {
      vi.useRealTimers()
    }
  })

  it('now() carries the server offset once one is set', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      setServerOffset(120_000)
      expect(now()).toBe(Date.now() + 120_000)
      vi.setSystemTime(1_010_000)
      expect(now()).toBe(Date.now() + 120_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('accepts a negative offset, for a server clock behind this browser', () => {
    vi.useFakeTimers({ now: 1_000_000 })
    try {
      setServerOffset(-45_000)
      expect(now()).toBe(Date.now() - 45_000)
    } finally {
      vi.useRealTimers()
    }
  })
})
