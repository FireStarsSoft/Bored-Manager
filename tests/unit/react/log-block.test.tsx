// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogBlock } from '@shared/module-ui'

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
  // jsdom does not implement Element.scrollTo - the log view calls it on every
  // line append to keep the tail in view, which would otherwise throw.
  Object.defineProperty(window.HTMLElement.prototype, 'scrollTo', {
    configurable: true,
    value: () => {}
  })
})

const modulesMocks = vi.hoisted(() => ({
  moduleCallOn: vi.fn(async () => ({ ok: true })),
  // A tiny stand-in for the real machine-scoped subscription registry: each
  // `moduleOn` call is filtered against the machineId captured at call time,
  // exactly like the real one filters payload.machineId against it.
  subs: [] as Array<{ moduleId: string; event: string; machineId?: string; cb: (payload: unknown) => void }>,
  moduleOn: vi.fn(
    (moduleId: string, event: string, cb: (payload: unknown) => void, machineId?: string) => {
      const sub = { moduleId, event, machineId, cb }
      modulesMocks.subs.push(sub)
      return () => {
        modulesMocks.subs = modulesMocks.subs.filter((s) => s !== sub)
      }
    }
  )
}))

vi.mock('@/lib/modules', () => ({
  moduleCallOn: modulesMocks.moduleCallOn,
  moduleOn: modulesMocks.moduleOn
}))

const callActionOn = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock('../../../src/modules/action-runner', () => ({ callActionOn }))

const apiMocks = vi.hoisted(() => ({
  logsStart: vi.fn(async () => ({ ok: true })),
  logsStop: vi.fn(async () => undefined)
}))

vi.mock('../../../src/lib/api', () => ({
  api: { modules: { logsStart: apiMocks.logsStart, logsStop: apiMocks.logsStop } }
}))

import { LogBlockView } from '../../../src/modules/blocks/LogBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'
import { TooltipProvider } from '../../../src/components/ui/tooltip'

/** Delivers a payload to every live subscription on the given module/event, mirroring the bus. */
function emit(moduleId: string, event: string, machineId: string, data: unknown): void {
  for (const sub of modulesMocks.subs) {
    if (sub.moduleId === moduleId && sub.event === event && sub.machineId === machineId) sub.cb(data)
  }
}

const block: LogBlock = {
  type: 'log',
  event: 'lines',
  startMethod: 'start',
  stopMethod: 'stop'
}

/** GPU's autocap-log / container's install-log shape: nothing to release, so the old direct-call path stays in use. */
const startOnlyBlock: LogBlock = {
  type: 'log',
  event: 'lines',
  startMethod: 'start'
}

function ctxFor(machineId: string, visible = true): BlockCtx {
  return { moduleId: 'probe', machineId, visible, windowSec: 60, compact: false }
}

beforeEach(() => {
  modulesMocks.moduleCallOn.mockClear()
  modulesMocks.moduleOn.mockClear()
  modulesMocks.subs = []
  callActionOn.mockClear()
  apiMocks.logsStart.mockClear()
  apiMocks.logsStop.mockClear()
})

afterEach(() => cleanup())

describe('LogBlockView machine-scoped streams', () => {
  it('starts against the ctx machine, and a machine switch stops the old one and starts the new one', async () => {
    const { rerender } = render(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )

    await waitFor(() => expect(apiMocks.logsStart).toHaveBeenCalledWith('a', 'probe', 'start', 'stop', []))
    expect(modulesMocks.moduleOn).toHaveBeenCalledWith('probe', 'lines', expect.any(Function), 'a')

    rerender(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('b')} />
      </TooltipProvider>
    )

    // Cleanup stopped the stream on the OLD machine ('a'), not the new one.
    await waitFor(() =>
      expect(apiMocks.logsStop).toHaveBeenCalledWith('a', 'probe', 'stop', [])
    )
    // And a fresh stream was started on the NEW machine ('b').
    await waitFor(() => expect(apiMocks.logsStart).toHaveBeenCalledWith('b', 'probe', 'start', 'stop', []))
  })

  it('drops a payload tagged with the old machine after switching, instead of appending it', async () => {
    const { rerender } = render(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )
    await waitFor(() => expect(modulesMocks.moduleOn).toHaveBeenCalledWith('probe', 'lines', expect.any(Function), 'a'))

    rerender(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('b')} />
      </TooltipProvider>
    )
    await waitFor(() => expect(modulesMocks.moduleOn).toHaveBeenCalledWith('probe', 'lines', expect.any(Function), 'b'))

    // A payload still tagged with the old machine 'a' must not reach the new
    // ('b') subscription's callback - it has nothing registered for 'a' any more.
    emit('probe', 'lines', 'a', 'stale line from old machine')
    expect(screen.queryByText(/stale line from old machine/)).toBeNull()

    // A payload correctly tagged with the live machine 'b' does get appended.
    emit('probe', 'lines', 'b', 'fresh line from new machine')
    await waitFor(() => expect(screen.getByText(/fresh line from new machine/)).toBeTruthy())
  })
})

describe('LogBlockView timestamped lines', () => {
  it('prefixes a {t, text} payload with a client-formatted time instead of the raw text alone', async () => {
    const epoch = Date.UTC(2026, 0, 15, 13, 45, 30)
    render(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )
    await waitFor(() => expect(modulesMocks.moduleOn).toHaveBeenCalledWith('probe', 'lines', expect.any(Function), 'a'))

    emit('probe', 'lines', 'a', { t: epoch, text: 'cap resumed' })
    await waitFor(() => {
      expect(document.querySelector('pre')?.textContent).toContain(
        `${new Date(epoch).toLocaleTimeString()} - cap resumed`
      )
    })
  })

  it('renders a backlog replay - an array of {t, text} - as one formatted line per entry', async () => {
    const t1 = Date.UTC(2026, 0, 15, 13, 0, 0)
    const t2 = Date.UTC(2026, 0, 15, 13, 1, 0)
    render(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )
    await waitFor(() => expect(modulesMocks.moduleOn).toHaveBeenCalledWith('probe', 'lines', expect.any(Function), 'a'))

    emit('probe', 'lines', 'a', [
      { t: t1, text: 'first' },
      { t: t2, text: 'second' }
    ])
    await waitFor(() => {
      const text = document.querySelector('pre')?.textContent ?? ''
      expect(text).toContain(`${new Date(t1).toLocaleTimeString()} - first`)
      expect(text).toContain(`${new Date(t2).toLocaleTimeString()} - second`)
    })
  })
})

describe('LogBlockView visibility gating', () => {
  it('does not start the stream while ctx.visible is false, and starts it once visible flips true', async () => {
    const { rerender } = render(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a', false)} />
      </TooltipProvider>
    )

    // Nothing to flush: the effect returns before calling either start path.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(apiMocks.logsStart).not.toHaveBeenCalled()
    expect(modulesMocks.moduleOn).not.toHaveBeenCalled()

    rerender(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a', true)} />
      </TooltipProvider>
    )
    await waitFor(() => expect(apiMocks.logsStart).toHaveBeenCalledWith('a', 'probe', 'start', 'stop', []))
  })

  it('stops a running stream when a visible page/drawer goes invisible, without waiting for unmount', async () => {
    const { rerender } = render(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a', true)} />
      </TooltipProvider>
    )
    await waitFor(() => expect(apiMocks.logsStart).toHaveBeenCalledWith('a', 'probe', 'start', 'stop', []))

    rerender(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a', false)} />
      </TooltipProvider>
    )
    await waitFor(() => expect(apiMocks.logsStop).toHaveBeenCalledWith('a', 'probe', 'stop', []))
  })
})

describe('LogBlockView stream ownership routing', () => {
  it('routes start and stop through api.modules.logsStart/logsStop when the block declares both methods', async () => {
    const { unmount } = render(
      <TooltipProvider>
        <LogBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )
    await waitFor(() => expect(apiMocks.logsStart).toHaveBeenCalledWith('a', 'probe', 'start', 'stop', []))
    expect(callActionOn).not.toHaveBeenCalled()

    unmount()
    await waitFor(() => expect(apiMocks.logsStop).toHaveBeenCalledWith('a', 'probe', 'stop', []))
    expect(modulesMocks.moduleCallOn).not.toHaveBeenCalled()
  })

  it('falls back to the plain callActionOn/moduleCallOn path when only startMethod is declared', async () => {
    const { unmount } = render(
      <TooltipProvider>
        <LogBlockView block={startOnlyBlock} ctx={ctxFor('a')} />
      </TooltipProvider>
    )
    await waitFor(() => expect(callActionOn).toHaveBeenCalledWith('a', 'probe', 'start', []))
    expect(apiMocks.logsStart).not.toHaveBeenCalled()

    unmount()
    // No stopMethod at all, so there is nothing to release on either path.
    expect(modulesMocks.moduleCallOn).not.toHaveBeenCalled()
    expect(apiMocks.logsStop).not.toHaveBeenCalled()
  })
})
