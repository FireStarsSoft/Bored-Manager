import * as React from 'react'
import { TerminalSquare, X } from 'lucide-react'
import type { TerminalBlock } from '@shared/module-ui'
import { shQuote } from '@shared/shell'
import { api } from '@/lib/api'
import { createModuleTerminal, createTargetTerminal } from '@/lib/terminals'
import { useApp } from '@/state/store'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { TerminalView } from '@/components/TerminalView'
import { resolvePath } from '../binding'
import type { BlockCtx } from '../BlockRenderer'

/**
 * `{{key}}` placeholders filled from the current scope (a table row,
 * typically). Every value is shell-quoted: the result is a command line the
 * server runs in a PTY, and the values come from the target machine - a
 * container name, a unit name, an address. A name holding `;` or a backtick
 * would otherwise be a second command running as whoever opened the shell.
 */
function interpolate(template: string, scope: unknown): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key: string) => {
    const value = resolvePath(scope, key)
    return value == null ? "''" : shQuote(String(value))
  })
}

/**
 * Stable across a remount of the block itself (a drawer closing and reopening
 * for the same row) so a still-running terminal is found again by key instead
 * of orphaned - `commandTemplate` plus the resolved scope is specific enough
 * to tell apart two terminal buttons on the same row.
 */
function terminalKey(moduleId: string, block: TerminalBlock, scope: unknown): string {
  return `${moduleId}:${block.commandMethod ?? block.commandTemplate}:${JSON.stringify(scope ?? null)}`
}

export function TerminalBlockView({ block, ctx }: { block: TerminalBlock; ctx: BlockCtx }): React.JSX.Element {
  const showNotice = useApp((s) => s.showNotice)
  const noticeError = useApp((s) => s.noticeError)
  const machines = useApp((s) => s.machines)
  const setBlockTerminal = useApp((s) => s.setBlockTerminal)
  const key = terminalKey(ctx.moduleId, block, ctx.scope)
  const entry = useApp((s) => s.openBlockTerminals[key])
  const [opening, setOpening] = React.useState(false)

  // The entry (and the PTY it names) deliberately outlives this component - a
  // shell opened from a block is a normal PTY in the server's pool, it shows
  // up on the Terminals page like any other, and MODULE-RULESET.md promises it
  // outlives the module. Nobody wants the `docker exec` they were working in
  // killed because they dismissed a drawer, switched machines, or another
  // browser toggled the module off. Closing it is the user's call, below.
  //
  // If it exits on its own (the command finished, the machine disconnected),
  // the store's own terminals.onExit subscription (store.ts) clears the entry
  // for us - it has to run globally rather than here, since this component is
  // not mounted while its drawer is closed or its machine is not the active
  // one, and a PTY can die during exactly that time.

  const open = async (): Promise<void> => {
    setOpening(true)
    try {
      // Which of the two the block uses decides where its command is built,
      // and therefore what may safely be in it. `specProblems` has already
      // established that exactly one is set.
      const res = block.commandMethod
        ? await createModuleTerminal(
            ctx.moduleId,
            block.commandMethod,
            (block.argsFromRow ?? []).map((field) => resolvePath(ctx.scope, field)),
            100,
            30
          )
        : await createTargetTerminal(
            'custom',
            100,
            30,
            interpolate(block.commandTemplate ?? '', ctx.scope)
          )
      if (!res.ok) {
        showNotice('error', res.error)
        return
      }
      setBlockTerminal(key, { terminalId: res.info.id, machineId: res.info.machineId })
    } catch (err) {
      noticeError(err)
    } finally {
      setOpening(false)
    }
  }

  const close = (): void => {
    if (entry) void api.terminals.dispose(entry.terminalId)
    setBlockTerminal(key, null)
  }

  if (!entry) {
    return (
      <Button size="sm" variant="secondary" disabled={opening} onClick={() => void open()}>
        <TerminalSquare aria-hidden /> {block.label}
      </Button>
    )
  }

  // Opened against a different machine than the one on screen now. The PTY is
  // still running (see above) - just not something to render here, since the
  // scope/breadcrumb around it belongs to a different host.
  if (entry.machineId !== ctx.machineId) {
    const owner = machines.find((m) => m.machineId === entry.machineId)
    return (
      <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
        <span>Shell belongs to {owner?.label ?? owner?.host ?? entry.machineId}</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={close}
              aria-label={`Close ${block.label}`}
              className="hover:bg-destructive/20 hover:text-destructive"
            >
              <X aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Close</TooltipContent>
        </Tooltip>
      </div>
    )
  }

  return (
    <div className="flex h-72 flex-col overflow-hidden rounded-md border border-border">
      <div className="flex items-center justify-between border-b border-border bg-sidebar px-2 py-1">
        <span className="text-xs text-muted-foreground">{block.label}</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={close}
              aria-label={`Close ${block.label}`}
              className="hover:bg-destructive/20 hover:text-destructive"
            >
              <X aria-hidden />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Close</TooltipContent>
        </Tooltip>
      </div>
      <div className="relative min-h-0 flex-1 bg-background">
        <TerminalView terminalId={entry.terminalId} visible />
      </div>
    </div>
  )
}
