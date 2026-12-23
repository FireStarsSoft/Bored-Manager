import * as React from 'react'
import GridLayout, {
  useContainerWidth,
  verticalCompactor,
  type Layout,
  type LayoutItem
} from 'react-grid-layout'
import type { OverviewLayoutItem } from '@shared/types'
import 'react-grid-layout/css/styles.css'

/**
 * Grid geometry. Row height is deliberately tiny: card heights are derived
 * from their content, and a small row makes the quantisation invisible
 * (a card can only be off by rowHeight + margin = 16px).
 */
const ROW_HEIGHT = 4
const MARGIN: [number, number] = [12, 12]
const WIDE_COLS = 6
const NARROW_COLS = 4
const WIDE_MIN_WIDTH = 1180
/** Below this, two cards side by side are too narrow to show their own titles. */
const PHONE_MAX_WIDTH = 480
const DEFAULT_ROWS = 8

export interface OverviewCard {
  id: string
  /** width in grid units; 2 = a third of a wide screen, half of a narrow one */
  w?: number
  node: React.ReactNode
}

export type GridBreakpoint = 'lg' | 'md'

/** One column on a phone; it has no saved layout of its own and saves into `md`. */
export function gridSize(width: number): { cols: number; breakpoint: GridBreakpoint } {
  if (width >= WIDE_MIN_WIDTH) return { cols: WIDE_COLS, breakpoint: 'lg' }
  return { cols: width < PHONE_MAX_WIDTH ? 1 : NARROW_COLS, breakpoint: 'md' }
}

function rowsFor(px: number): number {
  return Math.max(1, Math.ceil((px + MARGIN[1]) / (ROW_HEIGHT + MARGIN[1])))
}

function signature(layout: Layout): string {
  return layout
    .map((i) => `${i.i}:${i.x},${i.y},${i.w}`)
    .sort()
    .join('|')
}

/** More rows than any card is high, so that saved places do not overlap. */
const ROOM = 1000

type CardSize = Pick<OverviewCard, 'id' | 'w'>

/** Where each card goes: its saved place, or the next free one in the default order. */
export function placeCards(
  cards: readonly CardSize[],
  saved: readonly OverviewLayoutItem[] | undefined,
  cols: number,
  rows: Record<string, number>
): LayoutItem[] {
  const perRow = Math.max(1, Math.floor(cols / 2))
  const end = Math.max(0, ...(saved ?? []).map((item) => item.y)) + ROOM
  const placed = cards.map((card, index): LayoutItem => {
    const stored = saved?.find((s) => s.i === card.id)
    const w = Math.min(cols, stored ? stored.w : card.w || 2)
    return {
      i: card.id,
      x: stored ? Math.min(stored.x, Math.max(0, cols - w)) : (index % perRow) * 2,
      // Unknown cards go to the bottom; the compactor pulls them up into
      // the first free slot.
      y: stored ? stored.y : end + index,
      w,
      h: rows[card.id] ?? DEFAULT_ROWS
    }
  })
  if (cols > 1) return placed
  // Cards that sat side by side share a `y`, so the column they were in decides
  // which one comes first.
  const savedX = new Map(saved?.map((s) => [s.i, s.x]))
  const order = [...placed].sort((a, b) => a.y - b.y || (savedX.get(a.i) ?? 0) - (savedX.get(b.i) ?? 0))
  const rank = new Map(order.map((item, index) => [item.i, index]))
  return placed.map((item) => ({ ...item, y: rank.get(item.i) ?? 0 }))
}

/**
 * A drag on a phone only changes the order. The wider grid keeps the column and
 * the width of every card, and a card that is not shown now stays behind the one it
 * followed. `shown` is the layout the phone displayed, which is the wide one when
 * `saved` does not exist yet.
 */
export function mergePhoneOrder(
  cards: readonly CardSize[],
  saved: readonly OverviewLayoutItem[] | undefined,
  order: readonly string[],
  shown = saved
): OverviewLayoutItem[] {
  const wide = new Map(placeCards(cards, saved, NARROW_COLS, {}).map((item) => [item.i, item]))
  const rows = [...(shown ?? [])].sort((a, b) => a.y - b.y || a.x - b.x)
  const all = [...order]
  rows.forEach((item, index) => {
    if (wide.has(item.i)) return
    const before = rows[index - 1]?.i
    all.splice(before === undefined ? 0 : all.indexOf(before) + 1, 0, item.i)
  })
  const places = new Map([...rows.map((item) => [item.i, item] as const), ...wide])
  return all.map((i, index) => {
    const w = Math.min(NARROW_COLS, places.get(i)?.w ?? 2)
    return { i, x: Math.min(places.get(i)?.x ?? 0, NARROW_COLS - w), y: index * ROOM, w }
  })
}

const idsByRow = (layout: Layout): string[] =>
  [...layout].sort((a, b) => a.y - b.y).map((item) => item.i)

/**
 * Draggable Overview grid.
 *
 * Cards keep the height of their content (a Sensors card with four readings
 * stays short) and can be dragged anywhere; the vertical compactor pulls
 * everything up so no gaps are left behind. Positions are persisted per
 * breakpoint by the parent.
 */
export function OverviewGrid({
  cards,
  saved,
  onSaveLayout
}: {
  cards: OverviewCard[]
  saved: Partial<Record<GridBreakpoint, OverviewLayoutItem[]>> | undefined
  onSaveLayout: (breakpoint: GridBreakpoint, items: OverviewLayoutItem[]) => void
}): React.JSX.Element {
  const { width, containerRef, mounted } = useContainerWidth()
  const { cols, breakpoint } = gridSize(width)
  const [rows, setRows] = React.useState<Record<string, number>>({})
  const savedForBp = saved?.[breakpoint]
  // A phone takes over the order of a layout arranged on a wide screen only.
  const savedToShow = cols === 1 ? (savedForBp ?? saved?.lg) : savedForBp

  // Keyed on the card ids, not the array: the parent rebuilds `cards` on
  // every metrics tick and the layout must not churn with it.
  const cardIds = cards.map((c) => `${c.id}:${c.w ?? 2}`).join(',')
  const sizes = React.useMemo<CardSize[]>(
    () =>
      cardIds.split(',').map((entry) => {
        const [id, w] = entry.split(':')
        return { id, w: Number(w) }
      }),
    [cardIds]
  )
  const layout = React.useMemo<Layout>(
    () => placeCards(sizes, savedToShow, cols, rows),
    [sizes, savedToShow, cols, rows]
  )

  const dragCols = React.useRef(cols)
  const rememberCols = (): void => {
    dragCols.current = cols
  }

  /**
   * Persist only what the user controls, and only after an actual drag or
   * resize - `onLayoutChange` also fires for compaction and measurement, so
   * saving from there would immediately re-create a layout the user just
   * reset.
   */
  const persist = React.useCallback(
    (next: Layout) => {
      // The phone was turned during the drag: `next` still has the old columns.
      if (dragCols.current !== cols) return
      if (cols === 1) {
        const order = idsByRow(next)
        if (order.join() === idsByRow(layout).join()) return
        onSaveLayout(breakpoint, mergePhoneOrder(sizes, savedForBp, order, savedToShow))
        return
      }
      const items = next.map((i) => ({ i: i.i, x: i.x, y: i.y, w: i.w }))
      if (savedForBp && signature(savedForBp as unknown as Layout) === signature(next)) return
      onSaveLayout(breakpoint, items)
    },
    [breakpoint, cols, layout, onSaveLayout, savedForBp, savedToShow, sizes]
  )

  const measure = React.useCallback((id: string, px: number) => {
    setRows((prev) => {
      const next = rowsFor(px)
      return prev[id] === next ? prev : { ...prev, [id]: next }
    })
  }, [])

  return (
    <div ref={containerRef}>
      {mounted && (
        <GridLayout
          width={width}
          layout={layout}
          gridConfig={{ cols, rowHeight: ROW_HEIGHT, margin: MARGIN, containerPadding: [0, 0] }}
          dragConfig={{ enabled: true, handle: '.tm-drag-handle' }}
          resizeConfig={{ enabled: cols > 1, handles: ['e'] }}
          compactor={verticalCompactor}
          onDragStart={rememberCols}
          onResizeStart={rememberCols}
          onDragStop={persist}
          onResizeStop={persist}
        >
          {cards.map((card) => (
            <div key={card.id}>
              <AutoHeight id={card.id} onMeasure={measure}>
                {card.node}
              </AutoHeight>
            </div>
          ))}
        </GridLayout>
      )}
    </div>
  )
}

/**
 * Reports the natural height of its content so the grid can size the row.
 * The wrapper itself must stay auto-height, otherwise it would measure the
 * height the grid just gave it and oscillate.
 */
function AutoHeight({
  id,
  onMeasure,
  children
}: {
  id: string
  onMeasure: (id: string, px: number) => void
  children: React.ReactNode
}): React.JSX.Element {
  const ref = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    const el = ref.current
    if (!el) return
    onMeasure(id, el.offsetHeight)
    const observer = new ResizeObserver(() => onMeasure(id, el.offsetHeight))
    observer.observe(el)
    return () => observer.disconnect()
  }, [id, onMeasure])
  return <div ref={ref}>{children}</div>
}
