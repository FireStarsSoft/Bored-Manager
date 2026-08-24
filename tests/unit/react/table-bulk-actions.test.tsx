// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FormBlock, NoteBlock, TableBlock } from '@shared/module-ui'
import type { ModuleManifest } from '@shared/modules'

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

const invoke = vi.hoisted(() => vi.fn(async () => ({ ok: true })))

vi.mock('@/lib/modules', async () => {
  const actual = await vi.importActual<typeof import('@/lib/modules')>('@/lib/modules')
  return { ...actual, moduleCall: invoke }
})

import { useModuleSpecs } from '../../../src/lib/module-registry'
import { clearModuleBus, pushLatest } from '../../../src/lib/module-bus'
import { TableBlockView } from '../../../src/modules/blocks/TableBlock'
import { FormBlockView } from '../../../src/modules/blocks/FormBlock'
import type { BlockCtx } from '../../../src/modules/BlockRenderer'

const manifest = {
  apiVersion: 2,
  id: 'probe',
  name: 'Probe',
  version: '1.0.0',
  description: 'Test module.',
  author: 'tests',
  entries: { main: 'main/index.ts' },
  methods: ['killMany', 'wipe'],
  streams: [{ event: 'rows', kind: 'latest' }]
} as ModuleManifest

const ctx: BlockCtx = { moduleId: 'probe', visible: true, windowSec: 60, compact: false }

const table: TableBlock = {
  type: 'table',
  source: { kind: 'stream', event: 'rows' },
  rowKey: 'pid',
  selectable: true,
  columns: [
    { key: 'pid', label: 'PID' },
    { key: 'name', label: 'Name' }
  ],
  bulkActions: [{ label: 'Kill', method: 'killMany', kind: 'danger' }]
}

beforeEach(() => {
  clearModuleBus()
  invoke.mockClear()
  useModuleSpecs.setState({
    list: [{ id: 'probe', manifest, pages: {}, widgets: {}, pageProblems: {}, widgetProblems: {} }]
  })
})

afterEach(() => cleanup())

describe('bulk actions', () => {
  /**
   * A tick has to travel through the DOM as a string, but the module declared
   * its rows keyed by a number. Handing back "4242" makes every `===` on the
   * module side miss, so the rows the user picked are the ones that survive.
   */
  it('sends the ticked keys in the type the rows actually had', async () => {
    pushLatest('probe', 'rows', [
      { pid: 4242, name: 'node' },
      { pid: 77, name: 'sshd' }
    ])
    render(<TableBlockView block={table} ctx={ctx} />)

    fireEvent.click(await screen.findByLabelText('Select 4242'))
    fireEvent.click(await screen.findByRole('button', { name: 'Kill' }))

    await waitFor(() => expect(invoke).toHaveBeenCalled())
    expect(invoke).toHaveBeenCalledWith('probe', 'killMany', [4242])
  })

  it('falls back to the string key when the row no longer carries the value', async () => {
    pushLatest('probe', 'rows', [{ pid: 'svc-a', name: 'agent' }])
    render(<TableBlockView block={table} ctx={ctx} />)

    fireEvent.click(await screen.findByLabelText('Select svc-a'))
    fireEvent.click(await screen.findByRole('button', { name: 'Kill' }))

    await waitFor(() => expect(invoke).toHaveBeenCalled())
    expect(invoke).toHaveBeenCalledWith('probe', 'killMany', ['svc-a'])
  })
})

describe('machine-scoped state', () => {
  it('clears a bulk selection when the active machine changes underneath it', async () => {
    pushLatest('probe', 'rows', [
      { pid: 4242, name: 'node' },
      { pid: 77, name: 'sshd' }
    ])
    const { rerender } = render(<TableBlockView block={table} ctx={{ ...ctx, machineId: 'a' }} />)

    fireEvent.click(await screen.findByLabelText('Select 4242'))
    expect(await screen.findByText('1 selected')).toBeInTheDocument()

    rerender(<TableBlockView block={table} ctx={{ ...ctx, machineId: 'b' }} />)

    await waitFor(() => expect(screen.queryByText(/selected/)).not.toBeInTheDocument())
  })

  it('closes an open row-detail drawer when the active machine changes underneath it', async () => {
    const note: NoteBlock = { type: 'note', lines: ['x'] }
    const tableWithDetail: TableBlock = { ...table, rowDetail: [note] }

    pushLatest('probe', 'rows', [{ pid: 4242, name: 'node' }])
    const { rerender } = render(
      <TableBlockView block={tableWithDetail} ctx={{ ...ctx, machineId: 'a' }} />
    )

    fireEvent.click(await screen.findByText('node'))
    expect(await screen.findByText('Details')).toBeInTheDocument()

    rerender(<TableBlockView block={tableWithDetail} ctx={{ ...ctx, machineId: 'b' }} />)

    await waitFor(() => expect(screen.queryByText('Details')).not.toBeInTheDocument())
  })
})

describe('form submit styling', () => {
  it('paints a danger submit destructive, the way a danger action already is', () => {
    const form: FormBlock = {
      type: 'form',
      fields: [{ key: 'name', label: 'Name', input: 'text' }],
      submit: { label: 'Wipe', method: 'wipe', kind: 'danger' }
    }
    render(<FormBlockView block={form} ctx={ctx} />)
    expect(screen.getByRole('button', { name: 'Wipe' }).className).toContain('text-destructive')
  })

  it('leaves an ordinary submit alone', () => {
    const form: FormBlock = {
      type: 'form',
      fields: [{ key: 'name', label: 'Name', input: 'text' }],
      submit: { label: 'Save', method: 'wipe' }
    }
    render(<FormBlockView block={form} ctx={ctx} />)
    expect(screen.getByRole('button', { name: 'Save' }).className).not.toContain('text-destructive')
  })
})

describe('form field id uniqueness', () => {
  /**
   * Two `form` blocks for the same module used to both build their field ids
   * from `ctx.moduleId` alone (`form-fields.tsx`'s `${idPrefix}-${field.key}`),
   * so a page with two forms for one module produced colliding id/htmlFor
   * pairs. Each `FormBlockView` now mints its own `React.useId()` prefix.
   */
  it('gives two form blocks for the same module distinct field ids', () => {
    const form: FormBlock = {
      type: 'form',
      fields: [{ key: 'name', label: 'Name', input: 'text' }],
      submit: { label: 'Save', method: 'wipe' }
    }
    render(
      <>
        <FormBlockView block={form} ctx={ctx} />
        <FormBlockView block={form} ctx={ctx} />
      </>
    )
    const inputs = screen.getAllByLabelText('Name') as HTMLInputElement[]
    expect(inputs).toHaveLength(2)
    expect(inputs[0].id).not.toBe(inputs[1].id)
  })
})

describe('machine-scoped values', () => {
  /**
   * A power-cap form reads its starting number off the open row (`scope`) via
   * `initialFromScope`. If the effect keyed on `ctx.machineId` stopped firing,
   * an unsubmitted edit typed for machine A would still be sitting in the
   * inputs once the view moved on to machine B's row.
   */
  it('drops an unsubmitted edit and re-reads the new machine’s row when machineId changes', () => {
    const form: FormBlock = {
      type: 'form',
      fields: [{ key: 'cap', label: 'Cap', input: 'text', initialFromScope: 'cap' }],
      submit: { label: 'Apply', method: 'wipe' }
    }

    const { rerender } = render(<FormBlockView block={form} ctx={{ ...ctx, machineId: 'a', scope: { cap: '100' } }} />)

    const input = screen.getByLabelText('Cap') as HTMLInputElement
    expect(input.value).toBe('100')

    fireEvent.change(input, { target: { value: '999' } })
    expect(input.value).toBe('999')

    rerender(<FormBlockView block={form} ctx={{ ...ctx, machineId: 'b', scope: { cap: '150' } }} />)

    expect(screen.getByLabelText('Cap')).toHaveValue('150')
  })

  it('leaves the field alone when scope changes but machineId does not', () => {
    const form: FormBlock = {
      type: 'form',
      fields: [{ key: 'cap', label: 'Cap', input: 'text', initialFromScope: 'cap' }],
      submit: { label: 'Apply', method: 'wipe' }
    }

    const { rerender } = render(<FormBlockView block={form} ctx={{ ...ctx, machineId: 'a', scope: { cap: '100' } }} />)

    const input = screen.getByLabelText('Cap') as HTMLInputElement
    fireEvent.change(input, { target: { value: '999' } })

    rerender(<FormBlockView block={form} ctx={{ ...ctx, machineId: 'a', scope: { cap: '150' } }} />)

    expect(screen.getByLabelText('Cap')).toHaveValue('999')
  })
})

describe('row actions with nothing to act on', () => {
  /**
   * modules-basic#17: the Network module's bandwidth table has one row for
   * every socket ss could not attribute to a process. It is not a process and
   * carries no pid, so a Terminate button on it could only ever come back
   * "invalid pid" - the action is simply not offered on a row whose
   * `argsFromRow` lands on nothing.
   */
  it('hides an action whose argsFromRow resolves to null on that row', async () => {
    const withAction: TableBlock = {
      ...table,
      selectable: false,
      rowActions: [{ label: 'Terminate', method: 'wipe', argsFromRow: ['pid'], kind: 'danger' }]
    }
    pushLatest('probe', 'rows', [
      { pid: 4242, name: 'node' },
      { pid: null, name: '(sockets with no process info)' }
    ])

    render(<TableBlockView block={withAction} ctx={ctx} />)

    expect(await screen.findByText('(sockets with no process info)')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Terminate' })).toHaveLength(1)
  })
})
