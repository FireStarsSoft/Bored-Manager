// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckFormBlock } from '@shared/module-ui'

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

const invoke = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, token: 'tok1', findings: [{ level: 'pass', label: 'ok' }] }))
)

vi.mock('@/lib/modules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/modules')>('@/lib/modules')
  return { ...actual, moduleCall: invoke }
})

import { CheckFormBlockView } from '../../../src/modules/blocks/CheckFormBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

const block: CheckFormBlock = {
  type: 'checkForm',
  fields: [{ key: 'name', label: 'Name', input: 'text' }],
  checkMethod: 'checkThing',
  applyMethod: 'applyThing'
}

const baseCtx: BlockCtx = { moduleId: 'probe', machineId: 'a', visible: true, windowSec: 60, compact: false }

beforeEach(() => invoke.mockClear())
afterEach(() => cleanup())

describe('CheckFormBlockView machine switch', () => {
  it('discards a check report and disables apply when the active machine changes', async () => {
    const { rerender } = render(<CheckFormBlockView block={block} ctx={baseCtx} />)

    fireEvent.click(screen.getByRole('button', { name: block.checkLabel ?? 'Check' }))

    await screen.findByText('Ready to apply')
    const applyButton = screen.getByRole('button', { name: block.applyLabel ?? 'Confirm and apply' })
    expect(applyButton).toBeEnabled()

    rerender(<CheckFormBlockView block={block} ctx={{ ...baseCtx, machineId: 'b' }} />)

    expect(screen.queryByText('Ready to apply')).toBeNull()
    expect(screen.getByRole('button', { name: block.applyLabel ?? 'Confirm and apply' })).toBeDisabled()
  })
})
