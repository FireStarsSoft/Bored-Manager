import { readdir } from 'fs/promises'
import type { SessionData, Store as SessionStore } from 'express-session'

const MAX_REVOKED_IDS = 10_000

/**
 * How many sessions are remembered between reads (see getCached).
 *
 * Well above HTTP_LIMITS.maxConnections: an entry is only made for a session
 * something is actually asking about, so in practice the map is the number of
 * live browsers. The cap is there so a long uptime of logins and logouts
 * cannot turn it into a leak.
 */
const MAX_CACHED_SESSIONS = 1024

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : undefined
}

function getFromStore(store: SessionStore, sid: string): Promise<SessionData | null> {
  return new Promise((resolve, reject) => {
    store.get(sid, (error, value) => {
      if (error) reject(error)
      else resolve(value ?? null)
    })
  })
}

function destroyInStore(store: SessionStore, sid: string): Promise<void> {
  return new Promise((resolve, reject) => {
    store.destroy(sid, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

interface CachedSession {
  data: SessionData
  /** When the store was last read for this id. */
  readAt: number
  /** When the store was last told this id is still in use, or 0 for never. */
  touchedAt: number
}

/**
 * Session-store operations needed by HTTP auth and WebSocket authorization.
 * The revocation set closes the small window between a logout/revocation
 * request and the backing file actually being removed.
 *
 * Reads may also be served from a short-lived cache. That exists for the
 * socket: with a login required, authorization runs on every frame a browser
 * sends and every event the server pushes, and the file store answers each
 * read with a readFile and each touch with a read *and* an atomic rewrite - so
 * an idle dashboard was paying steady disk I/O per tick and a terminal one
 * fsync per keystroke. Only `getCached` and `touchThrottled` take that
 * shortcut; `get` and `touch` always go to the store, which is what the
 * eviction sweeps after an account changes rely on.
 */
export class SessionController {
  private readonly revoked = new Set<string>()
  private readonly cache = new Map<string, CachedSession>()

  constructor(
    readonly store: SessionStore,
    private readonly sessionsDir?: string,
    private readonly now: () => number = Date.now
  ) {}

  async get(sid: string): Promise<SessionData | null> {
    if (!sid || this.revoked.has(sid)) return null
    const data = await getFromStore(this.store, sid)
    // A fresh read is a fresh cache entry, so an eviction sweep leaves the
    // socket layer looking at what the sweep itself just saw.
    if (data) this.remember(sid, data)
    else this.cache.delete(sid)
    return data
  }

  /**
   * The session as of at most `maxAgeMs` ago. Revocation is still immediate:
   * it is checked here, and it drops the entry as well.
   */
  async getCached(sid: string, maxAgeMs: number): Promise<SessionData | null> {
    if (!sid || this.revoked.has(sid)) return null
    const entry = this.cache.get(sid)
    if (entry && this.now() - entry.readAt < maxAgeMs) return entry.data
    return this.get(sid)
  }

  async touch(sid: string, data: SessionData): Promise<boolean> {
    if (!sid || this.revoked.has(sid) || !this.store.touch) return false
    const ok = await new Promise<boolean>((resolve) => {
      const touch = this.store.touch as (
        id: string,
        session: SessionData,
        callback: (error?: unknown) => void
      ) => void
      touch.call(this.store, sid, data, (error?: unknown) => resolve(!error))
    })
    if (ok) {
      const entry = this.cache.get(sid)
      if (entry) entry.touchedAt = this.now()
    }
    return ok
  }

  /**
   * Push the idle deadline out, but no more often than `minIntervalMs`. A
   * throttled call reports success because the session is still valid - it
   * just did not need writing again. `minIntervalMs` of 0 means the deadline
   * never moves because nothing expires, so the store is not written at all.
   *
   * The touch itself goes through a fresh read. The file store's touch writes
   * the session back whether or not one is still there, so a session that
   * expired since the last cached read would be resurrected as an empty record
   * by the very call meant to keep a live one alive. That read happens at most
   * once per interval, so it is not on the hot path this class exists for.
   */
  async touchThrottled(sid: string, minIntervalMs: number): Promise<boolean> {
    if (!sid || this.revoked.has(sid)) return false
    if (minIntervalMs <= 0) return true
    const entry = this.cache.get(sid)
    if (entry && entry.touchedAt > 0 && this.now() - entry.touchedAt < minIntervalMs) return true
    const fresh = await this.get(sid)
    if (!fresh) return false
    return this.touch(sid, fresh)
  }

  async revokeSession(sid: string): Promise<void> {
    if (!sid) return
    this.rememberRevoked(sid)
    await destroyInStore(this.store, sid)
  }

  async revokeUsername(username: string): Promise<void> {
    // Ahead of the sweep, because the sweep can only find sessions that still
    // have a file: one whose file has already been reaped would otherwise keep
    // answering from the cache for the rest of its window.
    for (const [sid, entry] of [...this.cache]) {
      if (entry.data.username === username) this.cache.delete(sid)
    }
    const entries = await this.entries()
    const failures: unknown[] = []
    for (const [sid, existing] of entries) {
      let data = existing
      if (!data) {
        try {
          data = await getFromStore(this.store, sid)
        } catch (error) {
          // An unreadable session cannot safely be attributed, so revoke it.
          this.rememberRevoked(sid)
          try {
            await destroyInStore(this.store, sid)
          } catch (destroyError) {
            failures.push(destroyError)
          }
          continue
        }
      }
      if (data?.username !== username) continue
      this.rememberRevoked(sid)
      try {
        await destroyInStore(this.store, sid)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, `Could not revoke every session for "${username}"`)
    }
  }

  private remember(sid: string, data: SessionData): void {
    const existing = this.cache.get(sid)
    // Re-inserted rather than overwritten so map order stays least-recent-first
    // and the cap below evicts a session nobody is using.
    this.cache.delete(sid)
    this.cache.set(sid, {
      data,
      readAt: this.now(),
      // A re-read does not touch anything, so the throttle keeps its clock.
      touchedAt: existing?.touchedAt ?? 0
    })
    while (this.cache.size > MAX_CACHED_SESSIONS) {
      const oldest = this.cache.keys().next()
      if (oldest.done) break
      this.cache.delete(oldest.value)
    }
  }

  private rememberRevoked(sid: string): void {
    this.cache.delete(sid)
    this.revoked.add(sid)
    while (this.revoked.size > MAX_REVOKED_IDS) {
      const oldest = this.revoked.values().next()
      if (oldest.done) break
      this.revoked.delete(oldest.value)
    }
  }

  private async entries(): Promise<Array<[string, SessionData | null]>> {
    if (this.sessionsDir) {
      let names: string[]
      try {
        names = await readdir(this.sessionsDir)
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return []
        throw error
      }
      return names
        .filter((name) => name.endsWith('.json') && name.length > '.json'.length)
        .map((name) => [name.slice(0, -'.json'.length), null])
    }

    if (!this.store.all) {
      throw new Error('The configured session store cannot enumerate sessions for revocation')
    }
    const all = await new Promise<SessionData[] | Record<string, SessionData> | null>(
      (resolve, reject) => {
        this.store.all!((error, value) => {
          if (error) reject(error)
          else resolve(value ?? null)
        })
      }
    )
    if (!all) return []
    if (Array.isArray(all)) {
      throw new Error('The configured session store returned sessions without their ids')
    }
    return Object.entries(all)
  }
}
