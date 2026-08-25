import * as React from 'react'
import {
  AlertTriangle,
  CloudDownload,
  FileText,
  FolderOpen,
  Loader2,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Store,
  Trash2
} from 'lucide-react'
import type { ModuleInstallState, ModuleDirectory, ModuleDescriptor } from '@shared/modules'
import { api } from '@/lib/api'
import { useApp } from '@/state/store'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { errorMessage } from '@/lib/utils'
import { FilePickerButton, timeLabel } from './shared'
import { ModuleInstallConsole } from './module-console'
import { ModuleUpdateButton, moduleUpdateOffer } from './module-update-button'
import { ModuleDetailsDialog, ModuleListingRow } from './module-catalog'

/**
 * Managing what is installed. A module is a folder the host compiles at
 * runtime (see modules-host.ts), so installing, updating, removing and
 * reloading one all take effect immediately - none of them rebuild or
 * restart the app.
 */
function ModulesCard(): React.JSX.Element {
  const modules = useApp((s) => s.modules)
  const setModules = useApp((s) => s.setModules)
  const showNotice = useApp((s) => s.showNotice)
  const noticeError = useApp((s) => s.noticeError)
  const [state, setState] = React.useState<ModuleInstallState | null>(null)
  const [url, setUrl] = React.useState('')
  const [details, setDetails] = React.useState<ModuleDescriptor | null>(null)
  const [confirmInstall, setConfirmInstall] = React.useState(false)
  const [confirmUnverified, setConfirmUnverified] = React.useState(false)
  const [confirmRemove, setConfirmRemove] = React.useState<ModuleDescriptor | null>(null)
  const [reloadingId, setReloadingId] = React.useState<string | null>(null)
  const [recovering, setRecovering] = React.useState(false)
  const [directory, setDirectory] = React.useState<ModuleDirectory | null>(null)
  const [catalogBusy, setCatalogBusy] = React.useState(false)
  const [checksBusy, setChecksBusy] = React.useState(false)
  const [appVersion, setAppVersion] = React.useState<string | null>(null)

  React.useEffect(() => {
    // Subscribe first: an install started before this tab was opened keeps
    // running in the main process and its state is the authoritative one.
    const off = api.modules.onInstallState(setState)
    void api.modules
      .installState()
      .then((s) => setState((cur) => cur ?? s))
      .catch(noticeError)
    return off
  }, [noticeError])

  // What is installed decides what each row offers, so the list is re-read
  // whenever that changes - after an install, an uninstall or an update. It
  // costs nothing over the wire: `directory` reads the two caches on the
  // server and never asks GitHub anything.
  const installedSignature = modules.map((m) => `${m.manifest.id}@${m.state.version}`).join(',')

  React.useEffect(() => {
    void api.modules.directory().then(setDirectory).catch(noticeError)
  }, [installedSignature, noticeError])

  React.useEffect(() => {
    void api.app.info().then((info) => setAppVersion(info.version)).catch(noticeError)
  }, [noticeError])

  const busy = ['downloading', 'extracting', 'validating', 'installing', 'building'].includes(
    state?.phase ?? 'idle'
  )
  const validation = state?.validation
  const ready = state?.phase === 'ready'
  const needsConfirm = validation?.status === 'warning'
  const hasUnverifiedSource = validation?.checks.some((c) => c.id === 'unverified-source') ?? false

  const listingById = React.useMemo(
    () => new Map((directory?.listings ?? []).map((l) => [l.id, l])),
    [directory]
  )
  const installedIds = React.useMemo(
    () => new Set(modules.map((m) => m.manifest.id)),
    [modules]
  )

  /**
   * Where the one progress panel goes.
   *
   * The installer names the module as soon as it knows it - the row whose
   * Update button was pressed, then the id in the staged manifest - so the
   * panel can sit under that row instead of at the foot of a card the user
   * has scrolled away from. It is deliberately one panel and one place: a
   * module that is both installed and listed below would otherwise draw two
   * of them, so the installed row wins and the listing row stays quiet.
   */
  // Blocked recovery is not an operation in flight: its own panel above owns
  // that situation, and drawing an empty console under it says nothing.
  const active =
    !!state &&
    !state.recoveryFailures?.length &&
    (busy || ready || !!validation || state.phase === 'error' || state.phase === 'done')
  const anchorId = state?.moduleId ?? null
  const anchored =
    active && anchorId != null && (installedIds.has(anchorId) || listingById.has(anchorId))
      ? anchorId
      : null
  const consoleInInstalledRow = (id: string): boolean => anchored === id && installedIds.has(id)
  const consoleInListingRow = (id: string): boolean => anchored === id && !installedIds.has(id)

  const onConsoleInstall = (): void => {
    if (hasUnverifiedSource) setConfirmUnverified(true)
    else if (needsConfirm) setConfirmInstall(true)
    else void doInstall()
  }
  const onConsoleDiscard = (): void => {
    void api.modules.cancel().then(setState)
    setUrl('')
  }

  // `forModuleId` only says which row the progress panel belongs under. What
  // gets installed is still decided by the archive's own manifest and the
  // confirmation token, exactly as it is for the manual URL box below.
  const doCheckUrl = async (target?: string, forModuleId?: string): Promise<void> => {
    const next = await api.modules.checkUrl(target ?? url.trim(), forModuleId)
    setState(next)
    if (next.error) showNotice('error', next.error)
  }

  // Two different remote reads, kept on two different buttons on purpose: the
  // catalog is one file on the update repository, the update check is one API
  // call per module repository. Behind one button there would be no way to
  // tell which of them had failed.
  const doCatalogRefresh = async (): Promise<void> => {
    setCatalogBusy(true)
    try {
      await api.modules.catalogRefresh()
      setDirectory(await api.modules.directory())
    } catch (err) {
      showNotice('error', `Could not refresh the catalog: ${errorMessage(err)}`)
    } finally {
      setCatalogBusy(false)
    }
  }

  const doUpdatesRefresh = async (): Promise<void> => {
    setChecksBusy(true)
    try {
      setDirectory(await api.modules.updatesRefresh())
    } catch (err) {
      showNotice('error', `Could not check the module repositories: ${errorMessage(err)}`)
    } finally {
      setChecksBusy(false)
    }
  }

  const doCheckFile = async (file: File): Promise<void> => {
    try {
      const next = await api.modules.checkFile(file)
      setState(next)
      if (next.error) showNotice('error', next.error)
    } catch (err) {
      showNotice('error', `Upload failed: ${errorMessage(err)}`)
    }
  }

  const doInstall = async (): Promise<void> => {
    const token = state?.confirmation?.token
    if (!token) {
      showNotice('error', 'The install confirmation expired. Check the module again.')
      return
    }
    const next = await api.modules.install(token)
    setState(next)
    if (next.error) showNotice('error', next.error)
  }

  const doUninstall = async (id: string): Promise<void> => {
    const next = await api.modules.uninstall(id)
    setState(next)
    if (next.error) showNotice('error', next.error)
  }

  /**
   * An install or uninstall that was interrupted and could not be rolled back
   * blocks every module operation until it is settled. Retrying is the first
   * thing to try: recovery usually stopped on something outside the app (a
   * full disk, a permission) that the operator has just fixed.
   */
  const doRecover = async (): Promise<void> => {
    setRecovering(true)
    try {
      const next = await api.modules.recover()
      setState(next)
      showNotice(
        next.recoveryFailures?.length ? 'error' : 'info',
        next.recoveryFailures?.length
          ? (next.error ?? 'The interrupted operation still could not be recovered')
          : 'The interrupted module operation was recovered'
      )
    } catch (err) {
      noticeError(err)
    } finally {
      setRecovering(false)
    }
  }

  /** Give up on one interrupted operation. Files are kept - see the panel's wording. */
  const doDiscard = async (transactionId: string): Promise<void> => {
    setRecovering(true)
    try {
      const next = await api.modules.discardTransaction(transactionId)
      setState(next)
      if (next.error) showNotice('error', next.error)
      else showNotice('info', 'The interrupted operation was discarded; module operations work again')
    } catch (err) {
      noticeError(err)
    } finally {
      setRecovering(false)
    }
  }

  /** Recompiles a module from its files on disk and brings it back to life - no restart. */
  const doReload = async (m: ModuleDescriptor): Promise<void> => {
    setReloadingId(m.manifest.id)
    try {
      const res = await api.modules.reload(m.manifest.id)
      showNotice(
        res.ok ? 'info' : 'error',
        res.ok ? `${m.manifest.name} reloaded` : `${m.manifest.name}: ${res.error}`
      )
    } catch (err) {
      noticeError(err)
    } finally {
      setReloadingId(null)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-1.5">
          <Puzzle className="size-3.5 text-primary" /> Modules
        </CardTitle>
        <span className="text-xs text-muted-foreground">{modules.length} installed</span>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="text-xs text-muted-foreground">
          Every feature except the Overview, Packages, Terminals and these Settings is a module.
          Switching one off stops its collectors and hides its page and cards immediately.
          Installing, updating, removing and reloading a module take effect immediately too - none
          of them rebuild or restart the app. Installed modules are trusted in-process code with the
          app&apos;s access to the target machine. See{' '}
          <span className="mono">docs/MODULE-RULESET.md</span>{' '}
          to write your own.
        </div>

        {/* An interrupted install/uninstall recovery could not finish */}
        {!!state?.recoveryFailures?.length && (
          <Alert variant="destructive">
            <AlertTriangle aria-hidden />
            <AlertDescription className="flex flex-col gap-2">
              <span className="font-medium">
                {state.recoveryFailures.length === 1
                  ? 'An interrupted module operation could not be recovered'
                  : `${state.recoveryFailures.length} interrupted module operations could not be recovered`}
              </span>
              <span>
                The app is running normally, but installing, updating and removing modules stays
                blocked until this is settled, and the module it belongs to will not start. Deal
                with what the reason names - disk space, a permission, a{' '}
                <span className="mono">data/</span> folder put back by hand - then retry.
              </span>
              {state.recoveryFailures.map((failure) => (
                <div
                  key={failure.transactionId || 'directory'}
                  className="flex flex-col gap-1 rounded-md border border-destructive/30 p-2"
                >
                  <span className="text-xs">
                    {failure.operation ?? 'operation'}
                    {failure.moduleId ? ` of ${failure.moduleId}` : ''}
                    {failure.transactionId ? (
                      <span className="mono text-muted-foreground"> · {failure.transactionId}</span>
                    ) : null}
                  </span>
                  <span className="break-words text-xs">{failure.reason}</span>
                  {!!failure.transactionId && (
                    <div>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy || recovering}
                        onClick={() => void doDiscard(failure.transactionId)}
                      >
                        <Trash2 className="size-3" /> Discard
                      </Button>
                    </div>
                  )}
                </div>
              ))}
              <span className="text-xs">
                Discarding only stops the blocking. Nothing is deleted: the journal, its snapshot
                and the module folder the operation moved aside are all kept under{' '}
                <span className="mono">data/module-transactions/</span>, and the module&apos;s own
                folder is left exactly as the interrupted operation left it - reload or reinstall it
                once you know the files on disk are the ones that should run.
              </span>
              <div>
                <Button size="sm" disabled={busy || recovering} onClick={() => void doRecover()}>
                  {recovering ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3" />
                  )}
                  Retry recovery
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}

        {/* Installed modules */}
        <div className="divide-y divide-border rounded-md border border-border">
          {modules.map((m) => (
            <div key={m.manifest.id} data-module-row={m.manifest.id} className="p-2.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-sm font-medium">{m.manifest.name}</span>
                <span className="mono text-xs text-muted-foreground">{m.state.version}</span>
                <Badge variant={m.state.source === 'default' ? 'secondary' : 'default'}>
                  {m.state.source === 'default' ? 'built in' : 'installed'}
                </Badge>
                {m.problem ? (
                  <Badge variant="destructive">cannot run</Badge>
                ) : m.integrity === 'modified' ? (
                  <Badge variant="warning">files modified</Badge>
                ) : null}
                <div className="flex-1" />
                <Switch
                  checked={m.state.enabled && !m.problem}
                  disabled={busy || !!m.problem}
                  onCheckedChange={(v) => {
                    void api.modules.setEnabled(m.manifest.id, v).then(setModules)
                  }}
                />
              </div>
              <div className="mt-0.5 text-xs text-muted-foreground">{m.manifest.description}</div>
              {m.problem && (
                <div className="mt-1 break-words text-xs text-destructive">{m.problem}</div>
              )}
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <Button size="sm" variant="secondary" onClick={() => setDetails(m)}>
                  <FileText className="size-3" /> Details
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || reloadingId === m.manifest.id}
                  onClick={() => void doReload(m)}
                >
                  {reloadingId === m.manifest.id ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : (
                    <RefreshCw className="size-3" />
                  )}
                  Reload
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    void api.modules.verify(m.manifest.id).then((list) => {
                      setModules(list)
                      const now = list.find((x) => x.manifest.id === m.manifest.id)
                      const integrity = now?.integrity
                      showNotice(
                        integrity === 'ok' ? 'info' : 'error',
                        integrity === 'ok'
                          ? `${m.manifest.name}: files match the installed version`
                          : integrity === 'unknown'
                            ? `${m.manifest.name}: the module files could not be read`
                            : `${m.manifest.name}: files differ from the installed version`
                      )
                    })
                  }}
                >
                  <ShieldCheck className="size-3" /> Verify
                </Button>
                <ModuleUpdateButton
                  offer={moduleUpdateOffer(
                    listingById.get(m.manifest.id),
                    m,
                    appVersion,
                    busy
                  )}
                  onUpdate={(source) => void doCheckUrl(source, m.manifest.id)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setConfirmRemove(m)}
                >
                  <Trash2 className="size-3" /> Uninstall
                </Button>
              </div>
              {consoleInInstalledRow(m.manifest.id) && state && (
                <ModuleInstallConsole
                  state={state}
                  onInstall={onConsoleInstall}
                  onDiscard={onConsoleDiscard}
                />
              )}
            </div>
          ))}
          {modules.length === 0 && (
            <div className="p-2.5 text-xs text-muted-foreground">
              No modules are installed - only the Overview, Packages, Terminals and Settings pages
              are available.
            </div>
          )}
        </div>

        {/* Official & catalog modules */}
        <div className="border-t border-border pt-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Store className="size-3.5 text-primary" />
            <span className="text-sm font-medium">Official &amp; catalog modules</span>
            <div className="flex-1" />
            <Button
              size="sm"
              variant="secondary"
              disabled={catalogBusy}
              onClick={() => void doCatalogRefresh()}
            >
              {catalogBusy ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <RefreshCw className="size-3" />
              )}
              Refresh catalog
            </Button>
            <Button size="sm" disabled={checksBusy} onClick={() => void doUpdatesRefresh()}>
              {checksBusy ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <CloudDownload className="size-3" />
              )}
              Check for updates
            </Button>
          </div>
          <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span>
              Catalog {timeLabel(directory?.catalog.fetchedAt ?? null)}
              {directory?.catalog.stale && (
                <Badge variant="warning" className="ml-1.5">
                  stale
                </Badge>
              )}
            </span>
            <span>
              Repositories {timeLabel(directory?.checkedAt ?? null)}
              {directory != null && directory.checksStale && (
                <Badge variant="warning" className="ml-1.5">
                  stale
                </Badge>
              )}
            </span>
          </div>
          <div className="mb-2 text-xs text-muted-foreground">
            Modules built by the Bored Manager maintainers, each released from its own repository,
            together with anything the community catalog vouches for. Knowing where a module lives
            is not the same as having checked it: installing one still runs through the same checks
            below, and only a catalog entry can make an install verified.
          </div>
          <div className="divide-y divide-border rounded-md border border-border">
            {(directory?.listings ?? []).map((listing) => (
              <div key={listing.id} data-listing-row={listing.id}>
                <ModuleListingRow
                  listing={listing}
                  installedVersion={
                    modules.find((m) => m.manifest.id === listing.id)?.state.version ?? null
                  }
                  appVersion={appVersion}
                  busy={busy}
                  onInstall={(target) => void doCheckUrl(target, listing.id)}
                />
                {consoleInListingRow(listing.id) && state && (
                  <div className="px-2.5 pb-2.5">
                    <ModuleInstallConsole
                      state={state}
                      onInstall={onConsoleInstall}
                      onDiscard={onConsoleDiscard}
                    />
                  </div>
                )}
              </div>
            ))}
            {directory != null && directory.listings.length === 0 && (
              <div className="p-2.5 text-xs text-muted-foreground">
                Nothing to offer right now - the catalog could not be fetched and no first-party
                module is listed.
              </div>
            )}
          </div>
        </div>

        {/* Install / update */}
        <div className="border-t border-border pt-3">
          <div className="mb-2 text-sm font-medium">Install or update a module</div>
          <div className="mb-2 text-xs text-muted-foreground">
            Point at <span className="mono">owner/repo</span>, a GitHub repo URL, or a direct{' '}
            <span className="mono">.zip</span> link containing a module folder (with its{' '}
            <span className="mono">module.json</span>). A repo resolves to its latest release, or
            the default branch if it has none yet. Nothing is written before you have seen the
            checks.
          </div>
          <div className="flex gap-2">
            <Input
              value={url}
              placeholder="owner/repo, a GitHub repo URL, or a direct .zip URL"
              spellCheck={false}
              disabled={busy}
              onChange={(e) => setUrl(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && !busy && url.trim() && void doCheckUrl()}
              className="min-w-0 flex-1"
            />
            <Button disabled={busy || !url.trim()} onClick={() => void doCheckUrl()}>
              {busy ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <CloudDownload className="size-3.5" />
              )}
              Check
            </Button>
            <FilePickerButton
              accept=".zip,application/zip"
              label="From file"
              icon={<FolderOpen className="size-3.5" />}
              disabled={busy}
              onPick={(file) => void doCheckFile(file)}
            />
          </div>
        </div>

        {/*
          The same panel as the rows above draw, for the operations that have
          no row to sit under: the manual URL box, and a picked file until its
          manifest has been read far enough to name a module.
        */}
        {active && anchored === null && state && (
          <ModuleInstallConsole
            state={state}
            onInstall={onConsoleInstall}
            onDiscard={onConsoleDiscard}
          />
        )}
      </CardContent>

      <ModuleDetailsDialog module={details} onClose={() => setDetails(null)} />

      <ConfirmDialog
        open={confirmInstall}
        onOpenChange={setConfirmInstall}
        title="Overwrite the installed module"
        message={
          validation && (
            <>
              <b>{validation.moduleName}</b>{' '}
              {validation.kind === 'downgrade'
                ? `will be downgraded from ${validation.installedVersion} to ${validation.newVersion}`
                : validation.kind === 'reinstall'
                  ? `${validation.installedVersion} will be replaced by this copy of the same version`
                  : `will be updated to ${validation.newVersion}`}
              .{' '}
              {validation.overwritesDefault &&
                'It shipped with the app, so the app cannot put the original back afterwards. '}
              It starts running immediately - no rebuild, no restart; if compiling it fails, nothing
              is changed.
            </>
          )
        }
        confirmLabel="Overwrite & install"
        onConfirm={() => void doInstall()}
      />

      <ConfirmDialog
        open={confirmUnverified}
        onOpenChange={setConfirmUnverified}
        title="Unverified module"
        message={
          <>
            <div className="mb-2 flex items-center gap-1.5 font-medium text-warning">
              <AlertTriangle className="size-3.5 shrink-0" /> Not in the verified catalog
            </div>
            This module is not on the list of community-reviewed modules (or its hash does not
            match the reviewed version). It will run with the same access to the target machine as
            the app itself. Are you sure you want to install it?
          </>
        }
        confirmLabel="Install"
        onConfirm={() => {
          if (validation && (validation.kind !== 'new' || validation.overwritesDefault)) {
            setConfirmInstall(true)
          } else {
            void doInstall()
          }
        }}
      />

      <ConfirmDialog
        open={confirmRemove != null}
        onOpenChange={(v) => !v && setConfirmRemove(null)}
        title="Uninstall module"
        message={
          confirmRemove && (
            <>
              Delete <b>{confirmRemove.manifest.name}</b> from{' '}
              <span className="mono">modules/{confirmRemove.manifest.id}/</span>? Its page and cards
              disappear immediately - no rebuild, no restart.{' '}
              {confirmRemove.state.source === 'default'
                ? 'It shipped with the app: getting it back means installing its zip or reinstalling the app.'
                : 'Getting it back means installing its zip again.'}{' '}
              To switch it off without removing it, use the toggle instead.
            </>
          )
        }
        confirmLabel="Uninstall"
        onConfirm={() => {
          if (confirmRemove) void doUninstall(confirmRemove.manifest.id)
        }}
      />
    </Card>
  )
}

/**
 * App identity, the Apache-2.0 license, a link to the configured GitHub
 * repo, and every production library that ships in the bundle. Nothing here
 * is fetched at runtime - licenses.json is generated at build/dev time from
 * package.json dependencies.
 */
export { ModulesCard }
