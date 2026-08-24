import type { ModuleActivate } from '@shared/modules'
import { GpuService } from './service'

/**
 * Main-process half of the GPU module: one fast poller for the metrics, plus
 * the nvidia-smi controls the page calls. Every control needs root, so they go
 * through ctx.execSudo and report the reason back when they fail.
 */
const activate: ModuleActivate = (ctx) => {
  const service = new GpuService(ctx)

  ctx.handle('setPowerLimit', (index: number, watts: number) =>
    service.setPowerLimit(index, watts)
  )
  ctx.handle('setPersistence', (index: number, enabled: boolean) =>
    service.setPersistence(index, enabled)
  )
  ctx.handle('lockClocks', (index: number, min: number, max: number) =>
    service.lockClocks(index, min, max)
  )
  ctx.handle('resetClocks', (index: number) => service.resetClocks(index))
  // Positional rather than a single config object - a declarative `form`
  // block (T3.5) submits one value per field, not a pre-built object. The GPU
  // is the row the form was opened on, so it is never typed.
  ctx.handle('autoCapSet', (index: number, idleCap: number, runningCap: number) =>
    service.autoCapSet(index, idleCap, runningCap)
  )
  ctx.handle('autoCapClear', (index: number) => service.autoCapClear(index))
  ctx.handle('autoCapConfigure', (intervalSec: number, trigger: string) =>
    service.autoCapConfigure(intervalSec, trigger)
  )
  ctx.handle('autoCapStart', () => service.autoCapStart())
  ctx.handle('autoCapStop', () => service.autoCapStop())
  ctx.handle('autoCapLogTail', () => service.autoCapLogTail())
  // Killing a compute process is done here rather than through the Processes
  // module, so this module works on its own whether that one is installed.
  ctx.handle('killProcess', (pid: number) => service.killProcess(pid))

  return {
    applyPollers() {
      const interval = ctx.fastIntervalMs('gpu')
      const mode = ctx.detailMode('gpu')
      const wanted = mode === 'always' || (mode === 'tab' && ctx.tabActive)
      if (ctx.connected && wanted && interval > 0) service.poller.start(interval)
      else service.poller.stop()
      // Runs after ctx.hostKey was pointed at the machine that just connected
      // (see teardownSession/conn:connect in server/ipc.ts), which is what lets
      // the watcher pick its saved caps back up.
      service.applyAutoCap()
    },
    reset() {
      service.reset()
    },
    snapshots() {
      // Same flattening as the live `series` event (see service.ts), so a
      // freshly connected renderer's chart is not empty for the first tick.
      const series = service.history
        .map((s) => {
          const g = s.gpus[0]
          return g
            ? {
                t: s.t,
                util: g.utilization,
                vram: g.memUsedMiB,
                vramTotal: g.memTotalMiB,
                temp: g.temp,
                draw: g.powerDraw,
                limit: g.powerLimit
              }
            : null
        })
        .filter((p): p is NonNullable<typeof p> => p != null)
      // `snapshot` is declared `latest`, so it has to be one reading. Handing
      // over the whole ring meant the renderer seeded an array where every
      // path (`available`, `gpus.0.*`) resolves to undefined - so a page or
      // card opened after the module was already running showed "No GPU
      // detected" until the next live tick, and forever if the GPU interval
      // was paused.
      return {
        snapshot: service.history.at(-1) ?? null,
        series,
        autocap: service.getAutoCapStatus()
      }
    },
    dispose() {
      service.dispose()
    }
  }
}

export default activate
