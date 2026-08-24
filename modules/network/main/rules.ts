/**
 * How high this module will let a kernel limit be set. These are guard rails,
 * not the limits themselves: they stop a typo turning `fs.file-max` into
 * something that costs a machine its memory, and can be raised for this
 * install of Bored Manager if one genuinely needs it.
 *
 * They live in the module's own settings (`ctx.configGet/Set`), not per-host
 * data: raising a bound here raises it for every machine this app connects
 * to, not just the one open when it was changed.
 */
import type { ModuleContext } from '@shared/modules'

export interface NetRules {
  /** Highest neighbour table threshold that may be written. */
  maxGcThresh3: number
  /** Highest fs.file-max / fs.nr_open that may be written. */
  maxFileMax: number
  maxInotifyWatches: number
}

export const DEFAULT_NET_RULES: NetRules = {
  maxGcThresh3: 1_000_000,
  maxFileMax: 50_000_000,
  maxInotifyWatches: 10_000_000
}

export function effectiveNetRules(ctx: ModuleContext): NetRules {
  const out = { ...DEFAULT_NET_RULES }
  const overrides = (ctx.configGet() as { rules?: unknown } | null)?.rules
  if (typeof overrides !== 'object' || overrides === null) return out
  for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
    if (!(key in DEFAULT_NET_RULES)) continue
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    out[key as keyof NetRules] = value
  }
  return out
}
