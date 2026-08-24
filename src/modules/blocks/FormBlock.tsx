import * as React from 'react'
import { Loader2 } from 'lucide-react'
import type { FormBlock } from '@shared/module-ui'
import { useApp } from '@/state/store'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { resolveActionArgs } from '../binding'
import { callAction } from '../action-runner'
import type { BlockCtx } from '../BlockRenderer'
import { errorMessage } from '@/lib/utils'
import {
  FieldSeeds,
  FormFields,
  initialFieldState,
  positionalFormValues,
  toFieldValue,
  type FieldState
} from './form-fields'

export function FormBlockView({ block, ctx }: { block: FormBlock; ctx: BlockCtx }): React.JSX.Element {
  const showNotice = useApp((s) => s.showNotice)
  const idPrefix = React.useId()
  const [values, setValues] = React.useState<FieldState>(() => initialFieldState(block.fields, ctx.scope))
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  /**
   * Fields that must not be filled in from `initialFrom` any more: either the
   * source has already answered once, or the user has typed in them. Without
   * the second half, a form whose source ticks every two seconds would take
   * the field back off whoever is editing it.
   */
  const settled = React.useRef(new Set<string>())

  // Same reasoning as CheckFormBlockView: re-init on a machine switch, not on
  // every scope reference (a live poll hands back a new row object each tick).
  React.useEffect(() => {
    setValues(initialFieldState(block.fields, ctx.scope))
    settled.current = new Set()
    setError(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx.machineId])

  const seedField = React.useCallback((field: typeof block.fields[number], raw: unknown): void => {
    if (settled.current.has(field.key)) return
    settled.current.add(field.key)
    setValues((s) => ({ ...s, [field.key]: toFieldValue(field, raw) }))
  }, [])

  const edit = (key: string, value: string | boolean): void => {
    settled.current.add(key)
    setValues((s) => ({ ...s, [key]: value }))
  }

  const submit = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const fieldValues = positionalFormValues(block.fields, values)
      await callAction(ctx.moduleId, block.submit.method, resolveActionArgs(block.submit, ctx.scope, fieldValues))
      showNotice('info', `${block.submit.label}: done`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const trySubmit = (): void => {
    if (block.submit.confirm) setConfirmOpen(true)
    else void submit()
  }

  return (
    <div className="flex flex-col gap-2.5">
      {block.title && <h4 className="text-sm font-medium">{block.title}</h4>}
      <FieldSeeds fields={block.fields} moduleId={ctx.moduleId} visible={ctx.visible} onSeed={seedField} />
      <FormFields
        fields={block.fields}
        values={values}
        onChange={edit}
        moduleId={ctx.moduleId}
        visible={ctx.visible}
        scope={ctx.scope}
        disabled={busy}
        idPrefix={idPrefix}
      />
      <div className="flex items-center gap-2">
        <Button
          variant={block.submit.kind === 'danger' ? 'destructive' : 'default'}
          disabled={busy}
          onClick={trySubmit}
        >
          {busy && <Loader2 className="size-3 animate-spin" aria-hidden />}
          {block.submit.label}
        </Button>
        {error && (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        )}
      </div>
      {block.submit.confirm && (
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title={block.submit.label}
          message={block.submit.confirm}
          destructive={block.submit.kind === 'danger'}
          onConfirm={() => void submit()}
        />
      )}
    </div>
  )
}
