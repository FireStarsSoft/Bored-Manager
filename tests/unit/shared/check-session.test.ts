import { describe, expect, it, vi } from 'vitest'
import { createCheckSession, failedCheck, hasBlockingFinding } from '@shared/check'
import { withFakeClock } from '../../helpers/fake-clock'

/**
 * The "check, then confirm" token, from the apply side.
 *
 * Every destructive module form in the app goes through this: the check
 * resolves what would happen, the user reads it, and the apply is only allowed
 * to run the plan that was read. A token that could be replayed, that outlived
 * its report, or that still matched after the form moved would each turn a
 * confirmation dialog into decoration - so this pins the four ways `take()`
 * is meant to say no, and the one way it says yes.
 */
describe('the check/apply token', () => {
  it('lets an apply through once, for the values that were checked', () => {
    const session = createCheckSession<{ plan: string[] }>()
    const values = { host: '10.0.0.1', force: false }

    const token = session.issue(values, { plan: ['stop', 'start'] })

    expect(session.take(token, values)).toEqual({ payload: { plan: ['stop', 'start'] } })
  })

  it('refuses the second apply with the same token', () => {
    const session = createCheckSession()
    const values = { key: 'vm.swappiness', value: 10 }
    const token = session.issue(values)

    expect(session.consume(token, values)).toBe(true)
    expect(session.consume(token, values)).toBe(false)
  })

  /**
   * The point of the whole protocol: what gets applied is what the report was
   * written about. A form the user edited after reading it is a different
   * plan, even though the token is still the one the check handed back.
   */
  it('refuses a token whose form moved between the check and the apply', () => {
    const session = createCheckSession()
    const token = session.issue({ key: 'vm.swappiness', value: 10 })

    expect(session.consume(token, { key: 'vm.swappiness', value: 60 })).toBe(false)
  })

  /**
   * The renderer rebuilds the field list between check and apply, so the same
   * form arrives with its keys in whatever order that produced. Order is not
   * a change to the plan; a value is.
   */
  it('accepts the same values in a different key order, nested and in arrays', () => {
    const session = createCheckSession()
    const token = session.issue({
      limits: { cpu: 2, mem: 512 },
      units: ['ssh', 'cron'],
      name: 'web'
    })

    expect(
      session.consume(token, {
        name: 'web',
        units: ['ssh', 'cron'],
        limits: { mem: 512, cpu: 2 }
      })
    ).toBe(true)
  })

  it('does not accept a reordered array as the same plan', () => {
    const session = createCheckSession()
    const token = session.issue({ units: ['ssh', 'cron'] })

    expect(session.consume(token, { units: ['cron', 'ssh'] })).toBe(false)
  })

  /**
   * `undefined` is what an untouched optional field arrives as, and it is not
   * serialisable - a check that saw one and an apply that omits the key
   * entirely are the same form.
   */
  it('treats an absent key and an undefined one as the same form', () => {
    const session = createCheckSession()
    const token = session.issue({ name: 'web', comment: undefined })

    expect(session.consume(token, { name: 'web' })).toBe(true)
  })

  it('refuses a token nobody issued', () => {
    const session = createCheckSession()

    expect(session.take('chk_forged', { any: 'values' })).toBeNull()
  })

  it('spends a token even when it turns out not to match, so a mismatch cannot be retried', () => {
    const session = createCheckSession()
    const values = { value: 10 }
    const token = session.issue(values)

    expect(session.consume(token, { value: 60 })).toBe(false)
    expect(session.consume(token, values)).toBe(false)
  })

  it('refuses a token older than ten minutes, and no other', async () => {
    await withFakeClock('2026-08-24T10:00:00Z', () => {
      const session = createCheckSession()
      const first = { key: 'net.core.somaxconn', value: 1024 }
      const second = { key: 'vm.swappiness', value: 10 }
      const stillFresh = session.issue(first)
      const goesStale = session.issue(second)

      vi.advanceTimersByTime(10 * 60 * 1000 - 1)
      expect(session.consume(stillFresh, first)).toBe(true)

      vi.advanceTimersByTime(2)
      expect(session.consume(goesStale, second)).toBe(false)
    })
  })

  /**
   * The machine a report described is gone, so every plan written about it is
   * gone with it - a reconnect must not leave a token that still applies.
   */
  it('drops every outstanding token when the session is cleared', () => {
    const session = createCheckSession()
    const values = { key: 'a' }
    const first = session.issue(values)
    const second = session.issue({ key: 'b' })

    session.clear()

    expect(session.consume(first, values)).toBe(false)
    expect(session.consume(second, { key: 'b' })).toBe(false)
  })

  /**
   * Tokens are only ever dropped by a check that comes after them, so a form
   * left open in one tab can be evicted by fifty checks in another. That is
   * the trade the cap makes: the form asks for another check rather than the
   * map growing without limit.
   */
  it('keeps the outstanding set bounded, evicting the oldest first', () => {
    const session = createCheckSession()
    const oldest = session.issue({ n: 0 })
    const tokens = [oldest]
    for (let n = 1; n < 60; n++) tokens.push(session.issue({ n }))

    expect(session.consume(oldest, { n: 0 })).toBe(false)
    expect(session.consume(tokens[59], { n: 59 })).toBe(true)
  })

  it('issues a token nobody could guess from the one before it', () => {
    const session = createCheckSession()

    const first = session.issue({ n: 1 })
    const second = session.issue({ n: 2 })

    expect(first).not.toBe(second)
    expect(first).toMatch(/^chk_/)
    expect(first.length).toBeGreaterThan(16)
  })
})

describe('what a report says before any token exists', () => {
  it('failedCheck carries no token, so the form has nothing to apply with', () => {
    const report = failedCheck('ipmitool is not installed', 'Install it on the connected machine')

    expect(report.ok).toBe(false)
    expect(report.token).toBeUndefined()
    expect(report.findings).toEqual([
      {
        level: 'error',
        label: 'ipmitool is not installed',
        detail: 'Install it on the connected machine'
      }
    ])
  })

  it('only an error blocks; a warning is read twice and applied anyway', () => {
    expect(hasBlockingFinding([{ level: 'warning', label: 'w' }, { level: 'info', label: 'i' }])).toBe(
      false
    )
    expect(hasBlockingFinding([{ level: 'pass', label: 'p' }, { level: 'error', label: 'e' }])).toBe(
      true
    )
    expect(hasBlockingFinding([])).toBe(false)
  })
})
