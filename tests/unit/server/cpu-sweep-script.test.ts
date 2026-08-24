import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CPU_SWEEP_AWK } from '../../../server/services/top'
import { createTestTempDir } from '../../helpers/temp-dir'

/**
 * The CPU sweep runs on the target machine, so nothing else in the suite can
 * tell us whether it even parses - the collector's own tests hand its parser
 * pre-split rows. The failure that made this worth its own file was
 * environmental in the same way the fan-out script's was: awk treats an input
 * file it cannot open as fatal, so a pid exiting between the shell expanding
 * the `/proc` glob and awk reaching that file cut the sweep short there and
 * dropped every process after it - on a busy host, most ticks, and silently.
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

/** A `/proc/PID/stat` line: `pid (comm) state` then 49 more fields, of which utime is 14 and stime 15. */
function statLine(pid: number, comm: string, utime: number, stime: number): string {
  const fields = ['S', '0', '0', '0', '0', '-1', '4194560', '0', '0', '0', '0']
  const tail = ['0', '0', '20', '0', '1', '0', '900', '0', '0']
  return `${pid} (${comm}) ${fields.join(' ')} ${utime} ${stime} ${tail.join(' ')}\n`
}

/**
 * Runs the real sweep over a fixture tree, with the file list the caller
 * names - which is how a vanished pid is reproduced: the shell hands awk a
 * path that no longer exists, exactly as it does when the glob was expanded
 * a moment before the process exited.
 */
function sweep(files: string[], write: (root: string) => void): { rows: string[]; code: number } {
  const temp = createTestTempDir('cpu-sweep')
  try {
    write(temp.path)
    const stdout = execFileSync('sh', ['-c', `${CPU_SWEEP_AWK} ${files.join(' ')}`], {
      cwd: temp.path,
      encoding: 'utf8',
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

function writeProc(root: string, entries: Array<{ pid: number; line: string }>): void {
  for (const entry of entries) {
    const dir = join(root, 'proc', String(entry.pid))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'stat'), entry.line, 'utf8')
  }
}

describe.skipIf(!hasPosixShell)('the /proc CPU sweep, run through a real shell', () => {
  it('reports utime + stime per pid, whatever the command is called', () => {
    const { rows, code } = sweep(
      ['proc/10/stat', 'proc/11/stat', 'proc/12/stat'],
      (root) =>
        writeProc(root, [
          { pid: 10, line: statLine(10, 'bash', 11, 22) },
          // comm is the one field a target controls, and /proc/PID/stat does
          // not quote or escape it.
          { pid: 11, line: statLine(11, 'we (are) busy', 7, 8) },
          { pid: 12, line: statLine(12, '(sd-pam)', 1, 0) }
        ])
    )

    expect(code).toBe(0)
    expect(rows).toEqual(['10 33', '11 15', '12 1'])
  })

  /**
   * The regression. Before this, awk was handed the paths as input files and
   * died on the first one it could not open, so pid 12 vanished from the card
   * along with pid 11 - which was still running.
   */
  it('keeps going when a pid exits between the glob and the read', () => {
    const { rows, code } = sweep(
      ['proc/10/stat', 'proc/11/stat', 'proc/12/stat'],
      (root) =>
        writeProc(root, [
          { pid: 10, line: statLine(10, 'bash', 11, 22) },
          // 11 is missing: it exited after the shell expanded the glob.
          { pid: 12, line: statLine(12, 'node', 5, 5) }
        ])
    )

    expect(code).toBe(0)
    expect(rows).toEqual(['10 33', '12 10'])
  })

  it('skips a stat file that reads as empty rather than dying on it', () => {
    const { rows, code } = sweep(['proc/10/stat', 'proc/11/stat'], (root) => {
      writeProc(root, [{ pid: 11, line: statLine(11, 'node', 5, 5) }])
      mkdirSync(join(root, 'proc', '10'), { recursive: true })
      writeFileSync(join(root, 'proc', '10', 'stat'), '', 'utf8')
    })

    expect(code).toBe(0)
    expect(rows).toEqual(['11 10'])
  })

  it('says nothing at all when every pid is gone, instead of failing the tick', () => {
    const { rows, code } = sweep(['proc/10/stat'], () => {})

    expect(code).toBe(0)
    expect(rows).toEqual([])
  })
})
