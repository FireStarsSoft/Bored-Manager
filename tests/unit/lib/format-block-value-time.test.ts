import { describe, expect, it } from 'vitest'
import { formatBlockValue } from '@/modules/format'

/**
 * `time`/`datetime` are the two ValueFormats a module uses instead of ever
 * pre-formatting a timestamp itself (see the ValueFormat doc comment in
 * shared/module-ui.ts) - a bmc "seen" chip, a container's Created/Started/
 * Finished, a gpu auto-cap log line. Rendering compares against
 * `new Date(...).toLocaleTimeString()`/`toLocaleString()` directly rather
 * than a hardcoded string, so the test is not tied to this runtime's locale.
 */
describe('formatBlockValue: time/datetime', () => {
  const epoch = Date.UTC(2026, 0, 15, 13, 45, 30)

  it('formats "time" as a clock reading in this runtime\'s own locale', () => {
    expect(formatBlockValue('time', epoch)).toBe(new Date(epoch).toLocaleTimeString())
  })

  it('formats "datetime" as a date and clock reading in this runtime\'s own locale', () => {
    expect(formatBlockValue('datetime', epoch)).toBe(new Date(epoch).toLocaleString())
  })

  it('coerces a numeric string the same way every other numeric format does', () => {
    expect(formatBlockValue('time', String(epoch))).toBe(new Date(epoch).toLocaleTimeString())
  })

  it('renders a missing or non-numeric value as an em dash, like every other numeric format', () => {
    expect(formatBlockValue('time', null)).toBe('—')
    expect(formatBlockValue('datetime', undefined)).toBe('—')
    expect(formatBlockValue('datetime', 'not-a-number')).toBe('—')
  })
})
