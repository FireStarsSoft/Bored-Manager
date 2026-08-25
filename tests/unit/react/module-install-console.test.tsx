// @vitest-environment jsdom

/**
 * The panel one module operation draws: how far along it is, what the
 * installer wrote while doing it, what the checks concluded, and the two
 * buttons that end it (module-console.tsx).
 *
 * The transcript is collapsed by default, including on failure. The error has
 * an alert of its own directly above it, and unrolling four hundred lines of
 * compiler output to repeat that would bury the sentence saying what to do -
 * so the summary changes wording instead of the panel changing shape.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModuleInstallState, ModuleValidation } from '@shared/modules'
import { ModuleInstallConsole } from '@/tabs/settings/module-console'

vi.mock('@/lib/api', () => ({ api: { modules: { docs: vi.fn() } } }))

afterEach(cleanup)

const transcript = [
  'resolving FireStarsSoft/Bored-Manager-GPU ...',
  'latest release v2.3.7 -> gpu-2.3.7.zip',
  'downloading github.com/gpu-2.3.7.zip ...',
  'downloaded 81920 bytes',
  'unpacking ...',
  'checking against the module rules ...',
  'graded gpu@2.3.7: 9 passed, 0 warnings, 0 errors'
]

const passing: ModuleValidation = {
  status: 'pass',
  kind: 'upgrade',
  moduleId: 'gpu',
  moduleName: 'GPU',
  newVersion: '2.3.7',
  installedVersion: '2.3.6',
  overwritesDefault: false,
  checks: [{ id: 'manifest', level: 'pass', label: 'The manifest is valid' }]
}

function panel(state: ModuleInstallState) {
  const onInstall = vi.fn()
  const onDiscard = vi.fn()
  render(<ModuleInstallConsole state={state} onInstall={onInstall} onDiscard={onDiscard} />)
  return { onInstall, onDiscard }
}

const toggle = (): HTMLElement => screen.getByRole('button', { name: /console \(/i })

describe('the transcript', () => {
  it('starts collapsed, counts its lines, and opens on request', () => {
    panel({ phase: 'ready', log: transcript, validation: passing })

    expect(toggle()).toHaveTextContent('Console (7 lines)')
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/downloaded 81920 bytes/)).not.toBeInTheDocument()

    fireEvent.click(toggle())

    expect(toggle()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(/downloaded 81920 bytes/)).toBeInTheDocument()
    expect(screen.getByText(/resolving FireStarsSoft/)).toBeInTheDocument()
  })

  it('counts one line as a line', () => {
    panel({ phase: 'downloading', log: ['resolving FireStarsSoft/Bored-Manager-GPU ...'] })
    expect(toggle()).toHaveTextContent('Console (1 line)')
  })

  it('is not offered at all before the installer has said anything', () => {
    panel({ phase: 'downloading', progress: { receivedBytes: 0, totalBytes: null } })
    expect(screen.queryByRole('button', { name: /console/i })).not.toBeInTheDocument()
  })

  /** Still shut - but the summary says there is something in there worth reading. */
  it('advertises itself on failure without unrolling', () => {
    panel({
      phase: 'error',
      error: 'The candidate could not start; the previous module was restored',
      log: [...transcript, '!! compilation failed: main/index.ts(4,1): TS2304']
    })

    expect(toggle()).toHaveTextContent('Console (8 lines) - see what failed')
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(/TS2304/)).not.toBeInTheDocument()
    // The sentence that matters is above it, not hidden behind the toggle.
    expect(screen.getByText(/the previous module was restored/)).toBeInTheDocument()
  })
})

describe('the buttons that end an operation', () => {
  it('offers Install only once the archive is ready, and Discard alongside it', () => {
    const { onInstall, onDiscard } = panel({
      phase: 'ready',
      log: transcript,
      validation: passing
    })

    fireEvent.click(screen.getByRole('button', { name: /overwrite installed module/i }))
    expect(onInstall).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /discard/i }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
  })

  it('offers no Install while the work is still running', () => {
    panel({
      phase: 'building',
      log: transcript,
      progress: { receivedBytes: 81920, totalBytes: 81920 }
    })

    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /discard/i })).not.toBeInTheDocument()
    expect(screen.getByText(/compiling the module/i)).toBeInTheDocument()
  })

  /**
   * The panel used to disappear the moment an install succeeded, taking the one
   * line that answers "did it work" with it. The transcript's last line is the
   * whole point of having written it, so a finished operation says it in the
   * open and waits to be dismissed.
   */
  it('stays up when the work is done, with the line that says so', () => {
    const { onDiscard } = panel({
      phase: 'done',
      log: [...transcript, 'gpu@2.3.7 compiled and running - no restart needed.']
    })

    expect(
      screen.getByText('gpu@2.3.7 compiled and running - no restart needed.')
    ).toBeInTheDocument()
    expect(toggle()).toHaveTextContent('Console (8 lines)')
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /discard/i }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
  })

  it('offers Discard but not Install after a failure', () => {
    panel({ phase: 'error', error: 'Download failed', log: transcript })

    expect(screen.queryByRole('button', { name: /install/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /discard/i })).toBeInTheDocument()
  })

  /**
   * An unrecoverable transaction has a panel of its own that owns the way out,
   * and Discard here means something else entirely - throwing away the module
   * being inspected. Two buttons of the same name meaning two different things
   * is how someone discards the wrong one.
   */
  it('stands down entirely while a blocked recovery owns the card', () => {
    panel({
      phase: 'error',
      error: 'An interrupted module operation could not be recovered',
      recoveryFailures: [
        {
          transactionId: 'a'.repeat(32),
          moduleId: 'gpu',
          operation: 'install',
          reason: 'module data snapshot is incomplete'
        }
      ]
    })

    expect(screen.queryByRole('button', { name: /discard/i })).not.toBeInTheDocument()
    expect(
      screen.queryByText(/interrupted module operation could not be recovered/i)
    ).not.toBeInTheDocument()
  })
})

it('shows the checks in the same panel as the transcript that produced them', () => {
  panel({ phase: 'ready', log: transcript, validation: passing })

  const root = document.querySelector('[data-slot="module-install-console"]')
  expect(root).not.toBeNull()
  expect(root).toContainElement(screen.getByText('The manifest is valid'))
  expect(root).toContainElement(toggle())
})
