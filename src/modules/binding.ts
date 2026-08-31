/**
 * Resolving one block's `DataSource` to a value, whatever kind it is. Every
 * branch below is a hook that always runs (never called conditionally) - only
 * the one matching `source.kind` does anything, the rest sit idle - so this
 * stays legal under the rules of hooks no matter which kind a given block
 * declares.
 */
import * as React from 'react'
import type { ActionSpec, DataSource } from '@shared/module-ui'
import { REFRESH_INTERVAL_MS, SYSTEM_HISTORY_STREAM, type HistoryPoint } from '@shared/types'
import { pruneByAge } from '@/lib/utils'
import { isTransportNoise } from '@/lib/ws-client'
import { useApp } from '@/state/store'
import { useModuleLatest, useModuleSeries } from '@/lib/module-bus'
import { useWindowedSeries } from '@/lib/history'
import { moduleCall, useAppSettings } from '@/lib/modules'
import { useModuleManifest } from '@/lib/module-registry'
import { errorMessage } from '@/lib/utils'
import { useDocumentVisible } from '@/lib/visibility'

/** Default chart window when a block does not say otherwise (matches the live buffer). */
export const DEFAULT_BLOCK_WINDOW_SEC = 60

/** Marks a string as "read from the current scope" instead of a literal value or a path into the source. */
const SCOPE_PREFIX = '$row.'
/**
 * The whole scope, rather than a field of it - what a `keyValue` inside a
 * `rowDetail` binds to when its rows name the row's own keys.
 *
 * Spelled without the dot because that is what a spec author writes, and the
 * dotted form alone meant `"$row"` fell through to `resolvePath` as an
 * ordinary path into the stream payload, where no such key exists: every value
 * in the panel rendered as an em-dash and nothing said why.
 */
const SCOPE_SELF = '$row'
const NOOP = (): void => undefined
const EMPTY_HISTORY: HistoryPoint[] = []

type StreamSource = Extract<DataSource, { kind: 'stream' }>
type InvokeSource = Extract<DataSource, { kind: 'invoke' }>
type HistorySource = Extract<DataSource, { kind: 'history' }>
type CoreSource = Extract<DataSource, { kind: 'core' }>

export interface ResolvedBlockData {
  value: unknown
  refetch: () => void
  /** The invoke source's latest failure message, or undefined once it last
   * succeeded. Absent (not just undefined) for every other source kind. */
  error?: string
}

interface BlockDataProps {
  moduleId: string
  source: DataSource
  opts: { visible: boolean; windowSec?: number; scope?: unknown }
  children: (data: ResolvedBlockData) => React.ReactNode
}

function isScopeRef(value: unknown): value is string {
  return typeof value === 'string' && (value === SCOPE_SELF || value.startsWith(SCOPE_PREFIX))
}

/** The path inside the scope a `$row`/`$row.x` reference names; empty means the scope itself. */
function scopePath(value: string): string {
  return value === SCOPE_SELF ? '' : value.slice(SCOPE_PREFIX.length)
}

/**
 * Read one field out of a resolved value by a dot path (`"mem.used"`,
 * `"gpus.0.temp"`). Absent for a `stream`/`core` source that already IS the
 * value a block wants (a chart's series array, for instance) - only applied
 * when the block spec sets `path`.
 */
export function resolvePath(value: unknown, path: string | undefined): unknown {
  if (!path) return value
  let cur: unknown = value
  for (const segment of path.split('.')) {
    if (cur == null) return undefined
    if (Array.isArray(cur)) {
      const index = Number(segment)
      cur = Number.isInteger(index) ? cur[index] : undefined
    } else if (typeof cur === 'object') {
      cur = (cur as Record<string, unknown>)[segment]
    } else {
      return undefined
    }
  }
  return cur
}

/** `path` starting with `$row.` reads straight from the scope (the open row/drawer) instead of the source's own value. */
function applyPath(raw: unknown, path: string | undefined, scope: unknown): unknown {
  if (isScopeRef(path)) return resolvePath(scope, scopePath(path))
  return resolvePath(raw, path)
}

/** Same `$row.` convention, applied to every element of an args array (`ActionSpec.args`, an `invoke` source's `args`). */
export function substituteScopeArgs(args: unknown[] | undefined, scope: unknown): unknown[] {
  return (args ?? []).map((a) => (isScopeRef(a) ? resolvePath(scope, scopePath(a)) : a))
}

/**
 * The full, ordered argument list for one `ActionSpec` call: `argsFromRow`
 * first (the row's own identity - a pid, a container id), then the literal
 * `args`, then whatever the caller appends (a prompt value, form field
 * values). Matches how every real method is shaped: `kill(pid, signal)`,
 * `containerAction(id, action)`, `setPersistence(index, enabled)`.
 */
export function resolveActionArgs(action: ActionSpec, scope: unknown, extra: unknown[] = []): unknown[] {
  const fromRow = (action.argsFromRow ?? []).map((key) => resolvePath(scope, key))
  return [...fromRow, ...substituteScopeArgs(action.args, scope), ...extra]
}

function useStreamValue(
  moduleId: string,
  source: StreamSource,
  scope: unknown,
  windowSec: number,
  visible: boolean
): unknown {
  const event = source.event
  const manifest = useModuleManifest(moduleId)
  const streamKind = manifest?.streams?.find((s) => s.event === event)?.kind
  // A page that is mounted but hidden (see Dashboard's `hidden` toggle) has no
  // reason to re-render on every push its module makes while nobody is
  // looking at it - freeze both selectors until it is visible again.
  const latest = useModuleLatest(moduleId, event, !visible)
  const series = useModuleSeries(moduleId, event, !visible)
  // pruneByAge cuts relative to the ring's own newest sample by default (see
  // its doc comment) - exactly what a live series wants here too.
  const windowed = React.useMemo(
    () => (streamKind === 'series' ? pruneByAge(series, windowSec * 1000) : series),
    [series, windowSec, streamKind]
  )
  const raw = streamKind === 'series' ? windowed : latest
  return applyPath(raw, source.path, scope)
}

/** Invoke's value plus a manual `refetch` - a table's row actions call this after a change (kill, renice, ...). */
function useInvokeValue(
  moduleId: string,
  source: InvokeSource,
  visible: boolean,
  scope: unknown
): [unknown, () => void, string | undefined] {
  const method = source.method
  const intervalKey = source.intervalKey
  const machineId = useApp((state) => state.activeMachineId)
  const machineRevision = useApp(
    (state) =>
      state.machines.find((machine) => machine.machineId === state.activeMachineId)?.revision ?? 0
  )
  const args = React.useMemo(
    () => substituteScopeArgs(source.args, scope),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(source.args), scope]
  )
  const speed = useAppSettings()?.refresh[intervalKey ?? '']
  const documentVisible = useDocumentVisible()
  const [value, setValue] = React.useState<unknown>(undefined)
  const [error, setError] = React.useState<string | undefined>(undefined)
  const [reloadTick, setReloadTick] = React.useState(0)
  const argsKey = JSON.stringify(args)
  const refetch = React.useCallback(() => setReloadTick((t) => t + 1), [])
  const inFlightRef = React.useRef<Promise<void> | null>(null)
  const pendingRunRef = React.useRef<(() => void) | null>(null)
  // Identity of what is being invoked - as opposed to reloadTick/speed/
  // machineRevision, which re-run the effect for a genuinely fresh network
  // call but must not blank the value already on screen while it is in
  // flight (stale-while-revalidate).
  const identityKey = `${machineId ?? ''}|${moduleId}|${method}|${argsKey}`
  const lastIdentityRef = React.useRef<string | null>(null)
  // Dedupes the error toast: a poll that keeps failing with the exact same
  // message should only interrupt the user once, not on every tick.
  const lastErrorRef = React.useRef<string | undefined>(undefined)

  React.useEffect(() => {
    if (!visible || !documentVisible || !machineId) return
    let cancelled = false
    if (lastIdentityRef.current !== identityKey) {
      setValue(undefined)
      setError(undefined)
      lastIdentityRef.current = identityKey
    }
    const run = (): void => {
      if (inFlightRef.current) {
        pendingRunRef.current = run
        return
      }
      const work = (async (): Promise<void> => {
        try {
          const next = await moduleCall(moduleId, method, ...args)
          if (!cancelled) {
            setValue(next)
            setError(undefined)
          }
        } catch (err) {
          if (!cancelled) {
            const message = `${moduleId}.${method}: ${errorMessage(err)}`
            setError(message)
            // Reflects the true current state even when the toast below is
            // suppressed - as a repeat of the last one, or as the server going
            // away, which a page of blocks would otherwise report once per
            // block per reconnect attempt for as long as it takes to come back.
            if (lastErrorRef.current !== message) {
              lastErrorRef.current = message
              if (!isTransportNoise(err, useApp.getState().server)) {
                useApp.getState().showNotice('error', message)
              }
            }
          }
        }
      })()
      inFlightRef.current = work
      void work.finally(() => {
        if (inFlightRef.current === work) inFlightRef.current = null
        const pending = pendingRunRef.current
        pendingRunRef.current = null
        pending?.()
      })
    }
    run()
    if (!intervalKey) {
      return () => {
        cancelled = true
        if (pendingRunRef.current === run) pendingRunRef.current = null
      }
    }
    const ms = REFRESH_INTERVAL_MS[speed ?? 'normal']
    if (ms <= 0) {
      return () => {
        cancelled = true
        if (pendingRunRef.current === run) pendingRunRef.current = null
      }
    }
    const id = setInterval(run, ms)
    return () => {
      cancelled = true
      if (pendingRunRef.current === run) pendingRunRef.current = null
      clearInterval(id)
    }
    // args is already content-stable via argsKey below; re-running for every new array
    // identity would restart polling on every render for no reason.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    visible,
    documentVisible,
    machineId,
    machineRevision,
    moduleId,
    method,
    argsKey,
    intervalKey,
    speed,
    reloadTick
  ])

  return [applyPath(value, source.path, scope), refetch, error]
}

/** `keys` is what a `history` source is allowed to show - drop anything else so a live-tail
 * point (which may carry fields the archive does not, or vice versa) cannot show a field
 * for half a chart's width and then lose it at the archive/live seam. */
function projectPoint(keys: readonly string[]): (p: HistoryPoint) => HistoryPoint {
  return (p) => {
    const out: HistoryPoint = { t: p.t }
    for (const key of keys) {
      const v = p[key]
      if (typeof v === 'number') out[key] = v
    }
    return out
  }
}

function useHistoryValue(moduleId: string, source: HistorySource, windowSec: number): unknown {
  const stream = source.stream
  const manifest = useModuleManifest(moduleId)
  // A module's own history is written under its id, but its live points arrive
  // on whichever `series` stream it declared - not necessarily named the same.
  // `liveEvent` says which; absent that, the module's one `series` stream (if
  // it only has one) is the only reasonable default.
  const liveEvent = source.liveEvent ?? manifest?.streams?.find((decl) => decl.kind === 'series')?.event ?? null
  const coreSystem = useApp((s) =>
    stream === SYSTEM_HISTORY_STREAM
      ? (s.system as unknown as HistoryPoint[])
      : EMPTY_HISTORY
  )
  const moduleSeries = useModuleSeries<HistoryPoint>(moduleId, liveEvent ?? '')
  const rawLive = stream === SYSTEM_HISTORY_STREAM ? coreSystem : moduleSeries
  const toPoint = React.useMemo(() => projectPoint(source.keys), [source.keys])
  const live = React.useMemo(() => rawLive.map(toPoint), [rawLive, toPoint])
  // A module's own history is only ever reachable through this archive query
  // (nothing seeds the bus under the archive's own stream name), so short
  // windows have to force it rather than trusting a live tail that does not
  // exist yet. The server answers this from its 30-minute RAM ring, not disk,
  // so a 60s chart does not wait on the five-minute flush.
  const forceArchive = stream !== SYSTEM_HISTORY_STREAM
  return useWindowedSeries(stream, windowSec, live, toPoint, undefined, forceArchive)
}

function useCoreValue(source: CoreSource, scope: unknown): unknown {
  const system = useApp((s) => (source.stream === 'system' ? s.system : EMPTY_HISTORY))
  const top = useApp((s) => (source.stream === 'top' ? s.topNow : null))
  const services = useApp((s) => (source.stream === 'services' ? s.servicesNow : null))
  if (source.stream === 'system') return applyPath(system.at(-1), source.path, scope)
  if (source.stream === 'top') return applyPath(top, source.path, scope)
  if (source.stream === 'services') return applyPath(services, source.path, scope)
  return undefined
}

function StreamData({ moduleId, source, opts, children }: Omit<BlockDataProps, 'source'> & {
  source: StreamSource
}): React.JSX.Element {
  const value = useStreamValue(
    moduleId,
    source,
    opts.scope,
    opts.windowSec ?? DEFAULT_BLOCK_WINDOW_SEC,
    opts.visible
  )
  return React.createElement(React.Fragment, null, children({ value, refetch: NOOP }))
}

function InvokeData({ moduleId, source, opts, children }: Omit<BlockDataProps, 'source'> & {
  source: InvokeSource
}): React.JSX.Element {
  const [value, refetch, error] = useInvokeValue(moduleId, source, opts.visible, opts.scope)
  return React.createElement(React.Fragment, null, children({ value, refetch, error }))
}

function HistoryData({ moduleId, source, opts, children }: Omit<BlockDataProps, 'source'> & {
  source: HistorySource
}): React.JSX.Element {
  const value = useHistoryValue(
    moduleId,
    source,
    opts.windowSec ?? DEFAULT_BLOCK_WINDOW_SEC
  )
  return React.createElement(React.Fragment, null, children({ value, refetch: NOOP }))
}

function CoreData({ source, opts, children }: Omit<BlockDataProps, 'source' | 'moduleId'> & {
  source: CoreSource
}): React.JSX.Element {
  const value = useCoreValue(source, opts.scope)
  return React.createElement(React.Fragment, null, children({ value, refetch: NOOP }))
}

/**
 * A component boundary, rather than a conditional hook. Changing source kind
 * remounts the matching resolver, so a stream block never subscribes to core
 * metrics and an invoke block never keeps an archive query alive.
 */
export function BlockData(props: BlockDataProps): React.JSX.Element {
  switch (props.source.kind) {
    case 'stream':
      return React.createElement(StreamData, { ...props, key: 'stream', source: props.source })
    case 'invoke':
      return React.createElement(InvokeData, { ...props, key: 'invoke', source: props.source })
    case 'history':
      return React.createElement(HistoryData, { ...props, key: 'history', source: props.source })
    case 'core':
      return React.createElement(CoreData, { ...props, key: 'core', source: props.source })
  }
}
