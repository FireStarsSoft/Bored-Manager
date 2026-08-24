// @vitest-environment jsdom

/**
 * An interrupted install/uninstall that startup recovery could not finish used
 * to abort the boot, so there was nothing to show. The app starts now and this
 * panel is the whole way out of it: what could not be finished and why, a
 * retry for when the cause has been dealt with, and a discard that stops the
 * blocking without deleting anything (ModulesCard.tsx, module-installer.ts).
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModuleInstallState } from '@shared/modules'
import { ModulesCard } from '@/tabs/settings/ModulesCard'

const mocks = vi.hoisted(() => ({
  showNotice: vi.fn(),
  noticeError: vi.fn(),
  setModules: vi.fn(),
  installState: vi.fn(),
  recover: vi.fn(),
  discardTransaction: vi.fn(),
  onInstallState: vi.fn(() => () => {})
}))

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: unknown) => unknown) =>
    selector({
      modules: [],
      setModules: mocks.setModules,
      showNotice: mocks.showNotice,
      noticeError: mocks.noticeError
    })
}))

vi.mock('@/lib/api', () => ({
  api: {
    modules: {
      installState: mocks.installState,
      onInstallState: mocks.onInstallState,
      recover: mocks.recover,
      discardTransaction: mocks.discardTransaction,
      catalog: vi.fn(async () => ({ entries: [], sourceRepo: '', sourceUrl: '', fetchedAt: 0, stale: false })),
      catalogRefresh: vi.fn(),
      directory: vi.fn(async () => ({
        listings: [],
        catalog: { sourceRepo: '', sourceUrl: '', fetchedAt: 0, stale: false },
        checkedAt: null,
        checksStale: false
      })),
      updatesRefresh: vi.fn(),
      checkUrl: vi.fn(),
      checkFile: vi.fn(),
      install: vi.fn(),
      uninstall: vi.fn(),
      reload: vi.fn(),
      verify: vi.fn(),
      setEnabled: vi.fn()
    },
    app: { info: vi.fn(async () => ({ version: '0.4.0' })) }
  }
}))

const transactionId = 'a'.repeat(32)

const blocked: ModuleInstallState = {
  phase: 'error',
  error: 'An interrupted module operation could not be recovered',
  recoveryFailures: [
    {
      transactionId,
      moduleId: 'gpu',
      operation: 'install',
      reason: 'module data snapshot is incomplete'
    }
  ]
}

const settled: ModuleInstallState = { phase: 'idle' }

describe('the interrupted-operation panel in Settings > Modules', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.onInstallState.mockReturnValue(() => {})
    mocks.installState.mockResolvedValue(blocked)
  })

  afterEach(() => {
    cleanup()
  })

  it('names the operation, the module and the reason it stopped', async () => {
    render(<ModulesCard />)

    expect(await screen.findByText(/install of gpu/)).toBeInTheDocument()
    expect(screen.getByText('module data snapshot is incomplete')).toBeInTheDocument()
    expect(screen.getByText(new RegExp(transactionId))).toBeInTheDocument()
    // Said once: the generic error alert stands down while this panel is up.
    expect(
      screen.getAllByText(/interrupted module operation could not be recovered/i)
    ).toHaveLength(1)
  })

  it('retries the same recovery pass and takes the panel away when it works', async () => {
    mocks.recover.mockResolvedValue(settled)
    render(<ModulesCard />)

    fireEvent.click(await screen.findByRole('button', { name: /retry recovery/i }))

    await waitFor(() => expect(mocks.recover).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByText(/install of gpu/)).not.toBeInTheDocument())
    expect(mocks.showNotice).toHaveBeenCalledWith('info', expect.stringContaining('recovered'))
  })

  it('leaves the panel up, with the new reason, when the retry fails again', async () => {
    mocks.recover.mockResolvedValue({
      ...blocked,
      recoveryFailures: [{ ...blocked.recoveryFailures![0], reason: 'permission denied' }]
    })
    render(<ModulesCard />)

    fireEvent.click(await screen.findByRole('button', { name: /retry recovery/i }))

    expect(await screen.findByText('permission denied')).toBeInTheDocument()
    expect(mocks.showNotice).toHaveBeenCalledWith('error', expect.any(String))
  })

  it('discards the one transaction the operator picked', async () => {
    mocks.discardTransaction.mockResolvedValue(settled)
    render(<ModulesCard />)

    fireEvent.click(await screen.findByRole('button', { name: /discard/i }))

    await waitFor(() => expect(mocks.discardTransaction).toHaveBeenCalledWith(transactionId))
    await waitFor(() => expect(screen.queryByText(/install of gpu/)).not.toBeInTheDocument())
  })

  /** The directory itself could not be listed: there is no journal to discard. */
  it('offers no discard for a failure with no transaction behind it', async () => {
    mocks.installState.mockResolvedValue({
      phase: 'error',
      recoveryFailures: [
        {
          transactionId: '',
          moduleId: null,
          operation: null,
          reason: 'EACCES: permission denied'
        }
      ]
    } satisfies ModuleInstallState)
    render(<ModulesCard />)

    expect(await screen.findByText('EACCES: permission denied')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /discard/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /retry recovery/i })).toBeInTheDocument()
  })
})
