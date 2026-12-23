// @vitest-environment jsdom

/** What the grid shows and saves on a phone, with the layout library replaced by a probe. */

import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

interface Item {
  i: string
  x: number
  y: number
  w: number
  h: number
}
const grid = vi.hoisted(() => ({
  width: 366,
  props: null as null | {
    layout: Item[]
    onDragStart: () => void
    onDragStop: (next: Item[]) => void
    onResizeStart: () => void
    onResizeStop: (next: Item[]) => void
  }
}))

vi.mock('react-grid-layout', () => ({
  default: (props: never) => {
    grid.props = props
    return null
  },
  useContainerWidth: () => ({ width: grid.width, containerRef: { current: null }, mounted: true }),
  verticalCompactor: {}
}))
vi.mock('react-grid-layout/css/styles.css', () => ({}))

let OverviewGrid: typeof import('@/components/OverviewGrid').OverviewGrid
beforeAll(async () => {
  ;({ OverviewGrid } = await import('@/components/OverviewGrid'))
})
beforeEach(() => {
  grid.width = 366
})
afterEach(() => cleanup())

const cards = ['cpu', 'memory', 'network'].map((id) => ({ id, w: 2, node: null }))
const shown = (): string[] => [...(grid.props?.layout ?? [])].sort((a, b) => a.y - b.y).map((item) => item.i)

it('follows an arrangement made on a wide screen only', () => {
  const lg = [
    { i: 'network', x: 0, y: 0, w: 2 },
    { i: 'cpu', x: 4, y: 0, w: 2 },
    { i: 'memory', x: 0, y: 9, w: 6 }
  ]
  render(<OverviewGrid cards={cards} saved={{ lg }} onSaveLayout={() => undefined} />)
  expect(shown()).toEqual(['network', 'cpu', 'memory'])
})

it('saves a drag as a new order and leaves the columns and widths alone', () => {
  const md = [
    { i: 'cpu', x: 0, y: 0, w: 4 },
    { i: 'memory', x: 0, y: 9, w: 2 },
    { i: 'network', x: 2, y: 9, w: 2 }
  ]
  const save = vi.fn()
  render(<OverviewGrid cards={cards} saved={{ md }} onSaveLayout={save} />)
  const row = Object.fromEntries((grid.props?.layout ?? []).map((item) => [item.i, item]))
  grid.props?.onDragStop([
    { ...row.network, y: 0 },
    { ...row.cpu, y: 8 },
    { ...row.memory, y: 16 }
  ])
  expect(save).toHaveBeenCalledExactlyOnceWith('md', [
    { i: 'network', x: 2, y: 0, w: 2 },
    { i: 'cpu', x: 0, y: 1000, w: 4 },
    { i: 'memory', x: 0, y: 2000, w: 2 }
  ])
})

it('keeps the place of a switched-off card known from the wide screen only', () => {
  const lg = [
    { i: 'cpu', x: 0, y: 0, w: 2 },
    { i: 'perCoreCpu', x: 1, y: 9, w: 5 },
    { i: 'memory', x: 0, y: 18, w: 2 },
    { i: 'network', x: 0, y: 27, w: 2 }
  ]
  const save = vi.fn()
  render(<OverviewGrid cards={cards} saved={{ lg }} onSaveLayout={save} />)
  const row = Object.fromEntries((grid.props?.layout ?? []).map((item) => [item.i, item]))
  grid.props?.onDragStop([
    { ...row.cpu, y: 0 },
    { ...row.network, y: 8 },
    { ...row.memory, y: 16 }
  ])
  expect(save).toHaveBeenCalledExactlyOnceWith('md', [
    { i: 'cpu', x: 0, y: 0, w: 2 },
    // Column 1 and width 5 of the six-column grid do not fit the four-column one.
    { i: 'perCoreCpu', x: 0, y: 1000, w: 4 },
    { i: 'network', x: 0, y: 2000, w: 2 },
    { i: 'memory', x: 2, y: 3000, w: 2 }
  ])
})

it('saves nothing when a short drag leaves the order as it was', () => {
  const lg = [{ i: 'network', x: 0, y: 0, w: 2 }]
  const save = vi.fn()
  render(<OverviewGrid cards={cards} saved={{ lg }} onSaveLayout={save} />)
  grid.props?.onDragStart()
  grid.props?.onDragStop([...(grid.props?.layout ?? [])])
  expect(save).not.toHaveBeenCalled()
})

it('saves nothing when the phone is turned during a drag', () => {
  const md = [
    { i: 'cpu', x: 0, y: 0, w: 4 },
    { i: 'memory', x: 0, y: 9, w: 2 },
    { i: 'network', x: 2, y: 9, w: 2 }
  ]
  const save = vi.fn()
  const view = render(<OverviewGrid cards={cards} saved={{ md }} onSaveLayout={save} />)
  const oneColumn = [...(grid.props?.layout ?? [])].reverse()
  grid.props?.onDragStart()
  grid.width = 800
  view.rerender(<OverviewGrid cards={cards} saved={{ md }} onSaveLayout={save} />)
  grid.props?.onDragStop(oneColumn)
  expect(save).not.toHaveBeenCalled()
})

it.each([
  ['onDragStart', 'onDragStop'],
  ['onResizeStart', 'onResizeStop']
] as const)('saves after %s when the width changed before it', (start, stop) => {
  const save = vi.fn()
  const view = render(<OverviewGrid cards={cards} saved={undefined} onSaveLayout={save} />)
  grid.width = 800
  view.rerender(<OverviewGrid cards={cards} saved={undefined} onSaveLayout={save} />)
  grid.props?.[start]()
  grid.props?.[stop]([{ i: 'cpu', x: 2, y: 0, w: 2, h: 8 }])
  expect(save).toHaveBeenCalledExactlyOnceWith('md', [{ i: 'cpu', x: 2, y: 0, w: 2 }])
})
