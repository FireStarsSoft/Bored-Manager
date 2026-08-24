import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_USERNAME } from '@shared/types'
import type { ConnectionManager } from '../../../server/connection'
import { TerminalService } from '../../../server/services/terminals'
import { FakeExecutor } from '../../helpers/fake-executor'

/**
 * A terminal is a shell on somebody's machine: its output is whatever they
 * typed (passwords into `sudo` and `ssh` included) and its id is the
 * capability to type into it. With a login required, none of that belongs to
 * another account.
 */

function service(): {
  terminals: TerminalService
  executor: FakeExecutor
  data: Array<{ id: string; data: string; owner: string }>
  exits: Array<{ id: string; owner: string }>
} {
  const executor = new FakeExecutor()
  const data: Array<{ id: string; data: string; owner: string }> = []
  const exits: Array<{ id: string; owner: string }> = []
  const terminals = new TerminalService(
    (id, value, owner) => data.push({ id, data: value, owner }),
    (id, owner) => exits.push({ id, owner }),
    () => ({ current: executor }) as unknown as ConnectionManager
  )
  return { terminals, executor, data, exits }
}

async function open(
  terminals: TerminalService,
  machineId: string,
  owner: string
): Promise<string> {
  const info = await terminals.create(machineId, 'shell', 80, 24, undefined, owner)
  if (!('id' in info)) throw new Error('terminal was not created')
  return info.id
}

describe('terminal ownership', () => {
  it('gives each terminal an unguessable id', async () => {
    const { terminals } = service()

    const first = await open(terminals, 'local', 'alice')
    const second = await open(terminals, 'local', 'alice')

    expect(first).toMatch(/^term-[0-9a-f]{18}$/)
    expect(second).not.toBe(first)
  })

  it('lists and replays only the caller own terminals', async () => {
    const { terminals, executor } = service()
    const alice = await open(terminals, 'local', 'alice')
    const bob = await open(terminals, 'local', 'bob')
    executor.shells[0].pushData('alice secret\n')

    expect(terminals.list('alice').map((info) => info.id)).toEqual([alice])
    expect(terminals.list('bob').map((info) => info.id)).toEqual([bob])
    expect(terminals.getBuffer(alice, 'alice').text).toContain('alice secret')
    expect(terminals.getBuffer(alice, 'bob')).toEqual({ text: '', seq: 0 })
  })

  it('refuses writes, resizes and disposals from another account', async () => {
    const { terminals, executor } = service()
    const alice = await open(terminals, 'local', 'alice')
    const shell = executor.shells[0]

    terminals.write(alice, 'rm -rf ~\n', 'bob')
    terminals.resize(alice, 1, 1, 'bob')
    terminals.dispose(alice, 'bob')

    expect(shell.writes).toEqual([])
    expect(shell.sizes).toEqual([])
    expect(shell.killed).toBe(false)
    expect(terminals.list('alice')).toHaveLength(1)

    terminals.write(alice, 'ls\n', 'alice')
    expect(shell.writes).toEqual(['ls\n'])
  })

  it('lets bored-admin reach every shell, since it administers the host', async () => {
    const { terminals, executor } = service()
    const alice = await open(terminals, 'local', 'alice')

    expect(terminals.list(DEFAULT_USERNAME)).toHaveLength(1)
    terminals.dispose(alice, DEFAULT_USERNAME)

    expect(executor.shells[0].killed).toBe(true)
  })

  it('emits data and exit against the account that opened the shell', async () => {
    const { terminals, executor, data, exits } = service()
    const alice = await open(terminals, 'local', 'alice')
    await open(terminals, 'local', 'bob')

    executor.shells[0].pushData('from alice')
    executor.shells[1].pushData('from bob')
    terminals.dispose(alice, 'alice')

    expect(data).toEqual([
      { id: alice, data: 'from alice', owner: 'alice' },
      { id: expect.any(String), data: 'from bob', owner: 'bob' }
    ])
    expect(exits).toEqual([{ id: alice, owner: 'alice' }])
  })

  it('treats an omitted viewer as the app itself, not as a foreign account', async () => {
    // cleanClose and disposeMachine have no client behind them.
    const { terminals, executor } = service()
    await open(terminals, 'local', 'alice')
    await open(terminals, 'local', 'bob')

    terminals.disposeMachine('local')

    expect(terminals.list()).toEqual([])
    expect(executor.shells.every((shell) => shell.killed)).toBe(true)
  })

  it('still works when the login is off, where every caller is bored-admin', async () => {
    const { terminals, executor } = service()
    const id = await open(terminals, 'local', DEFAULT_USERNAME)

    terminals.write(id, 'uptime\n', DEFAULT_USERNAME)

    expect(executor.shells[0].writes).toEqual(['uptime\n'])
    expect(terminals.list(DEFAULT_USERNAME).map((info) => info.id)).toEqual([id])
  })
})

describe('terminal service plumbing', () => {
  it('reports a machine that is not connected instead of throwing', async () => {
    const terminals = new TerminalService(vi.fn(), vi.fn(), () => undefined)

    await expect(terminals.create('gone', 'shell', 80, 24, undefined, 'alice')).resolves.toEqual({
      ok: false,
      error: 'not connected'
    })
  })
})
