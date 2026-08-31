// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
})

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

import { BlockList, type BlockCtx } from '../../../src/modules/BlockRenderer'
import { TooltipProvider } from '../../../src/components/ui/tooltip'

/**
 * A rail whose entries expand, and a detail that opens as a modal.
 *
 * Both are the same kind of contract as a block type: a spec asks for a shape
 * and the app owns what that shape looks like. The cases below are the ones
 * that were wrong in the first draft of this feature - a rail that opened on a
 * group and rendered nothing, and a second copy of every leaf in the document
 * so the narrow layout could have its own flat strip.
 */
const ctx: BlockCtx = {
  moduleId: 'test-module',
  machineId: 'm1',
  visible: true,
  windowSec: 900,
  compact: false
}

const leaf = (id: string, label: string, text: string): Record<string, unknown> => ({
  id,
  label,
  blocks: [{ type: 'note', lines: [text] }]
})

const GROUPED: Block[] = [
  {
    type: 'subnav',
    initial: 'pools',
    items: [
      {
        id: 'dialer',
        label: 'PPPoE Dialer',
        items: [
          leaf('pools', 'Pools', 'Pool contents'),
          leaf('daemon', 'Daemon settings', 'Daemon contents')
        ]
      },
      {
        id: 'binding',
        label: 'WAN Binding',
        items: [leaf('instances', 'Instances', 'Instance contents')]
      },
      leaf('jobs', 'Jobs', 'Job contents')
    ]
  } as unknown as Block
]

function renderBlocks(blocks: Block[]): void {
  render(
    <TooltipProvider>
      <BlockList blocks={blocks} ctx={ctx} />
    </TooltipProvider>
  )
}

describe('a subnav rail with groups', () => {
  afterEach(cleanup)

  it('opens on the leaf `initial` names, even though the first entry is a group', () => {
    renderBlocks(GROUPED)
    expect(screen.getByText('Pool contents')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pools' })).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  it('falls back to the first leaf depth-first when nothing names one', () => {
    const noInitial = JSON.parse(JSON.stringify(GROUPED)) as Block[]
    delete (noInitial[0] as unknown as Record<string, unknown>).initial
    renderBlocks(noInitial)
    // `pools` is the first leaf of the first group, not the first *item*.
    expect(screen.getByRole('button', { name: 'Pools' })).toHaveAttribute(
      'aria-current',
      'page'
    )
  })

  it('puts every leaf in the document exactly once', () => {
    renderBlocks(GROUPED)
    for (const label of ['Pools', 'Daemon settings', 'Instances', 'Jobs']) {
      expect(screen.getAllByRole('button', { name: label })).toHaveLength(1)
    }
  })

  it('opens the group holding the active leaf and leaves the others shut', () => {
    renderBlocks(GROUPED)
    expect(screen.getByRole('button', { name: /PPPoE Dialer/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(screen.getByRole('button', { name: /WAN Binding/ })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('selects a leaf in another group and opens that group with it', () => {
    renderBlocks(GROUPED)
    fireEvent.click(screen.getByRole('button', { name: 'Instances' }))
    expect(screen.getByText('Instance contents')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /WAN Binding/ })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
  })

  it('keeps the selected leaf when its group is collapsed by hand', () => {
    renderBlocks(GROUPED)
    fireEvent.click(screen.getByRole('button', { name: /PPPoE Dialer/ }))
    expect(screen.getByRole('button', { name: /PPPoE Dialer/ })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    // Collapsing is a rail gesture, not a navigation: the pane does not move.
    expect(screen.getByText('Pool contents')).toBeInTheDocument()
  })

  it('renders a top-level leaf beside the groups', () => {
    renderBlocks(GROUPED)
    fireEvent.click(screen.getByRole('button', { name: 'Jobs' }))
    expect(screen.getByText('Job contents')).toBeInTheDocument()
  })

  it('takes a collapsed group out of the tab order rather than only clipping it', () => {
    // Clipped to zero height is not hidden. Left that way, a closed group hands
    // a keyboard user its leaves as invisible stops and a screen reader reads
    // out every leaf the trigger has just announced as collapsed.
    renderBlocks(GROUPED)
    const trigger = screen.getByRole('button', { name: /WAN Binding/ })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    const controls = trigger.getAttribute('aria-controls')
    expect(controls).toBeTruthy()
    const region = document.getElementById(controls as string)
    const leaves = region?.firstElementChild
    expect(leaves?.className).toContain('md:invisible')

    // And the open one is left alone.
    const openTrigger = screen.getByRole('button', { name: /PPPoE Dialer/ })
    const openRegion = document.getElementById(
      openTrigger.getAttribute('aria-controls') as string
    )
    expect(openRegion?.firstElementChild?.className).not.toContain('md:invisible')
  })
})
