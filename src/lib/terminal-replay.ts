import type { TerminalReplay } from '@shared/types'

/**
 * Keeps a terminal view that has just mounted from printing the same output
 * twice.
 *
 * A view subscribes to `term:data` and asks for the replay in the same breath,
 * so everything the shell writes while that call is in flight is in the reply
 * *and* arrives as an event. Nor can the two simply be ordered: a reply is
 * written straight to the socket while an event waits in a queue behind an
 * authorization check (server/rpc.ts), so a replay can overtake events that
 * were queued before it.
 *
 * Both are settled by the sequence number every event carries and the replay
 * reports (see TerminalReplay): live output is held until the replay arrives,
 * and anything at or below the sequence number already written is dropped -
 * whichever order the two turn up in.
 */

/**
 * How much live output is held while waiting for a replay that has not come.
 * The call has its own deadline, so this is only reached if the server answers
 * neither way; past it, showing the shell live and losing its scrollback beats
 * showing a blank terminal. Comfortably above one server-side replay (200 KB)
 * so it is never hit by a burst that arrives on time.
 */
const MAX_HELD = 512 * 1024

export interface ReplayGate {
  /** A `term:data` event that belongs to this terminal. */
  live(seq: number, data: string): void
  /** What `term:buffer` answered. */
  replay(replay: TerminalReplay): void
  /** The replay is not coming: show what was held rather than nothing. */
  giveUp(): void
}

/** A gate over `write`, closed until the replay it is waiting for arrives. */
export function createReplayGate(write: (text: string) => void): ReplayGate {
  /** Live events that arrived before the replay; null once the gate is open. */
  let held: Array<{ seq: number; data: string }> | null = []
  let heldLength = 0
  /** The highest sequence number written so far - nothing at or below repeats. */
  let seen = 0

  const open = (): void => {
    const queued = held ?? []
    held = null
    for (const chunk of queued) {
      if (chunk.seq <= seen) continue
      seen = chunk.seq
      write(chunk.data)
    }
  }

  return {
    live(seq, data) {
      if (held) {
        held.push({ seq, data })
        heldLength += data.length
        if (heldLength > MAX_HELD) open()
        return
      }
      if (seq <= seen) return
      seen = seq
      write(data)
    },
    replay(replay) {
      // Already open means the wait was given up on; writing the history now
      // would put it after output that came later.
      if (!held) return
      write(replay.text)
      seen = replay.seq
      open()
    },
    giveUp() {
      if (held) open()
    }
  }
}
