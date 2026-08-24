import session, { type SessionData, type Store as SessionStore } from 'express-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SETTINGS,
  DEFAULT_USERNAME,
  type AppSettings,
  type SessionIdle
} from '@shared/types'
import {
  createSocketAuthorizer,
  sessionDeadlineMs,
  touchIntervalMs
} from '../../../server/auth'
import {
  ensureDefaultAdmin,
  resetUserMutationQueueForTests,
  setPassword,
  verifyForSession
} from '../../../server/services/users'
import { resetStoreCacheForTests } from '../../../server/services/store'
import { SessionController } from '../../../server/sessions'
import { createTestTempDir, type TestTempDir } from '../../helpers/temp-dir'

/**
 * What a live socket costs while a login is required.
 *
 * Authorization runs for every frame a browser sends and for every batch of
 * events the server pushes, and the session file store answers a read with a
 * readFile and a touch with a read plus an atomic rewrite. Taken literally
 * that is disk I/O on every metrics tick and an fsync per keystroke, to roll a
 * deadline measured in hours - so reads are cached briefly and the deadline is
 * only rewritten now and then. These tests pin down what may be approximate
 * (how recently the file was read, how often it is rewritten) and what may
 * not (a session that is gone, an account whose password changed, a socket
 * claiming a name its session does not have).
 */

const cookie = { originalMaxAge: null } as SessionData['cookie']

function storeSet(store: SessionStore, sid: string, data: SessionData): Promise<void> {
  return new Promise((resolve, reject) => {
    store.set(sid, data, (error) => (error ? reject(error) : resolve()))
  })
}

function storeDestroy(store: SessionStore, sid: string): Promise<void> {
  return new Promise((resolve, reject) => {
    store.destroy(sid, (error) => (error ? reject(error) : resolve()))
  })
}

function settings(idle: SessionIdle, enabled = true): () => AppSettings {
  return () =>
    ({
      ...DEFAULT_SETTINGS,
      auth: { ...DEFAULT_SETTINGS.auth, enabled, sessionIdle: idle }
    }) satisfies AppSettings
}

const NO_EXPIRY: SessionIdle = { value: 0, unit: 'hour' }

/**
 * A session as the store holds it. `originalMaxAge` is the deadline written
 * into it at login, and null means "whatever the store was built with".
 */
function stored(authVersion: number, originalMaxAge: number | null = null): SessionData {
  return {
    cookie: { originalMaxAge } as SessionData['cookie'],
    username: DEFAULT_USERNAME,
    authVersion
  }
}

/** A store that counts what actually reaches the disk. */
function countingStore(): {
  store: SessionStore
  reads: () => number
  touches: () => number
} {
  const store = new session.MemoryStore()
  let reads = 0
  let touches = 0
  const get = store.get.bind(store)
  store.get = ((sid: string, callback: (error: unknown, value?: SessionData | null) => void) => {
    reads++
    get(sid, callback as never)
  }) as typeof store.get
  // MemoryStore.touch exists but does nothing observable; count the calls.
  store.touch = ((
    _sid: string,
    _data: SessionData,
    callback?: (error?: unknown) => void
  ) => {
    touches++
    callback?.()
  }) as typeof store.touch
  return { store, reads: () => reads, touches: () => touches }
}

describe.sequential('authorizing a socket while a login is required', () => {
  let temp: TestTempDir

  beforeEach(async () => {
    temp = createTestTempDir('socket-auth')
    vi.stubEnv('BM_APP_ROOT', temp.path)
    resetStoreCacheForTests()
    resetUserMutationQueueForTests()
    ensureDefaultAdmin()
    await setPassword(DEFAULT_USERNAME, 'a-password')
  })

  afterEach(() => {
    resetUserMutationQueueForTests()
    resetStoreCacheForTests()
    temp.cleanup()
  })

  async function signedIn(): Promise<{ authVersion: number }> {
    const authVersion = await verifyForSession(DEFAULT_USERNAME, 'a-password')
    if (authVersion === null) throw new Error('the fixture account could not be verified')
    return { authVersion }
  }

  it('reads the session once for a burst of pushes instead of once each', async () => {
    const { store, reads } = countingStore()
    const { authVersion } = await signedIn()
    const sessions = new SessionController(store)
    await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0)
    const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }

    for (let i = 0; i < 20; i++) {
      expect(await authorize(client, false)).toBe(true)
    }

    expect(reads()).toBe(1)
  })

  it('reads again once the cached answer is older than the window', async () => {
    const { store, reads } = countingStore()
    const { authVersion } = await signedIn()
    let clock = 1_000
    const sessions = new SessionController(store, undefined, () => clock)
    await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0, 2_000)
    const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }

    await authorize(client, false)
    clock += 1_999
    await authorize(client, false)
    expect(reads()).toBe(1)

    clock += 2
    await authorize(client, false)
    expect(reads()).toBe(2)
  })

  /**
   * The window is what makes the cache acceptable, so it has to actually end:
   * a session destroyed by something the app does not go through - the store's
   * own reaper, `rm data/sessions/*.json` - must stop the socket.
   */
  it('closes a socket whose session was removed behind the app back', async () => {
    const { store } = countingStore()
    const { authVersion } = await signedIn()
    let clock = 1_000
    const sessions = new SessionController(store, undefined, () => clock)
    await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0, 2_000)
    const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }
    expect(await authorize(client, false)).toBe(true)

    await storeDestroy(store, 'sid-1')

    expect(await authorize(client, false)).toBe(true) // still inside the window
    clock += 2_001
    expect(await authorize(client, false)).toBe(false)
  })

  /** Revocation is the app's own act, so it is not allowed to lag at all. */
  it('refuses immediately when the session is revoked, cache or no cache', async () => {
    const { store } = countingStore()
    const { authVersion } = await signedIn()
    const sessions = new SessionController(store)
    await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0)
    const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }
    expect(await authorize(client, false)).toBe(true)

    await sessions.revokeSession('sid-1')

    expect(await authorize(client, false)).toBe(false)
  })

  it('drops a cached session when every session of that account is revoked', async () => {
    const { store } = countingStore()
    const { authVersion } = await signedIn()
    const sessions = new SessionController(store)
    await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0)
    const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }
    expect(await authorize(client, false)).toBe(true)
    // The file is already gone - only the cache could still answer for it.
    await storeDestroy(store, 'sid-1')

    await sessions.revokeUsername(DEFAULT_USERNAME)

    expect(await authorize(client, false)).toBe(false)
  })

  /**
   * The accounts file is cached too, so this is the check that the cache
   * notices its own file changing: a password change has to log the socket out
   * even though the session record itself is untouched.
   */
  it('refuses a cached session whose account password has since changed', async () => {
    const { store } = countingStore()
    const { authVersion } = await signedIn()
    const sessions = new SessionController(store)
    await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0)
    const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }
    expect(await authorize(client, false)).toBe(true)

    await setPassword(DEFAULT_USERNAME, 'a-different-password')

    expect(await authorize(client, false)).toBe(false)
  })

  it('refuses a socket claiming a name its stored session does not have', async () => {
    const { store } = countingStore()
    const { authVersion } = await signedIn()
    const sessions = new SessionController(store)
    await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0)

    expect(await authorize({ sessionId: 'sid-1', username: 'someone-else' }, false)).toBe(false)
    expect(await authorize({ sessionId: null, username: DEFAULT_USERNAME }, false)).toBe(false)
    // ...and the mismatch takes the session with it, rather than only refusing.
    await expect(sessions.get('sid-1')).resolves.toBeNull()
  })

  it('lets everything through when no login is required', async () => {
    const { store, reads } = countingStore()
    const sessions = new SessionController(store)
    const authorize = createSocketAuthorizer(settings(NO_EXPIRY, false), sessions, 0)

    expect(await authorize({ sessionId: null, username: null }, true)).toBe(true)
    expect(reads()).toBe(0)
  })

  describe('rolling the idle deadline', () => {
    it('never writes the session when nothing expires', async () => {
      const { store, touches } = countingStore()
      const { authVersion } = await signedIn()
      const sessions = new SessionController(store)
      await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
      // The default: "no idle timeout", where the store ttl is ten years and a
      // rewrite moves nothing.
      const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 0)
      const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }

      for (let i = 0; i < 10; i++) expect(await authorize(client, true)).toBe(true)

      expect(touches()).toBe(0)
    })

    it('writes it at most once per interval while somebody is typing', async () => {
      const { store, touches } = countingStore()
      const { authVersion } = await signedIn()
      let clock = 1_000
      const sessions = new SessionController(store, undefined, () => clock)
      await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
      const deadline = 60 * 60_000
      const authorize = createSocketAuthorizer(
        settings({ value: 1, unit: 'hour' }),
        sessions,
        deadline
      )
      const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }

      // A burst of keystrokes: one rewrite, not one per frame.
      for (let i = 0; i < 30; i++) expect(await authorize(client, true)).toBe(true)
      expect(touches()).toBe(1)

      clock += touchIntervalMs(deadline) - 1
      await authorize(client, true)
      expect(touches()).toBe(1)

      clock += 2
      await authorize(client, true)
      expect(touches()).toBe(2)
    })

    /**
     * The file store's touch reads the session and writes it back - and when
     * the read finds an expired one it writes an *empty* session under that id
     * rather than failing. Rolling a deadline must never be what brings a
     * session back from the dead.
     *
     * Reachable because the two clocks are independent: the read window is
     * seconds and the touch interval is minutes, so the call that decides to
     * touch is usually one being answered from the cache. The session can have
     * expired inside that window.
     */
    it('does not roll the deadline of a session that expired inside the read window', async () => {
      const { store } = countingStore()
      const { authVersion } = await signedIn()
      let clock = 1_000
      const sessions = new SessionController(store, undefined, () => clock)
      await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
      const deadline = 60 * 60_000
      const interval = touchIntervalMs(deadline)
      const authorize = createSocketAuthorizer(
        settings({ value: 1, unit: 'hour' }),
        sessions,
        deadline,
        2_000
      )
      const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }

      expect(await authorize(client, true)).toBe(true)
      // A push just before the deadline refreshes the read but not the touch.
      clock += interval - 500
      expect(await authorize(client, false)).toBe(true)

      // The session expires now: the store's read finds nothing, while its
      // write would happily create one.
      const touched: string[] = []
      store.get = ((_sid: string, callback: (error: unknown, value?: SessionData | null) => void) =>
        callback(null, null)) as typeof store.get
      store.touch = ((
        sid: string,
        _data: SessionData,
        callback?: (error?: unknown) => void
      ) => {
        touched.push(sid)
        callback?.()
      }) as typeof store.touch

      // Still inside the read window, but past the touch interval.
      clock += 501

      expect(await authorize(client, true)).toBe(false)
      expect(touched).toEqual([])
    })

    /**
     * "Sign out when idle" can be changed without a restart, but the store was
     * built with the value that was in force at startup and keeps enforcing it.
     * Setting it to "never" must not stop the rolling, or an active socket is
     * logged out at a deadline nobody believes is still there.
     */
    it('keeps rolling a deadline the store enforces after the setting says never', async () => {
      const { store, touches } = countingStore()
      const { authVersion } = await signedIn()
      const sessions = new SessionController(store)
      await storeSet(store, 'sid-1', stored(authVersion))
      const authorize = createSocketAuthorizer(settings(NO_EXPIRY), sessions, 30 * 60_000)

      expect(await authorize({ sessionId: 'sid-1', username: DEFAULT_USERNAME }, true)).toBe(true)

      expect(touches()).toBe(1)
    })

    /**
     * The other direction: a session created under a short timeout keeps that
     * deadline for its whole life. Rolling it on the interval of a longer
     * setting chosen later would arrive exactly when it is already too late.
     */
    it('follows the deadline written into the session, not the setting in force now', async () => {
      const { store, touches } = countingStore()
      const { authVersion } = await signedIn()
      let clock = 1_000
      const sessions = new SessionController(store, undefined, () => clock)
      await storeSet(store, 'sid-1', stored(authVersion, 60_000))
      const authorize = createSocketAuthorizer(
        settings({ value: 1, unit: 'hour' }),
        sessions,
        60 * 60_000
      )
      const client = { sessionId: 'sid-1', username: DEFAULT_USERNAME }

      expect(await authorize(client, true)).toBe(true)
      expect(touches()).toBe(1)

      // A tenth of *this session's* minute, not a tenth of the hour.
      clock += 5_999
      await authorize(client, true)
      expect(touches()).toBe(1)

      clock += 2
      await authorize(client, true)
      expect(touches()).toBe(2)
    })

    it('refuses when the store says the session could not be touched', async () => {
      const { store } = countingStore()
      const { authVersion } = await signedIn()
      const sessions = new SessionController(store)
      await storeSet(store, 'sid-1', { cookie, username: DEFAULT_USERNAME, authVersion })
      store.touch = ((
        _sid: string,
        _data: SessionData,
        callback?: (error?: unknown) => void
      ) => callback?.(new Error('gone'))) as typeof store.touch
      const authorize = createSocketAuthorizer(
        settings({ value: 1, unit: 'hour' }),
        sessions,
        60 * 60_000
      )

      expect(await authorize({ sessionId: 'sid-1', username: DEFAULT_USERNAME }, true)).toBe(false)
    })
  })
})

describe('the deadline a session is actually held to', () => {
  const MINUTE = 60_000

  /**
   * "Sign out when idle" can be changed while the server runs, but neither
   * thing that enforces it can: a session carries the deadline it was given at
   * login, and one without its own falls back to the ttl the store was built
   * with at startup. Reading the current setting instead would roll a deadline
   * that is not the one about to expire - and in the worst case skip rolling
   * anything at all while sessions kept expiring under active sockets.
   */
  it('is the one written into the session, when it has one', () => {
    expect(sessionDeadlineMs(stored(1, 30 * MINUTE), 0)).toBe(30 * MINUTE)
    // ...even after the setting has since been changed to "never".
    expect(touchIntervalMs(sessionDeadlineMs(stored(1, 30 * MINUTE), 0))).toBe(60_000)
  })

  it("falls back to the store's own, for a session that carries none", () => {
    expect(sessionDeadlineMs(stored(1, null), 30 * MINUTE)).toBe(30 * MINUTE)
    expect(sessionDeadlineMs(stored(1), 0)).toBe(0)
    expect(sessionDeadlineMs(undefined, 30 * MINUTE)).toBe(30 * MINUTE)
  })
})

describe('how often a live socket may roll the idle deadline', () => {
  it('never, when nothing expires', () => {
    expect(touchIntervalMs(0)).toBe(0)
    expect(touchIntervalMs(-1)).toBe(0)
  })

  /**
   * A tenth of the deadline: nine rolls would have to be skipped in a row
   * before an active socket could let its own session expire. The minute
   * ceiling only ever shortens that, so it cannot catch up with a short
   * deadline - a one-minute session is rolled every six seconds, not once at
   * the very moment it expires.
   */
  it('stays a small fraction of the deadline, between a second and a minute', () => {
    expect(touchIntervalMs(10 * 60_000)).toBe(60_000)
    expect(touchIntervalMs(24 * 60 * 60_000)).toBe(60_000)
    expect(touchIntervalMs(5 * 60_000)).toBe(30_000)
    expect(touchIntervalMs(60_000)).toBe(6_000)
    expect(touchIntervalMs(2_000)).toBe(1_000)
  })
})
