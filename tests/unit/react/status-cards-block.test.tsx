// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { StatusCardsBlock } from '@shared/module-ui'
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

import { pushLatest, clearModuleBus } from '../../../src/lib/module-bus'
import { useModuleSpecs } from '../../../src/lib/module-registry'
import { formatBlockValue } from '../../../src/modules/format'
import { StatusCardsBlockView } from '../../../src/modules/blocks/StatusCardsBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

const manifest = {
  apiVersion: 2,
  id: 'probe',
  name: 'Probe',
  version: '1.0.0',
  description: 'Test module.',
  author: 'tests',
  entries: { main: 'main/index.ts' },
  streams: [{ event: 'hosts', kind: 'latest' }]
} as ModuleManifest

const block: StatusCardsBlock = {
  type: 'statusCards',
  source: { kind: 'stream', event: 'hosts' },
  rowKey: 'id',
  titleKey: 'title',
  statusKey: 'status',
  items: { key: 'chips' },
  rowDetail: [{ type: 'note', lines: ['Row detail note'] }]
}

beforeEach(() => {
  clearModuleBus()
  useModuleSpecs.setState({
    list: [{ id: 'probe', manifest, pages: {}, widgets: {}, pageProblems: {}, widgetProblems: {} }]
  })
  // Only touched when a card has chips to measure for the expand/collapse
  // affordance - not stubbed at module load since most tests here render none.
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

it('shows a missing-dashboard warning while keeping the recovery action available', () => {
  pushLatest('probe', 'hosts', [{ id: 'dashboard', title: 'Dashboard unavailable', status: 'warn', chips: [],
    detail: 'The router agent does not publish dashboard. Reinstall or update the router packages from Module settings → Router packages, then refresh readiness.' }])
  render(<StatusCardsBlockView block={{ ...block, rowDetail: undefined,
    note: { key: 'detail', startOpen: true }, rowActions: [{ label: 'Router packages', method: 'openSetup' }] }}
    ctx={{ moduleId: 'probe', machineId: 'a', visible: true, compact: false, windowSec: 60 }} />)
  expect(screen.getByText(/does not publish dashboard/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Router packages' })).toBeEnabled()
})

describe('status cards block: machine switch closes the drawer', () => {
  it('closes an open row-detail drawer when ctx.machineId changes', () => {
    pushLatest('probe', 'hosts', [
      { id: 'host-1', title: 'host-1', status: 'ok', chips: [] },
      { id: 'host-2', title: 'host-2', status: 'warn', chips: [] }
    ])

    const ctxA: BlockCtx = { moduleId: 'probe', machineId: 'a', visible: true, windowSec: 60, compact: false }

    const { rerender } = render(<StatusCardsBlockView block={block} ctx={ctxA} />)

    fireEvent.click(screen.getByText('host-1'))
    expect(screen.getByText('Details')).toBeTruthy()
    expect(screen.getByText('Row detail note')).toBeTruthy()

    const ctxB: BlockCtx = { ...ctxA, machineId: 'b' }
    rerender(<StatusCardsBlockView block={block} ctx={ctxB} />)

    expect(screen.queryByText('Details')).toBeNull()
  })
})

describe('status cards block: format-aware chips', () => {
  it('formats a chip carrying a raw value and ValueFormat instead of printing it verbatim, leaving a plain chip untouched', () => {
    const epoch = Date.UTC(2026, 0, 15, 13, 45, 30)
    pushLatest('probe', 'hosts', [
      {
        id: 'host-1',
        title: 'host-1',
        status: 'ok',
        chips: [
          { label: 'seen', value: epoch, format: 'time' },
          { label: '10.0.0.1' }
        ]
      }
    ])

    const ctx: BlockCtx = { moduleId: 'probe', machineId: 'a', visible: true, windowSec: 60, compact: false }
    render(<StatusCardsBlockView block={block} ctx={ctx} />)

    expect(screen.getByText(`seen ${formatBlockValue('time', epoch)}`)).toBeTruthy()
    expect(screen.getByText('10.0.0.1')).toBeTruthy()
  })
})
