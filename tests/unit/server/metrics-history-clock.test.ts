import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HistorySettings } from '@shared/types'

const logMock = vi.hoisted(() => vi.fn())
vi.mock('../../../server/log', () => ({ log: logMock }))

import { MetricsHistoryService } from '../../../server/services/history'

const settings: HistorySettings = { enabled: true, retentionHours: 24, maxStorageMB: 100 }

describe('MetricsHistoryService: clock-skewed samples', () => {
  let svc: MetricsHistoryService

  beforeEach(() => {
    logMock.mockClear()
  })

  afterEach(() => {
    // configure(enabled) started a real flush timer - stop it rather than
    // leak it into the next test.
    svc?.close()
  })

  it('drops a sample stamped more than an hour into the future instead of letting it wipe the ring', async () => {
    svc = new MetricsHistoryService('host-a')
    svc.configure(settings)
    const now = Date.now()
    svc.add('system', { t: now - 5_000, cpu: 1 })
    svc.add('system', { t: now - 1_000, cpu: 2 })
    logMock.mockClear()

    // A module bug, or the server's own clock jumping forward - either way
    // this must not become the ring's new "newest" point (see pruneByAge's
    // default `now` in src/lib/utils.ts for the client-side half of the same
    // idea): that would make the two real samples above look stale and prune
    // them out of the very call that added the bad one.
    svc.add('system', { t: now + 2 * 3600_000, cpu: 99 })

    const points = await svc.query('system', now - 60_000, now + 3 * 3600_000, 100)
    expect(points.map((p) => p.cpu)).toEqual([1, 2])
    expect(logMock).toHaveBeenCalledWith(expect.stringContaining('more than an hour ahead'))
  })

  it('logs when consecutive samples of one stream jump by more than a few minutes', () => {
    svc = new MetricsHistoryService('host-b')
    svc.configure(settings)
    const now = Date.now()
    svc.add('system', { t: now, cpu: 1 })
    logMock.mockClear()

    // Within the future-drop grace period (under an hour) so this one is
    // still accepted - just flagged as a likely clock step.
    svc.add('system', { t: now - 20 * 60_000, cpu: 2 })

    expect(logMock).toHaveBeenCalledWith(expect.stringContaining('clock likely changed'))
  })

  it('does not log a jump for two samples a normal tick apart', () => {
    svc = new MetricsHistoryService('host-c')
    svc.configure(settings)
    const now = Date.now()
    svc.add('system', { t: now, cpu: 1 })
    logMock.mockClear()
    svc.add('system', { t: now + 1_000, cpu: 2 })

    expect(logMock).not.toHaveBeenCalled()
  })
})
