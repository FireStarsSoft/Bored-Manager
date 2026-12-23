// @vitest-environment jsdom

/**
 * "Wrong passwords before locking" and "Sign out when idle" used to save on
 * every keystroke straight from the server's value - which meant an input
 * being cleared to type a new number kept snapping back, out-of-range values
 * went to the server unclamped, and a failed save vanished silently. They now
 * hold a draft and only commit on blur/Enter, clamped to APP_SETTINGS_LIMITS,
 * with a toast on failure (ServerUsersCard.tsx).
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ServerUsersCard } from '@/tabs/settings/ServerUsersCard'

const mocks = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  setSettingsFull: vi.fn(),
  showNotice: vi.fn(),
  noticeError: vi.fn(),
  adoptSession: vi.fn(),
  requireLogin: vi.fn(),
  setReauthPending: vi.fn(),
  users: vi.fn(async () => []),
  restart: vi.fn(),
  appInfo: vi.fn(async () => ({ platform: 'linux', version: 'test', supervised: true }))
}))

const baseSettings = {
  server: {
    port: 8686,
    host: '127.0.0.1',
    allowedHosts: [],
    trustProxy: false,
    reconnectOnStart: false
  },
  auth: {
    enabled: false,
    maxFailures: 5,
    sessionIdle: { value: 30, unit: 'minute' }
  }
}

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: unknown) => unknown) =>
    selector({
      settings: baseSettings,
      updateSettings: mocks.updateSettings,
      setSettingsFull: mocks.setSettingsFull,
      showNotice: mocks.showNotice,
      noticeError: mocks.noticeError,
      setReauthPending: mocks.setReauthPending,
      auth: { authEnabled: false, authenticated: true, username: 'bored-admin', locked: false },
      adoptSession: mocks.adoptSession,
      requireLogin: mocks.requireLogin
    })
}))

vi.mock('@/lib/api', () => ({
  api: {
    auth: { users: mocks.users, setEnabled: vi.fn(), setPassword: vi.fn(), createUser: vi.fn(), deleteUser: vi.fn(), login: vi.fn() },
    app: { restart: mocks.restart, info: mocks.appInfo }
  }
}))

describe('ServerUsersCard numeric drafts', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.users.mockResolvedValue([])
    mocks.updateSettings.mockResolvedValue(baseSettings)
  })

  afterEach(() => {
    cleanup()
  })

  it('commits a valid edit on blur, clamped to the field bounds', async () => {
    render(<ServerUsersCard />)
    const input = await screen.findByLabelText('Wrong passwords before locking')
    expect(input).toHaveValue('5')

    fireEvent.change(input, { target: { value: '9000' } })
    fireEvent.blur(input)

    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1))
    // authMaxFailures caps at 1_000 - typing something far outside the range
    // must not reach the server unclamped.
    expect(mocks.updateSettings).toHaveBeenCalledWith({ auth: { maxFailures: 1_000 } })
    expect(input).toHaveValue('1000')
  })

  it('commits on Enter the same way as on blur', async () => {
    render(<ServerUsersCard />)
    const input = await screen.findByLabelText('Wrong passwords before locking')

    input.focus()
    fireEvent.change(input, { target: { value: '12' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledWith({ auth: { maxFailures: 12 } }))
  })

  it('reverts an unparsable value without calling the server', async () => {
    render(<ServerUsersCard />)
    const input = await screen.findByLabelText('Sign out when idle')
    expect(input).toHaveValue('30')

    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.blur(input)

    await waitFor(() => expect(input).toHaveValue('30'))
    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  it('does not call the server again when the clamped value did not change', async () => {
    render(<ServerUsersCard />)
    const input = await screen.findByLabelText('Wrong passwords before locking')

    fireEvent.change(input, { target: { value: '5' } })
    fireEvent.blur(input)

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mocks.updateSettings).not.toHaveBeenCalled()
  })

  it('reverts the draft and shows a toast when the save fails', async () => {
    mocks.updateSettings.mockRejectedValueOnce(new Error('offline'))
    render(<ServerUsersCard />)
    const input = await screen.findByLabelText('Sign out when idle')

    fireEvent.change(input, { target: { value: '45' } })
    fireEvent.blur(input)

    await waitFor(() =>
      expect(mocks.noticeError).toHaveBeenCalledWith(expect.objectContaining({ message: 'offline' }))
    )
    expect(input).toHaveValue('30')
  })
})

describe('ServerUsersCard reconnect on start', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.users.mockResolvedValue([])
    mocks.updateSettings.mockResolvedValue(baseSettings)
  })

  afterEach(() => {
    cleanup()
  })

  it('patches the setting straight away, with no restart prompt', async () => {
    render(<ServerUsersCard />)
    const toggle = await screen.findByRole('switch', { name: 'Reconnect on start' })
    expect(toggle).not.toBeChecked()

    fireEvent.click(toggle)

    await waitFor(() =>
      expect(mocks.updateSettings).toHaveBeenCalledWith({
        server: { reconnectOnStart: true }
      })
    )
    expect(screen.queryByText('The new address is not live yet')).not.toBeInTheDocument()
  })
})

describe('ServerUsersCard restart guidance', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.users.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
  })

  async function saveNewPort(): Promise<void> {
    render(<ServerUsersCard />)
    const input = await screen.findByLabelText('Port')
    fireEvent.change(input, { target: { value: '9000' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('The new address is not live yet')
  }

  it('tells an unsupervised server how to come back if the self-launch fails', async () => {
    mocks.appInfo.mockResolvedValue({ platform: 'linux', version: 'test', supervised: false })
    mocks.updateSettings.mockResolvedValue({ ...baseSettings, restartRequired: true })

    await saveNewPort()

    expect(
      await screen.findByText(/Nothing is supervising this process/)
    ).toBeInTheDocument()
  })

  it('says nothing extra when systemd is expected to bring the server back', async () => {
    mocks.appInfo.mockResolvedValue({ platform: 'linux', version: 'test', supervised: true })
    mocks.updateSettings.mockResolvedValue({ ...baseSettings, restartRequired: true })

    await saveNewPort()

    expect(screen.queryByText(/Nothing is supervising this process/)).not.toBeInTheDocument()
  })

  it('puts the restart button under the text of the notice, not in the icon column', async () => {
    mocks.updateSettings.mockResolvedValue({ ...baseSettings, restartRequired: true })

    await saveNewPort()

    const button = screen.getByRole('button', { name: 'Restart server' })
    expect(button.parentElement?.parentElement).toHaveAttribute('data-slot', 'alert')
    expect(button.parentElement).toHaveClass('col-start-2')
  })
})

describe('ServerUsersCard accounts without a password', () => {
  afterEach(() => {
    cleanup()
  })

  it('puts the button under the text of the notice, not in the icon column', async () => {
    mocks.users.mockResolvedValue([{ username: 'bored-admin', hasPassword: false }] as never)
    render(
      <TooltipProvider>
        <ServerUsersCard />
      </TooltipProvider>
    )
    const button = await screen.findByRole('button', { name: 'Set a password for bored-admin' })
    expect(button.parentElement?.parentElement).toHaveAttribute('data-slot', 'alert')
    expect(button.parentElement).toHaveClass('col-start-2')
  })
})
