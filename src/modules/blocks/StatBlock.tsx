import * as React from 'react'
import { Gauge } from 'lucide-react'
import type { StatBlock } from '@shared/module-ui'
import type { ChartPoint } from '@/components/charts'
import { StatCard } from '@/components/StatCard'
import { ATTENTION_ARIA, ATTENTION_CLASS } from '@/lib/attention'
import { BlockData } from '../binding'
import { formatBlockValue } from '../format'
import type { BlockCtx } from '../BlockRenderer'
import { evaluateWhen } from './ConditionalBlock'

export function StatBlockView({ block, ctx }: { block: StatBlock; ctx: BlockCtx }): React.JSX.Element {
  // Same nesting the spark below uses, one level out: a second binding, held
  // in a const so its narrowing survives into the callback.
  const attention = block.attention
  return (
    <BlockData moduleId={ctx.moduleId} source={block.source} opts={ctx}>
      {({ value }) =>
        attention ? (
          <BlockData moduleId={ctx.moduleId} source={attention.source} opts={ctx}>
            {({ value: raw }) => (
              <StatSpark block={block} ctx={ctx} value={value} attention={evaluateWhen(attention, raw)} />
            )}
          </BlockData>
        ) : (
          <StatSpark block={block} ctx={ctx} value={value} />
        )
      }
    </BlockData>
  )
}

function StatSpark({
  block,
  ctx,
  value,
  attention
}: {
  block: StatBlock
  ctx: BlockCtx
  value: unknown
  attention?: boolean
}): React.JSX.Element {
  return block.spark && ctx.visible ? (
    <BlockData moduleId={ctx.moduleId} source={block.spark.source} opts={ctx}>
      {({ value: sparkValue }) => (
        <StatContent block={block} value={value} sparkValue={sparkValue} attention={attention} />
      )}
    </BlockData>
  ) : (
    <StatContent block={block} value={value} attention={attention} />
  )
}

function StatContent({
  block,
  value,
  sparkValue,
  attention = false
}: {
  block: StatBlock
  value: unknown
  sparkValue?: unknown
  attention?: boolean
}): React.JSX.Element {
  const sparkKey = block.spark?.key

  const sparkPoints = React.useMemo<ChartPoint[]>(() => {
    if (!block.spark || !Array.isArray(sparkValue)) return []
    return (sparkValue as Array<Record<string, unknown>>)
      .filter((p) => p && typeof p === 'object' && typeof p['t'] === 'number')
      .map((p): ChartPoint => {
        const value = p[sparkKey as string]
        const point: ChartPoint = { t: p['t'] as number }
        if (typeof value === 'number' && Number.isFinite(value)) point.v = value
        return point
      })
  }, [block.spark, sparkValue, sparkKey])

  return (
    <StatCard
      title={block.label}
      icon={Gauge}
      color="primary"
      value={formatBlockValue(block.format, value)}
      data={block.spark ? sparkPoints : undefined}
      series={block.spark ? [{ key: 'v', color: 'primary' }] : undefined}
      formatValue={(v) => formatBlockValue(block.format, v)}
      // The card already carries a ring-1; twMerge keeps the destructive
      // colour from this one and drops the neutral one it shipped with.
      className={attention ? ATTENTION_CLASS : undefined}
      {...(attention ? ATTENTION_ARIA : {})}
    />
  )
}
