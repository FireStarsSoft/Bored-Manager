// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ListBlock } from '@shared/module-ui'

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
import { ListBlockView } from '../../../src/modules/blocks/ListBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

const ctx: BlockCtx = { moduleId: 'probe', visible: true, windowSec: 60, compact: false }

const block: ListBlock = {
  type: 'list',
  source: { kind: 'stream', event: 'rows' },
  columns: [
    { key: 'name', label: 'Name' },
    { key: 'value', label: 'Value' }
  ]
}

beforeEach(() => clearModuleBus())
afterEach(() => cleanup())

describe('ListBlockView row keys', () => {
  /**
   * Rows used to be keyed only by the first column's own value
   * (`String(row[columns[0].key] ?? i)`), so two rows sharing that value
   * collided as React keys - one could silently be dropped instead of both
   * rendering. The index now comes first in the key, guaranteeing uniqueness
   * regardless of what the data repeats.
   */
  it('renders both rows even when they share the same first-column value', () => {
    pushLatest('probe', 'rows', [
      { name: 'shared', value: 'first' },
      { name: 'shared', value: 'second' }
    ])
    render(<ListBlockView block={block} ctx={ctx} />)

    expect(screen.getByText('first')).toBeInTheDocument()
    expect(screen.getByText('second')).toBeInTheDocument()
    expect(screen.getAllByText('shared')).toHaveLength(2)
  })
})
