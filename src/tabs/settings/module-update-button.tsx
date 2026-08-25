import * as React from 'react'
import { CloudDownload } from 'lucide-react'
import type { ModuleDescriptor, ModuleListing } from '@shared/modules'
import { compareVersions } from '@shared/modules'
import { Button } from '@/components/ui/button'
import { installOffer } from './module-catalog'

/** Whether the Update button next to Uninstall can be pressed, and why not. */
export interface ModuleUpdateOffer {
  enabled: boolean
  /**
   * The sentence explaining why the button is dimmed, shown as its tooltip.
   * Empty when it can be pressed - a button that works needs no excuse.
   */
  reason: string
  /** `owner/repo` or an archive URL to install; null when there is nothing to fetch. */
  source: string | null
  /** Version that would arrive, for the button's own label. */
  toVersion: string | null
}

const nothing = { enabled: false as const, source: null, toVersion: null }

/**
 * What the Update button on an installed module's row should do.
 *
 * The button is rendered on every installed module whatever the answer, and
 * that is the point: a row where updating is impossible and a row nobody has
 * checked yet look the same to someone scanning the list, so the difference
 * has to be a tooltip they can ask for rather than a button that is sometimes
 * missing. Every dimmed case therefore carries a sentence naming the thing to
 * do about it.
 *
 * Which archive it fetches is `installOffer`'s decision, not a second one made
 * here: the row below in the Official & catalog list must not offer a
 * different download from the button beside Uninstall.
 */
export function moduleUpdateOffer(
  listing: ModuleListing | undefined,
  installed: ModuleDescriptor,
  appVersion: string | null,
  busy: boolean
): ModuleUpdateOffer {
  if (busy) return { ...nothing, reason: 'Another module operation is running' }

  const repo = listing?.repo ?? installed.state.repo ?? null
  if (!repo && !listing?.reviewed) {
    return {
      ...nothing,
      reason:
        'The app does not know where this module came from - install it from a repository once and it will'
    }
  }

  const check = listing?.check
  if (!listing || !check) {
    return { ...nothing, reason: 'Not checked yet - press Check for updates' }
  }
  if (check.action === 'no-release') {
    return { ...nothing, reason: `${repo ?? 'The repository'} has no release yet` }
  }
  if (check.action === 'up-to-date') {
    return { ...nothing, reason: `${installed.state.version} is the latest release` }
  }
  if (check.error) return { ...nothing, reason: check.error }

  const minAppVersion = listing.reviewed?.minAppVersion
  if (minAppVersion && appVersion && compareVersions(appVersion, minAppVersion) < 0) {
    return {
      ...nothing,
      reason: `Needs Bored Manager ${minAppVersion}+ (this is ${appVersion})`
    }
  }

  const offer = installOffer(listing)
  // 'install' and 'unknown' both reach here on a module that is installed:
  // the first means the check was assembled before this module was, the
  // second that the repository answered something unusable. Neither is a
  // newer release, so neither lights the button.
  if (check.action !== 'update' || !offer.source) {
    return { ...nothing, reason: 'No newer release is on offer' }
  }
  return {
    enabled: true,
    reason: '',
    source: offer.source,
    toVersion: offer.version ?? check.latestVersion
  }
}

/**
 * Update, next to Uninstall. Always rendered; dimmed with its reason as the
 * tooltip when there is nothing to update to.
 *
 * The tooltip lives on the wrapping span as well as on the button, because a
 * `disabled` button takes no pointer events and so never shows a title of its
 * own - which would leave every dimmed case unexplained, the one thing this
 * button exists to avoid.
 */
export function ModuleUpdateButton({
  offer,
  onUpdate
}: {
  offer: ModuleUpdateOffer
  onUpdate: (source: string) => void
}): React.JSX.Element {
  const title = offer.reason || undefined
  return (
    <span title={title} className="inline-flex">
      <Button
        size="sm"
        variant="secondary"
        disabled={!offer.enabled}
        title={title}
        onClick={() => offer.source && onUpdate(offer.source)}
      >
        <CloudDownload className="size-3" />
        {offer.enabled && offer.toVersion ? `Update to ${offer.toVersion}` : 'Update'}
      </Button>
    </span>
  )
}
