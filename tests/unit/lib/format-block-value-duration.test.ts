import { describe, expect, it } from 'vitest'
import { formatBlockValue } from '@/modules/format'

/**
 * `duration`'s raw value is a startedAt-style epoch ms timestamp, not an
 * elapsed amount (see the ValueFormat doc comment in shared/module-ui.ts) - a
 * container's Started/Created, a subservice's Uptime, service-fleet's Last
 * reached/First seen/Last asked. Zero (or earlier) is never a legitimate one:
 * it used to render as roughly 20,000 days, computed from the Unix epoch,
 * whenever a module sent 0 for "no value" instead of null.
 */
describe('formatBlockValue: duration', () => {
  it('renders a real startedAt timestamp as an elapsed amount, not an em dash', () => {
    const result = formatBlockValue('duration', Date.now() - 60_000)
    expect(result).not.toBe('—')
  })

  it('renders zero or a negative timestamp as an em dash instead of an elapsed amount since 1970', () => {
    expect(formatBlockValue('duration', 0)).toBe('—')
    expect(formatBlockValue('duration', -1)).toBe('—')
  })

  it('renders a missing value as an em dash, like every other numeric format', () => {
    expect(formatBlockValue('duration', null)).toBe('—')
    expect(formatBlockValue('duration', undefined)).toBe('—')
  })
})
