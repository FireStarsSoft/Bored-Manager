import * as React from 'react'
import type { LucideIcon } from 'lucide-react'
import type { Block, PageSpec, WidgetSpec } from '@shared/module-ui'
import { DragHandle } from '@/components/SectionCard'
import { IntervalBadge } from '@/components/IntervalBadge'
import { WindowPicker, useHistoryWindow, useOverviewWindow } from '@/components/WindowPicker'
import { moduleIcon, useModuleManifest } from '@/lib/module-registry'
import { useApp } from '@/state/store'
import { SectionBlockView } from './blocks/SectionBlock'
import { SubnavBlockView } from './blocks/SubnavBlock'
import { NoteBlockView } from './blocks/NoteBlock'
import { StatBlockView } from './blocks/StatBlock'
import { MeterBlockView } from './blocks/MeterBlock'
import { ChartBlockView } from './blocks/ChartBlock'
import { PieBlockView } from './blocks/PieBlock'
import { KeyValueBlockView } from './blocks/KeyValueBlock'
import { ListBlockView } from './blocks/ListBlock'
import { ConditionalBlockView } from './blocks/ConditionalBlock'
import { TableBlockView } from './blocks/TableBlock'
import { StatusCardsBlockView } from './blocks/StatusCardsBlock'
import { LogBlockView } from './blocks/LogBlock'
import { TerminalBlockView } from './blocks/TerminalBlock'
import { ActionsBlockView } from './blocks/ActionsBlock'
import { FormBlockView } from './blocks/FormBlock'
import { CheckFormBlockView } from './blocks/CheckFormBlock'

/**
 * What every block needs to resolve its own data and render at the right
 * size, threaded down through `BlockList` so a nested block (inside a
 * `section` or `conditional`) sees the same page/widget it is part of.
 */
export interface BlockCtx {
  moduleId: string
  /**
   * The active machine this context was built for; null/undefined when
   * nothing is connected. Lets a block (terminal, log, form) act against the
   * machine it actually applies to rather than whatever is active by the time
   * it runs, and lets it reset local state when that machine changes.
   */
  machineId?: string | null
  /** False while the page/widget is not the one on screen - gates `invoke` polling. */
  visible: boolean
  /** Chart window in seconds a `chart` block falls back to when it has none of its own. */
  windowSec: number
  /** Widget-sized (Sparkline, tighter spacing) vs page-sized (DetailChart). */
  compact: boolean
  /** The open row, for blocks rendered inside a table's `rowDetail` drawer - a `path`/arg of `"$row.<key>"` reads from it. */
  scope?: unknown
  /**
   * Set where an Overview card's drag handle and interval label float: the
   * first section leaves room for the handle, shows this icon like the app's
   * own cards, and takes the label into its header row.
   */
  card?: { icon: LucideIcon; fast?: string }
}

function BlockView({ block, ctx }: { block: Block; ctx: BlockCtx }): React.JSX.Element | null {
  switch (block.type) {
    case 'section':
      return <SectionBlockView block={block} ctx={ctx} />
    case 'subnav':
      return <SubnavBlockView block={block} ctx={ctx} />
    case 'note':
      return <NoteBlockView block={block} ctx={ctx} />
    case 'stat':
      return <StatBlockView block={block} ctx={ctx} />
    case 'meter':
      return <MeterBlockView block={block} ctx={ctx} />
    case 'chart':
      return <ChartBlockView block={block} ctx={ctx} />
    case 'pie':
      return <PieBlockView block={block} ctx={ctx} />
    case 'keyValue':
      return <KeyValueBlockView block={block} ctx={ctx} />
    case 'list':
      return <ListBlockView block={block} ctx={ctx} />
    case 'conditional':
      return <ConditionalBlockView block={block} ctx={ctx} />
    case 'table':
      return <TableBlockView block={block} ctx={ctx} />
    case 'statusCards':
      return <StatusCardsBlockView block={block} ctx={ctx} />
    case 'log':
      return <LogBlockView block={block} ctx={ctx} />
    case 'terminal':
      return <TerminalBlockView block={block} ctx={ctx} />
    case 'actions':
      return <ActionsBlockView block={block} ctx={ctx} />
    case 'form':
      return <FormBlockView block={block} ctx={ctx} />
    case 'checkForm':
      return <CheckFormBlockView block={block} ctx={ctx} />
    default:
      return null
  }
}

interface BoundaryState {
  error: Error | null
}

interface BoundaryProps {
  children: React.ReactNode
  /** Names what failed, so the message says which module the user should look at. */
  what: string
}

/**
 * Keeps a throw inside whatever it wraps. Used at two depths: around every
 * block, so one broken card does not blank its page, and around a module's
 * whole page and widget, so a spec the block switch cannot even get into
 * (a bad `blocks` array, a throw while resolving the window) takes down that
 * module's surface rather than the app around it.
 */
class ModuleErrorBoundary extends React.Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error }
  }

  componentDidCatch(error: Error): void {
    console.error(`[BlockRenderer] ${this.props.what} failed to render:`, error)
  }

  render(): React.ReactNode {
    if (this.state.error) {
      return (
        <div className="rounded-md border border-destructive/30 bg-destructive/10 p-2.5 text-xs text-destructive">
          {this.props.what} failed to render: {this.state.error.message}
        </div>
      )
    }
    return this.props.children
  }
}

/** Renders a block array, each one isolated so a broken block cannot blank the rest. */
function blockKey(block: Block, index: number): string {
  const t = typeof block === 'object' && block !== null && 'type' in block ? String(block.type) : 'block'
  return `${t}-${index}`
}

/** `blocks`/`else`/`rowDetail`/`items` groups nested inside one block - same shape a `section`, `conditional` or `subnav` renders. */
function nestedBlockGroups(block: Block): Block[][] {
  const b = block as unknown as Record<string, unknown>
  const groups: Block[][] = []
  if (Array.isArray(b.blocks)) groups.push(b.blocks as Block[])
  if (Array.isArray(b.else)) groups.push(b.else as Block[])
  if (Array.isArray(b.rowDetail)) groups.push(b.rowDetail as Block[])
  // A `subnav` keeps its content under `items[].blocks`, and a group in one
  // keeps its leaves another level down again. Neither was walked here, so a
  // page whose charts all live inside its rail - which is every one of them -
  // looked to `pageHasChart` like a page with no charts at all.
  if (Array.isArray(b.items)) {
    for (const item of b.items) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      if (Array.isArray(entry.blocks)) groups.push(entry.blocks as Block[])
      if (!Array.isArray(entry.items)) continue
      for (const leaf of entry.items) {
        if (typeof leaf !== 'object' || leaf === null) continue
        const inner = leaf as Record<string, unknown>
        if (Array.isArray(inner.blocks)) groups.push(inner.blocks as Block[])
      }
    }
  }
  return groups
}

/**
 * Whether a page has anything a window picker would actually move.
 *
 * A chart that names its own `window` is not one of them - it reads that
 * number and ignores `ctx.windowSec` entirely - so a page built only from
 * fixed-window charts would otherwise grow a control that changes nothing on
 * screen. Every module that pins its windows also ships its own range subnav
 * beside them, which is the control that does work there.
 *
 * The question is asked of the whole page, not of whichever rail entry is
 * open, so a page with one charted tab shows the picker on all of them. That
 * is deliberate: the picker is page furniture, it sits above the rail rather
 * than inside it, and a control that appeared and vanished as the reader moved
 * between tabs would be worse than one that is sometimes idle.
 */
function pageHasChart(blocks: Block[]): boolean {
  return blocks.some(
    (block) =>
      (block.type === 'chart' && block.window == null) ||
      nestedBlockGroups(block).some(pageHasChart)
  )
}

export function BlockList({ blocks, ctx }: { blocks: Block[]; ctx: BlockCtx }): React.JSX.Element {
  // Only the first section is under the card's drag handle.
  const firstSection = ctx.card ? blocks.findIndex((block) => block.type === 'section') : -1
  const below = firstSection < 0 ? ctx : { ...ctx, card: undefined }
  return (
    <>
      {blocks.map((block, i) => (
        <ModuleErrorBoundary key={blockKey(block, i)} what="This block">
          <BlockView block={block} ctx={firstSection >= 0 && i > firstSection ? below : ctx} />
        </ModuleErrorBoundary>
      ))}
    </>
  )
}

/** A module's sidebar page, built entirely from its `ui/pages/<id>.json`. */
export function ModulePage({
  moduleId,
  pageId,
  spec,
  visible
}: {
  moduleId: string
  pageId: string
  spec: PageSpec
  visible: boolean
}): React.JSX.Element {
  const [windowSec, setWindowSec] = useHistoryWindow()
  const machineId = useApp((s) => s.activeMachineId)
  const ctx: BlockCtx = { moduleId, machineId, visible, windowSec, compact: false }
  return (
    <div className="h-full overflow-y-auto p-3">
      {pageHasChart(spec.blocks) && (
        <div className="mb-3 flex items-center justify-end gap-2">
          <WindowPicker value={windowSec} onChange={setWindowSec} />
        </div>
      )}
      <div className="grid grid-cols-1 gap-3">
        <ModuleErrorBoundary what={`Page "${moduleId}/${pageId}"`}>
          <BlockList blocks={spec.blocks} ctx={ctx} />
        </ModuleErrorBoundary>
      </div>
    </div>
  )
}

/** A module's Overview card, built entirely from its `ui/widgets/<id>.json`. */
export function ModuleWidget({
  moduleId,
  widgetId,
  spec,
  visible = true
}: {
  moduleId: string
  widgetId: string
  spec: WidgetSpec
  visible?: boolean
}): React.JSX.Element {
  const overviewWindow = useOverviewWindow()
  const machineId = useApp((s) => s.activeMachineId)
  // The interval marker every app-owned Overview card carries; module cards
  // read their module's own fast key so the same question ("how stale can
  // this be?") is answerable on every card on the grid.
  const fastKey = useApp(
    (s) => s.modules.find((m) => m.manifest.id === moduleId)?.manifest.fastInterval
  )
  const icon = moduleIcon(useModuleManifest(moduleId))
  const ctx: BlockCtx = {
    moduleId,
    machineId,
    visible,
    windowSec: spec.window ?? overviewWindow,
    compact: true,
    card: { icon, fast: fastKey }
  }
  return (
    <div className="group/module-card relative">
      {/*
       * The Overview grid can only drag a card by an element matching
       * `.tm-drag-handle` (OverviewGrid's `dragConfig.handle`); no block knows
       * it might end up as a widget's root, so none of them render one. Added
       * once here instead, floated over whatever the spec's own blocks draw;
       * `card` tells the first section to leave room for it.
       * It stays outside the boundary below so a card that failed can still be
       * dragged out of the way.
       */}
      <div className="absolute left-3 top-2 z-10">
        <DragHandle />
      </div>
      {fastKey && (
        // Hidden once a section header has taken the label in: floating, it
        // would cover that header's refresh button.
        <div
          data-floating-interval
          className="absolute right-2 top-2 z-10 group-has-[[data-card-interval]]/module-card:hidden"
        >
          <IntervalBadge fast={fastKey} />
        </div>
      )}
      <ModuleErrorBoundary what={`Card "${moduleId}.${widgetId}"`}>
        <BlockList blocks={spec.blocks} ctx={ctx} />
      </ModuleErrorBoundary>
    </div>
  )
}
