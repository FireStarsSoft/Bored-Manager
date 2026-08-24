// @vitest-environment jsdom

/**
 * The row a user actually presses. Two things about it are load-bearing.
 *
 * A module repository with no release cannot be installed from at all - the
 * source zip of a default branch unpacks to a tree whose `module.json` is not
 * where `findArchiveRoot` looks - so an enabled button there would only ever
 * produce `MODULE_ARCHIVE_INVALID`. And when the catalog has reviewed one
 * version while the repository has published a newer one, which of the two the
 * button fetches decides whether the install can come back verified.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModuleListing } from '@shared/modules'
import { ModuleListingRow } from '@/tabs/settings/module-catalog'

vi.mock('@/lib/api', () => ({ api: { modules: { docs: vi.fn() } } }))

afterEach(cleanup)

function listing(overrides: Partial<ModuleListing> = {}): ModuleListing {
  return {
    id: 'gpu',
    name: 'GPU',
    description: 'Graphics cards',
    author: 'Bored Manager',
    origin: 'official',
    repo: 'owner/gpu',
    ...overrides
  }
}

function row(value: ModuleListing, installedVersion: string | null = null) {
  const onInstall = vi.fn()
  render(
    <ModuleListingRow
      listing={value}
      installedVersion={installedVersion}
      appVersion="0.4.2"
      busy={false}
      onInstall={onInstall}
    />
  )
  return onInstall
}

describe('a repository with nothing released', () => {
  it('says so and refuses to offer an install', () => {
    row(
      listing({
        check: {
          id: 'gpu',
          repo: 'owner/gpu',
          latestVersion: null,
          installedVersion: null,
          fromRelease: false,
          action: 'no-release',
          checkedAt: 1
        }
      })
    )

    expect(screen.getByRole('button', { name: /install/i })).toBeDisabled()
    expect(screen.getByText(/has no release yet/i)).toBeTruthy()
  })
})

describe('which source the button fetches', () => {
  const reviewed = {
    version: '2.3.6',
    download: 'https://github.com/owner/gpu/releases/download/v2.3.6/gpu-2.3.6.zip',
    verifiedAt: '2026-08-25'
  }

  it('installs the reviewed archive while it is also the newest thing there is', () => {
    const onInstall = row(
      listing({
        origin: 'both',
        reviewed,
        check: {
          id: 'gpu',
          repo: 'owner/gpu',
          latestVersion: '2.3.6',
          installedVersion: null,
          fromRelease: true,
          action: 'install',
          checkedAt: 1
        }
      })
    )

    fireEvent.click(screen.getByRole('button', { name: /install/i }))
    // The one download that can come back `catalog-verified`.
    expect(onInstall).toHaveBeenCalledWith(reviewed.download)
  })

  it('follows the repository once it has moved past what was reviewed', () => {
    const onInstall = row(
      listing({
        origin: 'both',
        reviewed,
        check: {
          id: 'gpu',
          repo: 'owner/gpu',
          latestVersion: '2.3.7',
          installedVersion: null,
          fromRelease: true,
          action: 'install',
          checkedAt: 1
        }
      })
    )

    fireEvent.click(screen.getByRole('button', { name: /install/i }))
    // Preferring the older reviewed bytes here would be holding the user back
    // for a badge, so the row says plainly that this one is unverified.
    expect(onInstall).toHaveBeenCalledWith('owner/gpu')
    expect(screen.getByText(/not catalog-verified/i)).toBeTruthy()
  })
})

describe('before anything has been asked', () => {
  it('claims no version and points at the button that would find one', () => {
    row(listing())

    expect(screen.getByText(/not checked yet/i)).toBeTruthy()
    expect(screen.queryByText('2.3.7')).toBeNull()
  })
})

describe('a module that is already installed', () => {
  it('offers an update when the repository is ahead', () => {
    const onInstall = row(
      listing({
        check: {
          id: 'gpu',
          repo: 'owner/gpu',
          latestVersion: '2.3.7',
          installedVersion: '2.3.6',
          fromRelease: true,
          action: 'update',
          checkedAt: 1
        }
      }),
      '2.3.6'
    )

    fireEvent.click(screen.getByRole('button', { name: /update/i }))
    expect(onInstall).toHaveBeenCalledWith('owner/gpu')
  })

  it('offers nothing at all when it is already the latest', () => {
    row(
      listing({
        check: {
          id: 'gpu',
          repo: 'owner/gpu',
          latestVersion: '2.3.7',
          installedVersion: '2.3.7',
          fromRelease: true,
          action: 'up-to-date',
          checkedAt: 1
        }
      }),
      '2.3.7'
    )

    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText('Installed')).toBeTruthy()
  })
})

describe('a check that failed', () => {
  it('shows why, and still lets the user try', () => {
    const onInstall = row(
      listing({
        check: {
          id: 'gpu',
          repo: 'owner/gpu',
          latestVersion: null,
          installedVersion: null,
          fromRelease: false,
          action: 'unknown',
          error: 'GitHub latest-release lookup failed for owner/gpu: 503',
          checkedAt: 1
        }
      })
    )

    // "Could not ask" is not "there is nothing there": the install resolves
    // the repository live and will say for itself.
    expect(screen.getByText(/503/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /install/i }))
    expect(onInstall).toHaveBeenCalledWith('owner/gpu')
  })
})
