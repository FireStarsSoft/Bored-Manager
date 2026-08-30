// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttentionWhen, MeterBlock, PieBlock, StatBlock, StatusCardsBlock } from '@shared/module-ui'

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
})

import { clearModuleBus, pushLatest } from '../../../src/lib/module-bus'
import { MeterBlockView } from '../../../src/modules/blocks/MeterBlock'
import { PieBlockView } from '../../../src/modules/blocks/PieBlock'
import { StatBlockView } from '../../../src/modules/blocks/StatBlock'
import { StatusCardsBlockView } from '../../../src/modules/blocks/StatusCardsBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

/**
 * The `attention` clause: a spec says in data *when* something is urgent, and
 * the app alone decides what urgent looks like. Three things are worth pinning
 * down, and all three are invisible to a "does it render" test:
 *
 * 1. A block with no clause is untouched - the overwhelming majority, and the
 *    one case where a regression would ship quietly.
 * 2. The clause is genuinely resolved, not merely present: the same block spec
 *    with a clause that reads false must look exactly like the one with none.
 * 3. Whatever moves also stands still. The movement is only ever reachable
 *    through `motion-safe:`, so a reader on prefers-reduced-motion sees the
 *    ring and nothing else - and the ring has to be there to be seen.
 */

const ctx: BlockCtx = {
  moduleId: 'probe',
  machineId: 'local',
  visible: true,
  windowSec: 60,
  compact: false
}

/** Reads `snapshot.failing`, which the bus seeds at 2. */
const RESOLVES_TRUE: AttentionWhen = {
  source: { kind: 'stream', event: 'snapshot' },
  path: 'failing',
  op: 'gt',
  value: 0
}

/** Identical but for the field it reads, which the bus seeds at 0. */
const RESOLVES_FALSE: AttentionWhen = {
  source: { kind: 'stream', event: 'snapshot' },
  path: 'calm',
  op: 'gt',
  value: 0
}

const meter = (attention?: AttentionWhen): MeterBlock => ({
  type: 'meter',
  label: 'Meter label',
  source: { kind: 'stream', event: 'snapshot', path: 'pct' },
  format: 'pct',
  ...(attention ? { attention } : {})
})

const stat = (attention?: AttentionWhen): StatBlock => ({
  type: 'stat',
  label: 'Stat label',
  source: { kind: 'stream', event: 'snapshot', path: 'count' },
  format: 'number',
  ...(attention ? { attention } : {})
})

const pie = (attention?: AttentionWhen): PieBlock => ({
  type: 'pie',
  source: { kind: 'stream', event: 'snapshot' },
  slices: [
    { key: 'up', label: 'Up', status: 'ok' },
    { key: 'down', label: 'Down', status: 'bad' }
  ],
  ...(attention ? { attention } : {})
})

const cards: StatusCardsBlock = {
  type: 'statusCards',
  source: { kind: 'stream', event: 'hosts' },
  rowKey: 'id',
  titleKey: 'title',
  statusKey: 'status',
  attentionKey: 'urgent',
  items: { key: 'chips' }
}

/**
 * Scraped from the class attribute rather than imported: the point is that the
 * treatment actually reaches the DOM as a class Tailwind can ship, so matching
 * on the literal substring is the assertion, not a shortcut around one.
 */
function marked(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[class*="animate-attention-pulse"]'))
}

/** The still half and the moving half, on the same element. */
function expectAttentionTreatment(el: HTMLElement): void {
  // Motion is the enhancement, and only ever reachable through the variant.
  expect(el.className).toContain('motion-safe:animate-attention-pulse')
  expect(el.className).not.toMatch(/(^|\s)animate-attention-pulse/)
  // The still form, which is all a reduced-motion reader will ever get.
  expect(el.className).toContain('ring-destructive')
}

beforeEach(() => {
  clearModuleBus()
  pushLatest('probe', 'snapshot', { count: 42, pct: 61, up: 3, down: 1, failing: 2, calm: 0 })
  pushLatest('probe', 'hosts', [
    { id: 'host-1', title: 'host-1', status: 'bad', urgent: true, chips: [] },
    { id: 'host-2', title: 'host-2', status: 'bad', urgent: false, chips: [] },
    { id: 'host-3', title: 'host-3', status: 'ok', chips: [] }
  ])
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  )
})

afterEach(() => cleanup())

describe('meter block: attention', () => {
  it('renders untouched when the spec carries no clause', () => {
    const { container } = render(<MeterBlockView block={meter()} ctx={ctx} />)

    expect(screen.getByText('Meter label')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '61')
    expect(marked(container)).toHaveLength(0)
  })

  it('marks the bar when the clause resolves true, without disturbing the threshold colour', () => {
    const { container } = render(<MeterBlockView block={meter(RESOLVES_TRUE)} ctx={ctx} />)

    const hit = marked(container)
    expect(hit).toHaveLength(1)
    expectAttentionTreatment(hit[0])
    // The track wears the treatment; the fill keeps the colour 61% earned it.
    expect(hit[0].className).toContain('bg-muted')
    expect(container.querySelector('.bg-primary')).not.toBeNull()
    // And the meter still says what it always said.
    expect(screen.getByText('Meter label')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '61')
  })

  it('leaves the bar alone when the clause resolves false', () => {
    const { container } = render(<MeterBlockView block={meter(RESOLVES_FALSE)} ctx={ctx} />)

    expect(marked(container)).toHaveLength(0)
    expect(container.querySelector('.bg-primary')).not.toBeNull()
  })
})

describe('stat block: attention', () => {
  it('renders untouched when the spec carries no clause', () => {
    const { container } = render(<StatBlockView block={stat()} ctx={ctx} />)

    expect(screen.getByText('Stat label')).toBeInTheDocument()
    expect(screen.getByText('42')).toBeInTheDocument()
    expect(marked(container)).toHaveLength(0)
  })

  it('marks the card when the clause resolves true', () => {
    const { container } = render(<StatBlockView block={stat(RESOLVES_TRUE)} ctx={ctx} />)

    const hit = marked(container)
    expect(hit).toHaveLength(1)
    expectAttentionTreatment(hit[0])
    expect(hit[0].dataset['slot']).toBe('card')
    expect(screen.getByText('42')).toBeInTheDocument()
  })

  it('leaves the card alone when the clause resolves false', () => {
    const { container } = render(<StatBlockView block={stat(RESOLVES_FALSE)} ctx={ctx} />)

    expect(screen.getByText('42')).toBeInTheDocument()
    expect(marked(container)).toHaveLength(0)
  })
})

describe('pie block: attention', () => {
  it('renders untouched when the spec carries no clause', () => {
    const { container } = render(<PieBlockView block={pie()} ctx={ctx} />)

    expect(screen.getByText('Up')).toBeInTheDocument()
    expect(marked(container)).toHaveLength(0)
  })

  it('marks the donut when the clause resolves true', () => {
    const { container } = render(<PieBlockView block={pie(RESOLVES_TRUE)} ctx={ctx} />)

    const hit = marked(container)
    expect(hit).toHaveLength(1)
    expectAttentionTreatment(hit[0])
    // The whole donut, legend included - not one slice of it.
    expect(hit[0]).toContainElement(screen.getByText('Up'))
  })

  it('leaves the donut alone when the clause resolves false', () => {
    const { container } = render(<PieBlockView block={pie(RESOLVES_FALSE)} ctx={ctx} />)

    expect(screen.getByText('Up')).toBeInTheDocument()
    expect(marked(container)).toHaveLength(0)
  })
})

describe('status cards block: attentionKey', () => {
  it('marks only the row whose attentionKey reads true, and leaves its siblings alone', () => {
    const { container } = render(<StatusCardsBlockView block={cards} ctx={ctx} />)

    const hit = marked(container)
    expect(hit).toHaveLength(1)
    expectAttentionTreatment(hit[0])
    expect(hit[0]).toContainElement(screen.getByText('host-1'))

    // `false` and a missing field are both "not urgent" - a wall that flashed
    // every card would say nothing about which one to open. `host-2` also
    // shares host-1's `bad` status, so this pins the mark to the clause
    // rather than to the tint.
    expect(screen.getByText('host-2').closest('[class*="animate-attention-pulse"]')).toBeNull()
    expect(screen.getByText('host-3').closest('[class*="animate-attention-pulse"]')).toBeNull()
  })

  it('marks nothing when the spec names no attentionKey', () => {
    const { attentionKey: _omitted, ...noKey } = cards
    const { container } = render(<StatusCardsBlockView block={noKey} ctx={ctx} />)

    expect(screen.getByText('host-1')).toBeInTheDocument()
    expect(marked(container)).toHaveLength(0)
  })
})
