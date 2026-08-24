import { describe, expect, it } from 'vitest'
import { formatBlockValue } from '@/modules/format'

/**
 * `format: "number"` is documented (docs/MODULE-RULESET.md) as "a count" /
 * "grouped digits" - never the compact "1.2k"/"3.4M" form `formatCount`
 * produces for chart-axis ticks. It also has to keep sub-1 precision: a
 * value like a disk's average latency in ms is routinely well under 1, and
 * rounding it to a whole number loses everything the column exists to show.
 */
describe('formatBlockValue: number', () => {
  it('formats a large value as grouped digits, not a compact "1.2k"/"1.2M" form', () => {
    expect(formatBlockValue('number', 1234.5)).toBe(
      new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(1234.5)
    )
    expect(formatBlockValue('number', 1234.5)).not.toMatch(/[kM]$/)
  })

  it('keeps up to 2 fractional digits instead of rounding a sub-1 value away to "0"', () => {
    expect(formatBlockValue('number', 0.3)).toBe('0.3')
  })

  it('coerces a numeric string the same way every other numeric format does', () => {
    expect(formatBlockValue('number', '42')).toBe('42')
  })

  it('renders a missing or non-numeric value as an em dash, like every other numeric format', () => {
    expect(formatBlockValue('number', null)).toBe('—')
    expect(formatBlockValue('number', undefined)).toBe('—')
    expect(formatBlockValue('number', 'not-a-number')).toBe('—')
  })
})
