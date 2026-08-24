import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StorageService } from '../../../modules/disk/main/storage'
import { moduleHarness } from '../../helpers/module-harness'

/**
 * A module's fire-and-forget work - a fleet job, a manual slow refresh - can
 * still be waiting on the target when the user disables the module, reloads
 * it, or the machine disconnects. The host revokes the context at that point,
 * and until this was guarded the late `emit`/`log`/host-data write threw from
 * a promise nobody was holding, which the server treated as fatal: one browser
 * tab disabling a module took every machine, terminal and user down with it.
 *
 * The Container and Services cases moved to those modules' own repositories,
 * taking a copy of the scaffolding below with them - the harm this guards
 * against belongs to the module doing the late write, not to the app.
 */

/** Any rejection or throw that escapes to the process is what we are testing for. */
function trapProcessFailures(): { failures: unknown[]; stop(): void } {
  const failures: unknown[] = []
  const onRejection = (reason: unknown): void => {
    failures.push(reason)
  }
  const onException = (error: unknown): void => {
    failures.push(error)
  }
  process.on('unhandledRejection', onRejection)
  process.on('uncaughtException', onException)
  return {
    failures,
    stop: () => {
      process.off('unhandledRejection', onRejection)
      process.off('uncaughtException', onException)
    }
  }
}

/** Give timers and microtasks a chance to run, so a late throw would surface. */
async function drain(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setTimeout(resolve, 5))
}

let trap: ReturnType<typeof trapProcessFailures>

beforeEach(() => {
  trap = trapProcessFailures()
})

afterEach(() => {
  trap.stop()
})

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

describe('work that outlives the module it belongs to', () => {
  it('disk: a manual storage reading that lands after dispose emits nothing', async () => {
    const gate = deferred()
    const harness = moduleHarness('disk', async () => {
      await gate.promise
      return { stdout: '===DF===\n===DFI===\n===LSBLK===\n', stderr: '', code: 0 }
    })
    const storage = new StorageService(harness.ctx)

    const refreshing = storage.refreshNow().catch(() => undefined)
    storage.dispose()
    harness.revoke()
    gate.release()
    await refreshing
    await drain()

    expect(trap.failures).toEqual([])
    expect(harness.emit).not.toHaveBeenCalled()
    expect(harness.afterStopCalls).toEqual([])
    expect(storage.latest).toBeNull()
  })
})
