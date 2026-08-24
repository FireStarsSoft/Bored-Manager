import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionManager } from '../../../server/connection'
import { TerminalService } from '../../../server/services/terminals'
import { FakeExecutor } from '../../helpers/fake-executor'

/**
 * How a shell's output reaches the browser.
 *
 * A PTY hands over a chunk per read, and each chunk used to become its own
 * `term:data` - one authorization check and one slot in an outbound queue that
 * holds 64 non-replaceable frames before the socket is closed for being too
 * slow. `cat` of a large file produces those by the hundred per second. They
 * are gathered instead, but on a leading edge: the first chunk after a quiet
 * moment still goes out immediately, because a keystroke that echoes late is
 * the one thing a terminal may not do.
 */

function service(): {
  terminals: TerminalService
  executor: FakeExecutor
  data: Array<{ id: string; data: string; seq: number }>
  exits: string[]
} {
  const executor = new FakeExecutor()
  const data: Array<{ id: string; data: string; seq: number }> = []
  const exits: string[] = []
  const terminals = new TerminalService(
    (id, value, _owner, seq) => data.push({ id, data: value, seq }),
    (id) => exits.push(id),
    () => ({ current: executor }) as unknown as ConnectionManager
  )
  return { terminals, executor, data, exits }
}

async function open(terminals: TerminalService): Promise<string> {
  const info = await terminals.create('local', 'shell', 80, 24, undefined, 'alice')
  if (!('id' in info)) throw new Error('terminal was not created')
  return info.id
}

describe('terminal output on the way to the browser', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends the first chunk after a quiet moment straight away', async () => {
    const { terminals, executor, data } = service()
    const id = await open(terminals)

    executor.shells[0].pushData('l')

    expect(data).toEqual([{ id, data: 'l', seq: 1 }])
  })

  it('gathers a burst into one event instead of one per chunk', async () => {
    const { terminals, executor, data } = service()
    const id = await open(terminals)

    for (let i = 0; i < 50; i++) executor.shells[0].pushData(`line ${i}\n`)
    await vi.advanceTimersByTimeAsync(50)

    expect(data).toHaveLength(2)
    expect(data[0]).toEqual({ id, data: 'line 0\n', seq: 1 })
    expect(data[1].data).toBe(
      Array.from({ length: 49 }, (_, i) => `line ${i + 1}\n`).join('')
    )
  })

  /** Nothing is dropped or reordered, however it is grouped. */
  it('delivers exactly what the shell wrote, in order', async () => {
    const { terminals, executor, data } = service()
    await open(terminals)
    const written: string[] = []

    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 20; i++) {
        const chunk = `r${round}-c${i} `
        written.push(chunk)
        executor.shells[0].pushData(chunk)
      }
      await vi.advanceTimersByTimeAsync(20)
    }

    expect(data.map((event) => event.data).join('')).toBe(written.join(''))
  })

  it('keeps coalescing while output continues, then goes quiet', async () => {
    const { terminals, executor, data } = service()
    await open(terminals)

    // Output every 8 ms: half a window, so each 16 ms window closes on a pair.
    for (let tick = 0; tick < 4; tick++) {
      executor.shells[0].pushData(`tick ${tick}\n`)
      await vi.advanceTimersByTimeAsync(8)
    }
    await vi.advanceTimersByTimeAsync(100)

    // Four chunks, three events: the leading edge, then one per window that
    // had something in it. One event per chunk would be four.
    expect(data.map((event) => event.data)).toEqual([
      'tick 0\n',
      'tick 1\n',
      'tick 2\ntick 3\n'
    ])

    // ...and once the shell is quiet the window stops re-arming, rather than
    // leaving a timer running for the life of the terminal.
    await vi.advanceTimersByTimeAsync(10_000)

    expect(data).toHaveLength(3)
  })

  /**
   * A view that mounts mid-burst subscribes to the live events and asks for
   * the replay in the same breath. Anything the shell has written but not yet
   * sent is in the buffer, so handing it over uncounted would leave `seq`
   * promising less than the text holds - and the event that followed would be
   * written a second time.
   */
  it('does not hand a mounting view output it has not sent yet', async () => {
    const { terminals, executor, data } = service()
    const id = await open(terminals)
    executor.shells[0].pushData('leading ')
    executor.shells[0].pushData('coalesced ')

    const replay = terminals.getBuffer(id, 'alice')

    // The moment the replay is handed over, every byte in it has already been
    // sent - and `seq` names the event it was sent as.
    expect(replay).toEqual({ text: 'leading coalesced ', seq: 2 })
    expect(data.map((event) => event.data).join('')).toBe(replay.text)
    expect(data.at(-1)?.seq).toBe(replay.seq)

    await vi.advanceTimersByTimeAsync(100)
    expect(data.map((event) => event.data).join('')).toBe(replay.text)
  })

  /**
   * The race the numbering settles: a view subscribes and asks for the replay
   * at the same moment, so whatever the shell writes while that call is in
   * flight is in the reply *and* arrives as an event. Nothing else can tell
   * the two apart - the replay is a string, and so is the event.
   */
  it('numbers every event, and says which of them the replay already holds', async () => {
    const { terminals, executor, data } = service()
    const id = await open(terminals)

    executor.shells[0].pushData('before ')
    await vi.advanceTimersByTimeAsync(50)
    executor.shells[0].pushData('in flight ')

    const replay = terminals.getBuffer(id, 'alice')

    executor.shells[0].pushData('after ')
    await vi.advanceTimersByTimeAsync(50)

    expect(data.map((event) => event.seq)).toEqual([1, 2, 3])
    expect(replay).toEqual({ text: 'before in flight ', seq: 2 })
    // Two of those three the view has already been sent; one it has to write.
    expect(data.filter((event) => event.seq > replay.seq).map((event) => event.data)).toEqual([
      'after '
    ])
  })

  it('answers an unknown or foreign terminal with an empty replay', async () => {
    const { terminals, executor } = service()
    const id = await open(terminals)
    executor.shells[0].pushData('alice is typing')

    expect(terminals.getBuffer(id, 'mallory')).toEqual({ text: '', seq: 0 })
    expect(terminals.getBuffer('term-nosuchthing', 'alice')).toEqual({ text: '', seq: 0 })
  })

  /** An event has to fit in the outbound queue, so a flood flushes early. */
  it('flushes early rather than letting one event grow without bound', async () => {
    const { terminals, executor, data } = service()
    await open(terminals)
    const chunk = 'x'.repeat(16 * 1024)

    // One leading-edge chunk, then well past the 128 KiB ceiling inside a
    // single window - the timer is never allowed to fire during the flood.
    for (let i = 0; i < 20; i++) executor.shells[0].pushData(chunk)
    expect(data.length).toBeGreaterThan(1)

    await vi.advanceTimersByTimeAsync(50)

    for (const event of data) expect(event.data.length).toBeLessThanOrEqual(144 * 1024)
    expect(data.map((event) => event.data).join('')).toBe(chunk.repeat(20))
  })

  it('sends what a shell printed on its way out before the exit', async () => {
    const { terminals, executor, data, exits } = service()
    const id = await open(terminals)
    executor.shells[0].pushData('starting\n')
    executor.shells[0].pushData('goodbye\n')

    executor.shells[0].exit(0)

    expect(data.map((event) => event.data)).toEqual(['starting\n', 'goodbye\n'])
    expect(exits).toEqual([id])
  })

  it('sends what is left when the terminal is closed from the browser', async () => {
    const { terminals, executor, data, exits } = service()
    const id = await open(terminals)
    executor.shells[0].pushData('starting\n')
    executor.shells[0].pushData('half a line')

    terminals.dispose(id, 'alice')

    expect(data.map((event) => event.data)).toEqual(['starting\n', 'half a line'])
    expect(exits).toEqual([id])
  })

  /**
   * A shell can still write between being killed and the handle noticing, and
   * a closed terminal has no browser left to send to.
   */
  it('ignores output that arrives after the terminal is gone', async () => {
    const { terminals, executor, data } = service()
    const id = await open(terminals)
    terminals.dispose(id, 'alice')

    executor.shells[0].pushData('too late\n')
    await vi.advanceTimersByTimeAsync(100)

    expect(data).toEqual([])
  })
})
