// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalReplay } from '@shared/types'

/**
 * A terminal view catching up on a shell that has been running without it.
 *
 * It subscribes to `term:data` and asks for the replay in the same breath, so
 * everything the shell writes during that round trip is in both. The two do
 * not even arrive in a fixed order - a reply is written straight to the socket
 * while an event waits in a queue behind an authorization check - which is why
 * the view orders them by the sequence number they carry rather than by
 * arrival. Without that, a busy shell printed a whole block of its output
 * twice every time a terminal was opened.
 */

vi.hoisted(() => {
  class FakeResizeObserver {
    observe(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: FakeResizeObserver
  })
})

const xtermMocks = vi.hoisted(() => {
  const writes: string[] = []
  class FakeTerminal {
    cols = 80
    rows = 24
    disposed = false
    options: Record<string, unknown> = {}
    loadAddon(): void {}
    open(): void {}
    onData(): void {}
    focus(): void {}
    write(text: string): void {
      if (this.disposed) throw new Error('wrote to a disposed terminal')
      writes.push(text)
    }
    dispose(): void {
      this.disposed = true
    }
  }
  return { writes, FakeTerminal }
})

vi.mock('@xterm/xterm', () => ({ Terminal: xtermMocks.FakeTerminal }))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit(): void {}
  }
}))

const apiMocks = vi.hoisted(() => {
  type Event = { id: string; data: string; seq: number }
  let listener: ((event: Event) => void) | null = null
  let settle: ((replay: TerminalReplay) => void) | null = null
  let fail: ((error: unknown) => void) | null = null
  return {
    buffer: vi.fn(
      () =>
        new Promise<TerminalReplay>((resolve, reject) => {
          settle = resolve
          fail = reject
        })
    ),
    write: vi.fn(),
    resize: vi.fn(),
    onData: vi.fn((cb: (event: Event) => void) => {
      listener = cb
      return () => {
        listener = null
      }
    }),
    emit: (event: Event) => listener?.(event),
    answer: (replay: TerminalReplay) => settle?.(replay),
    refuse: (error: unknown) => fail?.(error)
  }
})

vi.mock('@/lib/api', () => ({
  api: {
    terminals: {
      buffer: apiMocks.buffer,
      write: apiMocks.write,
      resize: apiMocks.resize,
      onData: apiMocks.onData
    }
  }
}))

const storeMocks = vi.hoisted(() => ({ noticeError: vi.fn() }))

vi.mock('@/state/store', () => ({
  useApp: Object.assign(
    (selector: (state: { dark: boolean }) => unknown) => selector({ dark: false }),
    { getState: () => ({ noticeError: storeMocks.noticeError }) }
  )
}))

import { TerminalView } from '../../../src/components/TerminalView'

/** What xterm has been asked to paint, in order. */
function painted(): string {
  return xtermMocks.writes.join('')
}

function mount(): ReturnType<typeof render> {
  return render(<TerminalView terminalId="t1" visible />)
}

/** Let the replay promise's continuations run. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  xtermMocks.writes.length = 0
  apiMocks.buffer.mockClear()
  apiMocks.onData.mockClear()
  storeMocks.noticeError.mockClear()
})

afterEach(() => cleanup())

describe('TerminalView', () => {
  it('holds live output until the replay lands, then writes only what it did not cover', async () => {
    mount()

    act(() => {
      apiMocks.emit({ id: 't1', data: 'a', seq: 1 })
      apiMocks.emit({ id: 't1', data: 'b', seq: 2 })
    })

    // Nothing yet: either of those may be inside the replay still in flight.
    expect(xtermMocks.writes).toEqual([])

    apiMocks.answer({ text: 'ab', seq: 2 })
    await flush()
    act(() => {
      apiMocks.emit({ id: 't1', data: 'c', seq: 3 })
    })

    // 'aabbc' is what writing both would produce.
    expect(painted()).toBe('abc')
  })

  it('drops an event the replay already covered, even when the reply overtakes it', async () => {
    mount()

    act(() => {
      apiMocks.emit({ id: 't1', data: 'a', seq: 1 })
    })
    apiMocks.answer({ text: 'ab', seq: 2 })
    await flush()

    // Event 2 was queued behind an authorization check and arrives after the
    // reply that already contains it.
    act(() => {
      apiMocks.emit({ id: 't1', data: 'b', seq: 2 })
      apiMocks.emit({ id: 't1', data: 'c', seq: 3 })
    })

    expect(painted()).toBe('abc')
  })

  it('leaves output belonging to another terminal alone', async () => {
    mount()

    apiMocks.answer({ text: '', seq: 0 })
    await flush()
    act(() => {
      apiMocks.emit({ id: 'another', data: 'not mine', seq: 1 })
      apiMocks.emit({ id: 't1', data: 'mine', seq: 1 })
    })

    expect(painted()).toBe('mine')
  })

  it('shows what it held when the replay cannot be fetched', async () => {
    mount()

    act(() => {
      apiMocks.emit({ id: 't1', data: 'a', seq: 1 })
    })
    apiMocks.refuse(new Error('the server did not answer "term:buffer" in time'))
    await flush()
    act(() => {
      apiMocks.emit({ id: 't1', data: 'b', seq: 2 })
    })

    // Losing the scrollback beats a terminal that prints nothing at all.
    expect(painted()).toBe('ab')
    expect(storeMocks.noticeError).toHaveBeenCalledTimes(1)
  })

  /**
   * The call has its own deadline, so this is only reached if the server
   * answers neither way - and then a terminal that shows the shell live
   * without its scrollback beats one that shows nothing at all.
   */
  it('stops holding output for a replay that never comes', async () => {
    mount()
    const flood = 'x'.repeat(600 * 1024)

    act(() => {
      apiMocks.emit({ id: 't1', data: flood, seq: 1 })
    })

    expect(painted()).toBe(flood)

    // The replay is history now: writing it would put it after output that
    // came later, so it is dropped rather than reordered onto the screen.
    apiMocks.answer({ text: 'earlier', seq: 1 })
    await flush()

    expect(painted()).toBe(flood)
  })

  it('writes nothing once it has been unmounted', async () => {
    const view = mount()

    act(() => {
      apiMocks.emit({ id: 't1', data: 'a', seq: 1 })
    })
    view.unmount()
    apiMocks.answer({ text: 'a', seq: 1 })
    await flush()

    // The replay resolving into a disposed xterm is the same round trip seen
    // from the other end: a drawer closed while the call was in flight.
    expect(xtermMocks.writes).toEqual([])
  })
})
