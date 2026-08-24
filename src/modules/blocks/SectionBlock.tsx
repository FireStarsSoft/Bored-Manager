import * as React from 'react'
import type { SectionBlock } from '@shared/module-ui'
import { Card } from '@/components/ui/card'
import { SlowRefresh } from '@/components/slow-refresh'
import { cn } from '@/lib/utils'
import { BlockData } from '../binding'
import { BlockList, type BlockCtx } from '../BlockRenderer'

/** Tailwind needs the literal class names in source - a template string would not survive the JIT scan. */
const COLUMN_CLASSES: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-1 sm:grid-cols-2',
  3: 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3',
  4: 'grid-cols-2 sm:grid-cols-4'
}

export function SectionBlockView({ block, ctx }: { block: SectionBlock; ctx: BlockCtx }): React.JSX.Element {
  return (
    <Card className="p-3">
      {(block.title || block.slowTarget) && (
        <div className="mb-2 flex items-center justify-between gap-2">
          {block.title ? (
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{block.title}</div>
          ) : (
            <span />
          )}
          {block.slowTarget && <SectionSlowRefresh target={block.slowTarget} at={block.slowAt} ctx={ctx} />}
        </div>
      )}
      <div className={cn('grid gap-3', COLUMN_CLASSES[block.columns ?? 1] ?? COLUMN_CLASSES[1])}>
        <BlockList blocks={block.blocks} ctx={ctx} />
      </div>
    </Card>
  )
}

function SectionSlowRefresh({
  target,
  at,
  ctx
}: {
  target: string
  at: SectionBlock['slowAt']
  ctx: BlockCtx
}): React.JSX.Element {
  if (!at) return <SlowRefresh target={target} />
  return (
    <BlockData moduleId={ctx.moduleId} source={at} opts={ctx}>
      {({ value }) => <SlowRefresh target={target} at={typeof value === 'number' ? value : undefined} />}
    </BlockData>
  )
}
