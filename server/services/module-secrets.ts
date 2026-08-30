/**
 * Credentials a module keeps, encrypted at rest with the install's own key.
 *
 * A module has always been able to persist whatever it liked through
 * `configGet`/`configSet`, and for anything that is not a secret that is the
 * right answer: one readable JSON document the user may open, hand-edit and
 * back up. It is the wrong answer for a password. The BMC module had to write
 * IPMI passwords into `module-config/bmc.json` in clear text and then say so on
 * its own settings page, because the app offered it nothing better - the
 * secret service existed but stopped at the app's own saved SSH passwords.
 *
 * This is that service, offered to a module under three rules that shape
 * everything below.
 *
 * **A value goes out one key at a time.** `list()` answers with names and
 * metadata and never with values, so a module's settings page can say "saved"
 * without the plaintext travelling anywhere near a browser. Whether a module
 * then leaks what `get()` handed it is the module's own business; what the app
 * can guarantee is that it never does so on the module's behalf.
 *
 * **"Never set" and "cannot be read" are different answers.** `data/secret.key`
 * is not rotated and has no envelope: a fresh install, or a `data/` restored
 * without it, leaves every stored value undecryptable at once. Collapsing that
 * into "nothing there" would have a module authenticate with an empty password
 * over and over, and repeated bad credentials is how BMC accounts get locked.
 * So an unreadable entry is kept, reported by `list()` as `readable: false`,
 * and `get()` rejects rather than returning null.
 *
 * **It lives under `moduleDataPath(id)`.** Not an implementation detail: that
 * folder is snapshotted, rolled back and deleted by the install transaction,
 * and preserved across an app update by `install.sh`. Putting the store
 * anywhere else would mean writing all of that again, and getting one of the
 * three wrong would orphan credentials on somebody's disk.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import {
  MODULE_STORAGE_CEILINGS,
  MODULE_STORAGE_DEFAULTS,
  secretKeyProblem,
  type ModuleManifest,
  type ModuleSecretEntry,
  type ModuleSecretGrant
} from '@shared/modules'
import { decryptString, encryptString } from './secret'
import { writeAtomicPrivateJson } from './private-file'
import { moduleDataPath } from './store'

interface StoredSecret {
  /** The `enc2:` payload. */
  enc: string
  updatedAt: number
  /**
   * Whether this install's key still opens it, worked out once when the
   * document is parsed rather than on every question about it. Settings asks
   * for these counts every fifteen seconds, and decrypting every credential of
   * every module four times a minute - to fill in two small numbers - is a lot
   * of plaintext materialised in a service whose whole purpose is to avoid
   * exactly that.
   */
  readable: boolean
}

interface SecretFile {
  version: 1
  values: Record<string, StoredSecret>
}

function emptyFile(): SecretFile {
  // A null-prototype map, so a hand-written `__proto__` entry in the document
  // is an ordinary key rather than something that reassigns the object's
  // prototype on assignment.
  return { version: 1, values: Object.create(null) as Record<string, StoredSecret> }
}

/**
 * A subdirectory, not a file at the root of the module's folder: `usage()` in
 * module-storage.ts counts every root-level `*.json` as per-host data, so a
 * `secrets.json` there would be silently billed as something it is not.
 */
function secretDir(moduleId: string): string {
  return join(moduleDataPath(moduleId), 'secrets')
}

function secretFile(moduleId: string): string {
  return join(secretDir(moduleId), 'store.json')
}

function clampEntries(requested: number): { granted: number; clamped: boolean } {
  const ceiling = MODULE_STORAGE_CEILINGS.secretEntries
  const granted = Math.max(0, Math.min(Math.floor(requested), ceiling))
  return { granted, clamped: granted < requested }
}

/** What a module may keep, from what its manifest asked for. */
export function secretGrantFor(manifest: ModuleManifest): ModuleSecretGrant {
  const decl = manifest.storage?.secrets
  const requestedEntries = decl ? decl.maxEntries : MODULE_STORAGE_DEFAULTS.secretEntries
  const { granted, clamped } = clampEntries(requestedEntries)
  const requestedValue = decl?.maxValueKB
    ? decl.maxValueKB * 1024
    : MODULE_STORAGE_DEFAULTS.secretValueBytes
  const valueBytes = Math.min(requestedValue, MODULE_STORAGE_CEILINGS.secretValueBytes)
  return {
    requestedEntries,
    grantedEntries: granted,
    valueBytes,
    // Either dimension being cut counts as clamped. A module that asked for
    // 4 MB values and reads back a grant with no `clampedBy` would believe it
    // got them, and find out at the first `secretSet` that rejects.
    ...(clamped || valueBytes < requestedValue ? { clampedBy: 'ceiling' as const } : {})
  }
}

export class ModuleSecrets {
  private grants = new Map<string, ModuleSecretGrant>()
  /**
   * The parsed document per module. Reads are frequent - a sweep asks for a
   * credential per machine - and the file is small; every write goes through
   * `save`, which replaces this, so the cache cannot drift from the disk.
   */
  private cache = new Map<string, SecretFile>()

  setGrants(grants: ReadonlyMap<string, ModuleSecretGrant>): void {
    this.grants = new Map(grants)
    // A module whose grant changed may have been uninstalled and reinstalled;
    // nothing is cheaper than reading its small file again.
    this.cache.clear()
  }

  /**
   * Forget the parsed copies and read them again on the next call.
   *
   * Whether an entry is readable is decided when the document is parsed, which
   * is right because `data/secret.key` is written once at first boot and never
   * rotated - so within one process the answer cannot change. It can change
   * *between* processes, and this is the seam for anything that simulates
   * that: a test that swaps the key is standing in for a restart, and a
   * restart is exactly what re-reads these files.
   */
  reload(): void {
    this.cache.clear()
  }

  grantFor(moduleId: string): ModuleSecretGrant {
    return (
      this.grants.get(moduleId) ?? {
        requestedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
        grantedEntries: MODULE_STORAGE_DEFAULTS.secretEntries,
        valueBytes: MODULE_STORAGE_DEFAULTS.secretValueBytes
      }
    )
  }

  async get(moduleId: string, key: string): Promise<string | null> {
    const problem = secretKeyProblem(key)
    if (problem) throw new Error(problem)
    const entry = this.read(moduleId).values[key]
    if (!entry) return null
    // Decrypted here and only here: this is the one call that was asked for a
    // value, so it is the one place a plaintext credential belongs.
    const plain = decryptString(entry.enc)
    if (plain == null) {
      // Deliberately not null. The caller has to be able to tell this apart
      // from "nothing was ever stored", because the two need opposite
      // responses: ask the user to enter it again, versus ask them to set it.
      throw new Error(
        `secret "${key}" cannot be decrypted - data/secret.key is not the one it was written with, so it has to be entered again`
      )
    }
    return plain
  }

  async set(moduleId: string, key: string, value: string): Promise<void> {
    const problem = secretKeyProblem(key)
    if (problem) throw new Error(problem)
    if (typeof value !== 'string') throw new Error('a secret value has to be a string')
    const grant = this.grantFor(moduleId)
    const bytes = Buffer.byteLength(value, 'utf8')
    if (bytes > grant.valueBytes) {
      // Refused rather than truncated: half a credential is not a credential,
      // and storing one would fail against the target with no explanation.
      throw new Error(
        `that secret is ${bytes} bytes and this module may store ${grant.valueBytes}`
      )
    }

    const file = this.read(moduleId)
    if (!(key in file.values) && Object.keys(file.values).length >= grant.grantedEntries) {
      throw new Error(
        `this module may keep ${grant.grantedEntries} secrets and already has that many`
      )
    }

    const values = Object.assign(Object.create(null) as Record<string, StoredSecret>, file.values)
    values[key] = { enc: encryptString(value), updatedAt: Date.now(), readable: true }
    this.save(moduleId, { version: 1, values })
  }

  async delete(moduleId: string, key: string): Promise<boolean> {
    const problem = secretKeyProblem(key)
    if (problem) throw new Error(problem)
    const file = this.read(moduleId)
    if (!(key in file.values)) return false
    const values = Object.assign(Object.create(null) as Record<string, StoredSecret>, file.values)
    delete values[key]
    this.save(moduleId, { version: 1, values })
    return true
  }

  async list(moduleId: string): Promise<ModuleSecretEntry[]> {
    const file = this.read(moduleId)
    return Object.entries(file.values)
      .map(([key, entry]) => ({ key, updatedAt: entry.updatedAt, readable: entry.readable }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  }

  /** Counts for Settings - how many, and how many this install can still read. */
  count(moduleId: string): { entries: number; unreadable: number } {
    const entries = Object.values(this.read(moduleId).values)
    return {
      entries: entries.length,
      unreadable: entries.filter((entry) => !entry.readable).length
    }
  }

  /**
   * Forget every secret a module holds.
   *
   * Kept out of `ModuleStorage.clear()` on purpose. That is wired to a "clear
   * stored data" button one confirm away, and a user tidying up a module's
   * cached rows does not expect to be re-entering forty BMC passwords
   * afterwards. Deleting a module removes the whole folder and takes these
   * with it, which is the one case where losing them is what was asked for.
   */
  clear(moduleId: string): void {
    const dir = secretDir(moduleId)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    this.cache.delete(moduleId)
  }

  private read(moduleId: string): SecretFile {
    const cached = this.cache.get(moduleId)
    if (cached) return cached
    const file = secretFile(moduleId)
    let parsed = emptyFile()
    if (existsSync(file)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
        if (raw && typeof raw === 'object') {
          const values = (raw as SecretFile).values
          if (values && typeof values === 'object') {
            // Rebuilt rather than trusted, so a hand-edited file cannot put a
            // non-string payload into the map. Null-prototype, so a written-in
            // `__proto__` key is stored under that name instead of being
            // handed to the inherited setter.
            const clean = Object.create(null) as Record<string, StoredSecret>
            for (const [key, entry] of Object.entries(values)) {
              if (secretKeyProblem(key)) continue
              if (!entry || typeof entry !== 'object') continue
              const enc = (entry as StoredSecret).enc
              if (typeof enc !== 'string' || !enc) continue
              const updatedAt = (entry as StoredSecret).updatedAt
              clean[key] = {
                enc,
                updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
                // The one decrypt per entry per load, so the counts Settings
                // polls for cost nothing after this.
                readable: decryptString(enc) != null
              }
            }
            parsed = { version: 1, values: clean }
          }
        }
      } catch {
        // An unreadable store is treated as empty rather than fatal: the module
        // then asks for the credentials again, which is recoverable, where a
        // throw at read time would take down every one of its calls.
        parsed = emptyFile()
      }
    }
    this.cache.set(moduleId, parsed)
    return parsed
  }

  private save(moduleId: string, file: SecretFile): void {
    mkdirSync(secretDir(moduleId), { recursive: true, mode: 0o700 })
    // `readable` is a fact about this install's key, not about the document,
    // so it is worked out on load and never written down - a copy of the file
    // moved to a machine with a different key would otherwise carry a claim
    // that is no longer true.
    const onDisk = {
      version: 1 as const,
      values: Object.fromEntries(
        Object.entries(file.values).map(([key, entry]) => [
          key,
          { enc: entry.enc, updatedAt: entry.updatedAt }
        ])
      )
    }
    writeAtomicPrivateJson(secretFile(moduleId), onDisk)
    this.cache.set(moduleId, file)
  }
}

export const moduleSecrets = new ModuleSecrets()
