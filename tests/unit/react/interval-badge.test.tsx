// @vitest-environment jsdom

/**
 * The processes fast key has no detailPolling entry of its own - the
 * app-wide "Overview top consumers" toggle (detailPolling.overviewTop) is
 * what actually starts and stops the collector (applyPollers in
 * server/ipc.ts). Before this fix the badge only recognised network/disk,
 * so switching that toggle to Off still showed the refresh interval (e.g.
 * "2s") on a card whose data had actually stopped moving.
 */

import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AppSettings } from '@shared/types'

let currentState: { settings: AppSettings | null } = { settings: DEFAULT_SETTINGS }

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: typeof currentState) => unknown) => selector(currentState)
}))

import { IntervalBadge } from '@/components/IntervalBadge'
import { TooltipProvider } from '@/components/ui/tooltip'

afterEach(() => {
  cleanup()
})

function settings(overrides: Partial<AppSettings>): AppSettings {
  return { ...DEFAULT_SETTINGS, ...overrides }
}

/** IntervalBadge's Tooltip needs a provider ancestor, same as App.tsx supplies. */
function renderBadge(props: React.ComponentProps<typeof IntervalBadge>): ReturnType<typeof render> {
  return render(
    <TooltipProvider>
      <IntervalBadge {...props} />
    </TooltipProvider>
  )
}

describe('IntervalBadge fast="processes"', () => {
  it('reads the refresh interval when the collector is on', () => {
    currentState = { settings: settings({ detailPolling: { ...DEFAULT_SETTINGS.detailPolling, overviewTop: 'tab' } }) }
    renderBadge({ fast: 'processes' })
    expect(screen.getByText('2s')).toBeTruthy()
  })

  it('shows "off" when detailPolling.overviewTop is off, not the stale refresh interval', () => {
    currentState = { settings: settings({ detailPolling: { ...DEFAULT_SETTINGS.detailPolling, overviewTop: 'off' } }) }
    renderBadge({ fast: 'processes' })
    expect(screen.getByText('off')).toBeTruthy()
    expect(screen.queryByText('2s')).toBeNull()
  })

  it('still shows "paused" when refresh.processes is paused, independent of overviewTop', () => {
    currentState = {
      settings: settings({
        detailPolling: { ...DEFAULT_SETTINGS.detailPolling, overviewTop: 'always' },
        refresh: { ...DEFAULT_SETTINGS.refresh, processes: 'paused' }
      })
    }
    renderBadge({ fast: 'processes' })
    expect(screen.getByText('paused')).toBeTruthy()
  })
})

describe('IntervalBadge fast="network" / fast="disk" (regression guard)', () => {
  it('still shows "off" for the detail collectors DETAIL_GATE_KEY already covered', () => {
    currentState = {
      settings: settings({ detailPolling: { ...DEFAULT_SETTINGS.detailPolling, network: 'off', disk: 'off' } })
    }
    const { unmount } = renderBadge({ fast: 'network' })
    expect(screen.getByText('off')).toBeTruthy()
    unmount()
    renderBadge({ fast: 'disk' })
    expect(screen.getByText('off')).toBeTruthy()
  })
})
