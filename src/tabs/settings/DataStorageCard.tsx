import * as React from 'react'
import { Copy, RefreshCw, Save, Trash2 } from 'lucide-react'
import type { HistoryStats } from '@shared/types'
import type { ModuleStorageGrant, ModuleStorageReport, ModuleStorageUsage } from '@shared/modules'
import { api } from '@/lib/api'
import { useApp } from '@/state/store'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Input } from '@/components/ui/input'
import { SelectField } from '@/components/select-field'
import { Switch } from '@/components/ui/switch'
import { copyText, formatBytes } from '@/lib/utils'
import { timeLabel } from './shared'
import { useDocumentVisible } from '@/lib/visibility'
import { RETENTION_OPTIONS } from './options'

/**
 * Where the metrics history lives, how big it is and how long it is kept.
 * Samples are batched in RAM and written every few minutes, so this also
 * shows what is still waiting to be flushed.
 */
function DataStorageCard(): React.JSX.Element {
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const showNotice = useApp((s) => s.showNotice)
  const noticeError = useApp((s) => s.noticeError)
  const machineCount = useApp((s) => s.machines.length)
  const documentVisible = useDocumentVisible()
  const [stats, setStats] = React.useState<HistoryStats | null>(null)
  const [storage, setStorage] = React.useState<ModuleStorageReport | null>(null)
  const [confirmPurge, setConfirmPurge] = React.useState(false)
  const [confirmClear, setConfirmClear] = React.useState<string | null>(null)
  const [capDraft, setCapDraft] = React.useState('')

  const load = React.useCallback(async () => {
    try {
      const [history, modules] = await Promise.all([api.history.stats(), api.modules.storage()])
      setStats(history)
      setStorage(modules)
    } catch (err) {
      noticeError(err)
    }
  }, [noticeError])

  React.useEffect(() => {
    if (!documentVisible) return
    void load()
    const id = setInterval(() => void load(), 15000)
    return () => clearInterval(id)
  }, [load, documentVisible])

  const history = settings?.history
  React.useEffect(() => {
    if (history) setCapDraft(String(history.maxStorageMB))
  }, [history?.maxStorageMB]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!settings || !history) return <></>

  const commitCap = (): void => {
    const mb = Math.min(100_000, Math.max(10, parseInt(capDraft, 10) || history.maxStorageMB))
    setCapDraft(String(mb))
    if (mb !== history.maxStorageMB) {
      void updateSettings({ history: { ...history, maxStorageMB: mb } })
    }
  }

  const copyFolderPath = async (): Promise<void> => {
    const dir = await api.history.folder()
    const copied = await copyText(dir)
    if (copied) showNotice('info', `Path copied: ${dir}`)
    else showNotice('error', `Could not copy the path. It is ${dir}`)
  }

  const rows: Array<[string, React.ReactNode]> = [
    ['Folder', <span className="mono break-all">{stats?.dir ?? '—'}</span>],
    [
      'Current file',
      <span className="mono break-all">{stats?.currentFile ?? '—'}</span>
    ],
    ['Connected machines', String(machineCount)],
    [
      'On disk',
      `${formatBytes(stats?.totalBytes ?? 0)} in ${stats?.fileCount ?? 0} file${
        stats?.fileCount === 1 ? '' : 's'
      }`
    ],
    ['Oldest sample', timeLabel(stats?.oldestMs ?? null)],
    ['Newest sample', timeLabel(stats?.newestMs ?? null)],
    [
      'Last write',
      `${timeLabel(stats?.lastFlushMs ?? null)} · ${stats?.pendingPoints ?? 0} samples buffered`
    ]
  ]

  return (
    <Card>
      <CardHeader>
        <CardTitle>Data & storage</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="text-xs text-muted-foreground">
          Charts longer than 10 minutes are served from a metrics log inside the app folder.
          Samples are collected in memory and appended to disk once every{' '}
          {Math.round((stats?.flushIntervalSec ?? 300) / 60)} minutes (and on exit) instead of on
          every tick, which keeps disk wear and I/O negligible.
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm">Keep a metrics history</div>
            <div className="text-xs text-muted-foreground">Turn off to stop writing anything to disk</div>
          </div>
          <Switch
            checked={history.enabled}
            onCheckedChange={(v) => void updateSettings({ history: { ...history, enabled: v } })}
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm">Retention</div>
            <div className="text-xs text-muted-foreground">Older samples are deleted automatically</div>
          </div>
          <SelectField
            value={String(history.retentionHours)}
            onChange={(v) =>
              void updateSettings({ history: { ...history, retentionHours: parseInt(v, 10) } })
            }
            options={RETENTION_OPTIONS}
            className="w-36"
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm">Storage limit</div>
            <div className="text-xs text-muted-foreground">
              The oldest hours are dropped when the log grows past this
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <Input
              value={capDraft}
              inputMode="numeric"
              onChange={(e) => setCapDraft(e.target.value)}
              onBlur={commitCap}
              onKeyDown={(e) => e.key === 'Enter' && commitCap()}
              className="w-20 text-right"
            />
            <span className="text-xs text-muted-foreground">MB</span>
          </div>
        </div>

        <div className="rounded-md border border-border bg-muted/50 p-2.5">
          <dl className="flex flex-col gap-1 text-xs">
            {rows.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{label}</dt>
                <dd className="min-w-0 text-right">{value}</dd>
              </div>
            ))}
          </dl>
          {!!stats?.hosts.length && stats.hosts.length > 1 && (
            <div className="mt-2 border-t border-border pt-2 text-xs text-muted-foreground">
              {stats.hosts.map((h) => (
                <div key={h.hostKey} className="flex justify-between gap-3">
                  <span className="truncate">{h.hostKey}</span>
                  <span>{formatBytes(h.bytes)}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <ModuleStorageSection report={storage} onClear={(id) => setConfirmClear(id)} />

        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => void load()}>
            <RefreshCw className="size-3.5" /> Refresh
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              void api.history
                .flush()
                .then((s) => {
                  setStats(s)
                  showNotice('info', 'Buffered samples written to disk')
                })
                .catch(noticeError)
            }}
          >
            <Save className="size-3.5" /> Write now
          </Button>
          {/* The browser cannot open a folder on the host, so the path is
              copied instead - it is the same folder the row above shows. */}
          <Button variant="secondary" onClick={() => void copyFolderPath()}>
            <Copy className="size-3.5" /> Copy path
          </Button>
          <Button variant="destructive" onClick={() => setConfirmPurge(true)}>
            <Trash2 className="size-3.5" /> Clear history
          </Button>
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmPurge}
        onOpenChange={setConfirmPurge}
        title="Clear metrics history"
        message={`Delete every stored sample (${formatBytes(stats?.totalBytes ?? 0)}) for all machines? Charts longer than 10 minutes will be empty until new data has been collected again.`}
        confirmLabel="Delete"
        onConfirm={() => {
          void api.history
            .purge()
            .then((s) => {
              setStats(s)
              showNotice('info', 'Metrics history cleared')
            })
            .catch(noticeError)
        }}
      />

      <ConfirmDialog
        open={confirmClear !== null}
        onOpenChange={(open) => !open && setConfirmClear(null)}
        title="Clear this module's stored data"
        message={
          confirmClear
            ? `Delete every record ${confirmClear} has kept? Its settings, its saved credentials and what it remembers about each machine all stay. Anything it collected over time - daily figures, incident logs - is gone, and only what it collects from now on will be there.`
            : ''
        }
        confirmLabel="Delete"
        onConfirm={() => {
          const id = confirmClear
          if (!id) return
          void api.modules
            .clearStorage(id)
            .then((report) => {
              setStorage(report)
              showNotice('info', `Stored data cleared for ${id}`)
            })
            .catch(noticeError)
        }}
      />
    </Card>
  )
}

/**
 * What each installed module was granted, and what it is spending. Separate
 * from the metrics figures above because they answer different questions: the
 * history block is one store the app owns, this is a per-module budget, and a
 * user looking for what is filling the disk needs to be able to tell which.
 *
 * A module with a grant but nothing written still gets a row - "allowed this,
 * using nothing" is the answer to "what would this cost me", and hiding it
 * until it writes would make the list look like it was missing modules.
 */
function ModuleStorageSection({
  report,
  onClear
}: {
  report: ModuleStorageReport | null
  onClear: (moduleId: string) => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState<string | null>(null)
  if (!report || !report.grants.length) return <></>

  const usageById = new Map<string, ModuleStorageUsage>(
    report.usage.map((entry) => [entry.moduleId, entry])
  )
  const rows = report.grants
    .map((grant: ModuleStorageGrant) => ({ grant, usage: usageById.get(grant.moduleId) ?? null }))
    .sort((a, b) => (b.usage?.totalBytes ?? 0) - (a.usage?.totalBytes ?? 0))
  const total = report.usage.reduce((sum, entry) => sum + entry.totalBytes, 0)

  return (
    <div className="rounded-md border border-border bg-muted/50 p-2.5">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <div className="text-sm">Module storage</div>
        <div className="text-xs text-muted-foreground">
          {formatBytes(total)} across {rows.length} module{rows.length === 1 ? '' : 's'}
        </div>
      </div>
      <div className="text-xs text-muted-foreground">
        Every module declares what it needs and the app decides what it gets. Settings and
        per-machine notes are small and fixed; a module that keeps dated records - daily figures,
        incident logs - is the one worth watching here.
      </div>

      <div className="mt-2 flex flex-col gap-1">
        {rows.map(({ grant, usage }) => {
          const sets = usage?.sets ?? []
          const expanded = open === grant.moduleId
          return (
            <div
              key={grant.moduleId}
              className="border-t border-border pt-1 first:border-t-0 first:pt-0"
            >
              <div className="flex items-center justify-between gap-3 text-xs">
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate text-left hover:underline"
                  onClick={() => setOpen(expanded ? null : grant.moduleId)}
                  aria-expanded={expanded}
                >
                  {grant.moduleId}
                </button>
                <span className="shrink-0 tabular-nums">{formatBytes(usage?.totalBytes ?? 0)}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 shrink-0 px-1.5"
                  disabled={!sets.length}
                  title={
                    sets.length
                      ? `Delete the records ${grant.moduleId} has kept`
                      : `${grant.moduleId} keeps no records`
                  }
                  onClick={() => onClear(grant.moduleId)}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>

              {expanded && (
                <dl className="mb-1 ml-2 flex flex-col gap-0.5 text-xs text-muted-foreground">
                  <StorageLine
                    label="Settings"
                    bytes={usage?.configBytes ?? 0}
                    granted={grant.config.grantedBytes}
                  />
                  <StorageLine
                    label="Per machine"
                    bytes={usage?.hostDataBytes ?? 0}
                    granted={grant.hostData.grantedBytes}
                  />
                  <StorageLine
                    label="Metrics history"
                    bytes={usage?.historyBytes ?? 0}
                    granted={grant.history.grantedBytes}
                  />
                  {(usage?.secretEntries ?? 0) > 0 && (
                    // Counted, never named or weighed: how much room a few
                    // encrypted passwords take is not a number anyone acts on,
                    // and a key can name the machine it belongs to. The
                    // unreadable count is the one that matters - it means
                    // data/secret.key is not the one they were written with,
                    // and those credentials have to be entered again.
                    <div className="flex items-baseline justify-between gap-2">
                      <span>Saved credentials</span>
                      <span className="tabular-nums">
                        {usage?.secretEntries ?? 0} of {grant.secrets.grantedEntries}
                        {(usage?.secretsUnreadable ?? 0) > 0 && (
                          <span className="text-destructive">
                            {' '}
                            - {usage?.secretsUnreadable} unreadable, re-enter them
                          </span>
                        )}
                      </span>
                    </div>
                  )}
                  {grant.records.map((set) => {
                    const live = sets.find((entry) => entry.id === set.id)
                    return (
                      <StorageLine
                        key={set.id}
                        label={set.label}
                        bytes={live?.bytes ?? 0}
                        granted={set.grantedBytes}
                        suffix={`${live?.rows ?? 0} rows - kept ${set.retentionDays} days`}
                      />
                    )
                  })}
                  {!grant.records.length && <div>Keeps no dated records.</div>}
                </dl>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** One "used of allowed" line, with what governs the number beside it. */
function StorageLine({
  label,
  bytes,
  granted,
  suffix
}: {
  label: string
  bytes: number
  granted: number
  suffix?: string
}): React.JSX.Element {
  return (
    <div className="flex justify-between gap-3">
      <dt className="min-w-0 truncate">{label}</dt>
      <dd className="shrink-0 tabular-nums">
        {formatBytes(bytes)} of {formatBytes(granted)}
        {suffix ? ` - ${suffix}` : ''}
      </dd>
    </div>
  )
}

export { DataStorageCard }
