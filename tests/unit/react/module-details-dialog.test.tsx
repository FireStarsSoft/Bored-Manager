// @vitest-environment jsdom

/**
 * The module list is pushed to every browser on every module change, so it no
 * longer carries each module's README and CHANGELOG - hundreds of KB of text
 * for a dialog nobody had open. This is the other half of that: the dialog
 * fetches the documentation for the one module being looked at.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModuleDescriptor } from '@shared/modules'
import { ModuleDetailsDialog } from '@/tabs/settings/module-catalog'

const docs = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api', () => ({ api: { modules: { docs } } }))

function descriptor(): ModuleDescriptor {
  return {
    manifest: {
      apiVersion: 2,
      id: 'gpu',
      name: 'GPU',
      version: '2.3.5',
      description: 'Graphics cards',
      author: 'Tests'
    } as ModuleDescriptor['manifest'],
    state: {
      id: 'gpu',
      enabled: true,
      version: '2.3.5',
      hash: 'abc',
      source: 'default',
      installedAt: 0,
      updatedAt: 0
    },
    integrity: 'ok'
  }
}

afterEach(() => {
  cleanup()
  docs.mockReset()
})

describe('the module Details dialog', () => {
  it('asks the server for that module\'s documentation when it opens', async () => {
    let resolve!: (value: { readme: string }) => void
    docs.mockReturnValue(
      new Promise<{ readme: string }>((r) => {
        resolve = r
      })
    )

    render(<ModuleDetailsDialog module={descriptor()} onClose={() => {}} />)

    expect(docs).toHaveBeenCalledWith('gpu')
    expect(screen.getByText('Loading...')).toBeInTheDocument()

    resolve({ readme: '# GPU module' })
    await waitFor(() => expect(screen.getByText('# GPU module')).toBeInTheDocument())
  })

  it('says why when the documentation could not be read, instead of showing an empty file', async () => {
    docs.mockRejectedValue(new Error('gpu is not installed'))

    render(<ModuleDetailsDialog module={descriptor()} onClose={() => {}} />)

    await waitFor(() =>
      expect(screen.getByText(/Could not read README.md: gpu is not installed/)).toBeInTheDocument()
    )
  })

  it('fetches nothing while it is closed', () => {
    render(<ModuleDetailsDialog module={null} onClose={() => {}} />)
    expect(docs).not.toHaveBeenCalled()
  })
})
