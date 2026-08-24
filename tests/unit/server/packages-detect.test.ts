import { describe, expect, it } from 'vitest'
import type { ConnectionConfig } from '@shared/types'
import { ConnectionManager } from '../../../server/connection'
import type { ExecResult } from '../../../server/executors/types'
import { PackagesService } from '../../../server/services/packages'
import { FakeExecutor } from '../../helpers/fake-executor'

const PROBE = 'command -v apt-get'
const LISTING = '===INSTALLED==='

function result(partial: Partial<ExecResult> = {}): ExecResult {
  return { stdout: '', stderr: '', code: 0, ...partial }
}

/**
 * A target that answers the connection probes, refuses passwordless sudo (so
 * the service talks through plain `exec`), and hands every other command to
 * `answer`.
 */
async function connected(
  answer: (command: string) => ExecResult
): Promise<{ manager: ConnectionManager; executor: FakeExecutor }> {
  const executor = new FakeExecutor((command) => {
    if (command === 'id -u && uname -s') return result({ stdout: '1000\nLinux\n' })
    if (command === 'sudo -n true') return result({ code: 1 })
    return answer(command)
  }, 'ssh')
  const manager = new ConnectionManager({ createSsh: () => executor })
  const config: ConnectionConfig = { mode: 'ssh', host: 'box', port: 22, username: 'tester' }
  await manager.connect(config)
  return { manager, executor }
}

function probes(executor: FakeExecutor): string[] {
  return executor.execCalls.map((call) => call.command).filter((c) => c.startsWith(PROBE))
}

const APT_LISTING = [
  '===INSTALLED===',
  'htop\t3.3.0\tamd64\t900\tinteractive process viewer',
  '===UPGRADABLE===',
  '===STAMP===',
  '===HISTORY==='
].join('\n')

describe('PackagesService: package manager detection', () => {
  /**
   * The regression: a probe that never ran resolves (it does not throw) with
   * empty stdout, which used to be cached as 'none' for the rest of the
   * connection. The Packages page then showed "no supported package manager"
   * for good, with no control able to clear it.
   */
  it('does not remember "none" from a probe that timed out, and finds apt on the next try', async () => {
    let probeFails = true
    const { manager, executor } = await connected((command) => {
      if (command.startsWith(PROBE)) {
        return probeFails ? result({ code: 124 }) : result({ stdout: 'apt\n' })
      }
      if (command.includes(LISTING)) return result({ stdout: APT_LISTING })
      return result()
    })
    const packages = new PackagesService(
      () => {},
      () => {},
      manager
    )

    const first = await packages.overview()
    expect(first).toMatchObject({ manager: 'none', probeFailed: true, installedCount: 0 })

    probeFails = false
    const second = await packages.overview()
    expect(second.manager).toBe('apt')
    expect(second.probeFailed).toBeUndefined()
    expect(second.installedCount).toBe(1)
    expect(probes(executor)).toHaveLength(2)
  })

  /**
   * The other half: a machine that genuinely has none of the three answers
   * code 0 (the probe ends in `; true`), and that answer must still be cached
   * - re-probing a bare container on every call would be a pointless roundtrip
   * per page load.
   */
  it('remembers a real "none" and stops asking', async () => {
    const { manager, executor } = await connected(() => result())
    const packages = new PackagesService(
      () => {},
      () => {},
      manager
    )

    const first = await packages.overview()
    const second = await packages.overview()

    expect(first).toMatchObject({ manager: 'none' })
    expect(first.probeFailed).toBeUndefined()
    expect(second.manager).toBe('none')
    expect(probes(executor)).toHaveLength(1)
  })

  it('keeps a manager the probe printed before it was cut short', async () => {
    // Output up to the kill is still output: apt was echoed, so apt is there.
    const { manager, executor } = await connected((command) => {
      if (command.startsWith(PROBE)) return result({ stdout: 'apt\n', code: 124 })
      if (command.includes(LISTING)) return result({ stdout: APT_LISTING })
      return result()
    })
    const packages = new PackagesService(
      () => {},
      () => {},
      manager
    )

    expect((await packages.overview()).manager).toBe('apt')
    await packages.overview()
    expect(probes(executor)).toHaveLength(1)
  })

  it('re-probes for a search too, rather than answering from a failed probe', async () => {
    let probeFails = true
    const { manager, executor } = await connected((command) => {
      if (command.startsWith(PROBE)) {
        return probeFails ? result({ code: 255, stderr: 'not connected' }) : result({ stdout: 'apt\n' })
      }
      if (command.startsWith('apt-cache search')) return result({ stdout: 'htop - viewer\n' })
      return result()
    })
    const packages = new PackagesService(
      () => {},
      () => {},
      manager
    )

    expect(await packages.search('htop')).toEqual([])
    probeFails = false
    expect(await packages.search('htop')).toEqual([{ name: 'htop', summary: 'viewer' }])
    expect(probes(executor)).toHaveLength(2)
  })

  it('tells an action apart from a machine with no package manager', async () => {
    const { manager } = await connected((command) =>
      command.startsWith(PROBE) ? result({ code: 124 }) : result()
    )
    const packages = new PackagesService(
      () => {},
      () => {},
      manager
    )

    const res = await packages.runAction('update')
    expect(res).toEqual({ ok: false, error: expect.stringContaining('try again') })
  })

  it('forgets the manager on reset, because the next connection may be a different machine', async () => {
    const { manager, executor } = await connected((command) =>
      command.startsWith(PROBE) ? result({ stdout: 'apt\n' }) : result({ stdout: APT_LISTING })
    )
    const packages = new PackagesService(
      () => {},
      () => {},
      manager
    )

    await packages.overview()
    packages.reset()
    await packages.overview()

    expect(probes(executor)).toHaveLength(2)
  })
})
