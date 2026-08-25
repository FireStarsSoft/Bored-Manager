// @vitest-environment jsdom

/**
 * Update, next to Uninstall. The button is on every installed module's row
 * whatever the answer is, which is the whole design: a row where updating is
 * impossible and a row nobody has checked yet look identical to someone
 * scanning the list, so every dimmed case has to carry the sentence naming
 * what to do about it (module-update-button.tsx).
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModuleDescriptor, ModuleListing, ModuleUpdateCheck } from '@shared/modules'
import { ModuleUpdateButton, moduleUpdateOffer } from '@/tabs/settings/module-update-button'

vi.mock('@/lib/api', () => ({ api: { modules: { docs: vi.fn() } } }))

afterEach(cleanup)

function installed(overrides: Partial<ModuleDescriptor['state']> = {}): ModuleDescriptor {
  return {
    manifest: {
      apiVersion: 2,
      id: 'gpu',
      name: 'GPU',
      version: '2.3.6',
      description: 'Graphics cards',
      author: 'Bored Manager',
      entries: { main: 'main/index.ts' }
    },
    state: {
      id: 'gpu',
      enabled: true,
      version: '2.3.6',
      hash: 'abc',
      source: 'url',
      repo: 'FireStarsSoft/Bored-Manager-GPU',
      installedAt: 1,
      updatedAt: 1,
      ...overrides
    },
    integrity: 'ok'
  } as ModuleDescriptor
}

function check(overrides: Partial<ModuleUpdateCheck> = {}): ModuleUpdateCheck {
  return {
    id: 'gpu',
    repo: 'FireStarsSoft/Bored-Manager-GPU',
    latestVersion: '2.3.7',
    installedVersion: '2.3.6',
    fromRelease: true,
    action: 'update',
    checkedAt: 1,
    ...overrides
  }
}

function listing(overrides: Partial<ModuleListing> = {}): ModuleListing {
  return {
    id: 'gpu',
    name: 'GPU',
    description: 'Graphics cards',
    author: 'Bored Manager',
    origin: 'official',
    repo: 'FireStarsSoft/Bored-Manager-GPU',
    ...overrides
  }
}

/** Render the button and hand back the button element and the click spy. */
function button(offer: ReturnType<typeof moduleUpdateOffer>) {
  const onUpdate = vi.fn()
  render(<ModuleUpdateButton offer={offer} onUpdate={onUpdate} />)
  return { el: screen.getByRole('button', { name: /update/i }), onUpdate }
}

describe('when a newer release is on offer', () => {
  it('lights up, names the version and installs from the repository', () => {
    const offer = moduleUpdateOffer(
      listing({ check: check() }),
      installed(),
      '0.4.2',
      false
    )
    expect(offer).toMatchObject({
      enabled: true,
      reason: '',
      source: 'FireStarsSoft/Bored-Manager-GPU',
      toVersion: '2.3.7'
    })

    const { el, onUpdate } = button(offer)
    expect(el).toBeEnabled()
    expect(el).toHaveTextContent('Update to 2.3.7')
    fireEvent.click(el)
    expect(onUpdate).toHaveBeenCalledWith('FireStarsSoft/Bored-Manager-GPU')
  })

  /**
   * The catalog's reviewed archive is the only download that can come back
   * `catalog-verified`, so when it is also the newest thing there is, the
   * button has to fetch it rather than the repository - the same decision
   * `installOffer` makes for the listing row below, made in one place so the
   * two cannot offer different downloads for the same module.
   */
  it('prefers the reviewed archive when it is not behind the repository', () => {
    const offer = moduleUpdateOffer(
      listing({
        check: check(),
        reviewed: {
          version: '2.3.7',
          download: 'https://example.test/gpu-2.3.7.zip',
          verifiedAt: '2026-08-25'
        }
      }),
      installed(),
      '0.4.2',
      false
    )
    expect(offer).toMatchObject({
      enabled: true,
      source: 'https://example.test/gpu-2.3.7.zip',
      toVersion: '2.3.7'
    })
  })
})

describe('the button is always there, dimmed, and says why', () => {
  const cases: Array<{
    name: string
    offer: () => ReturnType<typeof moduleUpdateOffer>
    reason: string | RegExp
  }> = [
    {
      name: 'another module operation is running',
      offer: () => moduleUpdateOffer(listing({ check: check() }), installed(), '0.4.2', true),
      reason: 'Another module operation is running'
    },
    {
      name: 'nothing knows where this module came from',
      offer: () =>
        moduleUpdateOffer(undefined, installed({ source: 'zip', repo: undefined }), '0.4.2', false),
      reason: /does not know where this module came from/
    },
    {
      name: 'no repository has been asked yet',
      offer: () => moduleUpdateOffer(listing(), installed(), '0.4.2', false),
      reason: 'Not checked yet - press Check for updates'
    },
    {
      name: 'the repository has published nothing',
      offer: () =>
        moduleUpdateOffer(
          listing({ check: check({ action: 'no-release', latestVersion: null }) }),
          installed(),
          '0.4.2',
          false
        ),
      reason: 'FireStarsSoft/Bored-Manager-GPU has no release yet'
    },
    {
      name: 'the installed version is the latest one',
      offer: () =>
        moduleUpdateOffer(
          listing({ check: check({ action: 'up-to-date', latestVersion: '2.3.6' }) }),
          installed(),
          '0.4.2',
          false
        ),
      reason: '2.3.6 is the latest release'
    },
    {
      name: 'that one repository could not be read',
      offer: () =>
        moduleUpdateOffer(
          listing({ check: check({ action: 'unknown', error: 'GitHub rate limit exceeded' }) }),
          installed(),
          '0.4.2',
          false
        ),
      reason: 'GitHub rate limit exceeded'
    },
    {
      name: 'the release needs a newer app than this one',
      offer: () =>
        moduleUpdateOffer(
          listing({
            check: check(),
            reviewed: {
              version: '2.3.7',
              download: 'https://example.test/gpu-2.3.7.zip',
              minAppVersion: '0.5.0',
              verifiedAt: '2026-08-25'
            }
          }),
          installed(),
          '0.4.2',
          false
        ),
      reason: 'Needs Bored Manager 0.5.0+ (this is 0.4.2)'
    }
  ]

  for (const testCase of cases) {
    it(`is present but not pressable when ${testCase.name}`, () => {
      const offer = testCase.offer()
      expect(offer.enabled).toBe(false)
      expect(offer.source).toBeNull()
      expect(offer.reason).toMatch(testCase.reason)

      const { el, onUpdate } = button(offer)
      expect(el).toBeInTheDocument()
      expect(el).toBeDisabled()
      expect(el).toHaveTextContent('Update')
      expect(el).not.toHaveTextContent('Update to')
      // A disabled button takes no pointer events, so the reason has to be
      // reachable from the wrapper too or every dimmed case is unexplained.
      expect(el).toHaveAttribute('title', offer.reason)
      expect(el.parentElement).toHaveAttribute('title', offer.reason)
      fireEvent.click(el)
      expect(onUpdate).not.toHaveBeenCalled()
    })
  }
})

/**
 * A module installed from a picked file has no listing of its own in either
 * list - but the installer recorded the repository it came from, so the
 * directory manufactures an `installed` listing for it and this row is still
 * told when that repository publishes something newer.
 */
it('offers an update for a module that was installed by hand from its own repository', () => {
  const offer = moduleUpdateOffer(
    listing({ origin: 'installed' as const, check: check() }),
    installed({ source: 'zip' }),
    '0.4.2',
    false
  )
  expect(offer).toMatchObject({ enabled: true, toVersion: '2.3.7' })
})
