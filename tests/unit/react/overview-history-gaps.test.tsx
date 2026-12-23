// @vitest-environment jsdom

/** A stored reading nobody took is not zero: the Overview's cards leave it out. */

import * as React from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HistoryPoint } from '@shared/types'

const seen = vi.hoisted(() => ({
  stored: [] as HistoryPoint[],
  data: {} as Record<string, unknown>
}))

vi.mock('@/lib/history', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/history')>()),
  useWindowedSeries: (_stream: string, _window: number, _live: unknown[], toPoint: (p: HistoryPoint) => unknown) =>
    seen.stored.map(toPoint)
}))
vi.mock('@/components/OverviewGrid', () => ({
  OverviewGrid: ({ cards }: { cards: Array<{ id: string; node: React.ReactNode }> }) => (
    <>
      {cards.map((c) => (
        <div key={c.id}>{c.node}</div>
      ))}
    </>
  )
}))
vi.mock('@/components/WindowPicker', () => ({ WindowPicker: () => null, useOverviewWindow: () => 3600 }))
vi.mock('@/lib/overview-widgets', () => ({ collectOverviewWidgets: () => [] }))
vi.mock('@/components/StatCard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/StatCard')>()),
  StatCard: ({ title, data }: { title: string; data?: unknown }) => {
    seen.data[title] = data
    return null
  }
}))

let useApp: typeof import('@/state/store').useApp
let OverviewTab: typeof import('@/tabs/OverviewTab').OverviewTab
let TooltipProvider: typeof import('@/components/ui/tooltip').TooltipProvider

beforeAll(async () => {
  // store.ts reads matchMedia at import time (theme change listener).
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined })
  })
  ;({ useApp } = await import('@/state/store'))
  ;({ OverviewTab } = await import('@/tabs/OverviewTab'))
  ;({ TooltipProvider } = await import('@/components/ui/tooltip'))
})

afterEach(() => cleanup())

it('leaves a missing stored reading out of every card and keeps a real zero', () => {
  seen.stored = [
    { t: 1, memUsed: 50 },
    { t: 2, cpu: 0, memUsed: 0, memTotal: 100, netRx: 0, netTx: 5, diskRead: 7, diskWrite: 0 },
    { t: 3, memTotal: 100, netTx: 6, diskRead: 8 }
  ]
  useApp.setState({ settings: DEFAULT_SETTINGS })
  render(
    <TooltipProvider>
      <OverviewTab active />
    </TooltipProvider>
  )

  expect(seen.data['CPU']).toStrictEqual([{ t: 1 }, { t: 2, cpu: 0 }, { t: 3 }])
  expect(seen.data['Memory']).toStrictEqual([{ t: 1 }, { t: 2, mem: 0 }, { t: 3 }])
  expect(seen.data['Network']).toStrictEqual([{ t: 1 }, { t: 2, rx: 0, tx: 5 }, { t: 3, tx: 6 }])
  expect(seen.data['Disk I/O']).toStrictEqual([{ t: 1 }, { t: 2, read: 7, write: 0 }, { t: 3, read: 8 }])
})
