import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MODULE_STORAGE_CEILINGS,
  MODULE_STORAGE_DEFAULTS,
  type ModuleManifest,
  type ModuleSecretGrant
} from '@shared/modules'
import { ModuleSecrets, secretGrantFor } from '../../../server/services/module-secrets'
import { ensureSecretKey, resetSecretKeyCacheForTests } from '../../../server/services/secret'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

const MODULE = 'bmc'

function manifest(storage?: ModuleManifest['storage']): ModuleManifest {
  return {
    apiVersion: 2,
    id: MODULE,
    name: 'BMC',
    version: '1.0.0',
    description: 'Fixture',
    author: 'Tests',
    entries: { main: 'main/index.ts' },
    storage
  }
}

/** The grant a test wants enforced, in the shape `setGrants` takes. */
function grant(entries: number, valueBytes = MODULE_STORAGE_DEFAULTS.secretValueBytes): ModuleSecretGrant {
  return { requestedEntries: entries, grantedEntries: entries, valueBytes }
}

interface StoreDocument {
  version: number
  values: Record<string, { enc: unknown; updatedAt: unknown }>
}

describe.sequential('a module\'s secret store', () => {
  let temp: TestTempDir
  let secrets: ModuleSecrets

  const storeFile = (id = MODULE): string =>
    join(temp.path, 'data', 'module-data', id, 'secrets', 'store.json')
  const secretsDir = (id = MODULE): string => dirname(storeFile(id))
  const readStore = (): StoreDocument => JSON.parse(readFileSync(storeFile(), 'utf8')) as StoreDocument
  const writeRawStore = (text: string): void => {
    mkdirSync(secretsDir(), { recursive: true })
    writeFileSync(storeFile(), text, 'utf8')
  }

  beforeEach(() => {
    temp = createTestTempDir('module-secrets')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    resetSecretKeyCacheForTests()
    // Create the install key up front, so a test that replaces it is replacing
    // something rather than racing the first lazy creation.
    ensureSecretKey()
    secrets = new ModuleSecrets()
  })

  afterEach(() => {
    resetSecretKeyCacheForTests()
    resetStoreCacheForTests()
    temp.cleanup()
  })

  it('round-trips a value, and answers null for a key nothing was ever stored under', async () => {
    await secrets.set(MODULE, 'machine/10.0.0.5/root', 'hunter2')

    await expect(secrets.get(MODULE, 'machine/10.0.0.5/root')).resolves.toBe('hunter2')
    await expect(secrets.get(MODULE, 'machine/10.0.0.6/root')).resolves.toBeNull()
  })

  it('keeps one document per module, so one module cannot read another\'s', async () => {
    await secrets.set(MODULE, 'shared-name', 'mine')
    await secrets.set('openwrt', 'shared-name', 'theirs')

    await expect(secrets.get(MODULE, 'shared-name')).resolves.toBe('mine')
    await expect(secrets.get('openwrt', 'shared-name')).resolves.toBe('theirs')
    expect(existsSync(storeFile('openwrt'))).toBe(true)
  })

  /**
   * The reason the store exists at all: before it, a module wanting to keep an
   * IPMI password had to write it into its own config document in clear text.
   */
  it('writes the value encrypted, so the plaintext is nowhere in the file', async () => {
    await secrets.set(MODULE, 'ipmi', 'super-secret-password')

    const raw = readFileSync(storeFile(), 'utf8')
    expect(raw).not.toContain('super-secret-password')
    const parsed = readStore()
    expect(parsed.version).toBe(1)
    expect(String(parsed.values['ipmi'].enc).startsWith('enc2:')).toBe(true)
    expect(parsed.values['ipmi'].updatedAt).toBeGreaterThan(0)
  })

  /**
   * The distinction the whole API is shaped around. `data/secret.key` is not
   * rotated and has no envelope, so a `data/` restored without it leaves every
   * stored value undecryptable at once. Collapsing that into "nothing there"
   * would have a module authenticate with an empty password over and over.
   */
  it('rejects the read of an entry it can no longer decrypt, rather than answering null', async () => {
    await secrets.set(MODULE, 'ipmi', 'hunter2')

    writeFileSync(join(temp.path, 'data', 'secret.key'), Buffer.alloc(32, 7))
    resetSecretKeyCacheForTests()
    // Whether an entry is readable is settled when its document is parsed, so
    // swapping the key mid-process has to say what a restart would say. The
    // key is written once at first boot and never rotated, so this is the only
    // situation in which the two could disagree.
    secrets.reload()

    await expect(secrets.get(MODULE, 'ipmi')).rejects.toThrow(/cannot be decrypted/)
    await expect(secrets.get(MODULE, 'ipmi')).rejects.toThrow(/has to be entered again/)
    // Never null, which is what a module reads as "ask them to set it": a key
    // that was never used answers null, and this one must not look the same.
    await expect(secrets.get(MODULE, 'never-used')).resolves.toBeNull()
  })

  it('still lists an unreadable entry, marked readable: false, so the module can ask for that one', async () => {
    await secrets.set(MODULE, 'ipmi', 'hunter2')
    await secrets.set(MODULE, 'snmp', 'public')

    writeFileSync(join(temp.path, 'data', 'secret.key'), Buffer.alloc(32, 7))
    resetSecretKeyCacheForTests()
    // Whether an entry is readable is settled when its document is parsed, so
    // swapping the key mid-process has to say what a restart would say. The
    // key is written once at first boot and never rotated, so this is the only
    // situation in which the two could disagree.
    secrets.reload()

    const listed = await secrets.list(MODULE)
    expect(listed.map((entry) => entry.key)).toEqual(['ipmi', 'snmp'])
    expect(listed.every((entry) => entry.readable)).toBe(false)
    expect(listed.some((entry) => entry.readable)).toBe(false)
    expect(secrets.count(MODULE)).toEqual({ entries: 2, unreadable: 2 })

    // Re-entering one is the recovery the flag exists to prompt for.
    await secrets.set(MODULE, 'ipmi', 'hunter3')
    const after = await secrets.list(MODULE)
    expect(after.find((entry) => entry.key === 'ipmi')?.readable).toBe(true)
    expect(after.find((entry) => entry.key === 'snmp')?.readable).toBe(false)
    expect(secrets.count(MODULE)).toEqual({ entries: 2, unreadable: 1 })
    await expect(secrets.get(MODULE, 'ipmi')).resolves.toBe('hunter3')
  })

  it('lists keys and metadata, sorted, and never a value', async () => {
    await secrets.set(MODULE, 'zebra', 'zebra-plaintext')
    await secrets.set(MODULE, 'alpha', 'alpha-plaintext')

    const listed = await secrets.list(MODULE)
    expect(listed.map((entry) => entry.key)).toEqual(['alpha', 'zebra'])
    for (const entry of listed) {
      expect(Object.keys(entry).sort()).toEqual(['key', 'readable', 'updatedAt'])
      expect(typeof entry.updatedAt).toBe('number')
      expect(entry.readable).toBe(true)
    }
    // No value-shaped field slipped in under any name, and no `enc` payload
    // either - a module's settings page renders this straight into a browser.
    const serialised = JSON.stringify(listed)
    expect(serialised).not.toContain('alpha-plaintext')
    expect(serialised).not.toContain('zebra-plaintext')
    expect(serialised).not.toContain('enc2:')
  })

  it('refuses an empty, path-like, spaced or over-long key on set, get and delete alike', async () => {
    const bad = ['', '..', 'machine/../other', 'has space', 'k'.repeat(129), 'back\\slash']

    for (const key of bad) {
      await expect(secrets.set(MODULE, key, 'value')).rejects.toThrow(/secret key/)
      await expect(secrets.get(MODULE, key)).rejects.toThrow(/secret key/)
      await expect(secrets.delete(MODULE, key)).rejects.toThrow(/secret key/)
    }
    // A refused key never reached the disk at all.
    expect(existsSync(storeFile())).toBe(false)

    // The natural shapes a module actually uses are all fine.
    for (const key of ['machine/m1', 'host:port', 'user@address', 'a.b-c_d', 'k'.repeat(128)]) {
      await expect(secrets.set(MODULE, key, 'value')).resolves.toBeUndefined()
    }
  })

  it('stops at the granted number of entries, while an existing key may still be replaced', async () => {
    secrets.setGrants(new Map([[MODULE, grant(2)]]))

    await secrets.set(MODULE, 'one', '1')
    await secrets.set(MODULE, 'two', '2')

    await expect(secrets.set(MODULE, 'three', '3')).rejects.toThrow(/may keep 2 secrets/)
    await expect(secrets.set(MODULE, 'one', 'replaced')).resolves.toBeUndefined()

    await expect(secrets.get(MODULE, 'one')).resolves.toBe('replaced')
    await expect(secrets.get(MODULE, 'three')).resolves.toBeNull()
    expect((await secrets.list(MODULE)).map((entry) => entry.key)).toEqual(['one', 'two'])
  })

  it('refuses an over-long value rather than storing a truncated credential', async () => {
    secrets.setGrants(new Map([[MODULE, grant(8, 16)]]))

    await secrets.set(MODULE, 'short', 'fits')
    await expect(secrets.set(MODULE, 'long', 'x'.repeat(17))).rejects.toThrow(
      /is 17 bytes and this module may store 16/
    )

    // Half a credential is not a credential: nothing was written under `long`,
    // and `short` is untouched.
    await expect(secrets.get(MODULE, 'long')).resolves.toBeNull()
    await expect(secrets.get(MODULE, 'short')).resolves.toBe('fits')
    // Multi-byte characters are weighed as bytes, not as characters.
    await expect(secrets.set(MODULE, 'short', 'e'.repeat(15) + 'é')).rejects.toThrow(
      /is 17 bytes/
    )
  })

  it('gives a module with no grant of its own the app\'s defaults', async () => {
    expect(secrets.grantFor('never-seen')).toEqual({
      requestedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
      grantedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
      valueBytes: MODULE_STORAGE_DEFAULTS.secretValueBytes
    })
    await expect(secrets.set('never-seen', 'key', 'value')).resolves.toBeUndefined()
  })

  it('answers true the first time a key is deleted and false the second', async () => {
    await secrets.set(MODULE, 'gone', 'value')

    await expect(secrets.delete(MODULE, 'gone')).resolves.toBe(true)
    await expect(secrets.delete(MODULE, 'gone')).resolves.toBe(false)
    await expect(secrets.get(MODULE, 'gone')).resolves.toBeNull()
    await expect(secrets.list(MODULE)).resolves.toEqual([])
  })

  it('removes the whole folder on clear', async () => {
    await secrets.set(MODULE, 'a', '1')
    expect(existsSync(storeFile())).toBe(true)

    secrets.clear(MODULE)

    expect(existsSync(secretsDir())).toBe(false)
    await expect(secrets.list(MODULE)).resolves.toEqual([])
    expect(secrets.count(MODULE)).toEqual({ entries: 0, unreadable: 0 })
  })

  it('treats a store.json that cannot be parsed as empty rather than failing every call', async () => {
    writeRawStore('{ not json at all')

    await expect(secrets.list(MODULE)).resolves.toEqual([])
    await expect(secrets.get(MODULE, 'anything')).resolves.toBeNull()
    expect(secrets.count(MODULE)).toEqual({ entries: 0, unreadable: 0 })

    // Recoverable, which is the point: the module asks for the credential
    // again and the next write replaces the file wholesale.
    await secrets.set(MODULE, 'fresh', 'value')
    await expect(secrets.get(MODULE, 'fresh')).resolves.toBe('value')
  })

  it('drops entries a hand-edited store.json made unusable and keeps the sound ones', async () => {
    await secrets.set(MODULE, 'good', 'kept')
    const parsed = readStore()
    parsed.values['numberEnc'] = { enc: 42, updatedAt: 1 }
    parsed.values['emptyEnc'] = { enc: '', updatedAt: 1 }
    parsed.values['notAnObject'] = 'nope' as unknown as { enc: unknown; updatedAt: unknown }
    parsed.values['nullEntry'] = null as unknown as { enc: unknown; updatedAt: unknown }
    parsed.values['has space'] = { enc: 'enc2:whatever', updatedAt: 1 }
    parsed.values['..'] = { enc: 'enc2:whatever', updatedAt: 1 }
    writeRawStore(JSON.stringify(parsed))

    // A fresh instance, because the live one has the pre-edit document cached.
    const reopened = new ModuleSecrets()
    expect((await reopened.list(MODULE)).map((entry) => entry.key)).toEqual(['good'])
    await expect(reopened.get(MODULE, 'good')).resolves.toBe('kept')
    expect(reopened.count(MODULE)).toEqual({ entries: 1, unreadable: 0 })
  })

  it('does not let a "__proto__" entry in the file reach the store or Object.prototype', async () => {
    // Written as text on purpose: `{ __proto__: ... }` in JS source sets the
    // prototype instead of creating the own property this is testing for.
    writeRawStore('{"version":1,"values":{"__proto__":{"enc":"enc2:x","updatedAt":1}}}')

    const reopened = new ModuleSecrets()
    await expect(reopened.list(MODULE)).resolves.toEqual([])
    expect(reopened.count(MODULE)).toEqual({ entries: 0, unreadable: 0 })
    expect(({} as Record<string, unknown>)['enc']).toBeUndefined()
    expect(Object.getPrototypeOf({})).toBe(Object.prototype)

    // And the store still works normally afterwards.
    await reopened.set(MODULE, 'real', 'value')
    await expect(reopened.get(MODULE, 'real')).resolves.toBe('value')
  })

  it('treats a document whose `values` is not an object as empty', async () => {
    writeRawStore('{"version":1,"values":[1,2,3]}')
    await expect(new ModuleSecrets().list(MODULE)).resolves.toEqual([])

    writeRawStore('"a string"')
    await expect(new ModuleSecrets().list(MODULE)).resolves.toEqual([])
  })
})

describe('secretGrantFor: what a manifest asks for and what it gets', () => {
  it('gives a module that declared nothing the default store', () => {
    const granted = secretGrantFor(manifest())
    expect(granted.grantedEntries).toBe(MODULE_STORAGE_DEFAULTS.secretEntries)
    expect(granted.valueBytes).toBe(MODULE_STORAGE_DEFAULTS.secretValueBytes)
    expect(granted.clampedBy).toBeUndefined()
  })

  it('leaves a modest declaration alone', () => {
    const granted = secretGrantFor(manifest({ secrets: { maxEntries: 4, maxValueKB: 1 } }))
    expect(granted).toEqual({ requestedEntries: 4, grantedEntries: 4, valueBytes: 1024 })
  })

  it('clamps a greedy declaration to the ceiling and says so, instead of refusing to install', () => {
    const granted = secretGrantFor(manifest({ secrets: { maxEntries: 100_000, maxValueKB: 4096 } }))
    expect(granted.grantedEntries).toBe(MODULE_STORAGE_CEILINGS.secretEntries)
    expect(granted.requestedEntries).toBe(100_000)
    expect(granted.clampedBy).toBe('ceiling')
    expect(granted.valueBytes).toBe(MODULE_STORAGE_CEILINGS.secretValueBytes)
  })
})
