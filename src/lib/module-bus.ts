import { create } from 'zustand'
import { useStoreWithEqualityFn } from 'zustand/traditional'
import { appendByTime, pruneByAge } from '@/lib/utils'

/**
 * Where the snapshots a module's main half pushes are kept for its renderer
 * half. One store for every module rather than one per module: a card only
 * re-renders when the slice it selected changed, and a module that is switched
 * off simply stops being written to.
 */

/** How much live data is kept per series, matching the core metric buffers
 * and LIVE_WINDOW_SEC (src/lib/history.ts) - a window up to that long has to
 * actually find that much in the ring, or it is not "live" for it. */
const RING_MS = 10 * 60 * 1000

/** `<moduleId>:<event>` - flat keys keep the store shape independent of ids. */
function busKey(moduleId: string, event: string): string {
  return `${moduleId}:${event}`
}

interface Timestamped {
  t: number
}

/**
 * Hard backstop alongside the age-based prune: `pruneByAge` measures age from
 * the ring's own newest sample (see its doc comment), so a ring nothing ever
 * ages out of relative to itself - a feed that stalled, or a module emitting
 * a clock-skewed `t` - would otherwise grow without bound. Twice what RING_MS
 * holds at the fastest tick (1s) is generous headroom, not a tight budget.
 */
const RING_MAX_SAMPLES = 1200

function prune<T extends Timestamped>(arr: T[]): T[] {
  const byAge = pruneByAge(arr, RING_MS)
  return byAge.length > RING_MAX_SAMPLES ? byAge.slice(-RING_MAX_SAMPLES) : byAge
}

interface ModuleBusState {
  /** Growing series, pruned to the last RING_MS. */
  series: Record<string, Timestamped[]>
  /** Single most recent value, for sections that are not charted. */
  latest: Record<string, unknown>
}

const EMPTY: Timestamped[] = []

export const useModuleBus = create<ModuleBusState>(() => ({ series: {}, latest: {} }))

export function pushSeries(moduleId: string, event: string, value: Timestamped): void {
  const key = busKey(moduleId, event)
  useModuleBus.setState((s) => ({
    // appendByTime, not a plain push: a backward server clock step would
    // otherwise leave out-of-order points in the ring for charts to draw.
    series: { ...s.series, [key]: prune(appendByTime(s.series[key] ?? [], value)) }
  }))
}

export function pushLatest(moduleId: string, event: string, value: unknown): void {
  const key = busKey(moduleId, event)
  useModuleBus.setState((s) => ({ latest: { ...s.latest, [key]: value } }))
}

/** Seed a series from what the main process had buffered before we connected. */
export function seedSeries(moduleId: string, event: string, values: Timestamped[]): void {
  const key = busKey(moduleId, event)
  // Pruned like a pushed sample: the main-process ring is the same length, but
  // that keeps "nothing older than RING_MS is in here" true without trusting it.
  useModuleBus.setState((s) => ({ series: { ...s.series, [key]: prune(values) } }))
}

/** Forget everything the modules collected; used on connect, disconnect and loss. */
export function clearModuleBus(): void {
  useModuleBus.setState({ series: {}, latest: {} })
}

/**
 * Forget one module's data. Called when it is switched off, so switching it
 * back on shows "waiting for data" rather than the last snapshot from before -
 * its collectors restart from scratch, and a stale reading looks current.
 */
export function clearModule(moduleId: string): void {
  const prefix = `${moduleId}:`
  useModuleBus.setState((s) => ({
    series: Object.fromEntries(Object.entries(s.series).filter(([k]) => !k.startsWith(prefix))),
    latest: Object.fromEntries(Object.entries(s.latest).filter(([k]) => !k.startsWith(prefix)))
  }))
}

/** Equality fn that always reports "unchanged" - used to freeze a selector's
 * result across pushes while `frozen` is true. */
const ALWAYS_EQUAL = (): boolean => true

/** The live series a module emits under `event`, oldest sample first.
 *
 * `frozen` (for a page that is mounted but not on screen) suppresses
 * re-renders on new pushes by forcing the equality check to always pass,
 * rather than unsubscribing outright - so the moment it goes false again the
 * hook picks up the real current value on the very next render, with no
 * extra effect needed to resync it. */
export function useModuleSeries<T extends Timestamped>(
  moduleId: string,
  event: string,
  frozen = false
): T[] {
  return useStoreWithEqualityFn(
    useModuleBus,
    (s) => (s.series[busKey(moduleId, event)] ?? EMPTY) as T[],
    frozen ? ALWAYS_EQUAL : undefined
  )
}

/** The most recent value a module emitted under `event`, or null. See
 * `useModuleSeries` for what `frozen` does. */
export function useModuleLatest<T>(moduleId: string, event: string, frozen = false): T | null {
  return useStoreWithEqualityFn(
    useModuleBus,
    (s) => (s.latest[busKey(moduleId, event)] as T | undefined) ?? null,
    frozen ? ALWAYS_EQUAL : undefined
  )
}
