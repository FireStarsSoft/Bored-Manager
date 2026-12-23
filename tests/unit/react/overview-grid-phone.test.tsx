/** A phone shows one card per row, in the order the wider grid has them. */

import { verticalCompactor } from 'react-grid-layout'
import { expect, it } from 'vitest'
import { gridSize, mergePhoneOrder, placeCards } from '@/components/OverviewGrid'

const cards = [
  { id: 'cpu', w: 2 },
  { id: 'memory', w: 2 },
  { id: 'network', w: 2 }
]
const byRow = (items: ReadonlyArray<{ i: string; y: number }>): string[] =>
  [...items].sort((a, b) => a.y - b.y).map((item) => item.i)

it.each([
  [320, 1],
  [479, 1],
  [480, 4],
  [1179, 4],
  [1180, 6]
])('gives a %i px wide grid %i column(s)', (width, cols) => {
  expect(gridSize(width).cols).toBe(cols)
})

it('gives every card the full width on a phone, in the default order', () => {
  const placed = placeCards(cards, undefined, 1, {})
  expect(placed.map((item) => [item.x, item.w])).toEqual([[0, 1], [0, 1], [0, 1]])
  expect(byRow(placed)).toEqual(['cpu', 'memory', 'network'])
})

it('reads a saved two-column layout row by row', () => {
  const saved = [
    { i: 'cpu', x: 2, y: 0, w: 2 },
    { i: 'memory', x: 0, y: 9, w: 2 },
    { i: 'network', x: 0, y: 0, w: 2 }
  ]
  expect(byRow(placeCards(cards, saved, 1, {}))).toEqual(['network', 'cpu', 'memory'])
})

it('saves a phone drag as a new order and keeps the columns and widths of the wider grid', () => {
  const saved = [
    { i: 'cpu', x: 0, y: 0, w: 4 },
    { i: 'memory', x: 2, y: 9, w: 2 },
    // Switched off now: it stays behind the card it followed, for later.
    { i: 'gpu.power', x: 0, y: 30, w: 2 }
  ]
  const next = mergePhoneOrder(cards, saved, ['memory', 'network', 'cpu'])
  expect(next).toEqual([
    { i: 'memory', x: 2, y: 0, w: 2 },
    { i: 'gpu.power', x: 0, y: 1000, w: 2 },
    { i: 'network', x: 0, y: 2000, w: 2 },
    { i: 'cpu', x: 0, y: 3000, w: 4 }
  ])
  expect(byRow(placeCards(cards, next, 1, {}))).toEqual(['memory', 'network', 'cpu'])
})

it('keeps the cards nobody touched in their row on the wider grid', () => {
  const heights = { c0: 21, c1: 29, c2: 28, c3: 9, c4: 15, c5: 13 }
  const saved = [
    { i: 'c0', x: 0, y: 0, w: 2 },
    { i: 'c1', x: 0, y: 21, w: 4 },
    { i: 'c2', x: 0, y: 50, w: 4 },
    { i: 'c3', x: 2, y: 78, w: 2 },
    { i: 'c4', x: 0, y: 78, w: 2 },
    { i: 'c5', x: 0, y: 93, w: 2 }
  ]
  const all = saved.map(({ i }) => ({ id: i, w: 2 }))
  const next = mergePhoneOrder(all, saved, ['c0', 'c1', 'c2', 'c4', 'c5', 'c3'])
  const shown = verticalCompactor.compact(placeCards(all, next, 4, heights), 4)
  // Without room for real card heights, c3 jumped to the top of the page.
  expect(shown.find((item) => item.i === 'c3')).toMatchObject({ x: 2, y: 78 })
})

it('puts a card added since the last save below every saved one', () => {
  const next = mergePhoneOrder(cards, undefined, ['network', 'cpu', 'memory'])
  const placed = placeCards([...cards, { id: 'new', w: 2 }], next, 1, {})
  expect(byRow(placed)).toEqual(['network', 'cpu', 'memory', 'new'])
})
