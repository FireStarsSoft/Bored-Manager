import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModuleSpecsEntry } from '@shared/module-ui'

/**
 * gap-update#13: useModuleSpecs.refresh() used to swallow a failed
 * `modules:specs` fetch inside a bare `catch {}`, so nothing downstream ever
 * learned it happened - a first boot whose fetch failed left the sidebar
 * empty with no error and no way to retry. It now rejects instead; keeping
 * the previous list on failure is still its job, surfacing the failure is
 * src/state/store.ts's (see refreshModuleSpecs there).
 */

const mocks = vi.hoisted(() => ({ specs: vi.fn() }))

vi.mock('@/lib/api', () => ({ api: { modules: { specs: mocks.specs } } }))

import { useModuleSpecs } from '../../../src/lib/module-registry'

function entry(id: string): ModuleSpecsEntry {
  return {
    id,
    manifest: {
      apiVersion: 2,
      id,
      name: id,
      version: '1.0.0',
      description: '',
      author: 'test',
      entries: { main: 'main/index.ts' }
    },
    pages: {},
    widgets: {},
    pageProblems: {},
    widgetProblems: {}
  }
}

describe('useModuleSpecs.refresh', () => {
  beforeEach(() => {
    mocks.specs.mockReset()
    useModuleSpecs.setState({ list: [] })
  })

  it('replaces the list on success', async () => {
    mocks.specs.mockResolvedValue([entry('disk')])

    await useModuleSpecs.getState().refresh()

    expect(useModuleSpecs.getState().list).toEqual([entry('disk')])
  })

  it('rejects on failure instead of swallowing it, keeping the previous list', async () => {
    mocks.specs.mockResolvedValue([entry('disk')])
    await useModuleSpecs.getState().refresh()

    mocks.specs.mockRejectedValue(new Error('network down'))

    await expect(useModuleSpecs.getState().refresh()).rejects.toThrow('network down')
    expect(useModuleSpecs.getState().list).toEqual([entry('disk')])
  })

  it('drops a stale reply once a newer refresh has already started', async () => {
    let resolveFirst: (value: ModuleSpecsEntry[]) => void = () => {}
    mocks.specs.mockImplementationOnce(
      () =>
        new Promise<ModuleSpecsEntry[]>((resolve) => {
          resolveFirst = resolve
        })
    )
    const first = useModuleSpecs.getState().refresh()

    mocks.specs.mockResolvedValueOnce([entry('gpu')])
    await useModuleSpecs.getState().refresh()

    resolveFirst([entry('disk')])
    await first

    expect(useModuleSpecs.getState().list).toEqual([entry('gpu')])
  })
})
