import type { ModuleActivate } from '@shared/modules'
import { NetworkService } from './service'
import { NetTunablesService, type NetTunables } from './tunables'

/**
 * Main-process half of the Network module. One poller, but two speeds inside
 * it: the byte counters and sockets are read every tick, the interface
 * inventory (addresses, MTU, link speed, gateway, DNS) only when the cached
 * copy is older than the slow interval - both in the same shell roundtrip.
 *
 * The collector is heavy (an `ss` dump of every socket), so it follows the
 * "network" detail-polling setting: by default it only runs while the page is
 * open, and set to Always it keeps per-process session totals accurate.
 */
const activate: ModuleActivate = (ctx) => {
  const service = new NetworkService(ctx)
  const tunables = new NetTunablesService(ctx)

  // The Host tuning page used to bind ~14 blocks straight to a `netTunables`
  // invoke, each polling the fast interval independently - a TTL cache kept
  // that down to one probe per tick, but every open Host tuning tab still ran
  // its own probe. One poller now reads it once and pushes it as a stream, so
  // N open tabs cost the same one probe the module's own collector does.
  let lastTunables: NetTunables | null = null
  const publishTunables = async (): Promise<void> => {
    lastTunables = await tunables.read()
    ctx.emit('tunables', lastTunables)
  }
  const tunablesPoller = ctx.createPoller('network-tunables', publishTunables)

  // Same idea for "Rules in force": pushed the moment the config changes
  // (onConfigChange fires for this instance's own write too - see its doc
  // comment) instead of re-read on every fast tick for a value that only
  // moves when Save/Reset is pressed.
  ctx.onConfigChange(() => ctx.emit('rules', tunables.rulesEffective()))

  // Killing the owner of a connection is done here rather than through the
  // Processes module, so this page works whether that one is installed.
  ctx.handle('killProcess', async (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 1) return { ok: false, error: 'invalid pid' }
    const cmd = `kill -TERM ${pid}`
    const res = ctx.hasSudo ? await ctx.execSudo(cmd) : await ctx.exec(cmd)
    return res.code === 0
      ? { ok: true }
      : { ok: false, error: (res.stderr || res.stdout).trim() || `exit code ${res.code}` }
  })

  ctx.handle('planCheck', (values: unknown) => tunables.planCheck(values))
  ctx.handle('planApply', async (payload: unknown) => {
    const result = await tunables.planApply(payload)
    if (result.ok) await publishTunables()
    return result
  })
  ctx.handle('tunablesCheck', (values: unknown) => tunables.tunablesCheck(values))
  ctx.handle('tunablesApply', async (payload: unknown) => {
    const result = await tunables.tunablesApply(payload)
    if (result.ok) await publishTunables()
    return result
  })
  ctx.handle('rulesCheck', (values: unknown) => tunables.rulesCheck(values))
  ctx.handle('rulesApply', (payload: unknown) => tunables.rulesApply(payload))
  ctx.handle('rulesReset', () => tunables.rulesReset())

  return {
    applyPollers() {
      service.configure(ctx.slowIntervalSec('network'))
      const mode = ctx.detailMode('network')
      const wanted = mode === 'always' || (mode === 'tab' && ctx.tabActive)
      const interval = ctx.fastIntervalMs('network')
      if (ctx.connected && wanted && interval > 0) service.poller.start(interval)
      else service.poller.stop()

      // The tuning page's own values are cheap by comparison (one probe, no
      // `ss` dump), so they follow the tab rather than the heavier "Always"
      // detail-polling setting above - open any Network page and they stay
      // current; close them all and the poller stops with everything else.
      if (ctx.connected && ctx.tabActive && interval > 0) tunablesPoller.start(interval)
      else tunablesPoller.stop()
    },
    reset() {
      service.reset()
      lastTunables = null
    },
    snapshots() {
      return {
        snapshot: service.latest,
        series: service.history,
        tunables: lastTunables,
        rules: tunables.rulesEffective()
      }
    },
    slowTargets() {
      return ['network']
    },
    async refreshSlow() {
      await service.refreshInventoryNow()
    },
    dispose() {
      service.dispose()
    }
  }
}

export default activate
