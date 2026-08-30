import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ModuleExecResult } from '@shared/modules'
import { FakeExecutor } from '../../helpers/fake-executor'
import { withFakeClock } from '../../helpers/fake-clock'
import { moduleHarness } from '../../helpers/module-harness'
import { createTestTempDir } from '../../helpers/temp-dir'

describe('test harness helpers', () => {
  it('uses and removes an OS temp directory', () => {
    const dir = createTestTempDir('helper')
    const file = join(dir.path, 'fixture.txt')
    writeFileSync(file, 'fixture', 'utf8')
    expect(existsSync(file)).toBe(true)
    dir.cleanup()
    expect(existsSync(dir.path)).toBe(false)
  })

  it('restores fake time after an action', async () => {
    const before = Date.now()
    await withFakeClock('2025-01-02T03:04:05Z', () => {
      expect(new Date().toISOString()).toBe('2025-01-02T03:04:05.000Z')
    })
    expect(Date.now()).toBeGreaterThanOrEqual(before)
  })

  it('records injected executor calls without running commands', async () => {
    const executor = new FakeExecutor((command) => ({
      stdout: `fake:${command}`,
      stderr: '',
      code: 0
    }))
    await expect(executor.exec('uname -a', { timeoutMs: 100 })).resolves.toMatchObject({
      stdout: 'fake:uname -a',
      code: 0
    })
    expect(executor.execCalls).toEqual([
      { command: 'uname -a', options: { timeoutMs: 100 } }
    ])
  })
})

/**
 * This helper is vendored into every module repo, so what it fakes is what a
 * module author writes their tests against. The secret store is in memory and
 * in the clear - there is nothing to be gained by making a test decrypt a
 * value first - but the rest of the contract is the real one, because those
 * are the parts a module has to handle correctly against the app.
 */
describe('module harness: the fake secret store', () => {
  const answer = (): ModuleExecResult => ({ stdout: '', stderr: '', code: 0 })

  it('round-trips a secret and lists it without its value', async () => {
    const harness = moduleHarness('bmc', answer, { secrets: { 'machine/a': 'seeded-password' } })

    await expect(harness.ctx.secretGet('machine/a')).resolves.toBe('seeded-password')
    await expect(harness.ctx.secretGet('machine/b')).resolves.toBeNull()

    await harness.ctx.secretSet('machine/b', 'entered-password')
    await expect(harness.ctx.secretGet('machine/b')).resolves.toBe('entered-password')

    const listed = await harness.ctx.secretList()
    expect(listed.map((entry) => entry.key)).toEqual(['machine/a', 'machine/b'])
    expect(listed.every((entry) => entry.readable)).toBe(true)
    expect(JSON.stringify(listed)).not.toContain('seeded-password')
    expect(JSON.stringify(listed)).not.toContain('entered-password')

    await expect(harness.ctx.secretDelete('machine/a')).resolves.toBe(true)
    await expect(harness.ctx.secretDelete('machine/a')).resolves.toBe(false)
    await expect(harness.ctx.secretGet('machine/a')).resolves.toBeNull()
  })

  it('makes an unreadable secret reject on get while still listing it', async () => {
    const harness = moduleHarness('bmc', answer, {
      secrets: { ipmi: 'lost-with-the-key' },
      unreadableSecrets: ['ipmi']
    })

    await expect(harness.ctx.secretGet('ipmi')).rejects.toThrow(/cannot be decrypted/)
    expect(await harness.ctx.secretList()).toEqual([
      { key: 'ipmi', updatedAt: 0, readable: false }
    ])

    // Re-entering it is the recovery a module is meant to prompt for, and it
    // clears the flag - otherwise a test could never cover the happy path.
    await harness.ctx.secretSet('ipmi', 're-entered')
    await expect(harness.ctx.secretGet('ipmi')).resolves.toBe('re-entered')
    expect((await harness.ctx.secretList())[0].readable).toBe(true)
  })

  it('enforces the grant it reports, so a test cannot store what the app would refuse', async () => {
    const harness = moduleHarness('bmc', answer, {
      storageGrant: { secrets: { requestedEntries: 2, grantedEntries: 2, valueBytes: 8 } }
    })
    expect(harness.ctx.storageGrant().secrets.grantedEntries).toBe(2)

    await harness.ctx.secretSet('one', 'a')
    await harness.ctx.secretSet('two', 'b')
    await expect(harness.ctx.secretSet('three', 'c')).rejects.toThrow(/may keep 2 secrets/)
    // Replacing an existing key is not a new entry, so it still goes through.
    await expect(harness.ctx.secretSet('one', 'replaced')).resolves.toBeUndefined()

    await expect(harness.ctx.secretSet('two', 'x'.repeat(9))).rejects.toThrow(/may store 8/)
    await expect(harness.ctx.secretGet('two')).resolves.toBe('b')

    for (const key of ['', '..', 'has space', 'k'.repeat(129)]) {
      await expect(harness.ctx.secretSet(key, 'v')).rejects.toThrow(/secret key/)
      await expect(harness.ctx.secretGet(key)).rejects.toThrow(/secret key/)
      await expect(harness.ctx.secretDelete(key)).rejects.toThrow(/secret key/)
    }
  })

  it('refuses all four members after revoke(), and records each attempt', async () => {
    const harness = moduleHarness('bmc', answer, { secrets: { ipmi: 'value' } })

    harness.revoke()

    await expect(harness.ctx.secretGet('ipmi')).rejects.toThrow(/no longer running/)
    await expect(harness.ctx.secretSet('ipmi', 'other')).rejects.toThrow(/no longer running/)
    await expect(harness.ctx.secretDelete('ipmi')).rejects.toThrow(/no longer running/)
    await expect(harness.ctx.secretList()).rejects.toThrow(/no longer running/)

    // The secret store is in the rejecting tier, not the silent `emit` one: a
    // module told a credential was saved stops asking the user for it.
    expect(harness.afterStopCalls).toEqual([
      'secretGet',
      'secretSet',
      'secretDelete',
      'secretList'
    ])
  })
})
