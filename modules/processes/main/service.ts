import { parseDecimal } from '@shared/shell'
import type { OkResult, ProcessInfo } from '@shared/types'
import type { ModuleContext } from '@shared/modules'

// `ppid` is not shown as its own table column (see the spec) - it is there so
// the table's "by parent process" group mode (a tree via ppid -> pid) has
// something to match on, the same way `user` backs the "by user" group.
//
// `comm` is deliberately not asked for. It is the kernel's own name for the
// process ("Isolated Web Co", "kworker/u16:2"), and it may contain spaces -
// with `args` (which may contain anything) right after it, nothing in the
// output says where one ends and the other begins, so every Firefox content
// process used to report its command line shifted a word or two to the left.
// Nothing displays it, so the ambiguity is simply not bought.
const LIST_CMD = `ps axo pid,ppid,user:20,pcpu,pmem,rss,stat,etime,args --sort=-pcpu --no-headers | head -n 400`

export function parseProcessList(text: string): ProcessInfo[] {
  const procs: ProcessInfo[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    // Eight fields that cannot contain a space, then the command line, which
    // takes the whole rest of the line.
    //
    // `pcpu`/`pmem` allow a comma as well as a dot. Commands go out under
    // `LC_ALL=C`, so procps should print a dot - but where something drops
    // that (a sudoers file that does not keep `LC_*`), `12,5` would end the
    // match at `12` and fail the row, and since that is true of every row the
    // page would come up empty with nothing to say why.
    const m = line.match(
      /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+([\d.,]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/
    )
    if (!m) continue
    const rssKb = parseInt(m[6], 10)
    procs.push({
      pid: parseInt(m[1], 10),
      ppid: parseInt(m[2], 10),
      user: m[3],
      cpu: parseDecimal(m[4]),
      mem: parseDecimal(m[5]),
      rssKb,
      rssBytes: rssKb * 1024,
      stat: m[7],
      etime: m[8],
      args: m[9]
    })
  }
  return procs
}

export async function listProcesses(ctx: ModuleContext): Promise<ProcessInfo[]> {
  const res = await ctx.exec(LIST_CMD, { timeoutMs: 15000 })
  return parseProcessList(res.stdout)
}

const SIGNALS: ReadonlySet<string> = new Set(['TERM', 'KILL'])

export async function killProcess(
  ctx: ModuleContext,
  pid: number,
  signal: 'TERM' | 'KILL',
  asRoot: boolean
): Promise<OkResult> {
  if (!Number.isInteger(pid) || pid <= 1) return { ok: false, error: 'invalid pid' }
  if (!SIGNALS.has(signal)) return { ok: false, error: 'invalid signal' }
  const cmd = `kill -${signal} ${pid}`
  const res = asRoot ? await ctx.execSudo(cmd) : await ctx.exec(cmd)
  if (res.code === 0) return { ok: true }
  // Retry with sudo if a plain kill was denied.
  if (!asRoot && /not permitted|denied/i.test(res.stderr)) {
    const retry = await ctx.execSudo(cmd)
    return retry.code === 0
      ? { ok: true }
      : { ok: false, error: (retry.stderr || retry.stdout).trim() }
  }
  return { ok: false, error: (res.stderr || res.stdout).trim() || `exit code ${res.code}` }
}

export async function reniceProcess(
  ctx: ModuleContext,
  pid: number,
  nice: number
): Promise<OkResult> {
  if (!Number.isInteger(pid) || pid <= 1) return { ok: false, error: 'invalid pid' }
  // An empty prompt arrives as '' and a typo as NaN; `Math.floor` would turn
  // both into a silent `renice -n 0`, which is a real change to the process.
  if (typeof nice !== 'number' || !Number.isFinite(nice)) {
    return { ok: false, error: 'enter a nice value between -20 and 19' }
  }
  const n = Math.max(-20, Math.min(19, Math.floor(nice)))
  const res = await ctx.execSudo(`renice -n ${n} -p ${pid}`)
  return res.code === 0
    ? { ok: true }
    : { ok: false, error: (res.stderr || res.stdout).trim() || `exit code ${res.code}` }
}
