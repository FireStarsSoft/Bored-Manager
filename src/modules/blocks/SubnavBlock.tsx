import * as React from 'react'
import { ChevronRight } from 'lucide-react'
import type { SubnavBlock, SubnavGroup, SubnavItem, SubnavLeaf } from '@shared/module-ui'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { iconByName } from '@/lib/module-registry'
import { BlockList, type BlockCtx } from '../BlockRenderer'

function isGroup(item: SubnavItem): item is SubnavGroup {
  return Array.isArray((item as SubnavGroup).items)
}

/**
 * Every leaf in the rail, in document order.
 *
 * Selection is a leaf id and nothing else, because a group is a heading with
 * no pane behind it. Resolving `initial`, the fallback and the content pane all
 * ask this list rather than `block.items`: reading the top level directly is
 * what would make a rail whose first entry is a group settle on an id no pane
 * matches, and render a page with nothing on it.
 */
function leavesOf(items: readonly SubnavItem[]): SubnavLeaf[] {
  const out: SubnavLeaf[] = []
  for (const item of items) {
    if (isGroup(item)) out.push(...item.items)
    else out.push(item)
  }
  return out
}

function defaultLeafId(block: SubnavBlock, leaves: readonly SubnavLeaf[]): string {
  if (block.initial && leaves.some((leaf) => leaf.id === block.initial)) return block.initial
  return leaves[0]?.id ?? ''
}

function LeafButton({
  leaf,
  current,
  nested,
  onSelect
}: {
  leaf: SubnavLeaf
  current: boolean
  nested: boolean
  onSelect: (id: string) => void
}): React.JSX.Element {
  const Icon = leaf.icon ? iconByName(leaf.icon) : null
  return (
    <Button
      type="button"
      variant={current ? 'secondary' : 'ghost'}
      size="sm"
      aria-current={current ? 'page' : undefined}
      className={cn(
        'shrink-0 md:w-full md:justify-start',
        // Indented only in the vertical rail: in the horizontal strip below
        // `md` there is no heading above it to be indented under.
        nested && 'md:pl-7',
        !current && 'text-muted-foreground'
      )}
      onClick={() => onSelect(leaf.id)}
    >
      {Icon && <Icon className="size-4 shrink-0" aria-hidden />}
      {leaf.label}
    </Button>
  )
}

/**
 * A group in the rail: the same disclosure the app's own sidebar uses to
 * expand a module into its pages, down to the rotating chevron and the 200ms
 * open.
 *
 * It opens itself whenever one of its leaves is the selected one, so arriving
 * by `initial` - or on a spec whose landing leaf lives inside a group - never
 * leaves the current pane's heading shut above it.
 *
 * Two things about the markup are deliberate. Below `md` the rail is a
 * horizontal strip, where a disclosure opening downwards has nowhere to go, so
 * the heading is hidden and `display: contents` lifts the leaves out to become
 * direct items of that strip - the group contributes only its children. And
 * the open/close is a `grid-template-rows` transition rather than the sidebar's
 * Radix collapsible, because a collapsible that hides its content when closed
 * cannot also be the pass-through `contents` wrapper the strip needs: rendering
 * the leaves a second time for the narrow layout would put every one of them in
 * the document twice.
 */
function GroupRail({
  group,
  activeId,
  onSelect
}: {
  group: SubnavGroup
  activeId: string
  onSelect: (id: string) => void
}): React.JSX.Element {
  const childActive = group.items.some((leaf) => leaf.id === activeId)
  const [open, setOpen] = React.useState(childActive)

  React.useEffect(() => {
    if (childActive) setOpen(true)
  }, [childActive])

  const Icon = group.icon ? iconByName(group.icon) : null
  const contentId = `subnav-group-${group.id}`
  return (
    <div className="contents md:flex md:flex-col md:gap-1">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-expanded={open}
        aria-controls={contentId}
        className={cn(
          'hidden w-full justify-start md:flex',
          !childActive && 'text-muted-foreground'
        )}
        onClick={() => setOpen((was) => !was)}
      >
        {Icon && <Icon className="size-4 shrink-0" aria-hidden />}
        <span className="min-w-0 truncate">{group.label}</span>
        <ChevronRight
          className={cn('ml-auto size-3.5 shrink-0 transition-transform', open && 'rotate-90')}
          aria-hidden
        />
      </Button>
      <div
        id={contentId}
        className={cn(
          'contents md:grid md:transition-[grid-template-rows] md:duration-200 md:ease-out',
          open ? 'md:grid-rows-[1fr]' : 'md:grid-rows-[0fr]'
        )}
      >
        {/* Clipped to zero height is not hidden: the leaves stayed in the tab
            order and in the accessibility tree, so a closed group handed a
            keyboard user six invisible buttons and a screen reader read out
            every leaf it had just announced as collapsed. `invisible` removes
            them from both, and the delay lets the height finish animating
            before they go. Only at `md` - below it the group is flattened into
            the strip and there is nothing to collapse. */}
        <div
          className={cn(
            'contents md:flex md:min-h-0 md:flex-col md:gap-1 md:overflow-hidden',
            'md:transition-[visibility] md:duration-200',
            !open && 'md:invisible md:delay-200'
          )}
        >
          {group.items.map((leaf) => (
            <LeafButton
              key={leaf.id}
              leaf={leaf}
              current={leaf.id === activeId}
              nested
              onSelect={onSelect}
            />
          ))}
        </div>
      </div>
    </div>
  )
}

export function SubnavBlockView({
  block,
  ctx
}: {
  block: SubnavBlock
  ctx: BlockCtx
}): React.JSX.Element {
  const leaves = React.useMemo(() => leavesOf(block.items), [block])
  const [selectedId, setSelectedId] = React.useState(() => defaultLeafId(block, leaves))
  const activeId = leaves.some((leaf) => leaf.id === selectedId)
    ? selectedId
    : defaultLeafId(block, leaves)

  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-md border border-border md:flex-row">
      <nav
        aria-label="Page sections"
        className="flex shrink-0 gap-1 overflow-x-auto border-b border-border p-2 md:w-44 md:flex-col md:overflow-x-visible md:border-b-0 md:border-r"
      >
        {block.items.map((item) =>
          isGroup(item) ? (
            <GroupRail
              key={item.id}
              group={item}
              activeId={activeId}
              onSelect={setSelectedId}
            />
          ) : (
            <LeafButton
              key={item.id}
              leaf={item}
              current={item.id === activeId}
              nested={false}
              onSelect={setSelectedId}
            />
          )
        )}
      </nav>

      <div className="min-w-0 flex-1 p-3">
        {leaves.map((leaf) => {
          const current = leaf.id === activeId
          return (
            <div key={leaf.id} className={cn('grid min-w-0 grid-cols-1 gap-3', !current && 'hidden')}>
              <BlockList
                blocks={leaf.blocks}
                ctx={{ ...ctx, visible: ctx.visible && current }}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}
