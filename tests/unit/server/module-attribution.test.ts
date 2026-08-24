import { describe, expect, it } from 'vitest'
import {
  currentModuleAttribution,
  runAsModule
} from '../../../server/services/module-attribution'

/**
 * What server/index.ts's unhandledRejection handler relies on: a promise
 * created anywhere inside a module entry point still knows which module it
 * belongs to by the time it settles. The handler itself cannot be exercised
 * here - vitest treats a genuinely unhandled rejection as a failing test, by
 * design - but the propagation these tests pin is the entire mechanism: the
 * handler only calls currentModuleAttribution().
 */
describe('module task attribution', () => {
  it('labels the entry point itself, and nothing outside it', () => {
    runAsModule('gpu on m1', () => {
      expect(currentModuleAttribution()).toBe('gpu on m1')
    })
    expect(currentModuleAttribution()).toBeUndefined()
  })

  it('follows a promise chain past the entry point returning', async () => {
    let seen: string | undefined
    const done = runAsModule('disk on m2', () =>
      Promise.resolve()
        .then(() => new Promise((resolve) => setTimeout(resolve, 5)))
        .then(() => {
          seen = currentModuleAttribution()
        })
    )
    // The entry point has returned; the label must not leak onto host code.
    expect(currentModuleAttribution()).toBeUndefined()
    await done
    expect(seen).toBe('disk on m2')
  })

  it('keeps two modules apart when their work interleaves', async () => {
    const seen: string[] = []
    const tick = (label: string, ms: number): Promise<void> =>
      runAsModule(label, () =>
        new Promise<void>((resolve) => setTimeout(resolve, ms)).then(() => {
          seen.push(currentModuleAttribution() ?? '?')
        })
      )
    await Promise.all([tick('network on m1', 10), tick('sensors on m1', 2)])
    expect(seen.sort()).toEqual(['network on m1', 'sensors on m1'])
  })

  it('hands the entry point return value through unchanged', () => {
    expect(runAsModule('x on y', () => 41 + 1)).toBe(42)
  })
})
