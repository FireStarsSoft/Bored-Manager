import * as React from 'react'
import type { AttentionWhen, ConditionalBlock, ConditionalWhen } from '@shared/module-ui'
import { BlockData, resolvePath } from '../binding'
import { BlockList, type BlockCtx } from '../BlockRenderer'

/**
 * `ConditionalWhen` and `AttentionWhen` are the same shape and the shared
 * validator checks them as one (see `checkWhen` in shared/module-ui.ts), so
 * they resolve through one implementation here too - a spec that reads true
 * for a `conditional` has to read true for an `attention` on the same data.
 *
 * `raw` is whatever the clause's own `source` resolved to; `when.path` picks
 * the field out of it, exactly as it does for a `conditional`.
 */
export function evaluateWhen(when: ConditionalWhen | AttentionWhen, raw: unknown): boolean {
  const value = resolvePath(raw, when.path)
  switch (when.op) {
    case 'exists':
      return value != null
    case 'eq':
      return value === when.value
    case 'gt':
      return Number(value) > Number(when.value)
    default:
      return false
  }
}

export function ConditionalBlockView({
  block,
  ctx
}: {
  block: ConditionalBlock
  ctx: BlockCtx
}): React.JSX.Element | null {
  return (
    <BlockData moduleId={ctx.moduleId} source={block.when.source} opts={ctx}>
      {({ value: raw }) => {
        if (evaluateWhen(block.when, raw)) return <BlockList blocks={block.blocks} ctx={ctx} />
        if (block.else) return <BlockList blocks={block.else} ctx={ctx} />
        return null
      }}
    </BlockData>
  )
}
