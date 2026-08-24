// @vitest-environment jsdom

/**
 * After an in-app update the server process that was mid-"applying" is gone
 * by the time the browser reconnects - the new process starts back at
 * idle/ready. Without a re-fetch on reconnect the card kept showing "Handing
 * over to the update script..." forever (SoftwareUpdateCard.tsx).
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '@shared/types'
import { SoftwareUpdateCard } from '@/tabs/settings/SoftwareUpdateCard'

const mocks = vi.hoisted(() => ({
  showNotice: vi.fn(),
  noticeError: vi.fn(),
  updateSettings: vi.fn(),
  state: vi.fn(),
  onState: vi.fn(() => () => undefined),
  server: 'open' as 'open' | 'connecting' | 'closed'
}))

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: unknown) => unknown) =>
    selector({
      showNotice: mocks.showNotice,
      noticeError: mocks.noticeError,
      settings: { update: { lastUrl: '', repo: '' } },
      updateSettings: mocks.updateSettings,
      server: mocks.server
    })
}))

vi.mock('@/lib/api', () => ({
  api: {
    update: {
      state: mocks.state,
      onState: mocks.onState,
      check: vi.fn(),
      checkRepo: vi.fn(),
      checkFile: vi.fn(),
      cancel: vi.fn(),
      apply: vi.fn()
    }
  }
}))

const applying: UpdateState = { phase: 'applying', currentVersion: '0.4.0' }
const idle: UpdateState = { phase: 'idle', currentVersion: '0.4.5' }

describe('SoftwareUpdateCard reconnect refetch', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    mocks.server = 'open'
  })

  it('replaces a stale "applying" lock with fresh state once the socket comes back open', async () => {
    mocks.state.mockResolvedValueOnce(applying)
    mocks.server = 'open'
    const { rerender } = render(<SoftwareUpdateCard />)

    await screen.findByText(/Handing over to the update script/)

    // The server that was mid-update is gone; the browser reconnects to the
    // new process, which reports idle/ready, not "applying".
    mocks.state.mockResolvedValueOnce(idle)
    mocks.server = 'connecting'
    rerender(<SoftwareUpdateCard />)
    mocks.server = 'open'
    rerender(<SoftwareUpdateCard />)

    await waitFor(() => {
      expect(screen.queryByText(/Handing over to the update script/)).toBeNull()
    })
    expect(mocks.state).toHaveBeenCalledTimes(2)
    expect(screen.getByText('0.4.5')).toBeTruthy()
  })

  it('does not re-fetch on a transient blip that never actually reaches open again', async () => {
    mocks.state.mockResolvedValueOnce(applying)
    mocks.server = 'open'
    const { rerender } = render(<SoftwareUpdateCard />)
    await screen.findByText(/Handing over to the update script/)

    mocks.state.mockClear()
    mocks.server = 'connecting'
    rerender(<SoftwareUpdateCard />)

    expect(mocks.state).not.toHaveBeenCalled()
  })
})
