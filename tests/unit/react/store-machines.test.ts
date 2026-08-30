// @vitest-environment jsdom

import { beforeAll, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SETTINGS,
  type MachinePayload,
  type MachineStatus,
  type SystemSnapshot,
  type UpdateResult
} from '@shared/types'
import { now as serverNow, setServerOffset } from '@/lib/clock'
import { RpcClientError, wsClient } from '@/lib/ws-client'
import { toast } from 'sonner'

/**
 * A version this bundle was certainly not built with. Derived rather than
 * written out: a literal that happened not to match today matches the moment
 * package.json reaches it, and then these two tests assert the opposite of
 * what they mean.
 */
const OTHER_VERSION = `${__APP_VERSION__}-not-this-build`

const mocks = vi.hoisted(() => {
  type HelloPayload = { version: string; buildTime: string; settingsVersion: number; now: number }
  let systemListener: ((payload: MachinePayload<SystemSnapshot>) => void) | null = null
  let statusListener: ((machines: MachineStatus[]) => void) | null = null
  let exitListener: ((p: { id: string }) => void) | null = null
  let helloListener: ((p: HelloPayload) => void) | null = null
  let resultListener: ((r: UpdateResult) => void) | null = null
  const noopSubscription = vi.fn(() => () => undefined)
  const api = {
    app: {
      info: vi.fn(),
      restart: vi.fn(),
      onHello: vi.fn((listener: (p: HelloPayload) => void) => {
        helloListener = listener
        return () => undefined
      })
    },
    auth: {
      status: vi.fn(),
      logout: vi.fn()
    },
    settings: {
      get: vi.fn(),
      set: vi.fn(),
      patch: vi.fn(),
      onChanged: vi.fn(() => () => {})
    },
    connection: {
      status: vi.fn(),
      connect: vi.fn(),
      reconnect: vi.fn(),
      disconnect: vi.fn(),
      onLost: noopSubscription,
      onStatus: vi.fn((listener: (machines: MachineStatus[]) => void) => {
        statusListener = listener
        return () => undefined
      })
    },
    metrics: {
      history: vi.fn(),
      refreshSlow: vi.fn(),
      onSystem: vi.fn((listener: (payload: MachinePayload<SystemSnapshot>) => void) => {
        systemListener = listener
        return () => undefined
      }),
      onTop: noopSubscription,
      onServices: noopSubscription
    },
    modules: {
      list: vi.fn(),
      onListChanged: noopSubscription,
      onNotice: noopSubscription,
      onNoticeBacklog: noopSubscription
    },
    terminals: {
      list: vi.fn(),
      onExit: vi.fn((listener: (p: { id: string }) => void) => {
        exitListener = listener
        return () => undefined
      })
    },
    update: {
      consumeResult: vi.fn(),
      onResult: vi.fn((listener: (r: UpdateResult) => void) => {
        resultListener = listener
        return () => undefined
      })
    },
    ui: {
      setActiveMachine: vi.fn(),
      setActiveTab: vi.fn()
    }
  }
  return {
    api,
    getSystemListener: () => systemListener,
    getStatusListener: () => statusListener,
    getExitListener: () => exitListener,
    getHelloListener: () => helloListener,
    getResultListener: () => resultListener,
    refreshSpecs: vi.fn(),
    seedSnapshots: vi.fn(),
    clearBus: vi.fn()
  }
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
  clearModuleBus: mocks.clearBus
}))
vi.mock('@/lib/module-registry', () => ({
  seedModuleSnapshots: mocks.seedSnapshots,
  subscribeModuleStreams: vi.fn(() => () => undefined),
  useModuleSpecs: {
    getState: () => ({ refresh: mocks.refreshSpecs })
  }
}))
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn() }
}))

let useApp: typeof import('@/state/store').useApp

const alpha = {
  machineId: 'tester@alpha',
  revision: 1,
  connected: true,
  mode: 'ssh' as const,
  host: 'alpha',
  port: 22,
  username: 'tester'
}
const beta = {
  machineId: 'tester@beta',
  revision: 1,
  connected: true,
  mode: 'ssh' as const,
  host: 'beta',
  port: 22,
  username: 'tester'
}

function snapshot(t: number, hostname: string): SystemSnapshot {
  return {
    t,
    cpu: { total: 1, perCore: [1] },
    mem: { total: 10, used: 1, available: 9, swapTotal: 0, swapUsed: 0 },
    netRx: 0,
    netTx: 0,
    diskRead: 0,
    diskWrite: 0,
    load: [0, 0, 0],
    uptimeSec: 1,
    hostname
  }
}

beforeAll(async () => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
  })
  mocks.api.auth.status.mockResolvedValue({
    authEnabled: false,
    authenticated: true,
    username: 'bored-admin',
    locked: false
  })
  mocks.api.settings.get.mockResolvedValue({
    ...DEFAULT_SETTINGS,
    densityAutoDetected: true
  })
  mocks.api.connection.status.mockResolvedValue([alpha, beta])
  mocks.api.modules.list.mockResolvedValue([])
  mocks.api.terminals.list.mockResolvedValue([])
  mocks.api.update.consumeResult.mockResolvedValue(null)
  mocks.refreshSpecs.mockResolvedValue(undefined)
  mocks.api.metrics.history.mockImplementation(async (machineId: string) => ({
    system: [snapshot(machineId === alpha.machineId ? 1 : 2, machineId)],
    top: null,
    services: null,
    modules: {}
  }))
  ;({ useApp } = await import('@/state/store'))
})

describe('multi-machine renderer state', () => {
  it('reseeds on switch and ignores live samples for another machine', async () => {
    sessionStorage.clear()
    await useApp.getState().init()

    expect(useApp.getState().activeMachineId).toBe(alpha.machineId)
    expect(useApp.getState().system.at(-1)?.hostname).toBe(alpha.machineId)

    mocks.getSystemListener()?.({
      machineId: beta.machineId,
      data: snapshot(Date.now(), 'wrong')
    })
    expect(useApp.getState().system.at(-1)?.hostname).toBe(alpha.machineId)

    mocks.getSystemListener()?.({
      machineId: alpha.machineId,
      data: snapshot(Date.now(), 'alpha-live')
    })
    expect(useApp.getState().system.at(-1)?.hostname).toBe('alpha-live')

    await useApp.getState().setActiveMachine(beta.machineId)
    expect(useApp.getState().status.host).toBe('beta')
    expect(useApp.getState().system.at(-1)?.hostname).toBe(beta.machineId)
    expect(mocks.api.ui.setActiveMachine).toHaveBeenLastCalledWith(beta.machineId)
    expect(sessionStorage.getItem('bm.activeMachine')).toBe(beta.machineId)
  })

  it('keeps the samples that arrive while the seed for a switch is in flight', async () => {
    await useApp.getState().init()
    await useApp.getState().setActiveMachine(alpha.machineId)

    // A history reply that does not come back until the test says so - a slow
    // link, or a server busy with a sweep.
    let reply!: () => void
    const held = new Promise<void>((resolve) => {
      reply = resolve
    })
    mocks.api.metrics.history.mockImplementationOnce(async (machineId: string) => {
      await held
      return { system: [snapshot(1_000, machineId)], top: null, services: null, modules: {} }
    })

    const switching = useApp.getState().setActiveMachine(beta.machineId)
    // The server switched collectors the moment ui:activeMachine arrived, so
    // this push is for beta and is newer than anything the reply can hold.
    mocks.getSystemListener()?.({
      machineId: beta.machineId,
      data: snapshot(2_000, 'arrived-while-seeding')
    })
    reply()
    await switching

    expect(useApp.getState().system.map((sample) => sample.t)).toEqual([1_000, 2_000])
    expect(useApp.getState().system.at(-1)?.hostname).toBe('arrived-while-seeding')
  })

  it('refreshes module specs before seeding after connect', async () => {
    await useApp.getState().init()
    mocks.refreshSpecs.mockClear()
    mocks.api.metrics.history.mockClear()
    const order: string[] = []
    mocks.refreshSpecs.mockImplementation(async () => {
      order.push('refresh')
    })
    mocks.api.metrics.history.mockImplementation(async (machineId: string) => {
      order.push('history')
      return {
        system: [snapshot(1, machineId)],
        top: null,
        services: null,
        modules: {}
      }
    })
    mocks.api.connection.connect.mockResolvedValue({ ok: true, machineId: alpha.machineId })
    mocks.api.connection.status.mockResolvedValue([alpha])

    await useApp.getState().connect({ mode: 'local' })

    expect(mocks.refreshSpecs).toHaveBeenCalled()
    expect(order.indexOf('refresh')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('history')).toBeGreaterThan(order.indexOf('refresh'))
  })

  it('refreshes module specs before seeding after reconnect', async () => {
    await useApp.getState().init()
    mocks.refreshSpecs.mockClear()
    mocks.api.metrics.history.mockClear()
    const order: string[] = []
    mocks.refreshSpecs.mockImplementation(async () => {
      order.push('refresh')
    })
    mocks.api.metrics.history.mockImplementation(async (machineId: string) => {
      order.push('history')
      return {
        system: [snapshot(1, machineId)],
        top: null,
        services: null,
        modules: {}
      }
    })
    mocks.api.connection.reconnect.mockResolvedValue({ ok: true, machineId: beta.machineId })
    mocks.api.connection.status.mockResolvedValue([beta])

    await useApp.getState().reconnect('tester@beta')

    expect(mocks.refreshSpecs).toHaveBeenCalled()
    expect(order.indexOf('refresh')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('history')).toBeGreaterThan(order.indexOf('refresh'))
  })

  it('refreshes module specs when another client connects a new machine', async () => {
    await useApp.getState().init()
    mocks.refreshSpecs.mockClear()
    const gamma = {
      ...beta,
      machineId: 'tester@gamma',
      host: 'gamma'
    }
    mocks.getStatusListener()?.([alpha, beta, gamma])
    await vi.waitFor(() => {
      expect(mocks.refreshSpecs).toHaveBeenCalled()
    })
  })

  it('drops the active machine instead of auto-switching when it disappears from the pool', async () => {
    await useApp.getState().init()
    mocks.api.connection.status.mockResolvedValue([alpha, beta])
    await useApp.getState().reseed()
    await useApp.getState().setActiveMachine(alpha.machineId)
    expect(useApp.getState().activeMachineId).toBe(alpha.machineId)

    // alpha drops out of the connected pool (disconnected elsewhere / SSH lost)
    mocks.getStatusListener()?.([beta])

    await vi.waitFor(() => {
      expect(useApp.getState().activeMachineId).toBeNull()
    })
    // No silent auto-switch to the remaining connected machine.
    expect(useApp.getState().activeMachineId).not.toBe(beta.machineId)
  })

  it('does not run a full reseed when disconnecting a non-active machine', async () => {
    await useApp.getState().init()
    mocks.api.connection.status.mockResolvedValue([alpha, beta])
    await useApp.getState().reseed()
    await useApp.getState().setActiveMachine(alpha.machineId)
    expect(useApp.getState().activeMachineId).toBe(alpha.machineId)

    mocks.refreshSpecs.mockClear()
    mocks.api.connection.disconnect.mockResolvedValue(undefined)
    mocks.api.connection.status.mockResolvedValue([alpha])

    await useApp.getState().disconnect(beta.machineId)

    // alpha stayed active the whole time - disconnecting beta must not touch it.
    expect(useApp.getState().activeMachineId).toBe(alpha.machineId)
    // reseed() unconditionally refreshes module specs; a mere pool refresh does not.
    expect(mocks.refreshSpecs).not.toHaveBeenCalled()
  })

  it('clears a block-opened terminal entry once its PTY exits, even with no block mounted to notice', async () => {
    await useApp.getState().init()

    // Simulates what TerminalBlockView would have recorded while open - the
    // point of this subscription living in the store is that it still fires
    // after that component unmounts (drawer closed, machine switched away).
    useApp.getState().setBlockTerminal('docker:exec:"web1"', { terminalId: 't1', machineId: alpha.machineId })
    expect(useApp.getState().openBlockTerminals['docker:exec:"web1"']).toBeTruthy()

    mocks.getExitListener()?.({ id: 'unrelated' })
    expect(useApp.getState().openBlockTerminals['docker:exec:"web1"']).toBeTruthy()

    mocks.getExitListener()?.({ id: 't1' })
    expect(useApp.getState().openBlockTerminals['docker:exec:"web1"']).toBeUndefined()
  })

  it('learns the server clock offset from push:hello and applies it to lib/clock.now()', async () => {
    setServerOffset(0)
    try {
      // init() only wires subscriptions once ever (see its own `initialized`
      // guard) - by this point in the file that already happened in an
      // earlier test, so the listener captured then is still the live one.
      await useApp.getState().init()
      expect(mocks.getHelloListener()).toBeTruthy()

      const before = Date.now()
      mocks.getHelloListener()?.({
        version: '0.4.0',
        buildTime: 'test',
        settingsVersion: 7,
        now: before + 120_000
      })
      const after = Date.now()

      // serverNow() has to sit ~120s ahead of this browser's own clock -
      // "~" because a little real time passed between `before` and reading
      // serverNow() just now, same as it would between the server stamping
      // `now` and this handler running.
      const drift = serverNow() - after
      expect(drift).toBeGreaterThan(119_000)
      expect(drift).toBeLessThan(121_000)
    } finally {
      setServerOffset(0)
    }
  })

  it('auto-reloads when push:hello reports a version this tab was not built with, and no terminal is open', async () => {
    await useApp.getState().init()
    expect(mocks.getHelloListener()).toBeTruthy()
    expect(useApp.getState().openBlockTerminals).toEqual({})
    // jsdom's location.reload is non-configurable, so it cannot be spied on
    // in place - stub the whole global instead (auto-restored by
    // unstubGlobals: true).
    const reloadSpy = vi.fn()
    vi.stubGlobal('location', { ...location, reload: reloadSpy })
    vi.mocked(toast.info).mockClear()

    mocks.getHelloListener()?.({ version: OTHER_VERSION, buildTime: 'test', settingsVersion: 7, now: Date.now() })

    expect(reloadSpy).toHaveBeenCalledTimes(1)
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('leaves a dismissable Reload toast instead of auto-reloading while a terminal block is open', async () => {
    await useApp.getState().init()
    useApp.getState().setBlockTerminal('docker:exec:"web1"', { terminalId: 't2', machineId: alpha.machineId })
    const reloadSpy = vi.fn()
    vi.stubGlobal('location', { ...location, reload: reloadSpy })
    vi.mocked(toast.info).mockClear()

    try {
      mocks.getHelloListener()?.({ version: OTHER_VERSION, buildTime: 'test', settingsVersion: 7, now: Date.now() })

      expect(reloadSpy).not.toHaveBeenCalled()
      expect(toast.info).toHaveBeenCalledWith(
        expect.stringContaining(OTHER_VERSION),
        expect.objectContaining({ id: 'stale-version', duration: Infinity, action: expect.objectContaining({ label: 'Reload' }) })
      )
    } finally {
      // Leave openBlockTerminals empty again for the tests that follow.
      useApp.getState().setBlockTerminal('docker:exec:"web1"', null)
    }
  })

  it('shows the post-update notice pushed on reconnect and acknowledges it, instead of pulling it once in boot()', async () => {
    await useApp.getState().init()
    expect(mocks.getResultListener()).toBeTruthy()
    vi.mocked(toast.info).mockClear()
    vi.mocked(toast.error).mockClear()
    mocks.api.update.consumeResult.mockClear()

    mocks.getResultListener()?.({ ok: true, version: '0.4.5' })

    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('updated to version 0.4.5'))
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('Reload the page'))
    // Shown, not pulled: this is what stops a second tab from finding the
    // result already gone the way the old single-read RPC did.
    expect(mocks.api.update.consumeResult).toHaveBeenCalledTimes(1)
  })

  it('reports a failed update pushed on reconnect as an error notice', async () => {
    await useApp.getState().init()
    vi.mocked(toast.error).mockClear()

    mocks.getResultListener()?.({ ok: false, error: 'install.sh --repair exited with code 7' })

    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('install.sh --repair exited with code 7')
    )
  })
})

/**
 * What the page does while the server is going away and coming back: a restart,
 * an update, or the login being switched on under it. The socket's own half of
 * this lives in ws-client.test.ts.
 */
describe('renderer state across a restart', () => {
  it('keeps the outage out of the toasts, and still reports a real failure', async () => {
    await useApp.getState().init()
    vi.mocked(toast.error).mockClear()

    useApp.setState({ server: 'closed' })
    useApp.getState().noticeError(new RpcClientError('the server connection dropped', 'SOCKET_CLOSED'))
    useApp.getState().noticeError(new RpcClientError('Server is shutting down', 'SERVER_SHUTTING_DOWN'))

    // The "Reconnecting to the server…" banner is already saying this, once,
    // instead of every poll on the page saying it per attempt.
    expect(toast.error).not.toHaveBeenCalled()

    useApp.setState({ server: 'open' })
    useApp.getState().noticeError(new RpcClientError('the server connection dropped', 'SOCKET_CLOSED'))
    useApp.getState().noticeError(new Error('sudo: incorrect password'))

    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(toast.error).toHaveBeenCalledWith('sudo: incorrect password')
  })

  it('takes down the error screen that a boot cut short left behind', async () => {
    await useApp.getState().init()
    // What startSession() records when the socket dies mid-boot; before the
    // reseed cleared it, the reconnect happened behind a dead error screen.
    useApp.setState({ initError: 'the server connection dropped' })
    mocks.api.connection.status.mockResolvedValueOnce([alpha, beta])

    await useApp.getState().reseed()

    expect(useApp.getState().initError).toBeNull()
    expect(useApp.getState().machines.map((machine) => machine.machineId)).toEqual([
      alpha.machineId,
      beta.machineId
    ])
  })

  it('leaves the previous copy whole when a reseed is cut off part way', async () => {
    await useApp.getState().init()
    const before = useApp.getState()
    mocks.api.modules.list.mockRejectedValueOnce(
      new RpcClientError('the server connection dropped', 'SOCKET_CLOSED')
    )

    await expect(useApp.getState().reseed()).rejects.toMatchObject({ code: 'SOCKET_CLOSED' })

    // Half a reseed is worse than none: the next open runs another one.
    expect(useApp.getState().machines).toEqual(before.machines)
    expect(useApp.getState().settings).toBe(before.settings)
    expect(useApp.getState().activeMachineId).toBe(before.activeMachineId)
  })

  it('toasts with a retry instead of failing the whole reseed when module specs fail to load', async () => {
    await useApp.getState().init()
    vi.mocked(toast.error).mockClear()
    mocks.refreshSpecs.mockClear()
    mocks.refreshSpecs.mockRejectedValueOnce(new Error('modules:specs timed out'))
    // Pinned with Once so this assertion is independent of whatever earlier
    // tests left the ambient (non-Once) mock returning.
    mocks.api.connection.status.mockResolvedValueOnce([alpha, beta])

    await useApp.getState().reseed()

    // Unlike a rejected api.modules.list (see the previous test), one failed
    // specs fetch does not take the rest of reseed() down with it.
    expect(useApp.getState().machines.map((machine) => machine.machineId)).toEqual([
      alpha.machineId,
      beta.machineId
    ])
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('modules:specs timed out'),
      expect.objectContaining({
        id: 'module-specs-failed',
        action: expect.objectContaining({ label: 'Retry' })
      })
    )

    mocks.refreshSpecs.mockClear()
    mocks.refreshSpecs.mockResolvedValueOnce(undefined)
    const [, options] = vi.mocked(toast.error).mock.calls.at(-1) as unknown as [
      string,
      { action: { onClick: () => void } }
    ]
    options.action.onClick()

    await vi.waitFor(() => expect(mocks.refreshSpecs).toHaveBeenCalledTimes(1))
  })

  it('says nothing when the reconnect that started a reseed is already gone again', async () => {
    await useApp.getState().init()
    vi.mocked(toast.error).mockClear()
    useApp.setState({ server: 'closed' })
    mocks.api.connection.status.mockRejectedValueOnce(
      new RpcClientError('the server connection dropped', 'SOCKET_CLOSED')
    )

    wsClient.onReconnected?.()
    await vi.waitFor(() =>
      expect(mocks.api.connection.status).toHaveBeenCalledTimes(
        mocks.api.connection.status.mock.calls.length
      )
    )
    await Promise.resolve()

    expect(toast.error).not.toHaveBeenCalled()
    useApp.setState({ server: 'open' })
  })

  // Last in the file: this one deliberately ends with the store torn down.
  it('waits for the new session instead of the login screen when this browser asked for the 4401', async () => {
    await useApp.getState().init()
    useApp.setState({ machines: [alpha, beta], activeMachineId: alpha.machineId })
    vi.mocked(toast.error).mockClear()

    // Switching "Require login" on: the server closes this socket the moment
    // the setting lands, and adoptSession is already on its way with the
    // session that replaces it.
    useApp.getState().setReauthPending(true)
    wsClient.onUnauthorized?.('login required')

    expect(useApp.getState().machines).toHaveLength(2)
    expect(useApp.getState().activeMachineId).toBe(alpha.machineId)
    expect(toast.error).not.toHaveBeenCalled()

    // A 4401 nobody asked for still means what it always did.
    useApp.getState().setReauthPending(false)
    wsClient.onUnauthorized?.('session expired')

    expect(useApp.getState().machines).toEqual([])
    expect(useApp.getState().activeMachineId).toBeNull()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('session expired'))
  })
})
