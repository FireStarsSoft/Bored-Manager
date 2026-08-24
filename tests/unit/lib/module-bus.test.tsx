// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearModuleBus,
  pushLatest,
  pushSeries,
  useModuleLatest,
  useModuleSeries
} from '@/lib/module-bus'

beforeEach(() => clearModuleBus())
afterEach(() => cleanup())

interface Point {
  t: number
  v: number
}

describe('useModuleSeries frozen', () => {
  it('does not re-render on a push while frozen, and catches up once unfrozen', () => {
    const renders = vi.fn()
    function Probe({ frozen }: { frozen: boolean }): React.JSX.Element {
      const series = useModuleSeries<Point>('probe', 'series', frozen)
      renders()
      return <span>{series.map((p) => p.v).join(',')}</span>
    }

    const { rerender } = render(<Probe frozen={false} />)
    act(() => pushSeries('probe', 'series', { t: 1, v: 1 } as { t: number }))
    expect(screen.getByText('1')).toBeTruthy()

    rerender(<Probe frozen={true} />)
    renders.mockClear()

    // A push while frozen must not reach the component at all.
    act(() => pushSeries('probe', 'series', { t: 2, v: 2 } as { t: number }))
    expect(renders).not.toHaveBeenCalled()
    expect(screen.getByText('1')).toBeTruthy()

    // Unfreezing picks up the real current value immediately, with no extra
    // push needed to resync it.
    rerender(<Probe frozen={false} />)
    expect(screen.getByText('1,2')).toBeTruthy()
  })
})

describe('useModuleLatest frozen', () => {
  it('does not re-render on a push while frozen, and catches up once unfrozen', () => {
    const renders = vi.fn()
    function Probe({ frozen }: { frozen: boolean }): React.JSX.Element {
      const latest = useModuleLatest<{ label: string }>('probe', 'snapshot', frozen)
      renders()
      return <span>{latest?.label ?? 'none'}</span>
    }

    const { rerender } = render(<Probe frozen={false} />)
    act(() => pushLatest('probe', 'snapshot', { label: 'first' }))
    expect(screen.getByText('first')).toBeTruthy()

    rerender(<Probe frozen={true} />)
    renders.mockClear()

    act(() => pushLatest('probe', 'snapshot', { label: 'second' }))
    expect(renders).not.toHaveBeenCalled()
    expect(screen.getByText('first')).toBeTruthy()

    rerender(<Probe frozen={false} />)
    expect(screen.getByText('second')).toBeTruthy()
  })
})
