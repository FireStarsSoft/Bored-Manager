// @vitest-environment jsdom

/**
 * gap-update#11: after a restart empties the shared machine pool, every
 * browser falls back to the Connect screen - but this tab's own
 * `sessionMachines` (sessionStorage, survives a reload) still remembers what
 * it had open. Until now that list only rendered in the sidebar, which does
 * not exist while nothing is connected. This is the same "this session" list
 * the sidebar switcher shows, surfaced here via the shared
 * useReconnectSessionMachine hook (src/lib/session-reconnect.ts).
 */

import type * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectScreen } from '@/screens/ConnectScreen'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  reconnect: vi.fn(),
  showNotice: vi.fn(),
  noticeError: vi.fn(),
  listSaved: vi.fn(async () => []),
  info: vi.fn(async () => ({ platform: 'linux', version: 'test' }))
}))

let sessionMachines: unknown[] = []
let machines: unknown[] = []

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: unknown) => unknown) =>
    selector({
      activeMachineId: null,
      machines,
      sessionMachines,
      connecting: false,
      connect: mocks.connect,
      reconnect: mocks.reconnect,
      showNotice: mocks.showNotice,
      noticeError: mocks.noticeError
    })
}))

vi.mock('@/lib/api', () => ({
  api: {
    connection: {
      listSaved: mocks.listSaved,
      deleteSaved: vi.fn()
    },
    app: { info: mocks.info }
  }
}))

vi.mock('@/components/confirm-dialog', () => ({
  ConfirmDialog: ({
    open,
    onConfirm
  }: {
    open: boolean
    onConfirm: () => void
  }) => (open ? <button onClick={onConfirm}>Trust this host</button> : null)
}))

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

const local = { machineId: 'local', mode: 'local' as const }
const savedSsh = {
  machineId: 'tester@saved.test',
  mode: 'ssh' as const,
  host: 'saved.test',
  port: 22,
  username: 'tester',
  savedId: 'tester@saved.test:22'
}
const unsavedSsh = {
  machineId: 'tester@unsaved.test',
  mode: 'ssh' as const,
  host: 'unsaved.test',
  port: 22,
  username: 'tester'
}

describe('ConnectScreen session machines', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listSaved.mockResolvedValue([])
    mocks.info.mockResolvedValue({ platform: 'linux', version: 'test' })
    sessionMachines = []
    machines = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
    )
  })

  it('shows no list when this browser has not seen any machine yet', async () => {
    render(<ConnectScreen />)
    await waitFor(() => expect(mocks.info).toHaveBeenCalled())
    expect(screen.queryByText('This session')).not.toBeInTheDocument()
  })

  it('lists a session machine that is not currently connected', async () => {
    sessionMachines = [local, savedSsh]
    render(<ConnectScreen />)

    expect(await screen.findByText('This session')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Reconnect Local machine' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Reconnect tester@saved.test' })
    ).toBeInTheDocument()
  })

  it('hides a session machine the pool already answers for', async () => {
    sessionMachines = [local, savedSsh]
    machines = [{ machineId: 'local', connected: true }]
    render(<ConnectScreen />)

    await screen.findByText('This session')
    expect(
      screen.queryByRole('button', { name: 'Reconnect Local machine' })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Reconnect tester@saved.test' })
    ).toBeInTheDocument()
  })

  it('redials local directly, with no saved id involved', async () => {
    sessionMachines = [local]
    mocks.connect.mockResolvedValueOnce({ ok: true, machineId: 'local' })
    render(<ConnectScreen />)

    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect Local machine' }))

    await waitFor(() => expect(mocks.connect).toHaveBeenCalledWith({ mode: 'local' }))
    expect(mocks.reconnect).not.toHaveBeenCalled()
  })

  it('redials a saved SSH machine by its saved-connection id', async () => {
    sessionMachines = [savedSsh]
    mocks.reconnect.mockResolvedValueOnce({ ok: true, machineId: savedSsh.machineId })
    render(<ConnectScreen />)

    fireEvent.click(
      await screen.findByRole('button', { name: 'Reconnect tester@saved.test' })
    )

    await waitFor(() =>
      expect(mocks.reconnect).toHaveBeenCalledWith(savedSsh.savedId, undefined)
    )
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  it('fills the visible form instead of guessing a password for an unsaved SSH machine', async () => {
    sessionMachines = [unsavedSsh]
    render(<ConnectScreen />)

    fireEvent.click(
      await screen.findByRole('button', { name: 'Reconnect tester@unsaved.test' })
    )

    expect(await screen.findByLabelText('Host')).toHaveValue('unsaved.test')
    expect(screen.getByLabelText('Username')).toHaveValue('tester')
    expect(mocks.connect).not.toHaveBeenCalled()
    expect(mocks.reconnect).not.toHaveBeenCalled()
  })

  it('asks to trust an unknown host key, then retries with the confirmation', async () => {
    sessionMachines = [savedSsh]
    const fingerprint = 'b'.repeat(64)
    mocks.reconnect
      .mockResolvedValueOnce({
        ok: false,
        error: 'Unknown host key',
        hostKey: {
          kind: 'unknown',
          host: savedSsh.host,
          port: savedSsh.port,
          fingerprint,
          token: 'challenge-token',
          expiresAt: Date.now() + 60_000
        }
      })
      .mockResolvedValueOnce({ ok: true, machineId: savedSsh.machineId })
    render(<ConnectScreen />)

    fireEvent.click(
      await screen.findByRole('button', { name: 'Reconnect tester@saved.test' })
    )
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledTimes(1))

    fireEvent.click(await screen.findByRole('button', { name: 'Trust this host' }))
    await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledTimes(2))
    expect(mocks.reconnect).toHaveBeenNthCalledWith(2, savedSsh.savedId, {
      fingerprint,
      token: 'challenge-token'
    })
  })
})
