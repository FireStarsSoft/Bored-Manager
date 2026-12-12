// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DataPage, PageQuery, TableBlock } from '@shared/module-ui'
const mocks = vi.hoisted(() => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  return { invoke: vi.fn(), visible: true }
})
vi.mock('@/lib/modules', async () => ({
  ...await vi.importActual<typeof import('@/lib/modules')>('@/lib/modules'),
  moduleCall: mocks.invoke,
  useAppSettings: () => ({ refresh: { fast: 'high' } })
}))
vi.mock('@/lib/visibility', () => ({ useDocumentVisible: () => mocks.visible }))
import { useApp } from '@/state/store'
import { TableBlockView } from '@/modules/blocks/TableBlock'
import { FormFields } from '@/modules/blocks/form-fields'
import { SelectField } from '@/components/select-field'
import { readPage } from '@/modules/paged-source'
import type { BlockCtx } from '@/modules/BlockRenderer'

const block: TableBlock = {
  type: 'table', source: { kind: 'invoke', method: 'rows', args: ['$row.pool'], paged: true },
  rowKey: 'id', selectable: true, columns: [{ key: 'id', label: 'ID' }, { key: 'name', label: 'Name' }],
  bulkActions: [{ label: 'Apply selected', method: 'applyMany' }]
}
const ctx: BlockCtx = { moduleId: 'probe', machineId: 'm1', visible: true, compact: false, windowSec: 60, scope: { pool: 'p1' } }
const page = (id: number, over: Partial<DataPage> = {}): DataPage => ({
  rows: [{ id, name: `row-${id}` }], total: 1201, matching: 1201, capped: true, read: true, auditing: null, ...over
})
beforeEach(() => {
  mocks.invoke.mockReset()
  mocks.visible = true
  useApp.setState({ activeMachineId: 'm1', machines: [] })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(cleanup)

describe('paged module tables', () => {
  it('walks all 1000 rows in 20 server pages without gaps, duplicates or prefetching', async () => {
    const inventory = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, name: `row-${i + 1}` }))
    mocks.invoke.mockImplementation(async (_module, _method, _pool, query: PageQuery) => ({
      rows: inventory.slice(query.offset, query.offset + query.limit), total: 1000, matching: 1000,
      capped: query.offset + query.limit < 1000, read: true, auditing: null
    }))
    render(<TableBlockView block={block} ctx={ctx} />)
    const observed: number[] = []
    for (let index = 0; index < 20; index++) {
      expect(await screen.findByText(`row-${index * 50 + 1}`)).toBeInTheDocument()
      const ids = screen.getAllByLabelText(/^Select \d+$/)
        .map(element => Number(element.getAttribute('aria-label')!.slice(7)))
      expect(ids).toEqual(inventory.slice(index * 50, (index + 1) * 50).map(row => row.id))
      observed.push(...ids)
      expect(mocks.invoke).toHaveBeenCalledTimes(index + 1)
      expect(mocks.invoke).toHaveBeenLastCalledWith('probe', 'rows', 'p1', { offset: index * 50, limit: 50, filter: '', sort: '' })
      expect(screen.getByText('1000 matching / 1000 total')).toBeInTheDocument()
      if (index < 19) fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    }
    expect(observed).toEqual(inventory.map(row => row.id))
    expect(new Set(observed).size).toBe(1000)
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()
  }, 10000)

  it('sends one server query, pages without downloading the remainder, and clears page selections', async () => {
    mocks.invoke.mockImplementation(async (_module, method, _pool, query) => method === 'rows' ? page(query.offset + 1) : { ok: true })
    render(<TableBlockView block={block} ctx={ctx} />)
    expect(await screen.findByText('row-1')).toBeInTheDocument()
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('probe', 'rows', 'p1', { offset: 0, limit: 50, filter: '', sort: '' })
    expect(screen.getByText('1201 matching / 1201 total')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Select 1'))
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('row-51')).toBeInTheDocument()
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Select 51'))
    fireEvent.click(screen.getByRole('button', { name: 'Apply selected' }))
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('probe', 'applyMany', [51]))
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '100' } })
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('probe', 'rows', 'p1', { offset: 0, limit: 100, filter: '', sort: '' }))
  })

  it('debounces server search for 250 ms and preserves server sorting and totals', async () => {
    vi.useFakeTimers()
    mocks.invoke.mockResolvedValue(page(1))
    render(<TableBlockView block={block} ctx={ctx} />)
    await act(async () => {})
    fireEvent.change(screen.getByLabelText('Filter rows'), { target: { value: 'not-in-row' } })
    await act(async () => { vi.advanceTimersByTime(249) })
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(mocks.invoke).toHaveBeenLastCalledWith('probe', 'rows', 'p1', { offset: 0, limit: 50, filter: 'not-in-row', sort: '' })
    // The server can match fields absent from the rendered columns.
    expect(screen.getByText('row-1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Name' }))
    await act(async () => {})
    expect(mocks.invoke).toHaveBeenLastCalledWith('probe', 'rows', 'p1', { offset: 0, limit: 50, filter: 'not-in-row', sort: 'name' })
  })

  it('drops an older response that arrives after switching scopes', async () => {
    let old!: (value: DataPage) => void
    mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { old = resolve })).mockResolvedValue(page(2))
    const view = render(<TableBlockView block={block} ctx={ctx} />)
    view.rerender(<TableBlockView block={block} ctx={{ ...ctx, scope: { pool: 'p2' } }} />)
    expect(await screen.findByText('row-2')).toBeInTheDocument()
    await act(async () => { old(page(1)) })
    expect(screen.queryByText('row-1')).not.toBeInTheDocument()
    expect(screen.getByText('row-2')).toBeInTheDocument()
  })

  it('distinguishes unread, empty, auditing, stale and failed reads', async () => {
    mocks.invoke.mockResolvedValue(page(1, { rows: [], read: false, total: null, matching: null }))
    const view = render(<TableBlockView block={block} ctx={ctx} />)
    await waitFor(() => expect(screen.getAllByText('Not read yet').length).toBeGreaterThan(0))
    expect(screen.queryByText(/0 matching/)).not.toBeInTheDocument()
    mocks.invoke.mockResolvedValue(page(1, { rows: [], total: 0, matching: 0, auditing: { done: 2, total: 8 } }))
    view.rerender(<TableBlockView block={block} ctx={{ ...ctx, scope: { pool: 'audit' } }} />)
    expect(await screen.findByText('0 matching / 0 total · Auditing 2/8')).toBeInTheDocument()
    expect(screen.queryByText('Nothing to show')).not.toBeInTheDocument()
    mocks.invoke.mockResolvedValue(page(1, { rows: [], total: 0, matching: 0 }))
    view.rerender(<TableBlockView block={block} ctx={{ ...ctx, scope: { pool: 'empty' } }} />)
    expect(await screen.findByText('Nothing to show')).toBeInTheDocument()
    mocks.invoke.mockRejectedValue(new Error('router offline'))
    view.rerender(<TableBlockView block={block} ctx={{ ...ctx, scope: { pool: 'offline' } }} />)
    await waitFor(() => expect(screen.getAllByText('router offline').length).toBeGreaterThan(0))
  })

  it('drops a pending response for the previous filter without remounting the table', async () => {
    let old!: (value: DataPage) => void
    mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { old = resolve })).mockResolvedValue(page(9))
    render(<TableBlockView block={block} ctx={ctx} />)
    fireEvent.change(screen.getByLabelText('Filter rows'), { target: { value: 'new' } })
    expect(await screen.findByText('row-9')).toBeInTheDocument()
    await act(async () => { old(page(1)) })
    expect(screen.queryByText('row-1')).not.toBeInTheDocument()
    expect(screen.getByText('row-9')).toBeInTheDocument()
  })

  it('retains and labels a stale page on a failed poll, and stops polling when hidden', async () => {
    vi.useFakeTimers()
    mocks.invoke.mockResolvedValueOnce(page(1)).mockRejectedValue(new Error('lost link'))
    const polling: TableBlock = { ...block, source: { ...block.source, kind: 'invoke', method: 'rows', intervalKey: 'fast', paged: true } }
    const view = render(<TableBlockView block={polling} ctx={ctx} />)
    await act(async () => {})
    await act(async () => { vi.advanceTimersByTime(10000) })
    expect(screen.getByText('row-1')).toBeInTheDocument()
    expect(screen.getByText('Data is stale. lost link')).toBeInTheDocument()
    mocks.visible = false
    view.rerender(<TableBlockView block={polling} ctx={ctx} />)
    const before = mocks.invoke.mock.calls.length
    await act(async () => { vi.advanceTimersByTime(60000) })
    expect(mocks.invoke).toHaveBeenCalledTimes(before)
    view.unmount()
    await act(async () => { vi.advanceTimersByTime(60000) })
    expect(mocks.invoke).toHaveBeenCalledTimes(before)
  })

  it('refuses a malformed success envelope instead of treating it as zero rows', () => {
    expect(() => readPage({ rows: [] })).toThrow('Invalid paged response')
    expect(() => readPage({ ...page(1), total: -1 })).toThrow()
    expect(readPage(page(1, { read: false, total: null, matching: null }))).toMatchObject({ total: null })
  })
})

it('makes a static select with more than 20 options searchable', async () => {
  const choose = vi.fn()
  render(<SelectField aria-label="WAN" value="w1" onChange={choose} options={Array.from({ length: 21 }, (_, i) => ({ value: `w${i}`, label: `Port ${i}` }))} />)
  fireEvent.click(screen.getByRole('combobox', { name: 'WAN' }))
  fireEvent.change(screen.getByLabelText('Search WAN'), { target: { value: 'Port 20' } })
  fireEvent.click(await screen.findByRole('option', { name: 'Port 20' }))
  expect(choose).toHaveBeenCalledWith('w20')
})

it('queries remote choices only when opened and sends search to the module', async () => {
  mocks.invoke.mockResolvedValue({ ...page(1), rows: [{ value: 'late-wan', label: 'WAN beyond 500' }] })
  render(<FormFields fields={[{ key: 'wan', label: 'WAN', input: 'select', optionsFrom: { kind: 'invoke', paged: true, method: 'choices' } }]}
    values={{ wan: '' }} onChange={() => {}} moduleId="probe" visible idPrefix="test" />)
  expect(mocks.invoke).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('combobox', { name: 'WAN' }))
  expect(await screen.findByRole('option', { name: 'WAN beyond 500' })).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Search WAN'), { target: { value: 'beyond' } })
  await waitFor(() => expect(mocks.invoke).toHaveBeenLastCalledWith('probe', 'choices', { offset: 0, limit: 50, filter: 'beyond', sort: '' }))
})

it('pages remote choices and selects a WAN that is absent from the first page', async () => {
  const choices = Array.from({ length: 101 }, (_, i) => ({ value: `w${i + 1}`, label: `WAN ${i + 1}` }))
  mocks.invoke.mockImplementation(async (_module, _method, query: PageQuery) => ({
    rows: choices.slice(query.offset, query.offset + query.limit), total: 101, matching: 101,
    capped: query.offset + query.limit < 101, read: true, auditing: null
  }))
  const change = vi.fn()
  render(<FormFields fields={[{ key: 'wan', label: 'WAN', input: 'select', optionsFrom: { kind: 'invoke', paged: true, method: 'choices' } }]}
    values={{ wan: '' }} onChange={change} moduleId="probe" visible idPrefix="pages" />)
  fireEvent.click(screen.getByRole('combobox', { name: 'WAN' }))
  expect(await screen.findByRole('option', { name: /^WAN 1$/ })).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: /^WAN 100$/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Next options' }))
  expect(await screen.findByRole('option', { name: /^WAN 100$/ })).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: /^WAN 1$/ })).not.toBeInTheDocument()
  expect(mocks.invoke).toHaveBeenCalledTimes(2)
  expect(mocks.invoke).toHaveBeenLastCalledWith('probe', 'choices', { offset: 50, limit: 50, filter: '', sort: '' })
  fireEvent.click(screen.getByRole('option', { name: /^WAN 100$/ }))
  expect(change).toHaveBeenCalledExactlyOnceWith('wan', 'w100')
  expect(screen.getByRole('combobox', { name: 'WAN' })).toHaveAttribute('aria-expanded', 'false')
})

it('does not reuse a late choice response after closing and reopening the field', async () => {
  let old!: (value: DataPage) => void
  mocks.invoke.mockImplementationOnce(() => new Promise(resolve => { old = resolve }))
    .mockResolvedValue({ ...page(2), rows: [{ value: 'new', label: 'Current WAN' }] })
  render(<FormFields fields={[{ key: 'wan', label: 'WAN', input: 'select', optionsFrom: { kind: 'invoke', paged: true, method: 'choices' } }]}
    values={{ wan: '' }} onChange={() => {}} moduleId="probe" visible idPrefix="late" />)
  fireEvent.click(screen.getByRole('combobox', { name: 'WAN' }))
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1))
  fireEvent.keyDown(screen.getByLabelText('Search WAN'), { key: 'Escape' })
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'WAN' })).toHaveAttribute('aria-expanded', 'false'))
  fireEvent.click(screen.getByRole('combobox', { name: 'WAN' }))
  expect(await screen.findByRole('option', { name: 'Current WAN' })).toBeInTheDocument()
  await act(async () => { old({ ...page(1), rows: [{ value: 'old', label: 'Obsolete WAN' }] }) })
  expect(screen.queryByRole('option', { name: 'Obsolete WAN' })).not.toBeInTheDocument()
  expect(screen.getByRole('option', { name: 'Current WAN' })).toBeInTheDocument()
  expect(mocks.invoke).toHaveBeenCalledTimes(2)
})
