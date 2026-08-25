import * as React from 'react'
import { CheckCircle2, ChevronDown, ChevronRight, Download, Trash2, XCircle } from 'lucide-react'
import type { ModuleInstallState } from '@shared/modules'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { ModuleChecks } from './module-checks'
import { moduleProgressLabel, moduleProgressPct } from './module-catalog'

const BUSY_PHASES = ['downloading', 'extracting', 'validating', 'installing', 'building']

/**
 * Everything one module operation has to say, in one place: how far along it
 * is, what the installer wrote while doing it, what the checks concluded, and
 * the two buttons that end it.
 *
 * It is one component rather than four blocks in the card because the panel
 * moves: Settings renders it under the row whose Update button started the
 * operation, and a progress bar in one place with its error alert in another
 * is worse than either on its own.
 *
 * The transcript is collapsed by default and stays collapsed on failure. The
 * error already has an alert of its own directly above; opening four hundred
 * lines of compiler output to repeat it would bury the sentence that says what
 * to do. The summary changes wording instead, so the way in is visible.
 */
export function ModuleInstallConsole({
  state,
  onInstall,
  onDiscard
}: {
  state: ModuleInstallState
  onInstall: () => void
  onDiscard: () => void
}): React.JSX.Element {
  const [open, setOpen] = React.useState(false)
  const bodyRef = React.useRef<HTMLPreElement>(null)

  const lines = state.log ?? []
  const busy = BUSY_PHASES.includes(state.phase)
  const ready = state.phase === 'ready'
  const failed = state.phase === 'error'
  const finished = state.phase === 'done'
  const validation = state.validation
  const needsConfirm = validation?.status === 'warning'
  const blocked = !!state.recoveryFailures?.length

  // A transcript nobody can see the end of is a transcript nobody reads: the
  // newest line is the one worth looking at, and it arrives at the bottom.
  React.useEffect(() => {
    const body = bodyRef.current
    if (open && body) body.scrollTop = body.scrollHeight
  }, [open, lines.length])

  return (
    <div
      data-slot="module-install-console"
      className="mt-2 flex flex-col gap-2 rounded-md border border-border bg-muted/40 p-2.5"
    >
      {busy && (
        <div className="flex flex-col gap-1.5 text-xs">
          <span>{moduleProgressLabel(state)}</span>
          <Progress value={moduleProgressPct(state)} aria-label="Install progress" />
        </div>
      )}

      {lines.length > 0 && (
        <div className="flex flex-col gap-1">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
          >
            {open ? (
              <ChevronDown className="size-3" aria-hidden />
            ) : (
              <ChevronRight className="size-3" aria-hidden />
            )}
            Console ({lines.length} {lines.length === 1 ? 'line' : 'lines'})
            {failed && ' - see what failed'}
          </button>
          {open && (
            <pre
              ref={bodyRef}
              className="mono max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-2 text-[0.65rem] leading-relaxed text-muted-foreground"
            >
              {lines.join('\n')}
            </pre>
          )}
        </div>
      )}

      {/*
        The last line of a finished operation is the one worth reading -
        "gpu@2.3.7 compiled and running - no restart needed" answers the
        question the user actually had - so it is said in the open rather than
        left inside a collapsed console that used to vanish on success.
      */}
      {finished && lines.length > 0 && (
        <div className="flex items-start gap-1.5 text-xs text-success">
          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span className="break-words">{lines[lines.length - 1]}</span>
        </div>
      )}

      {failed && !validation && !blocked && state.error && (
        <Alert variant="destructive">
          <XCircle aria-hidden />
          <AlertDescription className="break-words">{state.error}</AlertDescription>
        </Alert>
      )}

      {validation && !busy && <ModuleChecks validation={validation} />}

      {/*
        Hidden while an unrecoverable transaction is blocking everything: that
        panel owns the way out, and Discard here means something else entirely
        (throw away the module being inspected).
      */}
      {!blocked && (ready || validation || failed || finished) && !busy && (
        <div className="flex flex-wrap gap-2">
          {ready && (
            <Button variant={needsConfirm ? 'destructive' : 'default'} onClick={onInstall}>
              <Download className="size-3.5" />
              {validation?.kind === 'new' ? 'Install module' : 'Overwrite installed module'}
            </Button>
          )}
          <Button variant="secondary" onClick={onDiscard}>
            <Trash2 className="size-3.5" /> Discard
          </Button>
        </div>
      )}
    </div>
  )
}
