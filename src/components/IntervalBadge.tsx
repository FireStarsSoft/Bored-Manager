import * as React from 'react'
import type { DetailPollingSettings } from '@shared/types'
import { REFRESH_INTERVAL_MS } from '@shared/types'
import { useApp } from '@/state/store'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn, formatInterval } from '@/lib/utils'

/**
 * Interval keys are open-ended: the app owns `system` and `processes`, every
 * other one belongs to a module (and an installed module may declare its own).
 * A key with no label here still shows its interval, just without the tooltip
 * naming the section.
 */
const FAST_LABELS: Record<string, string> = {
  system: 'System metrics',
  processes: 'Processes'
}

/**
 * Empty since 0.4.3, and deliberately still here: the app collects nothing on
 * a slow interval of its own, so every key that reaches this map belongs to an
 * installed module and shows its interval without a name - the documented
 * behaviour above. The map is the seam to add one back through if the app ever
 * grows a slow section again.
 */
const SLOW_LABELS: Record<string, string> = {}

/**
 * fast keys whose collector can be switched off independently of its refresh
 * speed, mapped to the detailPolling entry that says so. `processes` has no
 * detailPolling key of its own - the app-wide Overview top consumers toggle
 * (`overviewTop`) covers it, since that is what actually starts and stops
 * the collector (see applyPollers in server/ipc.ts).
 *
 * `network` and `disk` stay here although the app ships neither module: the two
 * collectors those keys gate are the app's own (perProcessNet/perProcessIo in
 * server/ipc.ts), so a Network or Disk page reading its own interval still has
 * to be told when the thing behind it has been switched off rather than shown
 * a speed that is no longer being kept.
 */
const DETAIL_GATE_KEY: Partial<Record<string, keyof DetailPollingSettings>> = {
  network: 'network',
  disk: 'disk',
  processes: 'overviewTop'
}

/**
 * How often the section it sits in is refreshed. Two sections of the same
 * card can run at very different speeds (disk throughput every second, mount
 * usage every minute), so each one says which one it is.
 */
export function IntervalBadge({
  fast,
  slow,
  className
}: {
  fast?: string
  slow?: string
  className?: string
}): React.JSX.Element {
  const speed = useApp((s) => (fast ? s.settings?.refresh[fast] : undefined))
  const seconds = useApp((s) => (slow ? s.settings?.slowRefresh[slow] : undefined))
  const detailOff = useApp((s) => {
    const key = fast ? DETAIL_GATE_KEY[fast] : undefined
    return key ? s.settings?.detailPolling[key] === 'off' : false
  })

  let label: string
  if (!fast) {
    label = formatInterval(seconds ?? 0)
  } else if (detailOff) {
    label = 'off'
  } else {
    label =
      speed === 'paused' ? 'paused' : formatInterval(REFRESH_INTERVAL_MS[speed ?? 'normal'] / 1000)
  }
  const what = (fast ? FAST_LABELS[fast] : slow ? SLOW_LABELS[slow] : '') || 'This section'
  const explanation =
    label === 'off'
      ? `${what}: the collector is turned off`
      : label === 'paused'
        ? `${what}: polling is paused`
        : label === 'manual'
          ? `${what}: only refreshed on request`
          : `${what}: updated every ${label}`

  return (
    <Tooltip>
      <TooltipTrigger
        className={cn(
          'shrink-0 rounded bg-muted px-1 py-px text-[0.6rem] font-normal normal-case tracking-normal text-muted-foreground',
          className
        )}
      >
        {label}
      </TooltipTrigger>
      <TooltipContent>{explanation}</TooltipContent>
    </Tooltip>
  )
}
