// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { FormField } from '@shared/module-ui'

// form-fields pulls in the store through binding.ts, which reads matchMedia
// while it is being imported.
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

import {
  coerceFormValues,
  initialFieldState,
  positionalFormValues
} from '@/modules/blocks/form-fields'

/**
 * What a form actually sends is a contract every module depends on, and the
 * `number` case was wrong in a way no module could work around: an untouched
 * field arrived as `0`, which is indistinguishable from a 0 somebody typed.
 * Forms whose help text said "leave a field empty to keep what is there" were
 * therefore unusable - every empty field failed the module's bounds check.
 */

const fields: FormField[] = [
  { key: 'name', label: 'Name', input: 'text' },
  { key: 'watches', label: 'Watches', input: 'number' },
  { key: 'instances', label: 'Instances', input: 'number' },
  { key: 'strict', label: 'Strict', input: 'checkbox' }
]

describe('form values sent to a module', () => {
  it('sends an untouched number field as empty, not as zero', () => {
    const state = initialFieldState(fields, undefined)
    state['watches'] = '65536'

    expect(coerceFormValues(fields, state)).toEqual({
      name: '',
      watches: 65536,
      instances: '',
      strict: false
    })
  })

  it('keeps a real zero a number', () => {
    const state = initialFieldState(fields, undefined)
    state['watches'] = '0'

    expect(coerceFormValues(fields, state)['watches']).toBe(0)
  })

  it('sends whitespace as empty rather than NaN', () => {
    const state = initialFieldState(fields, undefined)
    state['watches'] = '   '

    expect(coerceFormValues(fields, state)['watches']).toBe('')
  })

  it('sends a non-numeric entry through as NaN so the module can reject it', () => {
    // Browsers keep `type=number` clean, but a module has to cope either way -
    // and NaN is at least distinguishable from "not provided".
    const state = initialFieldState(fields, undefined)
    state['watches'] = 'abc'

    expect(coerceFormValues(fields, state)['watches']).toBeNaN()
  })

  it('keeps positional submits in field order', () => {
    const state = initialFieldState(fields, undefined)
    state['name'] = 'web'
    state['instances'] = '4'
    state['strict'] = true

    expect(positionalFormValues(fields, state)).toEqual(['web', '', 4, true])
  })

  it('starts a field from the open row, then the spec, then empty', () => {
    const withInitial: FormField[] = [
      { key: 'idleCap', label: 'Idle cap', input: 'number', initialFromScope: 'powerMin' },
      { key: 'runningCap', label: 'Running cap', input: 'number', initial: 250 },
      { key: 'note', label: 'Note', input: 'text' }
    ]

    expect(initialFieldState(withInitial, { powerMin: 100 })).toEqual({
      idleCap: '100',
      runningCap: '250',
      note: ''
    })
  })
})
