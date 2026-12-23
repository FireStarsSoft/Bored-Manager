// @vitest-environment jsdom

/** The drag handle is floated over a module's card, so the card's title has to leave room for it. */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import type { WidgetSpec } from '@shared/module-ui'

let ModuleWidget: typeof import('@/modules/BlockRenderer').ModuleWidget
let TooltipProvider: typeof import('@/components/ui/tooltip').TooltipProvider
let useModuleSpecs: typeof import('@/lib/module-registry').useModuleSpecs
let useApp: typeof import('@/state/store').useApp

beforeAll(async () => {
  // store.ts reads matchMedia at import time (theme change listener).
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })
  })
  ;({ ModuleWidget } = await import('@/modules/BlockRenderer'))
  ;({ TooltipProvider } = await import('@/components/ui/tooltip'))
  ;({ useModuleSpecs } = await import('@/lib/module-registry'))
  ;({ useApp } = await import('@/state/store'))
})
beforeEach(() => {
  useModuleSpecs.setState({
    list: [
      {
        id: 'gpu',
        manifest: {
          id: 'gpu',
          name: 'GPU',
          pages: [
            { id: 'about', label: 'About', icon: 'Info', order: 90 },
            { id: 'dashboard', label: 'Dashboard', icon: 'Cpu', order: 1 }
          ]
        },
        pages: {},
        widgets: {},
        pageProblems: {}
      } as never
    ]
  })
})
afterEach(() => {
  cleanup()
  useApp.setState({ modules: [] })
})

const spec = (blocks: unknown[]): WidgetSpec => ({ blocks }) as WidgetSpec
const show = (blocks: unknown[]): void => {
  render(
    <TooltipProvider>
      <ModuleWidget moduleId="gpu" widgetId="summary" spec={spec(blocks)} />
    </TooltipProvider>
  )
}
const row = (title: string): HTMLElement => screen.getByText(title).parentElement as HTMLElement

it("puts the module's icon and room for the handle before the title, also inside a conditional", () => {
  show([
    {
      type: 'conditional',
      when: { source: { kind: 'stream', event: 'snapshot', path: 'available' }, op: 'eq', value: true },
      blocks: [],
      else: [{ type: 'section', title: 'GPU utilisation', blocks: [] }]
    }
  ])
  expect(row('GPU utilisation').querySelector('svg.lucide-cpu')).toBeTruthy()
  expect(row('GPU utilisation').className).toContain('pl-4')
})

it('does it for the first title only: the handle is over that one', () => {
  show([
    { type: 'section', title: 'First', blocks: [{ type: 'section', title: 'Inside', blocks: [] }] },
    { type: 'section', title: 'Second', blocks: [] }
  ])
  expect(row('First').querySelector('svg.lucide-cpu')).toBeTruthy()
  expect(row('Inside').querySelector('svg')).toBeNull()
  expect(row('Second').querySelector('svg')).toBeNull()
})

const withInterval = (): void => useApp.setState({ modules: [{ manifest: { id: 'gpu', fastInterval: 'gpu' } }] as never })
const refresh = { type: 'section', title: 'File systems', slowTarget: 'disk', blocks: [] }

it('puts the interval label after the refresh button, in the same row, not on top of it', () => {
  withInterval()
  show([refresh])
  const label = document.querySelector('[data-card-interval]') as HTMLElement
  const button = screen.getByRole('button', { name: 'Refresh now' })
  expect(label.parentElement?.contains(button)).toBe(true)
  expect(button.compareDocumentPosition(label) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  // The floating label steps aside for the one in the row.
  expect(document.querySelector('[data-floating-interval]')?.className).toContain('group-has-[[data-card-interval]]/module-card:hidden')
})

it('keeps the floating label on a card that has no header to put it in', () => {
  withInterval()
  show([{ type: 'note', title: 'Not ready', lines: [] }, { type: 'section', blocks: [] }])
  expect(document.querySelector('[data-card-interval]')).toBeNull()
  expect(document.querySelector('[data-floating-interval]')).toBeTruthy()
})

it('shows the label once, on the first section only', () => {
  withInterval()
  show([refresh, { type: 'section', title: 'Second', blocks: [] }])
  expect(document.querySelectorAll('[data-card-interval]')).toHaveLength(1)
})
