import * as React from 'react'
import type { DataPage, DataSource, PageQuery } from '@shared/module-ui'
import { REFRESH_INTERVAL_MS } from '@shared/types'
import { isRecord } from '@shared/validation'
import { moduleCall, useAppSettings } from '@/lib/modules'
import { useDocumentVisible } from '@/lib/visibility'
import { errorMessage } from '@/lib/utils'
import { useApp } from '@/state/store'
import { substituteScopeArgs } from './binding'

export type InvokeSource = Extract<DataSource, { kind: 'invoke' }>
export const PAGE_SIZES = [50, 100, 500] as const

export function usePageQuery(sort = ''): {
  query: PageQuery
  setQuery: React.Dispatch<React.SetStateAction<PageQuery>>
  filter: string
  setFilter: React.Dispatch<React.SetStateAction<string>>
} {
  const [query, setQuery] = React.useState<PageQuery>({ offset: 0, limit: 50, filter: '', sort })
  const [filter, setFilter] = React.useState('')
  React.useEffect(() => {
    const timer = setTimeout(() => setQuery(q => q.filter === filter ? q : { ...q, offset: 0, filter }), 250)
    return () => clearTimeout(timer)
  }, [filter])
  return { query, setQuery, filter, setFilter }
}

/** A malformed reply is an error, never a successfully read empty page. */
export function readPage<Row>(raw: unknown): DataPage<Row> {
  if (isRecord(raw) && raw.ok === false) throw new Error(String(raw.error ?? raw.reason ?? 'The module refused this page'))
  const count = (n: unknown): boolean => n === null || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
  if (!isRecord(raw) || !Array.isArray(raw.rows) || !count(raw.total) || !count(raw.matching) ||
      typeof raw.read !== 'boolean' || typeof raw.capped !== 'boolean' ||
      !(raw.auditing === null || (isRecord(raw.auditing) && raw.auditing.done !== null && raw.auditing.total !== null && count(raw.auditing.done) && count(raw.auditing.total)))) {
    throw new Error('Invalid paged response')
  }
  return raw as unknown as DataPage<Row>
}

export function pageSummary(page: DataPage<unknown> | undefined): string {
  if (!page?.read) return 'Not read yet'
  const counts = `${page.matching ?? 'Unknown'} matching / ${page.total ?? 'unknown'} total`
  return page.auditing ? `${counts} · Auditing ${page.auditing.done}/${page.auditing.total}` : counts
}

export function usePagedSource<Row>(moduleId: string, source: InvokeSource, query: PageQuery, visible: boolean, scope?: unknown): {
  page?: DataPage<Row>; loading: boolean; error?: string; refetch: () => void; identity: string
} {
  const machineId = useApp(s => s.activeMachineId)
  const revision = useApp(s => s.machines.find(m => m.machineId === s.activeMachineId)?.revision ?? 0)
  const documentVisible = useDocumentVisible()
  const speed = useAppSettings()?.refresh[source.intervalKey ?? '']
  const argsKey = JSON.stringify([...substituteScopeArgs(source.args, scope), query])
  const identity = JSON.stringify([machineId, moduleId, source.method, argsKey])
  const [result, setResult] = React.useState<{ identity: string; page?: DataPage<Row>; error?: string; loading: boolean }>({ identity: '', loading: false })
  const [tick, setTick] = React.useState(0)
  const refetch = React.useCallback(() => setTick(t => t + 1), [])
  React.useEffect(() => {
    if (!visible || !documentVisible || !machineId) return
    let cancelled = false
    let busy = false
    const run = async (): Promise<void> => {
      if (busy || cancelled) return
      busy = true
      setResult(old => ({ ...(old.identity === identity ? old : {}), identity, loading: true }))
      try {
        const page = readPage<Row>(await moduleCall(moduleId, source.method, ...JSON.parse(argsKey)))
        if (page.rows.length > query.limit) throw new Error('Paged response exceeded the requested limit')
        if (!cancelled) setResult({ identity, page, loading: false })
      } catch (err) {
        if (!cancelled) setResult(old => ({ ...old, identity, loading: false, error: errorMessage(err) }))
      } finally { busy = false }
    }
    void run()
    const ms = source.intervalKey ? REFRESH_INTERVAL_MS[speed ?? 'normal'] : 0
    const timer = ms > 0 ? setInterval(() => void run(), ms) : undefined
    return () => { cancelled = true; clearInterval(timer) }
  }, [identity, argsKey, moduleId, source.method, source.intervalKey, speed, visible, documentVisible, machineId, revision, tick])
  // Scope changes hide the old page synchronously, before the effect runs.
  const current = result.identity === identity ? result : { loading: visible && documentVisible }
  return { ...current, identity, refetch }
}
