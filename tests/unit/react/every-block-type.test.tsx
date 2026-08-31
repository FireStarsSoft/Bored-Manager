// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Block } from '@shared/module-ui'

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
  // The log view keeps its tail in sight on every append, and jsdom has no
  // scrollTo; the terminal view measures itself the same way.
  Object.defineProperty(window.HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: () => {}
  })
})

const chartMocks = vi.hoisted(() => ({
  sparkline: vi.fn((_props: unknown) => null),
  detail: vi.fn((_props: unknown) => null)
}))

// Only the two recharts-backed components are replaced: recharts measures its
// container, which is always 0x0 in jsdom. Everything else in that module
// (MeterBar and friends) is plain markup a block still has to render.
vi.mock('@/components/charts', async () => {
  const actual = await vi.importActual<typeof import('@/components/charts')>('@/components/charts')
  return { ...actual, Sparkline: chartMocks.sparkline, DetailChart: chartMocks.detail }
})

const apiMocks = vi.hoisted(() => ({
  query: vi.fn(async () => []),
  logsStart: vi.fn(async () => ({ ok: true })),
  logsStop: vi.fn(async () => undefined)
}))

vi.mock('@/lib/api', () => ({
  api: {
    history: { query: apiMocks.query },
    modules: { logsStart: apiMocks.logsStart, logsStop: apiMocks.logsStop }
  }
}))

const moduleMocks = vi.hoisted(() => ({
  call: vi.fn(async () => ({ ok: true })),
  callOn: vi.fn(async () => ({ ok: true })),
  on: vi.fn(() => () => {})
}))

vi.mock('@/lib/modules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/modules')>('@/lib/modules')
  return {
    ...actual,
    moduleCall: moduleMocks.call,
    moduleCallOn: moduleMocks.callOn,
    moduleOn: moduleMocks.on
  }
})

import { clearModuleBus, pushLatest, pushSeries } from '../../../src/lib/module-bus'
import { BlockList, type BlockCtx } from '../../../src/modules/BlockRenderer'
import { TooltipProvider } from '../../../src/components/ui/tooltip'

/**
 * Every block type the renderer knows, rendered once.
 *
 * A block type is a contract with module authors: a spec that names it will be
 * handed to a component with whatever the data source resolved to, and that
 * component has to cope. The renderer wraps each block in an error boundary,
 * so a component that throws does not fail a page - it quietly replaces itself
 * with "This block failed to render", which is exactly the failure nobody
 * notices until a user reports an empty card.
 *
 * So this renders all seventeen in one page against real bus data and asserts
 * that none of them took the boundary, and that each actually put its data on
 * screen. The coverage assertion at the end is the part that keeps it honest:
 * a new block type added to `BlockRenderer` without a case here fails the
 * suite, rather than being remembered.
 */

const ctx: BlockCtx = {
  moduleId: 'probe',
  machineId: 'local',
  visible: true,
  windowSec: 60,
  compact: false
}

/** One spec per block type, each rendering something recognisable. */
const BLOCKS: Block[] = [
  {
    type: 'section',
    title: 'Section title',
    blocks: [{ type: 'note', lines: ['Note inside a section'] }]
  },
  {
    type: 'subnav',
    items: [
      { id: 'first', label: 'First tab', blocks: [{ type: 'note', lines: ['First tab body'] }] },
      { id: 'second', label: 'Second tab', blocks: [{ type: 'note', lines: ['Second tab body'] }] }
    ]
  },
  { type: 'note', title: 'Note title', lines: ['A plain note line'], tone: 'warning' },
  {
    type: 'stat',
    label: 'Stat label',
    source: { kind: 'stream', event: 'snapshot', path: 'count' },
    format: 'number'
  },
  {
    type: 'meter',
    label: 'Meter label',
    source: { kind: 'stream', event: 'snapshot', path: 'pct' },
    format: 'pct'
  },
  {
    type: 'chart',
    title: 'Chart title',
    kind: 'area',
    source: { kind: 'stream', event: 'series' },
    series: [{ key: 'value', label: 'Value' }]
  },
  {
    type: 'pie',
    source: { kind: 'stream', event: 'snapshot' },
    slices: [
      { key: 'up', label: 'Up', status: 'ok' },
      { key: 'down', label: 'Down', status: 'bad' }
    ]
  },
  {
    type: 'keyValue',
    source: { kind: 'stream', event: 'snapshot' },
    rows: [{ key: 'kernel', label: 'Kernel' }]
  },
  {
    type: 'list',
    source: { kind: 'stream', event: 'rows' },
    columns: [{ key: 'name', label: 'Name' }, { key: 'value', label: 'Value' }]
  },
  {
    type: 'table',
    source: { kind: 'stream', event: 'rows' },
    rowKey: 'name',
    columns: [
      { key: 'name', label: 'Name', sortable: true },
      { key: 'value', label: 'Value', align: 'right' }
    ]
  },
  {
    type: 'statusCards',
    source: { kind: 'stream', event: 'cards' },
    rowKey: 'id',
    titleKey: 'title',
    statusKey: 'status',
    subtitleKey: 'subtitle',
    items: { key: 'items', labelKey: 'label', valueKey: 'value' }
  },
  { type: 'log', event: 'lines', startMethod: 'startLog', stopMethod: 'stopLog' },
  { type: 'terminal', label: 'Open a shell', commandTemplate: 'journalctl -f' },
  {
    type: 'actions',
    actions: [{ label: 'Run the action', method: 'doThing' }]
  },
  {
    type: 'form',
    title: 'Form title',
    fields: [{ key: 'name', label: 'Name field', input: 'text' }],
    submit: { label: 'Submit the form', method: 'save' }
  },
  {
    type: 'checkForm',
    title: 'Check form title',
    fields: [{ key: 'value', label: 'Value field', input: 'number' }],
    checkMethod: 'check',
    applyMethod: 'apply'
  },
  {
    type: 'conditional',
    when: { source: { kind: 'stream', event: 'snapshot' }, path: 'count', op: 'gt', value: 0 },
    blocks: [{ type: 'note', lines: ['Condition held'] }],
    else: [{ type: 'note', lines: ['Condition did not hold'] }]
  }
]

function seedBus(): void {
  pushLatest('probe', 'snapshot', { count: 42, pct: 61, kernel: '6.8.0-generic', up: 3, down: 1 })
  // Cast for the same reason the other bus tests do: a series sample is
  // `{ t }` plus whatever keys the module's chart declares.
  pushSeries('probe', 'series', { t: Date.now(), value: 7 } as { t: number })
  pushLatest('probe', 'rows', [
    { name: 'alpha', value: 1 },
    { name: 'beta', value: 2 }
  ])
  pushLatest('probe', 'cards', [
    {
      id: 'card-1',
      title: 'Card one',
      status: 'ok',
      subtitle: 'Card subtitle',
      items: [{ label: 'Item label', value: 'Item value' }]
    }
  ])
}

beforeEach(() => {
  clearModuleBus()
  seedBus()
  // statusCards measures its chips to decide whether to offer expand/collapse.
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

describe('every block type the renderer knows', () => {
  it('renders all of them on one page without any taking the error boundary', () => {
    render(
      <TooltipProvider>
        <BlockList blocks={BLOCKS} ctx={ctx} />
      </TooltipProvider>
    )

    expect(screen.queryByText(/failed to render/i)).toBeNull()
  })

  it('puts each one on screen with the data it was given', () => {
    render(
      <TooltipProvider>
        <BlockList blocks={BLOCKS} ctx={ctx} />
      </TooltipProvider>
    )

    // section, note, subnav
    expect(screen.getByText('Section title')).toBeInTheDocument()
    expect(screen.getByText('Note inside a section')).toBeInTheDocument()
    expect(screen.getByText('A plain note line')).toBeInTheDocument()
    expect(screen.getByText('First tab')).toBeInTheDocument()
    // stat, meter - both read the same snapshot
    expect(screen.getByText('Stat label')).toBeInTheDocument()
    expect(screen.getByText('Meter label')).toBeInTheDocument()
    // chart hands its points to the chart component rather than drawing here
    expect(screen.getByText('Chart title')).toBeInTheDocument()
    expect(chartMocks.detail).toHaveBeenCalled()
    // pie, keyValue
    expect(screen.getByText('Up')).toBeInTheDocument()
    expect(screen.getByText('Kernel')).toBeInTheDocument()
    expect(screen.getByText('6.8.0-generic')).toBeInTheDocument()
    // list and table share the same rows
    expect(screen.getAllByText('alpha').length).toBeGreaterThan(0)
    expect(screen.getAllByText('beta').length).toBeGreaterThan(0)
    // statusCards
    expect(screen.getByText('Card one')).toBeInTheDocument()
    expect(screen.getByText('Item label')).toBeInTheDocument()
    // terminal, actions, form, checkForm
    expect(screen.getByText('Open a shell')).toBeInTheDocument()
    expect(screen.getByText('Run the action')).toBeInTheDocument()
    expect(screen.getByText('Name field')).toBeInTheDocument()
    expect(screen.getByText('Value field')).toBeInTheDocument()
    // conditional: count is 42, so the `blocks` branch is the one that shows
    expect(screen.getByText('Condition held')).toBeInTheDocument()
    expect(screen.queryByText('Condition did not hold')).toBeNull()
  })

  /**
   * A block whose source has resolved to nothing yet is the state every page
   * is in for its first tick, and the one an author never tries by hand.
   */
  it('renders all of them against an empty bus too', () => {
    clearModuleBus()

    render(
      <TooltipProvider>
        <BlockList blocks={BLOCKS} ctx={ctx} />
      </TooltipProvider>
    )

    expect(screen.queryByText(/failed to render/i)).toBeNull()
    expect(screen.getByText('Section title')).toBeInTheDocument()
    // The conditional now takes its else branch rather than rendering nothing.
    expect(screen.getByText('Condition did not hold')).toBeInTheDocument()
  })

  /**
   * Scraped rather than imported: the switch in `BlockView` is not exported,
   * and the point is to catch a type added there whose component nobody
   * rendered in a test - so the source of truth has to be the switch itself.
   */
  it('covers every case in the renderer switch, so a new block type cannot arrive untested', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'modules', 'BlockRenderer.tsx'),
      'utf8'
    )
    const switchBody = source.slice(source.indexOf('function BlockView'))
    const inRenderer = new Set(
      [...switchBody.matchAll(/case '([a-zA-Z]+)':/g)].map((match) => match[1])
    )
    const covered = new Set<string>()
    const walk = (blocks: Block[]): void => {
      for (const block of blocks) {
        covered.add(block.type)
        const record = block as unknown as Record<string, unknown>
        for (const key of ['blocks', 'else', 'rowDetail']) {
          if (Array.isArray(record[key])) walk(record[key] as Block[])
        }
        if (block.type === 'subnav') {
          for (const item of block.items) {
            if ('items' in item) for (const leaf of item.items) walk(leaf.blocks)
            else walk(item.blocks)
          }
        }
      }
    }
    walk(BLOCKS)

    // A guard on the scrape itself: an empty set would make this pass silently.
    expect(inRenderer.size).toBeGreaterThan(10)
    expect([...inRenderer].sort()).toEqual([...covered].sort())
  })
})
