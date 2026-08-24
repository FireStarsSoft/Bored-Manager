import { randomBytes } from 'crypto'
import {
  DEFAULT_USERNAME,
  type OkResult,
  type TerminalInfo,
  type TerminalPreset,
  type TerminalReplay
} from '@shared/types'
import { connection, type ConnectionManager } from '../connection'
import { internalErrorDetail } from '../errors'
import type { ShellHandle } from '../executors/types'
import { log } from '../log'
import { registry } from '../session-registry'
import { tracker } from './services-tracker'

const PRESET_COMMANDS: Record<string, string> = {
  'nvidia-smi': 'watch -n 1 nvidia-smi\n',
  glances: 'glances\n',
  lazydocker: 'lazydocker\n'
}

const PRESET_TITLES: Record<string, string> = {
  shell: 'Shell',
  'nvidia-smi': 'nvidia-smi',
  glances: 'glances',
  lazydocker: 'lazydocker',
  custom: 'Custom'
}

/**
 * How long output is gathered before a second `term:data` goes out.
 *
 * Leading edge: the first chunk after a quiet moment is sent at once, so an
 * echoed keystroke is never held back, and only what a noisy command produces
 * *while* the window is open rides along in one event. A PTY hands over a
 * chunk per read, so `cat` of a large file used to become hundreds of frames a
 * second per browser - each one an authorization check and a slot in a queue
 * that holds 64 non-replaceable frames before the socket is closed for being
 * too slow. One frame per frame of animation is as much as a terminal can show.
 */
const COALESCE_MS = 16

/** Flush early rather than let one event grow without bound. */
const MAX_COALESCED = 128 * 1024

interface TermSession {
  info: TerminalInfo
  /**
   * The account that opened this shell. A PTY is a possibly root-capable
   * session on somebody's machine and its output is whatever they typed, so
   * with a login required only that account (and `bored-admin`) may read,
   * write or close it. With the login off there is one account and this is
   * always `bored-admin`.
   */
  owner: string
  handle: ShellHandle
  registryId: string
  buffer: string
  /**
   * How many `term:data` events this shell has produced. Handed over with the
   * replay and stamped on every event, so a view that mounted mid-stream can
   * tell what it has already been sent - see TerminalReplay.
   */
  seq: number
  untrack: () => void
  initialTimer: NodeJS.Timeout | null
  /** Output produced since the last `term:data`, waiting for the window to end. */
  pending: string
  /** Non-null while a window is open, whether or not anything is pending. */
  flushTimer: NodeJS.Timeout | null
}

export class TerminalService {
  private sessions = new Map<string, TermSession>()

  constructor(
    private emitData: (id: string, data: string, owner: string, seq: number) => void,
    private emitExit: (id: string, owner: string) => void,
    private readonly resolveTarget: (machineId: string) => ConnectionManager | undefined = () =>
      connection
  ) {}

  /** Every terminal `viewer` may see; omit the viewer to list all of them. */
  list(viewer?: string): TerminalInfo[] {
    return [...this.sessions.values()]
      .filter((session) => this.visibleTo(session, viewer))
      .map((session) => session.info)
  }

  /**
   * Replay buffer so a re-mounted xterm shows previous output, with the point
   * in the event stream it reaches.
   *
   * The open window is closed first. Output joins the buffer the moment the
   * shell writes it, so anything still waiting to be coalesced would otherwise
   * be handed over here without ever having been counted - and `seq` would
   * then promise the view rather less than the text actually contains. Sending
   * it now costs nothing and keeps the rule the replay depends on: everything
   * in the buffer has already gone out, under a sequence number at or below
   * the one returned here.
   */
  getBuffer(id: string, viewer?: string): TerminalReplay {
    const session = this.sessions.get(id)
    if (!session || !this.visibleTo(session, viewer)) return { text: '', seq: 0 }
    this.stopWindow(id, session)
    return { text: session.buffer, seq: session.seq }
  }

  /**
   * `bored-admin` reaches every shell - it is the account that cannot be
   * deleted and administers the host - and anyone else only their own. An
   * undefined viewer means the caller is not enforcing accounts at all: a
   * clean close, or an install with the login switched off.
   */
  private visibleTo(session: TermSession, viewer?: string): boolean {
    if (viewer === undefined) return true
    return session.owner === viewer || viewer === DEFAULT_USERNAME
  }

  /** The session `viewer` may act on, or undefined - never another account's. */
  private ownedSession(id: string, viewer?: string): TermSession | undefined {
    const session = this.sessions.get(id)
    return session && this.visibleTo(session, viewer) ? session : undefined
  }

  async create(
    machineId: string,
    preset: TerminalPreset,
    cols: number,
    rows: number,
    customCommand?: string,
    owner?: string
  ): Promise<TerminalInfo | OkResult>
  async create(
    preset: TerminalPreset,
    cols: number,
    rows: number,
    customCommand?: string
  ): Promise<TerminalInfo | OkResult>
  async create(
    machineIdOrPreset: string,
    presetOrCols: TerminalPreset | number,
    colsOrRows: number,
    rowsOrCommand?: number | string,
    maybeCommand?: string,
    maybeOwner?: string
  ): Promise<TerminalInfo | OkResult> {
    const legacy = typeof presetOrCols === 'number'
    const machineId = legacy ? 'legacy' : machineIdOrPreset
    const preset = (legacy ? machineIdOrPreset : presetOrCols) as TerminalPreset
    const cols = legacy ? presetOrCols : colsOrRows
    const rows = (legacy ? colsOrRows : rowsOrCommand) as number
    const customCommand = (legacy ? rowsOrCommand : maybeCommand) as string | undefined
    const owner = maybeOwner ?? DEFAULT_USERNAME
    const target = this.resolveTarget(machineId)
    if (!target?.current) return { ok: false, error: 'not connected' }
    let handle: ShellHandle
    try {
      handle = await target.current.shell(cols || 80, rows || 24)
    } catch (err) {
      log(`terminal creation failed: ${internalErrorDetail(err)}`)
      return { ok: false, error: 'Could not create the terminal' }
    }
    // Random, not sequential: the id is the capability to write into this
    // shell, and a counter is guessable by anyone who has ever seen one.
    const id = `term-${randomBytes(9).toString('hex')}`
    const title =
      preset === 'custom' && customCommand
        ? customCommand.slice(0, 24)
        : (PRESET_TITLES[preset] ?? 'Shell')
    const registryId = registry.register(`terminal:${machineId}:${id}`, () => handle.kill())
    // 'terminal' verbatim: the tracker's owner column is one of the three
    // documented owners (ServiceEntry.owner), and which machine this shell is
    // on is already in the registry id above.
    const untrack = tracker.registerShell('terminal', title, handle.pid)
    const session: TermSession = {
      info: { id, machineId, title, preset },
      owner,
      handle,
      registryId,
      buffer: '',
      seq: 0,
      untrack,
      initialTimer: null,
      pending: '',
      flushTimer: null
    }
    this.sessions.set(id, session)

    handle.onData((d) => {
      // A shell can still write between being killed and the handle noticing.
      // The replay buffer and the event both belong to a live session only.
      if (this.sessions.get(id) !== session) return
      session.buffer += d
      if (session.buffer.length > 200_000) {
        session.buffer = session.buffer.slice(-150_000)
      }
      if (!session.flushTimer) {
        this.send(id, session, d)
        this.openWindow(id, session)
        return
      }
      session.pending += d
      if (session.pending.length >= MAX_COALESCED) {
        clearTimeout(session.flushTimer)
        session.flushTimer = null
        this.flush(id, session)
        this.openWindow(id, session)
      }
    })
    handle.onExit(() => {
      if (this.sessions.get(id) !== session) return
      if (session.initialTimer) clearTimeout(session.initialTimer)
      registry.unregister(registryId)
      untrack()
      this.sessions.delete(id)
      // Whatever the shell printed on its way out belongs before the exit.
      this.stopWindow(id, session)
      this.emitExit(id, session.owner)
    })

    const initial =
      preset === 'custom' && customCommand ? customCommand + '\n' : PRESET_COMMANDS[preset]
    if (initial) {
      // Small delay lets the shell prompt initialise before the command is typed.
      session.initialTimer = setTimeout(() => {
        session.initialTimer = null
        try {
          handle.write(initial)
        } catch {
          /* terminal may have died */
        }
      }, 400)
      session.initialTimer.unref?.()
    }
    return session.info
  }

  /** The one way out: nothing reaches a browser without being counted. */
  private send(id: string, session: TermSession, data: string): void {
    session.seq += 1
    this.emitData(id, data, session.owner, session.seq)
  }

  /** Emits what has piled up, if anything. */
  private flush(id: string, session: TermSession): void {
    if (!session.pending) return
    const data = session.pending
    session.pending = ''
    this.send(id, session, data)
  }

  /** Starts (or restarts) the window that the next chunks coalesce into. */
  private openWindow(id: string, session: TermSession): void {
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null
      if (!session.pending) return
      this.flush(id, session)
      // Output is still coming, so keep coalescing rather than treating the
      // next chunk as a fresh leading edge.
      this.openWindow(id, session)
    }, COALESCE_MS)
    session.flushTimer.unref?.()
  }

  /** Closes the window and sends the last of the output. */
  private stopWindow(id: string, session: TermSession): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer)
      session.flushTimer = null
    }
    this.flush(id, session)
  }

  write(id: string, data: string, viewer?: string): void {
    this.ownedSession(id, viewer)?.handle.write(data)
  }

  resize(id: string, cols: number, rows: number, viewer?: string): void {
    this.ownedSession(id, viewer)?.handle.resize(cols, rows)
  }

  dispose(id: string, viewer?: string): void {
    const s = this.ownedSession(id, viewer)
    if (!s) return
    this.sessions.delete(id)
    if (s.initialTimer) clearTimeout(s.initialTimer)
    registry.unregister(s.registryId)
    s.untrack()
    try {
      s.handle.kill()
    } catch {
      /* ignore */
    }
    this.stopWindow(id, s)
    this.emitExit(id, s.owner)
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) this.dispose(id)
  }

  disposeMachine(machineId: string): void {
    for (const [id, session] of this.sessions) {
      if (session.info.machineId === machineId) this.dispose(id)
    }
  }
}
