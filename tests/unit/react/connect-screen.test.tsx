// @vitest-environment jsdom
import type * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ConnectScreen } from '@/screens/ConnectScreen'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  showNotice: vi.fn(),
  noticeError: vi.fn(),
  listSaved: vi.fn(async () => []),
  info: vi.fn(async () => ({ platform: 'win32', version: 'test' }))
}))

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: unknown) => unknown) =>
    selector({
      connect: mocks.connect,
      connecting: false,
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
    onConfirm,
    message
  }: {
    open: boolean
    onConfirm: () => void
    message: React.ReactNode
  }) => (open ? <div role="alertdialog">{message}<button onClick={onConfirm}>Trust this host</button></div> : null)
}))

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>
}))

describe('ConnectScreen host-key confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.connect.mockReset()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
    )
  })

  it.each(['unknown', 'changed'])('shows the OpenSSH fingerprint for a %s key and resubmits the unchanged hash and token', async (kind) => {
    // Independently observed with ssh-keygen on the acceptance VM's pinned key.
    const fingerprint = '696afea876f56ceda22c184c6c1c3160b17ab07efc566b1ebb1dca35e246a091'
    mocks.connect
      .mockResolvedValueOnce({
        ok: false,
        error: 'Unknown host key',
        hostKey: {
          kind,
          host: 'server.example',
          port: 22,
          fingerprint,
          token: 'challenge-token',
          expiresAt: Date.now() + 60_000
        }
      })
      .mockResolvedValueOnce({ ok: true })

    render(<ConnectScreen />)
    await waitFor(() => expect(mocks.info).toHaveBeenCalled())
    fireEvent.change(await screen.findByLabelText('Host'), {
      target: { value: 'server.example' }
    })
    fireEvent.change(screen.getByLabelText('Username'), {
      target: { value: 'tester' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))

    await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('SHA256:aWr+qHb1bO2iLBhMbBwxYLF6sH78Vmseux3KNeJGoJE')
    expect(screen.getByRole('alertdialog')).not.toHaveTextContent(fingerprint)
    fireEvent.click(await screen.findByRole('button', { name: 'Trust this host' }))
    await waitFor(() => expect(mocks.connect).toHaveBeenCalledTimes(2))

    expect(mocks.connect.mock.calls[1][0]).toMatchObject({
      mode: 'ssh',
      host: 'server.example',
      port: 22,
      username: 'tester',
      hostKeyConfirmation: {
        fingerprint,
        token: 'challenge-token'
      }
    })
    expect(mocks.connect.mock.calls[1][0]).not.toHaveProperty('acceptHostKey')
  })
})
