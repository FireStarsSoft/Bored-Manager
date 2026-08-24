// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckFormBlock, FormBlock } from '@shared/module-ui'
import type { ModuleManifest } from '@shared/modules'

vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  })
})

const invoke = vi.hoisted(() => vi.fn(async () => ({ ok: true })))

vi.mock('@/lib/modules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/modules')>('@/lib/modules')
  return { ...actual, moduleCall: invoke }
})

import { useModuleSpecs } from '../../../src/lib/module-registry'
import { clearModuleBus, pushLatest } from '../../../src/lib/module-bus'
import { FormBlockView } from '../../../src/modules/blocks/FormBlock'
import { CheckFormBlockView } from '../../../src/modules/blocks/CheckFormBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

/**
 * modules-gpu-container#10: the GPU module's "Auto power cap" form is the only
 * way to change the watcher's interval and trigger, and it opened on the
 * spec's defaults however the watcher was actually configured - so "Save
 * schedule" quietly put a 60-second check back to 10 seconds. `initialFrom`
 * lets a field start from a live source (here the module's own `autocap`
 * stream) without taking the field back off whoever is typing in it.
 */

const manifest = {
  apiVersion: 2,
  id: 'probe',
  name: 'Probe',
  version: '1.0.0',
  description: 'Test module.',
  author: 'tests',
  entries: { main: 'main/index.ts' },
  methods: ['save', 'check'],
  streams: [{ event: 'autocap', kind: 'latest' }]
} as ModuleManifest

const ctx: BlockCtx = { moduleId: 'probe', visible: true, windowSec: 60, compact: false }

const form: FormBlock = {
  type: 'form',
  fields: [
    {
      key: 'intervalSec',
      label: 'Check interval',
      input: 'text',
      initial: '10',
      initialFrom: { kind: 'stream', event: 'autocap', path: 'intervalSec' }
    },
    { key: 'note', label: 'Note', input: 'text' }
  ],
  submit: { label: 'Save schedule', method: 'save' }
}

beforeEach(() => {
  clearModuleBus()
  invoke.mockClear()
  useModuleSpecs.setState({
    list: [{ id: 'probe', manifest, pages: {}, widgets: {}, pageProblems: {}, widgetProblems: {} }]
  })
})

afterEach(() => cleanup())

describe('a form field that starts from a source', () => {
  it('fills in from the first value the source produces, and submits it unchanged', async () => {
    render(<FormBlockView block={form} ctx={ctx} />)
    const input = screen.getByLabelText('Check interval') as HTMLInputElement
    // Nothing has answered yet, so the spec's own default is what shows.
    expect(input.value).toBe('10')

    act(() => pushLatest('probe', 'autocap', { intervalSec: 60, trigger: 'gpu' }))

    await waitFor(() => expect(input.value).toBe('60'))
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }))
    await waitFor(() => expect(invoke).toHaveBeenCalled())
    // `form` sends its values positionally, one argument per field.
    expect(invoke).toHaveBeenCalledWith('probe', 'save', '60', '')
  })

  it('leaves the field alone once it has been filled in, however often the source ticks', async () => {
    render(<FormBlockView block={form} ctx={ctx} />)
    const input = screen.getByLabelText('Check interval') as HTMLInputElement
    act(() => pushLatest('probe', 'autocap', { intervalSec: 60 }))
    await waitFor(() => expect(input.value).toBe('60'))

    fireEvent.change(input, { target: { value: '120' } })
    act(() => pushLatest('probe', 'autocap', { intervalSec: 60 }))
    act(() => pushLatest('probe', 'autocap', { intervalSec: 30 }))

    // The next tick of a two-second stream must not take the field back off
    // the person editing it.
    await waitFor(() => expect(input.value).toBe('120'))
    expect(input.value).toBe('120')
  })

  it('works the same way in a checkForm, whose values go through a check first', async () => {
    const checkForm: CheckFormBlock = {
      type: 'checkForm',
      fields: [
        {
          key: 'intervalSec',
          label: 'Check interval',
          input: 'text',
          initial: '10',
          initialFrom: { kind: 'stream', event: 'autocap', path: 'intervalSec' }
        }
      ],
      checkMethod: 'check',
      applyMethod: 'save',
      checkLabel: 'Check',
      applyLabel: 'Apply'
    }
    render(<CheckFormBlockView block={checkForm} ctx={ctx} />)
    const input = screen.getByLabelText('Check interval') as HTMLInputElement

    act(() => pushLatest('probe', 'autocap', { intervalSec: 45 }))

    await waitFor(() => expect(input.value).toBe('45'))
  })
})
