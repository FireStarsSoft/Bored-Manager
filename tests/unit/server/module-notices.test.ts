import { describe, expect, it } from 'vitest'
import { ModuleNotices } from '../../../server/services/module-notices'
import {
  MODULE_NOTICE_BODY_MAX,
  MODULE_NOTICE_BURST,
  MODULE_NOTICE_BURST_WINDOW_MS,
  MODULE_NOTICE_MIN_INTERVAL_MS,
  MODULE_NOTICE_TITLE_MAX,
  type ModuleNoticeEvent
} from '@shared/modules'

/**
 * The limits are the feature.
 *
 * A module's collector runs on a timer, and the obvious place for an author to
 * put a `notify` is inside one - which fires every tick for as long as the
 * condition holds. Toasts stack, so without these rules the first module to
 * use this API makes the app unusable, and the API would have to be taken
 * away again. Everything below is a rule that has to hold before it can exist.
 */

const T0 = Date.UTC(2026, 7, 30, 9, 0, 0)

function harness(): { notices: ModuleNotices; sent: ModuleNoticeEvent[] } {
  const sent: ModuleNoticeEvent[] = []
  return { notices: new ModuleNotices((notice) => sent.push(notice)), sent }
}

describe('a module raising a notice', () => {
  it('delivers a well-formed one, stamped with who said it and when', () => {
    const { notices, sent } = harness()

    expect(
      notices.raise('bmc', { key: 'fleet-health', level: 'error', title: 'Two machines critical' }, T0)
    ).toBe('ok')

    expect(sent).toEqual([
      { moduleId: 'bmc', key: 'fleet-health', level: 'error', title: 'Two machines critical', t: T0 }
    ])
  })

  it('carries a body only when there is one, rather than an empty line', () => {
    const { notices, sent } = harness()

    notices.raise('bmc', { key: 'a', level: 'info', title: 'Title', body: '  ' }, T0)
    notices.raise('bmc', { key: 'b', level: 'info', title: 'Title', body: 'Open the Fleet tab.' }, T0)

    expect(sent[0]).not.toHaveProperty('body')
    expect(sent[1].body).toBe('Open the Fleet tab.')
  })

  it('refuses one with nothing to say, or nothing to say it about', () => {
    const { notices, sent } = harness()

    expect(notices.raise('bmc', { key: '', level: 'info', title: 'Something' }, T0)).toBe('invalid')
    expect(notices.raise('bmc', { key: 'k', level: 'info', title: '   ' }, T0)).toBe('invalid')
    expect(notices.raise('bmc', null as never, T0)).toBe('invalid')
    expect(sent).toEqual([])
  })

  it('falls back to info for a level it does not recognise, rather than dropping the notice', () => {
    // The words matter less than the sentence: a module that mistypes a level
    // still has something to say, and silently losing it would be worse than
    // showing it quietly.
    const { notices, sent } = harness()

    expect(notices.raise('bmc', { key: 'k', level: 'shout' as never, title: 'Hello' }, T0)).toBe('ok')
    expect(sent[0].level).toBe('info')
  })

  it('collapses whitespace and cuts overlong text, because a toast is one line in a corner', () => {
    const { notices, sent } = harness()

    notices.raise(
      'bmc',
      { key: 'k', level: 'info', title: `a\n\nb   c`, body: 'x'.repeat(MODULE_NOTICE_BODY_MAX + 50) },
      T0
    )

    expect(sent[0].title).toBe('a b c')
    expect(sent[0].body).toHaveLength(MODULE_NOTICE_BODY_MAX)
  })

  it('cuts an overlong title to the same rule', () => {
    const { notices, sent } = harness()

    notices.raise('bmc', { key: 'k', level: 'info', title: 'y'.repeat(MODULE_NOTICE_TITLE_MAX + 50) }, T0)

    expect(sent[0].title).toHaveLength(MODULE_NOTICE_TITLE_MAX)
  })
})

describe('the same key, over and over: the rule that makes a poller safe', () => {
  it('lets a key through once and then drops it for a minute', () => {
    const { notices, sent } = harness()
    const notice = { key: 'fleet-health', level: 'error' as const, title: 'Two machines critical' }

    expect(notices.raise('bmc', notice, T0)).toBe('ok')
    // What a two-second sweep would do for as long as the fleet stayed bad.
    for (let at = T0 + 2_000; at < T0 + MODULE_NOTICE_MIN_INTERVAL_MS; at += 2_000) {
      expect(notices.raise('bmc', notice, at)).toBe('too-soon')
    }

    expect(sent).toHaveLength(1)
  })

  it('lets the same key through again once the window has passed', () => {
    const { notices, sent } = harness()
    const notice = { key: 'fleet-health', level: 'error' as const, title: 'Still critical' }

    notices.raise('bmc', notice, T0)
    expect(notices.raise('bmc', notice, T0 + MODULE_NOTICE_MIN_INTERVAL_MS)).toBe('ok')
    expect(sent).toHaveLength(2)
  })

  it('keeps one module’s keys apart from another’s', () => {
    const { notices, sent } = harness()
    const notice = { key: 'fleet-health', level: 'error' as const, title: 'Critical' }

    expect(notices.raise('bmc', notice, T0)).toBe('ok')
    expect(notices.raise('disk', notice, T0)).toBe('ok')
    expect(sent.map((entry) => entry.moduleId)).toEqual(['bmc', 'disk'])
  })
})

describe('many different keys: the rule that stops a module routing around the first', () => {
  it('allows a burst and then refuses, whatever the keys are', () => {
    const { notices, sent } = harness()

    for (let i = 0; i < MODULE_NOTICE_BURST; i++) {
      expect(notices.raise('bmc', { key: `k${i}`, level: 'info', title: `Notice ${i}` }, T0)).toBe('ok')
    }

    // A module generating a fresh key per tick would otherwise never hit the
    // per-key rule at all - this is the one that catches it.
    expect(notices.raise('bmc', { key: 'k-extra', level: 'info', title: 'One more' }, T0)).toBe(
      'too-many'
    )
    expect(sent).toHaveLength(MODULE_NOTICE_BURST)
  })

  it('lets the allowance refill as the window slides', () => {
    const { notices } = harness()

    for (let i = 0; i < MODULE_NOTICE_BURST; i++) {
      notices.raise('bmc', { key: `k${i}`, level: 'info', title: 'x' }, T0)
    }
    expect(notices.raise('bmc', { key: 'later', level: 'info', title: 'x' }, T0)).toBe('too-many')

    const after = T0 + MODULE_NOTICE_BURST_WINDOW_MS
    expect(notices.raise('bmc', { key: 'later', level: 'info', title: 'x' }, after)).toBe('ok')
  })

  it('does not let a module hammering one key burn its allowance for the others', () => {
    // The per-key check runs first on purpose: a genuinely new finding must
    // not be dropped because a noisy neighbour spent the budget.
    const { notices } = harness()
    const noisy = { key: 'noisy', level: 'info' as const, title: 'x' }

    notices.raise('bmc', noisy, T0)
    for (let i = 1; i < 200; i++) notices.raise('bmc', noisy, T0 + i * 100)

    for (let i = 0; i < MODULE_NOTICE_BURST - 1; i++) {
      expect(notices.raise('bmc', { key: `fresh${i}`, level: 'error', title: 'Real' }, T0 + 500)).toBe(
        'ok'
      )
    }
  })

  it('keeps one module’s allowance apart from another’s', () => {
    const { notices } = harness()

    for (let i = 0; i < MODULE_NOTICE_BURST; i++) {
      notices.raise('bmc', { key: `k${i}`, level: 'info', title: 'x' }, T0)
    }

    expect(notices.raise('bmc', { key: 'extra', level: 'info', title: 'x' }, T0)).toBe('too-many')
    expect(notices.raise('disk', { key: 'extra', level: 'info', title: 'x' }, T0)).toBe('ok')
  })
})

describe('forget(): a module that has just been restarted', () => {
  it('may speak again immediately rather than being told it already did', () => {
    // A module is usually reloaded *because* something was wrong with it, so
    // the first thing it has to say after coming back is the important one.
    const { notices, sent } = harness()
    const notice = { key: 'fleet-health', level: 'error' as const, title: 'Critical' }

    notices.raise('bmc', notice, T0)
    expect(notices.raise('bmc', notice, T0 + 1_000)).toBe('too-soon')

    notices.forget('bmc')

    expect(notices.raise('bmc', notice, T0 + 2_000)).toBe('ok')
    expect(sent).toHaveLength(2)
  })

  it('clears the burst allowance too, and leaves other modules alone', () => {
    const { notices } = harness()
    for (let i = 0; i < MODULE_NOTICE_BURST; i++) {
      notices.raise('bmc', { key: `k${i}`, level: 'info', title: 'x' }, T0)
      notices.raise('disk', { key: `k${i}`, level: 'info', title: 'x' }, T0)
    }

    notices.forget('bmc')

    expect(notices.raise('bmc', { key: 'fresh', level: 'info', title: 'x' }, T0)).toBe('ok')
    expect(notices.raise('disk', { key: 'fresh', level: 'info', title: 'x' }, T0)).toBe('too-many')
  })
})
