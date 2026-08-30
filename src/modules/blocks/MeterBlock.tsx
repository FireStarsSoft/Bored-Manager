import * as React from 'react'
import type { MeterBlock } from '@shared/module-ui'
import { MeterBar } from '@/components/charts'
import { BlockData } from '../binding'
import { formatBlockValue } from '../format'
import type { BlockCtx } from '../BlockRenderer'
import { evaluateWhen } from './ConditionalBlock'

export function MeterBlockView({ block, ctx }: { block: MeterBlock; ctx: BlockCtx }): React.JSX.Element {
  // Held in a const so the narrowing survives into the callback below, and so
  // the clause's own source is only ever subscribed to when a spec asked for
  // one - it is a second, independent binding, not a path into the value.
  const attention = block.attention
  return (
    <BlockData moduleId={ctx.moduleId} source={block.source} opts={ctx}>
      {({ value }) =>
        attention ? (
          <BlockData moduleId={ctx.moduleId} source={attention.source} opts={ctx}>
            {({ value: raw }) => (
              <MeterContent block={block} value={value} attention={evaluateWhen(attention, raw)} />
            )}
          </BlockData>
        ) : (
          <MeterContent block={block} value={value} />
        )
      }
    </BlockData>
  )
}

function MeterContent({
  block,
  value,
  attention = false
}: {
  block: MeterBlock
  value: unknown
  attention?: boolean
}): React.JSX.Element {
  const num = typeof value === 'number' ? value : Number(value) || 0
  const max = block.max ?? 100
  const pct = max > 0 ? (num / max) * 100 : 0
  return (
    <div className="flex items-center gap-2 py-0.5 text-xs">
      <span className="min-w-0 flex-1 truncate">{block.label}</span>
      <div className="w-24 shrink-0">
        <MeterBar pct={pct} attention={attention} />
      </div>
      <span className="w-16 shrink-0 text-right font-medium">
        {formatBlockValue(block.format, value)}
      </span>
    </div>
  )
}
