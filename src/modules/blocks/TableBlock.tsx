import * as React from 'react'
import {
  columnVisibilityFeature,
  flexRender,
  tableFeatures,
  useTable,
  type ColumnDef,
  type ColumnVisibilityState
} from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Columns3, Search } from 'lucide-react'
import type { DataPage, PageQuery, TableBlock, TableColumn } from '@shared/module-ui'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { SelectField } from '@/components/select-field'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import { Checkbox } from '@/components/ui/checkbox'
import { cn } from '@/lib/utils'
import { BlockData, substituteScopeArgs } from '../binding'
import { PAGE_SIZES, pageSummary, usePageQuery, usePagedSource, type InvokeSource } from '../paged-source'
import { ActionButton } from '../action-runner'
import { formatBlockValue } from '../format'
import { type BlockCtx } from '../BlockRenderer'
import { RowDetail } from './row-detail'
import { BlockValue } from './value-cell'
import {
  buildDisplayRows,
  cellAlign,
  defaultTextColumns,
  filterRows,
  toSortState,
  type DisplayRow,
  type Row,
  type SortState
} from './table-logic'

/**
 * Sorting, filtering and grouping stay in table-logic.ts: this table inserts
 * synthetic group-header rows and sums a collapsed subtree in place, neither of
 * which is what TanStack's grouping or expanding models do. TanStack is here for
 * the column definitions, the header/cell rendering and column visibility.
 */
const features = tableFeatures({ columnVisibilityFeature })

/** Past this many rows the table gets its own viewport and is windowed. */
const VIRTUALIZE_ABOVE = 200
const ROW_HEIGHT = 26

export function TableBlockView({ block, ctx }: { block: TableBlock; ctx: BlockCtx }): React.JSX.Element {
  if (block.source.kind === 'invoke' && block.source.paged) return <PagedTable
    key={JSON.stringify([ctx.moduleId, ctx.machineId, block.source.method, substituteScopeArgs(block.source.args, ctx.scope)])}
    block={block} ctx={ctx} source={block.source} />
  return (
    <BlockData moduleId={ctx.moduleId} source={block.source} opts={ctx}>
      {({ value, refetch, error }) => (
        <TableBlockContent block={block} ctx={ctx} value={value} refetch={refetch} error={error} />
      )}
    </BlockData>
  )
}

interface ServerPage {
  query: PageQuery
  setQuery: React.Dispatch<React.SetStateAction<PageQuery>>
  filter: string
  setFilter: React.Dispatch<React.SetStateAction<string>>
  page?: DataPage
  loading: boolean
  scope: string
}

function PagedTable({ block, ctx, source }: { block: TableBlock; ctx: BlockCtx; source: InvokeSource }): React.JSX.Element {
  const initialSort = block.sortDefault ? (block.sortDefault.dir === 'desc' ? '-' : '') + block.sortDefault.key : ''
  const controls = usePageQuery(initialSort)
  const data = usePagedSource<Row>(ctx.moduleId, source, controls.query, ctx.visible, ctx.scope)
  React.useEffect(() => {
    const matching = data.page?.matching
    if (data.page?.read && !data.page.auditing && matching != null && controls.query.offset > 0 && matching <= controls.query.offset) {
      controls.setQuery(q => ({ ...q, offset: Math.max(0, Math.floor((matching - 1) / q.limit) * q.limit) }))
    }
  }, [data.page, controls.query.offset, controls.setQuery])
  return <TableBlockContent block={block} ctx={ctx} value={data.page?.read ? data.page.rows : undefined}
    refetch={data.refetch} error={data.error} server={{ ...controls, page: data.page, loading: data.loading,
      scope: data.identity + controls.filter }} />
}

function TableBlockContent({
  block,
  ctx,
  value,
  refetch,
  error,
  server
}: {
  block: TableBlock
  ctx: BlockCtx
  value: unknown
  refetch: () => void
  error?: string
  server?: ServerPage
}): React.JSX.Element {
  const rows = React.useMemo<Row[]>(() => (Array.isArray(value) ? (value as Row[]) : []), [value])
  const idKey = block.rowKey ?? block.columns[0]?.key ?? 'id'

  const [localFilter, setLocalFilter] = React.useState('')
  const [localSort, setLocalSort] = React.useState<SortState>(toSortState(block.sortDefault))
  const filterText = server ? server.filter : localFilter
  const setFilterText = server ? server.setFilter : setLocalFilter
  const sortState: SortState = server ? (server.query.sort ? { key: server.query.sort.replace(/^-/, ''), dir: server.query.sort.startsWith('-') ? 'desc' : 'asc' } : null) : localSort
  const [groupModeId, setGroupModeId] = React.useState('')
  const [collapsed, setCollapsed] = React.useState<Set<string>>(new Set())
  const [columnVisibility, setColumnVisibility] = React.useState<ColumnVisibilityState>({})
  const [selection, setSelection] = React.useState<Set<string>>(new Set())
  // Identifies the open drawer's row rather than pinning the row object itself, so the
  // drawer keeps tracking that row's own live updates instead of freezing on a click-time snapshot.
  const [detailKey, setDetailKey] = React.useState<string | null>(null)
  const lastDetailRowRef = React.useRef<Row | null>(null)

  // A row selected or opened on one machine means nothing on another - same-named
  // rows are common (cloned containers, mirrored units) and a stale selection here
  // is a bulk action running against the wrong machine's resources.
  React.useEffect(() => {
    setDetailKey(null)
    lastDetailRowRef.current = null
    setSelection(new Set())
  }, [ctx.machineId, server?.scope])

  React.useEffect(() => setCollapsed(new Set()), [groupModeId])

  const filtered = React.useMemo(
    () => server ? rows : filterRows(rows, filterText, block.filterKeys ?? defaultTextColumns(block.columns)),
    [rows, filterText, block.filterKeys, block.columns, server]
  )

  const groupMode = server ? undefined : block.groupModes?.find((m) => m.id === groupModeId)
  const aggregateKeys = React.useMemo(
    () => block.columns.filter((c) => c.aggregate).map((c) => c.key),
    [block.columns]
  )

  const displayRows = React.useMemo(
    () => buildDisplayRows(filtered, idKey, server ? null : sortState, groupMode, aggregateKeys, collapsed),
    [filtered, groupMode, idKey, sortState, aggregateKeys, collapsed, server]
  )

  // A tick survives filtering and re-sorting but not the row going away, so the
  // selection is intersected with what is on screen now rather than pruned in an
  // effect - a bulk action can then never name a container that has since gone.
  // The map is keyed by the string form because that is what a tick can carry
  // through the DOM, but it holds the value the row actually had: a module that
  // keys its rows by pid declares a number, and handing back "1234" makes every
  // strict comparison on the other side miss.
  const liveKeys = React.useMemo(
    () =>
      block.selectable
        ? new Map<string, unknown>(rows.map((r) => [String(r[idKey]), r[idKey]]))
        : null,
    [block.selectable, rows, idKey]
  )
  const selectedKeys = React.useMemo(
    () => (liveKeys ? [...selection].filter((key) => liveKeys.has(key)) : []),
    [liveKeys, selection]
  )
  /** The same selection in the rows' own types, which is what a module is sent. */
  const selectedRawKeys = React.useMemo(
    () => selectedKeys.map((key) => liveKeys?.get(key) ?? key),
    [selectedKeys, liveKeys]
  )
  const filteredKeys = React.useMemo(
    () => (block.selectable ? filtered.map((r) => String(r[idKey])) : []),
    [block.selectable, filtered, idKey]
  )
  const selectedSet = React.useMemo(() => new Set(selectedKeys), [selectedKeys])
  const allFilteredSelected = filteredKeys.length > 0 && filteredKeys.every((k) => selectedSet.has(k))

  const toggleRow = (key: string, on: boolean): void => {
    setSelection((prev) => {
      const next = new Set(prev)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const toggleAllFiltered = (on: boolean): void => {
    setSelection((prev) => {
      const next = new Set(prev)
      for (const key of filteredKeys) {
        if (on) next.add(key)
        else next.delete(key)
      }
      return next
    })
  }

  // Re-finds the open row in every fresh poll of `rows` by id, so the drawer's data
  // stays live; falls back to the last row seen for that id if it drops out (process
  // exited, container removed) instead of the drawer going blank underneath the user.
  const liveDetailRow = detailKey == null ? undefined : rows.find((r) => String(r[idKey]) === detailKey)
  const detailRow = liveDetailRow ?? lastDetailRowRef.current
  React.useEffect(() => {
    if (liveDetailRow) lastDetailRowRef.current = liveDetailRow
  }, [liveDetailRow])

  const toggleSort = (col: TableColumn): void => {
    if (col.sortable === false) return
    const next: NonNullable<SortState> = sortState?.key === col.key ? { key: col.key, dir: sortState.dir === 'asc' ? 'desc' : 'asc' } : { key: col.key, dir: 'asc' }
    if (server) server.setQuery(q => ({ ...q, offset: 0, sort: (next.dir === 'desc' ? '-' : '') + next.key }))
    else setLocalSort(next)
  }

  const toggleCollapse = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const columns = React.useMemo<Array<ColumnDef<typeof features, DisplayRow>>>(() => {
    const defs: Array<ColumnDef<typeof features, DisplayRow>> = block.columns.map((col, i) => ({
      id: col.key,
      header: col.label,
      meta: { align: cellAlign(col) },
      cell: ({ row }) => {
        const dr = row.original
        if (i === 0) {
          return (
            <span className="flex items-center gap-1" style={{ paddingLeft: dr.depth * 14 }}>
              {dr.hasChildren && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-expanded={!dr.collapsed}
                  aria-label={dr.collapsed ? 'Expand' : 'Collapse'}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleCollapse(dr.key)
                  }}
                >
                  {dr.collapsed ? <ChevronRight aria-hidden /> : <ChevronDown aria-hidden />}
                </Button>
              )}
              <span className="truncate">
                {dr.isGroupHeader ? (
                  `${dr.groupLabel ?? '—'} (${dr.groupCount})`
                ) : (
                  <BlockValue format={col.format} value={dr.row[col.key]} />
                )}
              </span>
            </span>
          )
        }
        if (dr.isGroupHeader) {
          return col.aggregate ? formatBlockValue(col.format, dr.aggregates?.[col.key]) : ''
        }
        if (dr.collapsed && col.aggregate && dr.aggregates) {
          return formatBlockValue(col.format, dr.aggregates[col.key])
        }
        return <BlockValue format={col.format} value={dr.row[col.key]} />
      }
    }))

    if (block.rowActions?.length) {
      defs.push({
        id: '__actions',
        header: '',
        enableHiding: false,
        meta: { align: 'right' },
        cell: ({ row }) => {
          const dr = row.original
          if (dr.isGroupHeader) return null
          return (
            <div
              className="flex justify-end gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100"
              onClick={(e) => e.stopPropagation()}
            >
              {block.rowActions?.map((action, i) => (
                <ActionButton
                  key={i}
                  action={action}
                  moduleId={ctx.moduleId}
                  scope={dr.row}
                  onDone={refetch}
                />
              ))}
            </div>
          )
        }
      })
    }
    return defs
  }, [block.columns, block.rowActions, ctx.moduleId, refetch])

  const table = useTable({
    features,
    data: displayRows,
    columns,
    getRowId: (dr) => dr.key,
    state: { columnVisibility },
    onColumnVisibilityChange: setColumnVisibility
  })

  const tableRows = table.getRowModel().rows
  const virtualize = tableRows.length > VIRTUALIZE_ABOVE
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 15,
    enabled: virtualize
  })
  const virtualItems = virtualize ? virtualizer.getVirtualItems() : null
  const padTop = virtualItems?.length ? virtualItems[0].start : 0
  const padBottom = virtualItems?.length
    ? virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1].end
    : 0
  const shown = virtualItems ? virtualItems.map((v) => tableRows[v.index]) : tableRows
  // The tick column is rendered around TanStack rather than as a column def:
  // its checked state changes on every click, and putting it in the memoised
  // defs would rebuild all of them (or go stale) for each tick.
  const colCount = table.getVisibleLeafColumns().length + (block.selectable ? 1 : 0)

  const groupOptions = [
    { value: '', label: 'No grouping' },
    ...(block.groupModes ?? []).map((m) => ({ value: m.id, label: m.label }))
  ]

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div className="relative max-w-xs flex-1">
          <Search
            className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            className="pl-7"
            placeholder="Filter…"
            aria-label="Filter rows"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>
        {!server && !!block.groupModes?.length && (
          <SelectField
            value={groupModeId}
            onChange={setGroupModeId}
            options={groupOptions}
            aria-label="Group rows by"
            className="w-44"
          />
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm">
              <Columns3 aria-hidden /> Columns
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>Show columns</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {table
              .getAllLeafColumns()
              .filter((c) => c.getCanHide())
              .map((c) => (
                <DropdownMenuCheckboxItem
                  key={c.id}
                  checked={c.getIsVisible()}
                  onCheckedChange={(v) => c.toggleVisibility(v)}
                  onSelect={(e) => e.preventDefault()}
                >
                  {block.columns.find((bc) => bc.key === c.id)?.label ?? c.id}
                </DropdownMenuCheckboxItem>
              ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="text-xs text-muted-foreground">{server ? pageSummary(server.page) : `${filtered.length} rows`}</div>
        {server && <div className="flex items-center gap-2">
          <select aria-label="Rows per page" value={server.query.limit} className="rounded border bg-background p-1 text-xs"
            onChange={e => server.setQuery(q => ({ ...q, offset: 0, limit: Number(e.target.value) }))}>
            {PAGE_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
          </select>
          <Button size="sm" variant="outline" disabled={server.query.offset === 0 || server.loading}
            onClick={() => server.setQuery(q => ({ ...q, offset: Math.max(0, q.offset - q.limit) }))}>Previous page</Button>
          <span className="text-xs">Page {Math.floor(server.query.offset / server.query.limit) + 1}</span>
          <Button size="sm" variant="outline" disabled={server.loading || !server.page?.read || !server.page.capped}
            onClick={() => server.setQuery(q => ({ ...q, offset: q.offset + q.limit }))}>Next page</Button>
        </div>}
      </div>

      {server && <div role="status" aria-live="polite" className={cn('mb-2 text-xs', error && 'text-destructive')}>
        {error ? (rows.length ? `Data is stale. ${error}` : error) : server.loading ? 'Loading…' : !server.page?.read ? 'Not read yet' : null}
      </div>}

      {block.selectable && selectedKeys.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-accent/60 px-2 py-1.5">
          <span className="text-xs font-medium">{selectedKeys.length} selected</span>
          {block.bulkActions?.map((action, i) => (
            <ActionButton
              key={i}
              action={action}
              moduleId={ctx.moduleId}
              leadingArgs={[selectedRawKeys]}
              onDone={() => {
                setSelection(new Set())
                refetch()
              }}
            />
          ))}
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setSelection(new Set())}>
            Clear
          </Button>
        </div>
      )}

      <Card className="overflow-hidden p-0">
        <div
          ref={scrollRef}
          className="overflow-auto"
          style={virtualize ? { maxHeight: '70vh' } : undefined}
        >
          <Table className="text-xs">
            <TableHeader className="sticky top-0 z-10 bg-accent">
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id} className="hover:bg-transparent">
                  {block.selectable && (
                    <TableHead className="h-7 w-8 px-2">
                      <Checkbox
                        checked={
                          allFilteredSelected
                            ? true
                            : selectedKeys.length > 0
                              ? 'indeterminate'
                              : false
                        }
                        disabled={filteredKeys.length === 0}
                        aria-label={allFilteredSelected ? 'Clear selection' : 'Select all rows'}
                        onCheckedChange={(v) => toggleAllFiltered(v === true)}
                      />
                    </TableHead>
                  )}
                  {group.headers.map((header) => {
                    const col = block.columns.find((c) => c.key === header.column.id)
                    const sortable = col != null && col.sortable !== false
                    const sorted = sortState?.key === header.column.id ? sortState.dir : null
                    const align = (
                      header.column.columnDef.meta as { align?: 'left' | 'right' } | undefined
                    )?.align
                    return (
                      <TableHead
                        key={header.id}
                        className={cn(
                          'h-7 px-2 font-medium text-muted-foreground',
                          align === 'right' && 'text-right'
                        )}
                        aria-sort={
                          sorted === 'asc'
                            ? 'ascending'
                            : sorted === 'desc'
                              ? 'descending'
                              : sortable
                                ? 'none'
                                : undefined
                        }
                      >
                        {header.isPlaceholder ? null : sortable ? (
                          <Button
                            variant="ghost"
                            size="xs"
                            className={cn(
                              '-mx-1 font-medium text-muted-foreground hover:text-foreground',
                              align === 'right' && 'ml-auto'
                            )}
                            onClick={() => toggleSort(col)}
                          >
                            {flexRender(header.column.columnDef.header, header.getContext())}
                            {sorted === 'asc' ? (
                              <ArrowUp aria-hidden />
                            ) : sorted === 'desc' ? (
                              <ArrowDown aria-hidden />
                            ) : null}
                          </Button>
                        ) : (
                          flexRender(header.column.columnDef.header, header.getContext())
                        )}
                      </TableHead>
                    )
                  })}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {padTop > 0 && (
                <tr aria-hidden style={{ height: padTop }}>
                  <td colSpan={colCount} />
                </tr>
              )}
              {shown.map((row) => {
                const dr = row.original
                return (
                  <TableRow
                    key={row.id}
                    onClick={() => {
                      if (!dr.isGroupHeader && block.rowDetail) setDetailKey(dr.key)
                    }}
                    style={virtualize ? { height: ROW_HEIGHT } : undefined}
                    className={cn(
                      'group',
                      dr.isGroupHeader && 'bg-muted/40 font-medium',
                      !dr.isGroupHeader && block.rowDetail && 'cursor-pointer'
                    )}
                  >
                    {block.selectable && (
                      <TableCell className="w-8 px-2 py-1" onClick={(e) => e.stopPropagation()}>
                        {!dr.isGroupHeader && (
                          <Checkbox
                            checked={selectedSet.has(dr.key)}
                            aria-label={`Select ${dr.key}`}
                            onCheckedChange={(v) => toggleRow(dr.key, v === true)}
                          />
                        )}
                      </TableCell>
                    )}
                    {row.getAllCells().map((cell) => (
                      <TableCell
                        key={cell.id}
                        className={cn(
                          'max-w-0 truncate px-2 py-1',
                          (
                            cell.column.columnDef.meta as
                              | { align?: 'left' | 'right' }
                              | undefined
                          )?.align === 'right' && 'text-right'
                        )}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </TableCell>
                    ))}
                  </TableRow>
                )
              })}
              {padBottom > 0 && (
                <tr aria-hidden style={{ height: padBottom }}>
                  <td colSpan={colCount} />
                </tr>
              )}
              {tableRows.length === 0 && (
                <TableRow className="hover:bg-transparent">
                  <TableCell
                    colSpan={colCount}
                    className={cn(
                      'py-6 text-center',
                      error ? 'text-destructive' : 'text-muted-foreground'
                    )}
                  >
                    {error ?? (server?.loading ? 'Loading…' : server && !server.page?.read ? 'Not read yet' : server?.page?.auditing ? 'Auditing…' : block.emptyText ?? 'Nothing to show')}
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </Card>

      {block.rowDetail && (
        <RowDetail
          open={detailKey != null}
          view={block.detailView}
          blocks={block.rowDetail}
          row={detailRow}
          ctx={ctx}
          onClose={() => setDetailKey(null)}
        />
      )}
    </div>
  )
}
