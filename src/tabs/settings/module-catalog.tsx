import * as React from 'react'
import { Download, ExternalLink } from 'lucide-react'
import type {
  ModuleInstallState,
  ModuleDescriptor,
  ModuleDocs,
  ModuleListing,
  ModuleUpdateAction
} from '@shared/modules'
import { compareVersions, isOfficialModuleRepo } from '@shared/modules'
import { api } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { errorMessage, formatBytes } from '@/lib/utils'

export function moduleProgressLabel(state: ModuleInstallState): string {
  if (state.phase === 'extracting') return 'Unpacking the archive...'
  if (state.phase === 'validating') return 'Checking the module against the rules...'
  if (state.phase === 'installing') return 'Writing the module into modules/...'
  if (state.phase === 'building') return 'Compiling the module...'
  const p = state.progress
  if (!p) return 'Contacting the server...'
  if (!p.totalBytes) return `Downloading... ${formatBytes(p.receivedBytes)}`
  const pct = Math.min(100, Math.round((p.receivedBytes / p.totalBytes) * 100))
  return `Downloading... ${pct}% (${formatBytes(p.receivedBytes)} of ${formatBytes(p.totalBytes)})`
}

/** As progressPct, for the module install phases. */
export function moduleProgressPct(state: ModuleInstallState): number | null {
  if (state.phase === 'extracting' || state.phase === 'building') return null
  if (state.phase === 'validating' || state.phase === 'installing') return 100
  const p = state.progress
  if (!p?.totalBytes) return null
  return Math.min(100, Math.round((p.receivedBytes / p.totalBytes) * 100))
}

/**
 * A module's own documentation. The text is fetched for the module being
 * opened rather than carried on every module list: those are pushed to every
 * browser on every install, toggle and reload (see ModuleDescriptor).
 */
export function ModuleDetailsDialog({
  module,
  onClose
}: {
  module: ModuleDescriptor | null
  onClose: () => void
}): React.JSX.Element {
  const id = module?.manifest.id ?? null
  const [text, setText] = React.useState<ModuleDocs | null>(null)
  const [failed, setFailed] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!id) return
    let live = true
    setText(null)
    setFailed(null)
    api.modules.docs(id).then(
      (value) => {
        if (live) setText(value)
      },
      (err: unknown) => {
        if (live) setFailed(errorMessage(err))
      }
    )
    return () => {
      live = false
    }
  }, [id])

  const docs = [
    { id: 'readme', label: 'README', file: 'README.md', text: text?.readme ?? '' },
    { id: 'changelog', label: 'CHANGELOG', file: 'CHANGELOG.md', text: text?.changelog ?? '' }
  ]
  const body = (doc: (typeof docs)[number]): string => {
    if (failed) return `Could not read ${doc.file}: ${failed}`
    if (!text) return 'Loading...'
    return doc.text || `This module ships no ${doc.file}.`
  }
  return (
    <Dialog open={module != null} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {module ? `${module.manifest.name} ${module.state.version}` : 'Module'}
          </DialogTitle>
          {module && <DialogDescription>{module.manifest.description}</DialogDescription>}
        </DialogHeader>
        {module && (
          <Tabs defaultValue="readme" className="min-h-0">
            <TabsList>
              {docs.map((d) => (
                <TabsTrigger key={d.id} value={d.id}>
                  {d.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {docs.map((d) => (
              <TabsContent key={d.id} value={d.id} className="min-h-0">
                <pre className="mono max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2.5 text-[0.7rem] leading-relaxed">
                  {body(d)}
                </pre>
              </TabsContent>
            ))}
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  )
}

/** What the button would fetch, and the sentence that says so under it. */
interface InstallOffer {
  /** `owner/repo` or a direct archive URL, whichever the row should install. */
  source: string | null
  /** Version that would arrive, when it is known. */
  version: string | null
  /** True when this is the catalog's reviewed archive rather than the repository. */
  reviewed: boolean
}

/**
 * Which of the two things a listing may know about is the right one to fetch.
 *
 * The catalog's reviewed archive is the only download that can come back
 * `catalog-verified`, so it wins whenever it is also the newest thing there
 * is. The moment the repository has moved past it, preferring the reviewed
 * bytes would be holding the user on an older release for a badge - so the
 * repository wins instead and the row says plainly that this one is
 * unverified.
 */
export function installOffer(listing: ModuleListing): InstallOffer {
  const latest = listing.check?.latestVersion ?? null
  const reviewed = listing.reviewed
  if (reviewed && (latest == null || compareVersions(reviewed.version, latest) >= 0)) {
    return { source: reviewed.download, version: reviewed.version, reviewed: true }
  }
  if (listing.repo) return { source: listing.repo, version: latest, reviewed: false }
  return reviewed
    ? { source: reviewed.download, version: reviewed.version, reviewed: true }
    : { source: null, version: null, reviewed: false }
}

/** What to offer when no repository has been asked yet, from the catalog alone. */
function offlineAction(
  listing: ModuleListing,
  installedVersion: string | null
): ModuleUpdateAction | null {
  if (listing.reviewed) {
    if (installedVersion == null) return 'install'
    return compareVersions(listing.reviewed.version, installedVersion) > 0 ? 'update' : 'up-to-date'
  }
  // Nothing has been checked and nothing is vouched for: the row may not claim
  // a version, but the repository is still there to be installed from.
  return installedVersion == null ? 'install' : null
}

/**
 * One module the app can offer, and what to do about it.
 *
 * `onInstall` starts exactly the same check/validate flow the manual URL box
 * uses: this list is a shortcut to a source, never a separate install path,
 * and nothing is written before the user has seen the checks.
 */
export function ModuleListingRow({
  listing,
  installedVersion,
  appVersion,
  busy,
  onInstall
}: {
  listing: ModuleListing
  installedVersion: string | null
  appVersion: string | null
  busy: boolean
  onInstall: (source: string) => void
}): React.JSX.Element {
  const check = listing.check
  const offer = installOffer(listing)
  const action = check?.action ?? offlineAction(listing, installedVersion)
  const minAppVersion = listing.reviewed?.minAppVersion
  const needsNewerApp =
    !!minAppVersion && !!appVersion && compareVersions(appVersion, minAppVersion) < 0
  const installed = installedVersion != null

  // A repository with no release cannot be installed from at all: the source
  // zip of a default branch unpacks to a tree whose module.json is not where
  // findArchiveRoot looks, so an enabled button here would only ever produce
  // MODULE_ARCHIVE_INVALID. Saying so is more use than letting them find out.
  const noRelease = action === 'no-release'
  const canAct = !!offer.source && !noRelease && action !== 'up-to-date' && action !== null

  const note = ((): { text: string; tone: 'muted' | 'warning' } => {
    if (noRelease) {
      return {
        text: `${listing.repo ?? 'This repository'} has no release yet - there is nothing to install.`,
        tone: 'warning'
      }
    }
    if (check?.error) return { text: check.error, tone: 'warning' }
    if (!check) {
      return {
        text: listing.reviewed
          ? `Reviewed ${listing.reviewed.version}. Press Check for updates to ask the repository for anything newer.`
          : 'Not checked yet - press Check for updates to ask the repository what it has released.',
        tone: 'muted'
      }
    }
    if (action === 'up-to-date') return { text: 'This is the latest release.', tone: 'muted' }
    if (!offer.source) return { text: 'No source is known for this module.', tone: 'muted' }
    if (offer.reviewed) {
      return { text: `Installs the reviewed ${offer.version}.`, tone: 'muted' }
    }
    if (isOfficialModuleRepo(listing.repo)) {
      return {
        text: `Installs ${offer.version ?? 'the latest release'} from ${listing.repo} - a first-party repository, so it installs without a warning. Nothing vouches for this exact build, so it is not catalog-verified.`,
        tone: 'muted'
      }
    }
    return {
      text: `Installs ${offer.version ?? 'the latest release'} from ${listing.repo} - straight from the repository, so it is not catalog-verified.`,
      tone: 'muted'
    }
  })()

  return (
    <div className="p-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-sm font-medium">{listing.name}</span>
        {(offer.version ?? installedVersion) && (
          <span className="mono text-xs text-muted-foreground">
            {offer.version ?? installedVersion}
          </span>
        )}
        {(listing.origin === 'official' ||
          listing.origin === 'both' ||
          isOfficialModuleRepo(listing.repo)) && <Badge variant="secondary">official</Badge>}
        {listing.reviewed && <Badge variant="success">verified</Badge>}
        {listing.author && <span className="text-xs text-muted-foreground">by {listing.author}</span>}
        <div className="flex-1" />
        {installed && action !== 'update' && <Badge variant="success">Installed</Badge>}
        {(canAct || noRelease) && (
          <Button
            size="sm"
            variant={noRelease ? 'secondary' : 'default'}
            disabled={busy || noRelease || needsNewerApp}
            onClick={() => offer.source && onInstall(offer.source)}
          >
            <Download className="size-3" /> {installed ? 'Update' : 'Install'}
          </Button>
        )}
      </div>
      {listing.description && (
        <div className="mt-0.5 text-xs text-muted-foreground">{listing.description}</div>
      )}
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        {listing.repo && (
          <a
            href={`https://github.com/${listing.repo}`}
            target="_blank"
            rel="noreferrer"
            className="mono inline-flex items-center gap-1 text-primary hover:underline"
          >
            <ExternalLink className="size-3" /> {listing.repo}
          </a>
        )}
        {listing.homepage && listing.homepage !== `https://github.com/${listing.repo}` && (
          <a
            href={listing.homepage}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-primary hover:underline"
          >
            <ExternalLink className="size-3" /> Homepage
          </a>
        )}
        <span className={note.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'}>
          {note.text}
        </span>
        {needsNewerApp && (
          <span className="text-warning">
            Needs Bored Manager {minAppVersion}+ (this is {appVersion})
          </span>
        )}
      </div>
    </div>
  )
}
