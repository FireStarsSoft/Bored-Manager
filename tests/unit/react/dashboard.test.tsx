// @vitest-environment jsdom
import * as React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Everything below Dashboard's own logic (nav, palette, theme toggle, the
// app's built-in tabs, and the block renderer) is stubbed out so this test
// exercises only what plan item 2.28 changed: `modulePages` and the "page
// disappeared, fall back to Overview" effect in src/screens/Dashboard.tsx.

vi.mock('@/screens/dashboard-nav', () => ({
  SidebarBody: () => null
}))

vi.mock('@/components/command-palette', () => ({
  CommandPalette: () => null,
  openCommandPalette: vi.fn(),
  PALETTE_SHORTCUT: 'Ctrl K'
}))

vi.mock('@/components/theme-toggle', () => ({
  ThemeToggle: () => null
}))

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null
}))

vi.mock('@/tabs/OverviewTab', () => ({ OverviewTab: () => null }))
vi.mock('@/tabs/PackagesTab', () => ({ PackagesTab: () => null }))
vi.mock('@/tabs/TerminalsTab', () => ({ TerminalsTab: () => null }))
vi.mock('@/tabs/SettingsTab', () => ({ SettingsTab: () => null }))

vi.mock('@/modules/BlockRenderer', () => ({
  ModulePage: ({ moduleId, pageId }: { moduleId: string; pageId: string }) => (
    <div>{`loaded page ${moduleId}/${pageId}`}</div>
  )
}))

const fixtures = vi.hoisted(() => {
  const manifest = {
    apiVersion: 2,
    id: 'probe',
    name: 'Probe',
    version: '1.0.0',
    description: 'Test module.',
    author: 'tests',
    entries: { main: 'main/index.ts' },
    pages: [{ id: 'main', label: 'Main' }]
  }
  const moduleDescriptor = {
    manifest,
    state: {
      id: 'probe',
      enabled: true,
      version: '1.0.0',
      hash: 'x',
      source: 'default' as const,
      installedAt: 0,
      updatedAt: 0
    },
    integrity: 'ok' as const
  }
  const state = {
    activeTab: 'probe/main',
    setActiveTab: vi.fn(),
    settings: { collectors: { packages: false } },
    enabledModules: ['probe'],
    modules: [moduleDescriptor]
  }
  return { manifest, moduleDescriptor, state }
})

vi.mock('@/state/store', () => ({
  useApp: (selector: (s: typeof fixtures.state) => unknown) => selector(fixtures.state)
}))

// module-registry.ts (sidebarEntries, useModuleSpecs) is the real
// implementation, same as other block-view tests in this suite - only the
// specs store is seeded per test, which is what actually drives the bug
// this plan item fixes.
import { useModuleSpecs } from '../../../src/lib/module-registry'
import { Dashboard } from '../../../src/screens/Dashboard'

const { manifest } = fixtures

afterEach(() => {
  cleanup()
  fixtures.state.setActiveTab.mockClear()
  useModuleSpecs.setState({ list: [] })
})

describe('Dashboard module pages without a loaded spec', () => {
  it('shows a Loading placeholder instead of bouncing back to Overview when a spec has not arrived yet', () => {
    useModuleSpecs.setState({
      list: [{ id: 'probe', manifest, pages: {}, widgets: {}, pageProblems: {}, widgetProblems: {} }]
    })

    render(<Dashboard />)

    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(screen.queryByText(/loaded page/)).toBeNull()
    // The route (`probe/main`) exists among the declared pages even without a
    // loaded spec, so the "page disappeared" effect must not fire.
    expect(fixtures.state.setActiveTab).not.toHaveBeenCalledWith('overview')
  })

  it('shows the failure reason instead of the page when its spec failed to load', () => {
    useModuleSpecs.setState({
      list: [
        {
          id: 'probe',
          manifest,
          pages: {},
          widgets: {},
          pageProblems: { main: 'spec is not valid JSON: Unexpected token' },
          widgetProblems: {}
        }
      ]
    })

    render(<Dashboard />)

    expect(
      screen.getByText('This page could not load: spec is not valid JSON: Unexpected token')
    ).toBeTruthy()
    expect(fixtures.state.setActiveTab).not.toHaveBeenCalledWith('overview')
  })

  it('renders the module page once its spec has loaded', () => {
    useModuleSpecs.setState({
      list: [
        {
          id: 'probe',
          manifest,
          pages: { main: { blocks: [] } },
          widgets: {},
          pageProblems: {},
          widgetProblems: {}
        }
      ]
    })

    render(<Dashboard />)

    expect(screen.getByText('loaded page probe/main')).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()
  })
})
