// @vitest-environment jsdom

/**
 * Where the one install panel goes.
 *
 * The installer names the module an operation is about as soon as it knows it
 * - the row whose Update button was pressed, then the id in the staged
 * manifest - so Settings can put the progress bar and the console under that
 * row rather than at the foot of a card the user has scrolled past. Two things
 * have to hold: exactly one panel exists, and it is next to the module it is
 * about (ModulesCard.tsx, shared/modules.ts ModuleInstallState.moduleId).
 */

import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModuleDescriptor, ModuleInstallState, ModuleListing } from '@shared/modules'
import { ModulesCard } from '@/tabs/settings/ModulesCard'

const gpu: ModuleDescriptor = {
  manifest: {
    apiVersion: 2,
    id: 'gpu',
    name: 'GPU',
    version: '2.3.6',
    description: 'Graphics cards',
    author: 'Bored Manager',
    entries: { main: 'main/index.ts' }
  },
  state: {
    id: 'gpu',
    enabled: true,
    version: '2.3.6',
    hash: 'abc',
    source: 'url',
    repo: 'FireStarsSoft/Bored-Manager-GPU',
    installedAt: 1,
    updatedAt: 1
  },
  integrity: 'ok'
} as ModuleDescriptor

const bmcListing: ModuleListing = {
  id: 'bmc',
  name: 'BMC',
  description: 'Baseboard controllers',
  author: 'Bored Manager',
  origin: 'official',
  repo: 'FireStarsSoft/Bored-Manager-BMC',
  check: {
    id: 'bmc',
    repo: 'FireStarsSoft/Bored-Manager-BMC',
    latestVersion: '1.0.8',
    installedVersion: null,
    fromRelease: true,
    action: 'install',
    checkedAt: 1
  }
}

const mocks = vi.hoisted(() => ({
  installState: vi.fn(),
  onInstallState: vi.fn(() => () => {}),
  directory: vi.fn()
}))

vi.mock('@/state/store', () => ({
  useApp: (selector: (state: unknown) => unknown) =>
    selector({
      modules: [gpu],
      setModules: vi.fn(),
      showNotice: vi.fn(),
      noticeError: vi.fn()
    })
}))

vi.mock('@/lib/api', () => ({
  api: {
    modules: {
      installState: mocks.installState,
      onInstallState: mocks.onInstallState,
      directory: mocks.directory,
      docs: vi.fn(),
      recover: vi.fn(),
      discardTransaction: vi.fn(),
      catalogRefresh: vi.fn(),
      updatesRefresh: vi.fn(),
      checkUrl: vi.fn(),
      checkFile: vi.fn(),
      install: vi.fn(),
      uninstall: vi.fn(),
      reload: vi.fn(),
      verify: vi.fn(),
      setEnabled: vi.fn()
    },
    app: { info: vi.fn(async () => ({ version: '0.4.2' })) }
  }
}))

const inspecting = (moduleId?: string): ModuleInstallState => ({
  phase: 'ready',
  moduleId,
  log: ['resolving FireStarsSoft/Bored-Manager-GPU ...', 'graded gpu@2.3.7: 9 passed'],
  validation: {
    status: 'pass',
    kind: 'upgrade',
    moduleId: 'gpu',
    moduleName: 'GPU',
    newVersion: '2.3.7',
    installedVersion: '2.3.6',
    overwritesDefault: false,
    checks: [{ id: 'manifest', level: 'pass', label: 'The manifest is valid' }]
  }
})

const consoles = (): Element[] =>
  Array.from(document.querySelectorAll('[data-slot="module-install-console"]'))

const thePanel = (): HTMLElement => {
  const found = consoles()
  if (found.length !== 1) throw new Error(`expected one panel, found ${found.length}`)
  return found[0] as HTMLElement
}

/** An installed module's row, and a row in the Official & catalog list below. */
const installedRow = (id: string): HTMLElement => {
  const el = document.querySelector(`[data-module-row="${id}"]`)
  if (!el) throw new Error(`no installed row for ${id}`)
  return el as HTMLElement
}
const listingRow = (id: string): HTMLElement => {
  const el = document.querySelector(`[data-listing-row="${id}"]`)
  if (!el) throw new Error(`no listing row for ${id}`)
  return el as HTMLElement
}

describe('the install panel in Settings > Modules', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.onInstallState.mockReturnValue(() => {})
    mocks.directory.mockResolvedValue({
      listings: [bmcListing],
      catalog: { sourceRepo: '', sourceUrl: '', fetchedAt: 0, stale: false },
      checkedAt: 1,
      checksStale: false
    })
  })

  afterEach(cleanup)

  it('sits inside the row of the module it is about', async () => {
    mocks.installState.mockResolvedValue(inspecting('gpu'))
    render(<ModulesCard />)

    await waitFor(() => expect(consoles()).toHaveLength(1))
    expect(installedRow('gpu')).toContainElement(thePanel())
    expect(listingRow('bmc')).not.toContainElement(thePanel())
  })

  it('falls back to the foot of the card when no row claims it', async () => {
    // What the manual URL box and a just-picked file produce: no module id yet.
    mocks.installState.mockResolvedValue(inspecting(undefined))
    render(<ModulesCard />)

    await waitFor(() => expect(consoles()).toHaveLength(1))
    expect(installedRow('gpu')).not.toContainElement(thePanel())
    expect(listingRow('bmc')).not.toContainElement(thePanel())
  })

  it('goes to a listing row for a module that is offered but not installed', async () => {
    mocks.installState.mockResolvedValue(inspecting('bmc'))
    render(<ModulesCard />)

    await waitFor(() => expect(consoles()).toHaveLength(1))
    expect(listingRow('bmc')).toContainElement(thePanel())
    expect(installedRow('gpu')).not.toContainElement(thePanel())
  })

  /**
   * A module that is both installed and listed below would otherwise draw two
   * panels for one operation. The installed row wins - that is where the
   * Update button that started it lives.
   */
  it('draws one panel, not two, for a module that is installed and listed', async () => {
    mocks.directory.mockResolvedValue({
      listings: [bmcListing, { ...bmcListing, id: 'gpu', name: 'GPU', repo: gpu.state.repo }],
      catalog: { sourceRepo: '', sourceUrl: '', fetchedAt: 0, stale: false },
      checkedAt: 1,
      checksStale: false
    })
    mocks.installState.mockResolvedValue(inspecting('gpu'))
    render(<ModulesCard />)

    await waitFor(() => expect(document.querySelector('[data-listing-row="gpu"]')).not.toBeNull())
    expect(consoles()).toHaveLength(1)
    expect(installedRow('gpu')).toContainElement(thePanel())
    expect(listingRow('gpu')).not.toContainElement(thePanel())
  })

  it('draws nothing at all when no operation is in flight', async () => {
    mocks.installState.mockResolvedValue({ phase: 'idle' } satisfies ModuleInstallState)
    render(<ModulesCard />)

    await waitFor(() => expect(document.querySelector('[data-listing-row="bmc"]')).not.toBeNull())
    expect(consoles()).toHaveLength(0)
  })
})
