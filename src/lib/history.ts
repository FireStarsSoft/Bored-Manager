import * as React from 'react'
import type { HistoryPoint, HistoryStream } from '@shared/types'
import { api } from '@/lib/api'
import { useApp } from '@/state/store'
import { useDocumentVisible } from '@/lib/visibility'

/** Windows up to this length are served from the live buffer in the store. */
export const LIVE_WINDOW_SEC = 600

/**
 * Average samples into at most `maxPoints` buckets. A card sparkline is a
 * few hundred pixels wide, so drawing thousands of points only costs frames.
 * A bucket's keys are the union over its points, and each key averages only
 * the points that carry a finite number for it: an unread value is not 0. A
 * key no point in the bucket has stays absent, so the chart draws a gap there
 * (same rule as the server's `downsample`).
 */
export function thin<T extends { t: number }>(points: T[], maxPoints: number): T[] {
  if (points.length <= maxPoints || maxPoints <= 0) return points
  const span = points[points.length - 1].t - points[0].t
  if (span <= 0) return points.slice(-maxPoints)
  const bucketMs = span / maxPoints
  const out: T[] = []
  let bucket: T[] = []
  let bucketEnd = points[0].t + bucketMs
  const flush = (): void => {
    if (!bucket.length) return
    const last = bucket[bucket.length - 1]
    const avg: Record<string, number> = { t: last.t }
    const totals = new Map<string, { sum: number; count: number }>()
    for (const p of bucket) {
      for (const [key, value] of Object.entries(p)) {
        if (key === 't') continue
        if (typeof value !== 'number' || !Number.isFinite(value)) continue
        const total = totals.get(key)
        if (total) {
          total.sum += value
          total.count++
        } else {
          totals.set(key, { sum: value, count: 1 })
        }
      }
    }
    for (const [key, { sum, count }] of totals) avg[key] = sum / count
    out.push(avg as unknown as T)
    bucket = []
  }
  for (const p of points) {
    if (p.t > bucketEnd) {
      flush()
      bucketEnd = p.t + bucketMs
    }
    bucket.push(p)
  }
  flush()
  return out
}

/**
 * Chart data for a time window.
 *
 * Short windows come straight from the live buffer. Longer ones are read
 * back (already downsampled) from the metrics history in the main process
 * and get the newest live samples appended, so the chart still moves between
 * refetches. `toPoint` must be stable across renders.
 */
export function useWindowedSeries<T extends { t: number }>(
  stream: HistoryStream,
  windowSec: number,
  live: T[],
  toPoint: (p: HistoryPoint) => T,
  maxPoints = 600,
  /** A module's own history has no live tail to fall back on below the ring
   * window (nothing seeds the bus under the archive's stream name), so its
   * caller forces the archive query at every window instead of only above
   * `LIVE_WINDOW_SEC`. The core `system` stream never sets this - `live` really
   * is live for it. */
  forceArchive = false
): T[] {
  const machineId = useApp((s) => s.activeMachineId)
  const machineRevision = useApp(
    (s) => s.machines.find((machine) => machine.machineId === s.activeMachineId)?.revision ?? 0
  )
  const connected = useApp((s) => s.status.connected)
  const historyEnabled = useApp((s) => s.settings?.history.enabled ?? true)
  const documentVisible = useDocumentVisible()
  const useArchive = connected && historyEnabled && (forceArchive || windowSec > LIVE_WINDOW_SEC)
  const [archive, setArchive] = React.useState<T[]>([])
  const toPointRef = React.useRef(toPoint)
  toPointRef.current = toPoint

  React.useEffect(() => {
    if (!useArchive || !documentVisible) {
      if (!useArchive) setArchive([])
      return
    }
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        if (!machineId) return
        // The server computes `to = Date.now()` itself (see HelloPayload) -
        // this browser's clock never enters into where the window lands.
        const points = await api.history.query(machineId, stream, windowSec, maxPoints)
        if (!cancelled) setArchive(points.map(toPointRef.current))
      } catch (err) {
        if (!cancelled) useApp.getState().noticeError(err)
      }
    }
    void load()
    // One refetch per ~1% of the window: enough to look live, cheap enough
    // that a 24h chart only re-reads the files a few times per hour.
    const everyMs = Math.min(60_000, Math.max(5_000, (windowSec / 60) * 1000))
    const id = setInterval(() => void load(), everyMs)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [
    machineId,
    machineRevision,
    stream,
    windowSec,
    maxPoints,
    useArchive,
    documentVisible
  ])

  return React.useMemo(() => {
    // Relative to the live buffer's own newest point, not the wall clock -
    // same reasoning as pruneByAge's default `now` (src/lib/utils.ts).
    const cutoff = (live.at(-1)?.t ?? Date.now()) - windowSec * 1000
    const recent = live.filter((p) => p.t >= cutoff)
    if (!useArchive) return thin(recent, maxPoints)
    if (!archive.length) return thin(recent, maxPoints)
    const lastArchived = archive[archive.length - 1].t
    return [...archive, ...recent.filter((p) => p.t > lastArchived)]
  }, [archive, live, windowSec, useArchive, maxPoints])
}
