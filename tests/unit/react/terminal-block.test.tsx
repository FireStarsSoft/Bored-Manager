// @vitest-environment jsdom
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalBlock } from '@shared/module-ui'
import type { TerminalInfo } from '@shared/types'

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
})

const terminalsMocks = vi.hoisted(() => ({
  createTargetTerminal: vi.fn()
}))

vi.mock('@/lib/terminals', () => ({
  createTargetTerminal: terminalsMocks.createTargetTerminal
}))

const apiMocks = vi.hoisted(() => {
  let exitListener: ((p: { id: string }) => void) | null = null
  return {
    dispose: vi.fn(async () => undefined),
    onExit: vi.fn((cb: (p: { id: string }) => void) => {
      exitListener = cb
      return () => {
        exitListener = null
      }
    }),
    fireExit: (p: { id: string }) => exitListener?.(p),
    getExitListener: () => exitListener
  }
})

vi.mock('@/lib/api', () => ({
  api: {
    terminals: {
      dispose: apiMocks.dispose,
      onExit: apiMocks.onExit
    }
  }
}))

vi.mock('@/components/TerminalView', () => ({
  TerminalView: ({ terminalId }: { terminalId: string }) => <div data-testid="terminal-view">{terminalId}</div>
}))

// A fake, minimal Zustand-like store: enough surface for TerminalBlockView
// (showNotice / machines / openBlockTerminals / setBlockTerminal) without
// pulling in the real store.ts, which wires up ws-client, module-bus, and
// module-registry side effects at import time.
const storeMocks = vi.hoisted(() => {
  type Entry = { terminalId: string; machineId: string }
  interface FakeState {
    openBlockTerminals: Record<string, Entry>
    machines: Array<{ machineId: string; label?: string; host?: string }>
    showNotice: (kind: 'error' | 'info', text: string) => void
    noticeError: (err: unknown) => void
    setBlockTerminal: (key: string, value: Entry | null) => void
  }
  let state: FakeState
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((l) => l())
  const setBlockTerminal = (key: string, value: Entry | null) => {
    const next = { ...state.openBlockTerminals }
    if (value) next[key] = value
    else delete next[key]
    state = { ...state, openBlockTerminals: next }
    notify()
  }
  state = {
    openBlockTerminals: {},
    machines: [],
    showNotice: vi.fn(),
    noticeError: vi.fn(),
    setBlockTerminal
  }
  return { getListeners: () => listeners, getState: () => state, setState: (patch: Partial<FakeState>) => {
    state = { ...state, ...patch }
    notify()
  } }
})

vi.mock('@/state/store', () => {
  function useApp<T>(selector: (s: ReturnType<typeof storeMocks.getState>) => T): T {
    const [, force] = React.useState(0)
    React.useEffect(() => {
      const listener = () => force((n) => n + 1)
      storeMocks.getListeners().add(listener)
      return () => {
        storeMocks.getListeners().delete(listener)
      }
    }, [])
    return selector(storeMocks.getState())
  }
  return { useApp }
})

import { TerminalBlockView } from '../../../src/modules/blocks/TerminalBlock'
import { TooltipProvider } from '../../../src/components/ui/tooltip'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

const block: TerminalBlock = {
  type: 'terminal',
  label: 'Open shell',
  commandTemplate: 'echo {{name}}'
}

function ctxFor(machineId: string | null, scope: unknown = { name: 'row-1' }): BlockCtx {
  return { moduleId: 'probe', machineId, visible: true, windowSec: 60, compact: false, scope }
}

beforeEach(() => {
  terminalsMocks.createTargetTerminal.mockReset()
  apiMocks.dispose.mockClear()
  apiMocks.onExit.mockClear()
  storeMocks.setState({ openBlockTerminals: {}, machines: [] })
})

afterEach(() => cleanup())

describe('TerminalBlockView', () => {
  it('reports a refused request and lets the button be used again', async () => {
    const noticeError = vi.fn()
    storeMocks.setState({ noticeError })
    const refused = new Error('refused')
    terminalsMocks.createTargetTerminal.mockRejectedValue(refused)

    render(
      <TooltipProvider>
        <TerminalBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )
    const button = screen.getByRole<HTMLButtonElement>('button', { name: /Open shell/ })
    fireEvent.click(button)

    await waitFor(() => expect(noticeError).toHaveBeenCalledWith(refused))
    await waitFor(() => expect(button.disabled).toBe(false))
  })

  it('opens a terminal against the store entry and shows a placeholder once ctx.machineId no longer matches it', async () => {
    const info: TerminalInfo = { id: 't1', machineId: 'a', title: 'x', preset: 'custom' } as TerminalInfo
    terminalsMocks.createTargetTerminal.mockResolvedValue({ ok: true, info })

    const { rerender } = render(
      <TooltipProvider>
        <TerminalBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: /Open shell/ }))

    await waitFor(() => expect(screen.getByTestId('terminal-view')).toBeTruthy())
    expect(screen.getByTestId('terminal-view').textContent).toBe('t1')

    rerender(
      <TooltipProvider>
        <TerminalBlockView block={block} ctx={ctxFor('b')} />
      </TooltipProvider>
    )

    expect(screen.queryByTestId('terminal-view')).toBeNull()
    expect(screen.getByText(/Shell belongs to/)).toBeTruthy()
  })

  it('reverts to the open-shell button once its store entry is cleared (as the store does when the PTY exits elsewhere)', async () => {
    // The component itself no longer subscribes to terminals.onExit - that
    // moved to the store's own global subscription (store.ts), since a
    // drawer-scoped terminal block is not mounted while its drawer is closed
    // or its machine is not active, and a PTY can die during exactly that
    // window. This proves the component's half: it reverts once the entry is
    // gone, however that happens. The store's half is covered separately in
    // tests/unit/react/store-machines.test.ts.
    const info: TerminalInfo = { id: 't1', machineId: 'a', title: 'x', preset: 'custom' } as TerminalInfo
    terminalsMocks.createTargetTerminal.mockResolvedValue({ ok: true, info })

    render(
      <TooltipProvider>
        <TerminalBlockView block={block} ctx={ctxFor('a')} />
      </TooltipProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: /Open shell/ }))
    await waitFor(() => expect(screen.getByTestId('terminal-view')).toBeTruthy())

    const key = `probe:${block.commandTemplate}:${JSON.stringify({ name: 'row-1' })}`
    act(() => {
      storeMocks.getState().setBlockTerminal(key, null)
    })

    expect(screen.queryByTestId('terminal-view')).toBeNull()
    expect(screen.getByRole('button', { name: /Open shell/ })).toBeTruthy()
  })
})
