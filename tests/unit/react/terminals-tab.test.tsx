// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createTargetTerminal: vi.fn(),
  state: {
    terminals: [] as Array<{ id: string; title: string }>,
    refreshTerminals: vi.fn(async () => undefined),
    showNotice: vi.fn(),
    noticeError: vi.fn()
  }
}))

vi.mock('@/lib/terminals', () => ({ createTargetTerminal: mocks.createTargetTerminal }))
vi.mock('@/lib/api', () => ({ api: { terminals: { dispose: vi.fn(async () => undefined) } } }))
vi.mock('@/components/TerminalView', () => ({ TerminalView: () => null }))
vi.mock('@/state/store', () => ({
  useApp: <T,>(selector: (s: typeof mocks.state) => T): T => selector(mocks.state)
}))

import { TerminalsTab } from '../../../src/tabs/TerminalsTab'
import { TooltipProvider } from '../../../src/components/ui/tooltip'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.state.terminals = []
})
afterEach(() => cleanup())

describe('TerminalsTab', () => {
  it.each([
    ['Shell', 'shell'],
    ['watch nvidia-smi', 'nvidia-smi'],
    ['glances', 'glances'],
    ['lazydocker', 'lazydocker']
  ])('opens the %s preset without a command of its own', async (label, preset) => {
    mocks.createTargetTerminal.mockResolvedValue({ ok: true, info: { id: 'term-1' } })
    render(<TerminalsTab active={false} />)
    fireEvent.click(screen.getByRole('button', { name: label }))

    await waitFor(() => expect(mocks.state.refreshTerminals).toHaveBeenCalledTimes(1))
    expect(mocks.createTargetTerminal).toHaveBeenCalledWith(preset, 100, 30, undefined)
    expect(mocks.state.noticeError).not.toHaveBeenCalled()
  })

  it('shows the terminal it has just opened, not the one that was selected', async () => {
    const before = { id: 'term-0', title: 'first' }
    const opened = { id: 'term-1', title: 'second' }
    mocks.state.terminals = [before]
    mocks.state.refreshTerminals.mockImplementationOnce(async () => {
      mocks.state.terminals = [before, opened]
    })
    mocks.createTargetTerminal.mockResolvedValue({ ok: true, info: opened })
    render(<TerminalsTab active={false} />, { wrapper: TooltipProvider })
    fireEvent.click(screen.getByRole('button', { name: 'Shell' }))

    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'second' }).getAttribute('aria-selected')).toBe('true')
    )
    // The strip is as tall as its tabs: the component's own fixed height is overridden.
    expect(screen.getByRole('tablist').classList.contains('group-data-horizontal/tabs:h-8')).toBe(false)
  })

  it('says why when the server refuses the request', async () => {
    const refused = new Error('refused')
    mocks.createTargetTerminal.mockRejectedValue(refused)
    render(<TerminalsTab active={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Shell' }))

    await waitFor(() => expect(mocks.state.noticeError).toHaveBeenCalledWith(refused))
  })

  it('says why when the terminal could not be opened', async () => {
    mocks.createTargetTerminal.mockResolvedValue({ ok: false, error: 'No active machine' })
    render(<TerminalsTab active={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Shell' }))

    await waitFor(() => expect(mocks.state.showNotice).toHaveBeenCalledWith('error', 'No active machine'))
  })
})
