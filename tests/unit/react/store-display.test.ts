// @vitest-environment jsdom

/**
 * Theme and density used to live in the shared settings document, so one
 * browser's choice became every browser's choice the next time anything
 * saved. They are now per-device: read from localStorage first, and the
 * server document is only ever used to seed a browser that has not chosen
 * either yet (see store.ts boot()/setSettingsFull()).
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/types'

const mocks = vi.hoisted(() => {
  const api = {
    settings: {
      get: vi.fn(),
      patch: vi.fn(),
      onChanged: vi.fn(() => () => undefined)
    },
    connection: { status: vi.fn() },
    modules: { list: vi.fn() },
    terminals: { list: vi.fn() },
    update: { consumeResult: vi.fn() },
    ui: { setActiveMachine: vi.fn(), setActiveTab: vi.fn() }
  }
  return { api, refreshSpecs: vi.fn() }
})

vi.mock('@/lib/api', () => ({ api: mocks.api }))
// Only the singleton is faked: isTransportNoise decides whether a caught
// error reaches a toast, and these tests are about what it decides.
vi.mock('@/lib/ws-client', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/ws-client')>()),
  wsClient: {
    connect: vi.fn().mockResolvedValue(undefined),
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
  useModuleSpecs: { getState: () => ({ refresh: mocks.refreshSpecs }) }
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }))

let useApp: typeof import('@/state/store').useApp

beforeAll(async () => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  })
  mocks.api.connection.status.mockResolvedValue([])
  mocks.api.modules.list.mockResolvedValue([])
  mocks.api.terminals.list.mockResolvedValue([])
  mocks.api.update.consumeResult.mockResolvedValue(null)
  mocks.refreshSpecs.mockResolvedValue(undefined)
  ;({ useApp } = await import('@/state/store'))
})

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  mocks.api.connection.status.mockResolvedValue([])
  mocks.api.modules.list.mockResolvedValue([])
  mocks.api.terminals.list.mockResolvedValue([])
  mocks.api.update.consumeResult.mockResolvedValue(null)
  mocks.refreshSpecs.mockResolvedValue(undefined)
})

describe('per-device theme and density', () => {
  it('prefers a saved local choice over the server default, and never writes it back', async () => {
    localStorage.setItem('bm.theme', 'light')
    localStorage.setItem('bm.density', 'high')
    mocks.api.settings.get.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      theme: 'dark',
      density: 'medium',
      densityAutoDetected: true
    })

    await useApp.getState().boot()

    expect(useApp.getState().theme).toBe('light')
    expect(useApp.getState().density).toBe('high')
    expect(mocks.api.settings.patch).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.density).toBe('high')
  })

  it('auto-detects density from screen size and seeds the server on a fresh browser', async () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 })
    Object.defineProperty(window.screen, 'width', { configurable: true, value: 2000 })
    mocks.api.settings.get.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      theme: 'dark',
      density: 'medium',
      densityAutoDetected: false
    })
    mocks.api.settings.patch.mockImplementation(async (patch: Record<string, unknown>) => ({
      ...DEFAULT_SETTINGS,
      ...patch
    }))

    await useApp.getState().boot()

    expect(mocks.api.settings.patch).toHaveBeenCalledWith({ density: 'high', densityAutoDetected: true })
    expect(localStorage.getItem('bm.density')).toBe('high')
    // Theme has no auto-detect step: a fresh browser just takes the server's
    // value as its own starting point.
    expect(localStorage.getItem('bm.theme')).toBe('dark')
    expect(useApp.getState().density).toBe('high')
  })

  it('takes the already-seeded server density as its own default without writing back again', async () => {
    mocks.api.settings.get.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      theme: 'dark',
      density: 'low',
      densityAutoDetected: true
    })

    await useApp.getState().boot()

    expect(mocks.api.settings.patch).not.toHaveBeenCalled()
    expect(localStorage.getItem('bm.density')).toBe('low')
    expect(useApp.getState().density).toBe('low')
  })

  it('setTheme/setDensity update this browser only, without touching the server', () => {
    useApp.getState().setTheme('light')
    useApp.getState().setDensity('high')

    expect(useApp.getState().theme).toBe('light')
    expect(useApp.getState().density).toBe('high')
    expect(localStorage.getItem('bm.theme')).toBe('light')
    expect(localStorage.getItem('bm.density')).toBe('high')
    expect(mocks.api.settings.patch).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.density).toBe('high')
  })

  it('a settings push from another browser does not override this browser\'s theme or density', async () => {
    mocks.api.settings.get.mockResolvedValue({
      ...DEFAULT_SETTINGS,
      theme: 'dark',
      density: 'medium',
      densityAutoDetected: true
    })
    await useApp.getState().boot()
    useApp.getState().setTheme('light')

    // Simulate what setSettingsFull does when a push:settings from another
    // browser arrives, e.g. via the onChanged wiring set up in init().
    useApp.getState().setSettingsFull({
      ...DEFAULT_SETTINGS,
      theme: 'dark',
      density: 'low',
      densityAutoDetected: true
    })

    expect(useApp.getState().theme).toBe('light')
    expect(useApp.getState().density).toBe('medium')
    // Not just the store field: the DOM must not snap back to the pushed
    // settings either, or the page would flash back to another browser's
    // colour scheme and density for a moment.
    expect(document.documentElement.dataset.density).toBe('medium')
    expect(document.documentElement.classList.contains('dark')).toBe(false)
  })
})
