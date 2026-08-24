import * as React from 'react'
import { Pause, Play } from 'lucide-react'
import type { LogBlock } from '@shared/module-ui'
import { api } from '@/lib/api'
import { moduleCallOn, moduleOn } from '@/lib/modules'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { callActionOn } from '../action-runner'
import { resolvePath } from '../binding'
import type { BlockCtx } from '../BlockRenderer'

/** Lines kept in memory; older ones are dropped rather than growing forever. */
const MAX_LINES = 2000

/**
 * A `{ t, text }` line carries its own epoch ms rather than a pre-formatted
 * prefix, so it renders in the viewer's own locale/timezone instead of
 * whatever locale the module's host happens to be set to.
 */
function formatTimedLine(entry: Record<string, unknown>): string | null {
  if (typeof entry['text'] !== 'string') return null
  const t = entry['t']
  return typeof t === 'number' ? `${new Date(t).toLocaleTimeString()} - ${entry['text']}` : entry['text']
}

/**
 * A raw string is the log text itself; an object like docker's `{id, data}`
 * is filtered to the scope's id first; a `{t, text}` object is one timestamped
 * line, and an array of either is a batch (a backlog replay on start).
 */
function extractText(payload: unknown, scopeId: unknown): string | null {
  if (typeof payload === 'string') return payload
  if (Array.isArray(payload)) {
    const lines = payload
      .map((entry) => (entry && typeof entry === 'object' ? formatTimedLine(entry as Record<string, unknown>) : null))
      .filter((line): line is string => line != null)
    return lines.length ? lines.join('\n') : null
  }
  if (payload && typeof payload === 'object') {
    const p = payload as Record<string, unknown>
    if (scopeId != null && 'id' in p && p['id'] !== scopeId) return null
    if (typeof p['data'] === 'string') return p['data']
    if ('text' in p) return formatTimedLine(p)
  }
  return null
}

export function LogBlockView({ block, ctx }: { block: LogBlock; ctx: BlockCtx }): React.JSX.Element {
  const [lines, setLines] = React.useState<string[]>([])
  const [paused, setPaused] = React.useState(false)
  const [startError, setStartError] = React.useState<string | null>(null)
  const preRef = React.useRef<HTMLPreElement>(null)
  const scopeKeys = block.argsFromScope ?? []
  const scopeArgsKey = JSON.stringify(scopeKeys.map((k) => resolvePath(ctx.scope, k)))
  // Most log streams are scoped to one id (a container, a job) carried in the payload;
  // the first scope key is the conventional place to find it.
  const scopeId = scopeKeys.length ? resolvePath(ctx.scope, scopeKeys[0]) : undefined

  React.useEffect(() => {
    setLines([])
    setStartError(null)
    let cancelled = false
    const machineId = ctx.machineId
    const args = scopeKeys.map((key) => resolvePath(ctx.scope, key))
    // Nothing to start or listen to without a machine to run it on, or while
    // this page/drawer is not the one on screen - and if a stream was
    // running, the cleanup below (keyed on the previous machineId/visible)
    // already tore it down before this reran. Going invisible and coming back
    // replays the tail rather than resuming mid-stream, same as the module
    // itself restarting the underlying process.
    if (!machineId || !ctx.visible) return
    if (block.startMethod) {
      // Same `{ ok: false }`-is-an-error convention as every action button, so a
      // stream that never started (bad id, target not connected) says so
      // instead of leaving "Waiting for log output…" up forever.
      const start = block.stopMethod
        ? api.modules.logsStart(machineId, ctx.moduleId, block.startMethod, block.stopMethod, args)
        : callActionOn(machineId, ctx.moduleId, block.startMethod, args)
      start.catch((err) => {
        if (!cancelled) setStartError(err instanceof Error ? err.message : String(err))
      })
    }
    const off = moduleOn<unknown>(
      ctx.moduleId,
      block.event,
      (payload) => {
        const text = extractText(payload, scopeId)
        if (text == null) return
        setLines((prev) => {
          const next = [...prev, ...text.split('\n')]
          return next.length > MAX_LINES ? next.slice(-MAX_LINES) : next
        })
      },
      machineId
    )
    return () => {
      cancelled = true
      off()
      // Explicitly the machine this stream started on: by the time cleanup runs
      // the active machine may already be a different one, and stopping the
      // stream there is a no-op that leaves the real stream running on the old
      // machine until its module instance is disabled.
      if (block.startMethod && block.stopMethod) {
        void api.modules.logsStop(machineId, ctx.moduleId, block.stopMethod, args)
      } else if (block.stopMethod) {
        void moduleCallOn(machineId, ctx.moduleId, block.stopMethod, ...args)
      }
    }
    // scopeArgsKey stands in for the scope-derived args (content, not identity).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.moduleId, ctx.machineId, ctx.visible, block.event, block.startMethod, block.stopMethod, scopeArgsKey])

  // Paused freezes the scroll position, not the buffer - unpausing shows everything that arrived meanwhile.
  React.useEffect(() => {
    if (!paused) preRef.current?.scrollTo({ top: preRef.current.scrollHeight })
  }, [lines, paused])

  return (
    <div className="relative">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setPaused((p) => !p)}
            aria-label={paused ? 'Resume auto-scroll' : 'Pause auto-scroll'}
            aria-pressed={paused}
            className="absolute right-2 top-2 z-10 bg-card/80"
          >
            {paused ? <Play aria-hidden /> : <Pause aria-hidden />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{paused ? 'Resume auto-scroll' : 'Pause auto-scroll'}</TooltipContent>
      </Tooltip>
      <pre
        ref={preRef}
        className={cn(
          'h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-background p-2.5 text-[0.7rem] leading-relaxed mono',
          startError && 'text-destructive',
          ctx.compact && 'h-40'
        )}
      >
        {startError
          ? `Could not start: ${startError}`
          : lines.length
            ? lines.join('\n')
            : 'Waiting for log output…'}
      </pre>
    </div>
  )
}
