// @vitest-environment jsdom

/** "127 KB/s" on two lines loses its upper half at the top of the chart. */

import * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('recharts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('recharts')>()),
  // jsdom has no layout, so the chart is given its size here.
  ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width: number; height: number }> }) =>
    React.cloneElement(children, { width: 260, height: 112 })
}))

import { Sparkline } from '@/components/charts'
import { formatRate } from '@/lib/utils'

beforeEach(() => {
  // Every character is 8 px wide, so "127 KB/s" is wider than its axis.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, (this.textContent ?? '').length * 8, 12)
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('keeps every value label on one line', () => {
  const { container } = render(
    <Sparkline
      data={[{ t: 1000, v: 130_000 }, { t: 2000, v: 10_000 }]}
      series={[{ key: 'v', color: 'disk' }]}
      formatValue={formatRate}
    />
  )
  const labels = [...container.querySelectorAll('.recharts-cartesian-axis-tick-value')].filter((label) =>
    label.textContent?.endsWith('/s')
  )
  expect(labels.map((label) => label.textContent)).toHaveLength(3)
  expect(labels.map((label) => label.querySelectorAll('tspan').length)).toEqual([1, 1, 1])
})
