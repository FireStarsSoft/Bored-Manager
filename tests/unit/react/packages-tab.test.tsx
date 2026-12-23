// @vitest-environment jsdom

/** The page stays mounted when another machine is chosen: what it shows and sends belongs to the one on screen. */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { flushSync } from 'react-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PackageSearchResult, PackagesOverview, PkgActionState } from '@shared/types'

const mocks = vi.hoisted(() => ({
  action: vi.fn(),
  overview: vi.fn(),
  search: vi.fn(),
  state: vi.fn(),
  showNotice: vi.fn(),
  noticeError: vi.fn()
}))

vi.mock('@/lib/api', () => ({
  api: {
    packages: {
      action: mocks.action,
      overview: mocks.overview,
      search: mocks.search,
      state: mocks.state,
      onLog: () => () => undefined,
      onState: () => () => undefined
    }
  }
}))
vi.mock('@/state/store', async () => {
  const { create } = await import('zustand')
  return { useApp: create(() => ({ showNotice: mocks.showNotice, noticeError: mocks.noticeError })) }
})

import { useApp } from '../../../src/state/store'
import { PackagesTab } from '../../../src/tabs/PackagesTab'

/** One machine and status in one update, as the store's setActiveMachine does it. */
const show = (machineId: string): void =>
  act(() =>
    useApp.setState({
      activeMachineId: machineId,
      status: { machineId, host: machineId, connected: true, hasSudo: true }
    } as never)
  )
const overviewOf = (machineId: string): PackagesOverview => ({
  manager: 'apt',
  installedCount: 0,
  upgradableCount: 1,
  lastListUpdate: null,
  totalInstalledSizeKb: null,
  installed: [],
  upgradable: [{ name: `old-on-${machineId}`, currentVersion: '1', newVersion: '2', repo: 'main' }],
  history: []
})
const foundOn = (machineId: string): PackageSearchResult[] => [{ name: `found-on-${machineId}`, summary: '' }]

/** Machine A answers when the test says so, every other machine at once. */
function holdAnswerOfA<T>(call: typeof mocks.overview, answer: (machineId: string) => T) {
  const held = { resolve: (_: T): void => undefined, reject: (_: Error): void => undefined }
  call.mockImplementation((machineId: string) =>
    machineId === 'A'
      ? new Promise<T>((resolve, reject) => Object.assign(held, { resolve, reject }))
      : Promise.resolve(answer(machineId))
  )
  return held
}
const searchFor = (query: string): void => {
  const input = screen.getByPlaceholderText('Search the package repositories…')
  fireEvent.change(input, { target: { value: query } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.action.mockResolvedValue({ ok: true })
  mocks.overview.mockImplementation(async (machineId: string) => overviewOf(machineId))
  mocks.search.mockImplementation(async (machineId: string) => foundOn(machineId))
  mocks.state.mockResolvedValue({ running: false })
  useApp.setState({
    machines: [
      { machineId: 'A', revision: 1 },
      { machineId: 'B', revision: 1 }
    ]
  } as never)
  show('A')
})
afterEach(() => cleanup())

it('says why when the server refuses a package action', async () => {
  const refused = new Error('refused')
  mocks.action.mockRejectedValue(refused)
  render(<PackagesTab active={false} />)
  fireEvent.click(screen.getByRole('button', { name: 'Update lists' }))

  await waitFor(() => expect(mocks.noticeError).toHaveBeenCalledWith(refused))
})

it('upgrades a package on the machine on screen after a switch', async () => {
  render(<PackagesTab active />)
  await screen.findByText('old-on-A')
  show('B')
  await screen.findByText('old-on-B')
  fireEvent.click(screen.getByRole('button', { name: 'Upgrade' }))

  expect(mocks.action).toHaveBeenCalledExactlyOnceWith('B', 'upgrade', 'old-on-B')
})

it('installs a found package on the machine on screen after a switch', async () => {
  render(<PackagesTab active />)
  await screen.findByText('old-on-A')
  show('B')
  await screen.findByText('old-on-B')
  searchFor('found')
  await screen.findByText('found-on-B')
  fireEvent.click(screen.getByRole('button', { name: 'Install' }))

  expect(mocks.action).toHaveBeenCalledExactlyOnceWith('B', 'install', 'found-on-B')
})

it('drops a package list that arrives after the switch', async () => {
  const late = holdAnswerOfA(mocks.overview, overviewOf)
  render(<PackagesTab active />)
  show('B')
  await screen.findByText('old-on-B')
  await act(async () => late.resolve(overviewOf('A')))

  expect(screen.queryByText('old-on-A')).toBeNull()
  expect(screen.getByText('old-on-B')).toBeInTheDocument()
})

it('is loading only while the machine on screen is read', async () => {
  const late = holdAnswerOfA(mocks.overview, () => new Promise<PackagesOverview>(() => undefined))
  const view = render(<PackagesTab active />)
  const reload = screen.getByRole('button', { name: 'Reload' })
  expect(reload).toBeDisabled()
  view.rerender(<PackagesTab active={false} />)
  show('B')
  expect(reload).toBeEnabled()
  view.rerender(<PackagesTab active />)
  expect(reload).toBeDisabled()
  await act(async () => late.resolve(overviewOf('A') as never))

  expect(reload).toBeDisabled()
})

it('drops search results that arrive after the switch', async () => {
  const late = holdAnswerOfA(mocks.search, foundOn)
  render(<PackagesTab active />)
  searchFor('found')
  show('B')
  await screen.findByText('old-on-B')
  await act(async () => late.resolve(foundOn('A')))

  expect(screen.queryByText('found-on-A')).toBeNull()
})

it('does not wait for a search on the machine before', async () => {
  holdAnswerOfA(mocks.search, foundOn)
  render(<PackagesTab active />)
  searchFor('found')
  expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled()
  show('B')
  await screen.findByText('old-on-B')

  expect(screen.getByRole('button', { name: 'Search' })).toBeEnabled()
})

it('is searching only while the machine on screen is searched', async () => {
  const late = holdAnswerOfA(mocks.search, () => new Promise<PackageSearchResult[]>(() => undefined))
  render(<PackagesTab active />)
  searchFor('found')
  show('B')
  await screen.findByText('old-on-B')
  searchFor('found')
  const search = screen.getByRole('button', { name: 'Search' })
  expect(search).toBeDisabled()
  await act(async () => late.resolve(foundOn('A') as never))

  expect(search).toBeDisabled()
})

it('drops a running state that arrives after the switch', async () => {
  const late = holdAnswerOfA<PkgActionState>(mocks.state, () => ({ running: false }))
  render(<PackagesTab active />)
  show('B')
  await screen.findByText('old-on-B')
  await act(async () => late.resolve({ running: true, action: 'upgradeAll' }))

  expect(screen.getByRole('button', { name: 'Update lists' })).toBeEnabled()
})

it.each(['overview', 'search', 'state'] as const)('reports no failed %s of the machine before', async (call) => {
  const late = holdAnswerOfA<unknown>(mocks[call], { overview: overviewOf, search: foundOn, state: () => ({ running: false }) }[call])
  render(<PackagesTab active />)
  searchFor('found')
  show('B')
  await screen.findByText('old-on-B')
  await act(async () => late.reject(new Error('A is gone')))

  expect(mocks.noticeError).not.toHaveBeenCalled()
})

it('shows nothing of the machine before in the first frame after the switch', async () => {
  render(<PackagesTab active />)
  await screen.findByText('old-on-A')
  act(() => {
    // What is in the page when this returns is what the browser paints.
    flushSync(() => show('B'))
    expect(screen.queryByText('old-on-A')).toBeNull()
  })
  await screen.findByText('old-on-B')
})

it('closes an open confirmation at the switch', async () => {
  render(<PackagesTab active />)
  await screen.findByText('old-on-A')
  fireEvent.click(screen.getByRole('button', { name: 'Upgrade all' }))
  expect(screen.getByRole('alertdialog')).toHaveTextContent('Upgrade 1 packages on A?')
  show('B')
  await screen.findByText('old-on-B')

  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(mocks.action).not.toHaveBeenCalled()
})
