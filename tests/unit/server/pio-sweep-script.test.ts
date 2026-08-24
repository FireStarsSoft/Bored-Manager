import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PIO_SWEEP_AWK } from '../../../server/services/top'
import { createTestTempDir } from '../../helpers/temp-dir'

/**
 * The per-process disk sweep, run for real - the collector's own tests hand
 * its parser rows that awk has already produced, so they cannot say whether
 * awk produced any. It did not: an input file awk cannot open is fatal, and
 * this sweep printed from an END block, so one such file left the Disk I/O
 * card's "busiest processes" line empty rather than short. Two things reach
 * that state on a real host, and neither is rare - a pid exiting between the
 * shell expanding the glob and awk reaching its file, and `/proc/PID/io` of a
 * process this login may not read, which is every other process without sudo.
 *
 * Skipped where there is no POSIX shell to run it in.
 */
const hasPosixShell = ((): boolean => {
  try {
    execFileSync('sh', ['-c', 'command -v awk >/dev/null'], { stdio: 'ignore', timeout: 10_000 })
    return true
  } catch {
    return false
  }
})()

/** A full `/proc/PID/io`: the two counters this reads, in their usual company. */
function ioFile(read: number, write: number): string {
  return [
    'rchar: 1024',
    'wchar: 2048',
    'syscr: 8',
    'syscw: 9',
    `read_bytes: ${read}`,
    `write_bytes: ${write}`,
    'cancelled_write_bytes: 0'
  ].join('\n')
}

/**
 * Runs the real sweep over a fixture tree, with the file list the caller
 * names - which is how a vanished pid is reproduced: the shell hands awk a
 * path that no longer exists, exactly as it does when the glob was expanded
 * a moment before the process exited.
 */
function sweep(
  files: string[],
  write: (root: string) => void,
  stdin = ''
): { rows: string[]; code: number } {
  const temp = createTestTempDir('pio-sweep')
  try {
    write(temp.path)
    const stdout = execFileSync('sh', ['-c', `${PIO_SWEEP_AWK} ${files.join(' ')}`], {
      cwd: temp.path,
      encoding: 'utf8',
      input: stdin,
      timeout: 30_000
    })
    return { rows: stdout.split('\n').filter(Boolean), code: 0 }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string }
    return {
      rows: (failure.stdout ?? '').split('\n').filter(Boolean),
      code: failure.status ?? -1
    }
  } finally {
    temp.cleanup()
  }
}

function writeProc(root: string, entries: Array<{ pid: number; body: string }>): void {
  for (const entry of entries) {
    const dir = join(root, 'proc', String(entry.pid))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'io'), `${entry.body}\n`, 'utf8')
  }
}

describe.skipIf(!hasPosixShell)('the /proc per-process I/O sweep, run through a real shell', () => {
  it('reports read and write bytes per pid, taken from the path, not the file', () => {
    const { rows, code } = sweep(['proc/10/io', 'proc/12/io'], (root) =>
      writeProc(root, [
        { pid: 10, body: ioFile(100, 200) },
        { pid: 12, body: ioFile(300, 400) }
      ])
    )

    expect(code).toBe(0)
    expect(rows).toEqual(['10 100 200', '12 300 400'])
  })

  /**
   * The regression. Before this, awk was handed the paths as input files and
   * died on the first one it could not open - and because the rows were
   * printed from an END block, the whole tick printed nothing, including the
   * pids it had already read.
   */
  it('keeps going when a pid exits between the glob and the read', () => {
    const { rows, code } = sweep(['proc/10/io', 'proc/11/io', 'proc/12/io'], (root) =>
      writeProc(root, [
        // 11 is missing: it exited after the shell expanded the glob.
        { pid: 10, body: ioFile(100, 200) },
        { pid: 12, body: ioFile(300, 400) }
      ])
    )

    expect(code).toBe(0)
    expect(rows).toEqual(['10 100 200', '12 300 400'])
  })

  /**
   * The everyday case, and the reason `find -readable` never helped: whether
   * `/proc/PID/io` may be read is decided when it is read, not by the mode
   * bits `find` consults, so an unprivileged sweep is handed a list of files
   * that then fail. A path that cannot be read stands in for it here, mode
   * bits being no way to arrange this on every machine the suite runs on.
   */
  it('skips a file it cannot read rather than dying on it', () => {
    const { rows, code } = sweep(['proc/10/io', 'proc/11/io'], (root) => {
      writeProc(root, [{ pid: 10, body: ioFile(100, 200) }])
      // A directory where a file is expected: openable, unreadable.
      mkdirSync(join(root, 'proc', '11', 'io'), { recursive: true })
    })

    expect(code).toBe(0)
    expect(rows).toEqual(['10 100 200'])
  })

  it('counts a process that has written nothing as zero, and one with no counters not at all', () => {
    const { rows, code } = sweep(['proc/10/io', 'proc/11/io'], (root) =>
      writeProc(root, [
        { pid: 10, body: 'read_bytes: 100' },
        // Truncated to nothing this sweep understands - a short read of a file
        // that is being written while it is read.
        { pid: 11, body: 'rchar: 5' }
      ])
    )

    expect(code).toBe(0)
    expect(rows).toEqual(['10 100 0'])
  })

  it('says nothing at all when every pid is gone, instead of failing the tick', () => {
    const { rows, code } = sweep(['proc/10/io'], () => {})

    expect(code).toBe(0)
    expect(rows).toEqual([])
  })

  /**
   * The glob is expanded by the shell, so a `/proc` with no pids at all hands
   * awk the pattern itself. Reading input would be worse than the empty answer
   * it gives now: this sweep is one command in a composite whose stdin is the
   * connection, which is why it used to be given `/dev/null` to read instead.
   */
  it('never reads its own stdin', () => {
    const { rows, code } = sweep(['/proc/[0-9]*/io'], () => {}, 'read_bytes: 7\nwrite_bytes: 8\n')

    expect(code).toBe(0)
    expect(rows).toEqual([])
  })
})
