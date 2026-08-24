import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FleetJobs as ContainerJobs } from '../../../modules/container/main/jobs'
import { HostStore as ContainerStore } from '../../../modules/container/main/store'
import { FleetJobs as ServiceFleetJobs } from '../../../modules/service-fleet/main/jobs'
import { HostStore as ServiceFleetStore } from '../../../modules/service-fleet/main/store'
import { StorageService } from '../../../modules/disk/main/storage'
import { moduleHarness } from '../../helpers/module-harness'

/**
 * A module's fire-and-forget work - a fleet job, a manual slow refresh - can
 * still be waiting on the target when the user disables the module, reloads
 * it, or the machine disconnects. The host revokes the context at that point,
 * and until this was guarded the late `emit`/`log`/host-data write threw from
 * a promise nobody was holding, which the server treated as fatal: one browser
 * tab disabling a module took every machine, terminal and user down with it.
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
  it('service-fleet: a job still fanning out when the module stops reports nothing', async () => {
    const harness = moduleHarness('service-fleet', () => ({ stdout: '', stderr: '', code: 0 }))
    const jobs = new ServiceFleetJobs(harness.ctx, new ServiceFleetStore(harness.ctx))
    const gate = deferred()

    jobs.start({
      kind: 'bulk-action',
      label: 'restart nginx everywhere',
      names: ['10.0.0.1', '10.0.0.2'],
      run: async (report) => {
        report('10.0.0.1', true)
        await gate.promise
        // The fan-out only notices the cancellation between batches, so this
        // lands after the module has already gone.
        report('10.0.0.2', true)
      }
    })

    jobs.dispose()
    harness.revoke()
    gate.release()
    await drain()

    expect(trap.failures).toEqual([])
    // The rule the ruleset states: nothing keeps using ctx after dispose().
    expect(harness.afterStopCalls).toEqual([])
  })

  it('container: a create job finishing after the module stops does not attach tags or persist', async () => {
    const harness = moduleHarness('container', () => ({ stdout: '', stderr: '', code: 0 }))
    const jobs = new ContainerJobs(harness.ctx, new ContainerStore(harness.ctx))
    const gate = deferred()

    jobs.start({
      kind: 'create',
      label: 'create 2 containers',
      engine: 'docker',
      concurrency: 'sequential',
      onError: 'continue',
      maxParallel: 1,
      itemTimeoutMs: 0,
      items: [
        { name: 'web-001', run: async () => gate.promise },
        { name: 'web-002', run: async () => undefined }
      ]
    })

    jobs.dispose()
    harness.revoke()
    gate.release()
    await drain()

    expect(trap.failures).toEqual([])
    expect(jobs.disposed).toBe(true)
    expect(harness.afterStopCalls).toEqual([])
  })

  it('container: whenFinished stops polling instead of reading a revoked store', async () => {
    const harness = moduleHarness('container', () => ({ stdout: '', stderr: '', code: 0 }))
    const jobs = new ContainerJobs(harness.ctx, new ContainerStore(harness.ctx))
    const { whenFinished } = await import('../../../modules/container/main/jobs')
    const gate = deferred()

    const job = jobs.start({
      kind: 'create',
      label: 'create 1 container',
      engine: 'docker',
      concurrency: 'sequential',
      onError: 'continue',
      maxParallel: 1,
      itemTimeoutMs: 0,
      items: [{ name: 'web-001', run: async () => gate.promise }]
    })
    let settled = false
    void whenFinished(jobs, job.id).then(() => {
      settled = true
    })

    jobs.dispose()
    harness.revoke()
    gate.release()
    // whenFinished polls every 500 ms, so this has to outlast one tick.
    await new Promise<void>((resolve) => setTimeout(resolve, 700))

    // It resolves rather than throwing inside its own setTimeout, which would
    // have been an uncaught exception rather than a rejection.
    expect(settled).toBe(true)
    expect(trap.failures).toEqual([])
    expect(harness.afterStopCalls).toEqual([])
  })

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
