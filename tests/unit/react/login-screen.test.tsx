// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type AuthStatus } from '@shared/types'

/**
 * A correct password has to end the login screen. The form only knows that the
 * POST succeeded; the store's `auth` is what App reads to decide whether to
 * keep showing the form, so signing in has to go through startSession (which
 * re-reads api.auth.status) and not through boot (which never touches auth).
 */

const mocks = vi.hoisted(() => {
  const noopSubscription = vi.fn(() => () => undefined)
  return {
    api: {
      auth: {
        status: vi.fn(),
        login: vi.fn(),
        logout: vi.fn()
      },
      settings: { get: vi.fn(), set: vi.fn() },
      connection: {
        status: vi.fn(),
        connect: vi.fn(),
        reconnect: vi.fn(),
        disconnect: vi.fn(),
        onLost: noopSubscription,
        onStatus: noopSubscription
      },
      metrics: {
        history: vi.fn(),
        refreshSlow: vi.fn(),
        onSystem: noopSubscription,
        onTop: noopSubscription,
        onServices: noopSubscription
      },
      modules: { list: vi.fn(), onListChanged: noopSubscription },
      terminals: { list: vi.fn(), onExit: noopSubscription },
      update: { consumeResult: vi.fn() },
      ui: { setActiveMachine: vi.fn(), setActiveTab: vi.fn() }
    },
    wsConnect: vi.fn(),
    refreshSpecs: vi.fn()
  }
})

vi.mock('@/lib/api', () => ({ api: mocks.api }))
// Only the singleton is faked: isTransportNoise decides whether a caught
// error reaches a toast, and these tests are about what it decides.
vi.mock('@/lib/ws-client', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ws-client')>()),
  wsClient: {
    connect: mocks.wsConnect,
    disconnect: vi.fn(),
    onStateChange: null,
    onReconnected: null,
    onUnauthorized: null
  }
}))
vi.mock('@/lib/module-bus', () => ({
  clearModule: vi.fn(),
  clearModuleBus: vi.fn()
}))
vi.mock('@/lib/module-registry', () => ({
  seedModuleSnapshots: vi.fn(),
  subscribeModuleStreams: vi.fn(() => () => undefined),
  useModuleSpecs: {
    getState: () => ({ refresh: mocks.refreshSpecs })
  }
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn() }
}))

let useApp: typeof import('@/state/store').useApp
let LoginScreen: typeof import('@/screens/LoginScreen').LoginScreen

/** Flipped by a successful api.auth.login, exactly as the server would. */
let authenticated = false

function authStatus(): AuthStatus {
  return {
    authEnabled: true,
    authenticated,
    username: authenticated ? 'bored-admin' : null,
    locked: false
  }
}

beforeAll(async () => {
  // The store reads matchMedia while it is being imported.
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  })
  ;({ useApp } = await import('@/state/store'))
  ;({ LoginScreen } = await import('@/screens/LoginScreen'))
})

beforeEach(() => {
  authenticated = false
  localStorage.clear()
  sessionStorage.clear()
  mocks.api.auth.status.mockImplementation(async () => authStatus())
  mocks.api.auth.login.mockImplementation(async () => {
    authenticated = true
    return { ok: true, locked: false }
  })
  mocks.wsConnect.mockResolvedValue(undefined)
  mocks.refreshSpecs.mockResolvedValue(undefined)
  mocks.api.settings.get.mockResolvedValue({ ...DEFAULT_SETTINGS, densityAutoDetected: true })
  mocks.api.connection.status.mockResolvedValue([])
  mocks.api.modules.list.mockResolvedValue([])
  mocks.api.update.consumeResult.mockResolvedValue(null)
  useApp.setState({ auth: null, settings: null, initError: null })
})

function signIn(): void {
  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'bored-admin' } })
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'hunter2' } })
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
}

describe('LoginScreen', () => {
  it('refreshes the session so the form is done after a correct password', async () => {
    await useApp.getState().startSession()
    expect(useApp.getState().auth?.authenticated).toBe(false)

    render(<LoginScreen />)
    signIn()

    await waitFor(() => {
      expect(useApp.getState().auth?.authenticated).toBe(true)
    })
    expect(mocks.api.auth.status).toHaveBeenCalledTimes(2)
    expect(useApp.getState().settings).not.toBeNull()
    expect(useApp.getState().initError).toBeNull()
  })

  it('keeps the form and shows the reason when the password is wrong', async () => {
    mocks.api.auth.login.mockResolvedValue({ ok: false, locked: false, remaining: 3 })

    render(<LoginScreen />)
    signIn()

    expect(await screen.findByText(/Wrong username or password \(3 attempts left\)/)).toBeVisible()
    expect(useApp.getState().auth?.authenticated).not.toBe(true)
  })

  it('reports a boot that fails after a correct password instead of looping', async () => {
    mocks.wsConnect.mockRejectedValue(new Error('socket refused'))

    render(<LoginScreen />)
    signIn()

    await waitFor(() => {
      expect(useApp.getState().initError).toBe('socket refused')
    })
    // The session is real even though the app could not finish starting, so
    // App shows its retry screen rather than this form again.
    expect(useApp.getState().auth?.authenticated).toBe(true)
  })
})
