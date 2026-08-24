import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionConfig } from '@shared/types'
import { ConnectionManager } from '../../../server/connection'
import type { ExecResult } from '../../../server/executors/types'
import { MachinePool } from '../../../server/machines'
import { PackagesService } from '../../../server/services/packages'
import { tracker } from '../../../server/services/services-tracker'
import { TerminalService } from '../../../server/services/terminals'
import { registry } from '../../../server/session-registry'
import { FakeExecutor } from '../../helpers/fake-executor'

/**
 * core-services#3: everything the app runs on its own is filed under one of
 * three owners - 'core', a module id, or 'terminal' (see ServiceEntry.owner).
 * Once collectors became per-machine, the app's own two busiest pollers and
 * its package actions started naming the machine where the owner goes, so the
 * Overview's "App services" card and the Sub services filter saw owners no
 * documentation mentions - and typing 'core' hid the two pollers doing most
 * of the work.
 */

function result(partial: Partial<ExecResult> = {}): ExecResult {
  return { stdout: '', stderr: '', code: 0, ...partial }
}

const SSH_CONFIG: ConnectionConfig = { mode: 'ssh', host: 'box', port: 22, username: 'tester' }

/** A target that answers the connection probes, refuses passwordless sudo, and says apt is installed. */
function connected(): { manager: ConnectionManager; executor: FakeExecutor } {
  const executor = new FakeExecutor((command) => {
    if (command === 'id -u && uname -s') return result({ stdout: '1000\nLinux\n' })
    if (command === 'sudo -n true') return result({ code: 1 })
    if (command.startsWith('command -v apt-get')) return result({ stdout: 'apt\n' })
    return result()
  }, 'ssh')
  return { manager: new ConnectionManager({ createSsh: () => executor }), executor }
}

const pools: MachinePool[] = []

afterEach(async () => {
  for (const pool of pools.splice(0)) await pool.disconnectAll()
  vi.restoreAllMocks()
})

describe('who the services tracker says is running what', () => {
  it('names the per-machine core pollers so their owner is still core', async () => {
    const pool = new MachinePool({ createManager: () => connected().manager })
    pools.push(pool)

    const { machine } = await pool.connect(SSH_CONFIG)

    expect(machine.systemMetrics.poller.name).toBe(`core:system-metrics:${machine.id}`)
    expect(machine.topService.poller.name).toBe(`core:top-consumers:${machine.id}`)

    // The tracker reads the owner off the name, which is what the card's
    // 12-character owner column and the Sub services filter show.
    tracker.noteTick(machine.systemMetrics.poller.name, 4, 2000)
    tracker.noteTick(machine.topService.poller.name, 7, 2000)
    const entries = (await tracker.snapshot()).entries
    const owners = [machine.systemMetrics.poller.name, machine.topService.poller.name].map(
      (name) => entries.find((entry) => entry.id === `poller:${name}`)?.owner
    )
    expect(owners).toEqual(['core', 'core'])
  })

  it('runs a package action as core, with the machine only in its registry id', async () => {
    const { manager } = connected()
    await manager.connect(SSH_CONFIG)
    const register = vi.spyOn(registry, 'register')
    const packages = new PackagesService(
      () => {},
      () => {},
      manager,
      'tester@box'
    )

    await expect(packages.runAction('update')).resolves.toEqual({ ok: true })

    // 'packages:packages:tester@box:update' before this fix: the machine was
    // handed in as the owner, and the id prefixed the owner a second time.
    expect(register).toHaveBeenCalledWith('packages:tester@box:update', expect.any(Function))
    const stream = (await tracker.snapshot()).entries.find(
      (entry) => entry.kind === 'stream' && entry.label.includes('apt-get')
    )
    expect(stream?.owner).toBe('core')
    packages.cancelAction()
    await manager.disconnect()
  })

  it('files a terminal under terminal, not under the machine it is on', async () => {
    const executor = new FakeExecutor()
    const registerShell = vi.spyOn(tracker, 'registerShell')
    const terminals = new TerminalService(
      () => {},
      () => {},
      () => ({ current: executor }) as unknown as ConnectionManager
    )

    const info = await terminals.create('remote-box', 'shell', 80, 24, undefined, 'alice')

    expect(info).toHaveProperty('id')
    expect(registerShell.mock.calls[0]?.[0]).toBe('terminal')
    terminals.disposeAll()
  })
})
