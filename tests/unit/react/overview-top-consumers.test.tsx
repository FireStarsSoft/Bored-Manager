// @vitest-environment jsdom

/**
 * tabs#8: the Overview's top-consumers collector (server/services/top.ts) can
 * stop - detailPolling.overviewTop set to Off, or refresh.processes paused -
 * independently of the rest of the page. Before this fix nothing on the
 * client noticed: the Top processes widget kept rendering its skeletons
 * forever, the CPU/Memory cards silently dropped their per-process lists
 * with no explanation, and the Network/Disk cards' last snapshot (`topNow`)
 * stayed on screen looking live even though the collector had stopped
 * measuring it.
 */

import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings, type TopConsumersSnapshot } from '@shared/types'

const TOP_OFF_TEXT = 'Top consumers collector is off - enable it in Settings -> Data collection'

vi.mock('@/components/OverviewGrid', () => ({
  OverviewGrid: ({ cards }: { cards: Array<{ id: string; node: React.ReactNode }> }) => (
    <>
      {cards.map((c) => (
        <div key={c.id}>{c.node}</div>
      ))}
    </>
  )
}))

vi.mock('@/components/WindowPicker', () => ({
  WindowPicker: () => null,
  useOverviewWindow: () => 60
}))

vi.mock('@/lib/overview-widgets', () => ({
  collectOverviewWidgets: () => []
}))

// The chart itself (recharts, under StatCard) is not what this plan item
// touches and does not need a real layout under jsdom; TopConsumers - the
// per-process list and its emptyText - is the real thing under test, so it
// stays real.
vi.mock('@/components/StatCard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/StatCard')>()
  return {
    ...actual,
    StatCard: ({
      title,
      badge,
      children
    }: {
      title: string
      badge?: React.ReactNode
      children?: React.ReactNode
    }) => (
      <div>
        <span>{title}</span>
        {badge}
        {children}
      </div>
    )
  }
})

let useApp: typeof import('@/state/store').useApp
let OverviewTab: typeof import('@/tabs/OverviewTab').OverviewTab
let TooltipProvider: typeof import('@/components/ui/tooltip').TooltipProvider

beforeAll(async () => {
  // store.ts reads matchMedia at import time (theme change listener).
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    })
  })
  ;({ useApp } = await import('@/state/store'))
  ;({ OverviewTab } = await import('@/tabs/OverviewTab'))
  ;({ TooltipProvider } = await import('@/components/ui/tooltip'))
})

afterEach(() => {
  cleanup()
})

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    overviewWidgets: { topProcesses: true, appServices: false },
    ...overrides
  }
}

function snapshot(overrides: Partial<TopConsumersSnapshot> = {}): TopConsumersSnapshot {
  return {
    t: 1,
    sudo: false,
    cpu: [{ pid: 111, name: 'ffmpeg', value: 42 }],
    memory: [{ pid: 111, name: 'ffmpeg', value: 500_000_000 }],
    disk: [],
    network: [],
    ...overrides
  }
}

function renderOverview(): ReturnType<typeof render> {
  return render(
    <TooltipProvider>
      <OverviewTab active />
    </TooltipProvider>
  )
}

describe('Overview cards when the top-consumers collector is off', () => {
  it('hides the Top processes widget and explains why on all four cards, dropping the stale snapshot', () => {
    useApp.setState({
      settings: settings({ detailPolling: { ...DEFAULT_SETTINGS.detailPolling, overviewTop: 'off' } }),
      topNow: snapshot()
    })

    renderOverview()

    expect(screen.queryByText('Top processes')).toBeNull()
    expect(screen.getAllByText(TOP_OFF_TEXT)).toHaveLength(4)
    // The stale snapshot's process name must not leak through on any card.
    expect(screen.queryByText('ffmpeg')).toBeNull()
  })

  it('does the same when refresh.processes is paused, regardless of overviewTop', () => {
    useApp.setState({
      settings: settings({
        detailPolling: { ...DEFAULT_SETTINGS.detailPolling, overviewTop: 'always' },
        refresh: { ...DEFAULT_SETTINGS.refresh, processes: 'paused' }
      }),
      topNow: snapshot()
    })

    renderOverview()

    expect(screen.queryByText('Top processes')).toBeNull()
    expect(screen.getAllByText(TOP_OFF_TEXT)).toHaveLength(4)
  })
})

describe('Overview cards when the top-consumers collector is on', () => {
  it('shows the widget and the normal per-resource text, not the collector-off message', () => {
    useApp.setState({
      settings: settings({ detailPolling: { ...DEFAULT_SETTINGS.detailPolling, overviewTop: 'tab' } }),
      topNow: snapshot()
    })

    renderOverview()

    expect(screen.getByText('Top processes')).toBeTruthy()
    expect(screen.getAllByText('ffmpeg').length).toBeGreaterThan(0)
    expect(
      screen.getByText(/No per-process traffic this tick/)
    ).toBeTruthy()
    expect(
      screen.getByText(/No process I\/O this tick/)
    ).toBeTruthy()
    expect(screen.queryByText(TOP_OFF_TEXT)).toBeNull()
  })
})
