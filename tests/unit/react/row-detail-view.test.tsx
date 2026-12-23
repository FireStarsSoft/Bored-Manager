// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Puzzle } from 'lucide-react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TableBlock } from '@shared/module-ui'
import type { ModuleManifest } from '@shared/modules'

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

vi.mock('@/lib/modules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/modules')>('@/lib/modules')
  return { ...actual, moduleCall: vi.fn(async () => ({ ok: true })) }
})

import { useModuleSpecs } from '../../../src/lib/module-registry'
import { clearModuleBus, pushLatest } from '../../../src/lib/module-bus'
import { TableBlockView } from '../../../src/modules/blocks/TableBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

const manifest = {
  apiVersion: 2,
  id: 'probe',
  name: 'Probe',
  version: '1.0.0',
  description: 'Test module.',
  author: 'tests',
  entries: { main: 'main/index.ts' },
  methods: [],
  streams: [{ event: 'rows', kind: 'latest' }]
} as ModuleManifest

const ctx: BlockCtx = { moduleId: 'probe', visible: true, windowSec: 60, compact: false }

function block(detailView?: 'drawer' | 'modal'): TableBlock {
  return {
    type: 'table',
    source: { kind: 'stream', event: 'rows' },
    rowKey: 'id',
    columns: [{ key: 'id', label: 'Pool' }],
    rowDetail: [{ type: 'note', lines: ['Everything about this pool'] }],
    ...(detailView ? { detailView } : {})
  }
}

beforeEach(() => {
  clearModuleBus()
  useModuleSpecs.setState({
    list: [{ id: 'probe', manifest, pages: {}, widgets: {}, pageProblems: {}, widgetProblems: {} }]
  })
  pushLatest('probe', 'rows', [{ id: 'pool-a' }])
})

afterEach(() => cleanup())

/**
 * A `rowDetail` opens in the container its spec asked for.
 *
 * The distinction is worth a test rather than an eyeball because both
 * containers are a dialog to a screen reader: only the slot attribute says
 * which one the app actually mounted, and a spec silently falling back to the
 * drawer is exactly the failure this feature exists to remove.
 */
describe('row detail containers', () => {
  it('opens the right-hand drawer when a spec says nothing', () => {
    render(<TableBlockView block={block()} ctx={ctx} />)
    fireEvent.click(screen.getByText('pool-a'))
    expect(screen.getByText('Everything about this pool')).toBeInTheDocument()
    expect(document.querySelector('[data-slot="sheet-content"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="dialog-content"]')).toBeNull()
  })

  it('opens the drawer when a spec asks for one by name', () => {
    render(<TableBlockView block={block('drawer')} ctx={ctx} />)
    fireEvent.click(screen.getByText('pool-a'))
    expect(document.querySelector('[data-slot="sheet-content"]')).not.toBeNull()
  })

  it('opens a modal over a dimmed page when a spec asks for one', () => {
    render(<TableBlockView block={block('modal')} ctx={ctx} />)
    fireEvent.click(screen.getByText('pool-a'))
    expect(screen.getByText('Everything about this pool')).toBeInTheDocument()

    const content = document.querySelector('[data-slot="dialog-content"]')
    expect(content).not.toBeNull()
    expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull()
    // Nearly the whole viewport, which is the point of asking for one.
    expect(content?.className).toContain('w-[94vw]')

    const overlay = document.querySelector('[data-slot="dialog-overlay"]')
    expect(overlay?.className).toContain('bg-black/40')
  })

  it('does not dress a section in the drawer as the header of the Overview card behind it', () => {
    const onCard: BlockCtx = { ...ctx, card: { icon: Puzzle, fast: 'probe' } }
    render(<TableBlockView block={{ ...block(), rowDetail: [{ type: 'section', title: 'Inside', blocks: [] }] }} ctx={onCard} />)
    fireEvent.click(screen.getByText('pool-a'))
    expect(screen.getByText('Inside')).toBeInTheDocument()
    expect(document.querySelector('[data-card-interval]')).toBeNull()
  })

  it('shows nothing until a row is clicked', () => {
    render(<TableBlockView block={block('modal')} ctx={ctx} />)
    expect(screen.queryByText('Everything about this pool')).toBeNull()
  })

  it('binds a bare `$row` to the whole row, not to a key on the stream', () => {
    // `$row.` was the only spelling the resolver knew, so a panel bound to the
    // row itself - which is what an inspect `keyValue` wants - was read as an
    // ordinary path into the stream payload and rendered every value as a dash.
    const inspect: TableBlock = {
      type: 'table',
      source: { kind: 'stream', event: 'rows' },
      rowKey: 'id',
      columns: [{ key: 'id', label: 'Pool' }],
      detailView: 'modal',
      rowDetail: [
        {
          type: 'keyValue',
          source: { kind: 'stream', event: 'rows', path: '$row' },
          rows: [{ key: 'carrier', label: 'Carrier' }]
        }
      ]
    }
    pushLatest('probe', 'rows', [{ id: 'pool-a', carrier: 'eth1.835' }])
    render(<TableBlockView block={inspect} ctx={ctx} />)
    fireEvent.click(screen.getByText('pool-a'))
    expect(screen.getByText('eth1.835')).toBeInTheDocument()
  })
})
