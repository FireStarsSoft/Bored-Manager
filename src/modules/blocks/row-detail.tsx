import * as React from 'react'
import type { Block, DetailView } from '@shared/module-ui'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { BlockList, type BlockCtx } from '../BlockRenderer'

/**
 * The container a clicked row's detail opens in, shared by `table` and
 * `statusCards` so the two cannot drift apart.
 *
 * The right-hand drawer is the default and stays the right answer for an
 * inspect panel of a dozen labelled values. A spec asks for `modal` when its
 * detail is a page in its own right - the OpenWRT pool drawer is six tabs, a
 * member table and three forms - because at `sm:max-w-xl` a rail plus a table
 * is a column of wrapped headings and horizontal scroll.
 *
 * A spec chooses only between those two shapes. The width, the scrim and the
 * animation belong to the app, the same way the appearance of `attention`
 * does: a module that could set them would be picking how loudly to interrupt.
 */
export function RowDetail({
  open,
  view,
  blocks,
  row,
  ctx,
  onClose
}: {
  open: boolean
  view: DetailView | undefined
  blocks: Block[]
  /** The row itself, which can briefly be absent while a poll is in flight. */
  row: unknown
  ctx: BlockCtx
  onClose: () => void
}): React.JSX.Element {
  // The drawer is not the Overview card it was opened from: no handle or label floats over it.
  const body =
    row != null ? <BlockList blocks={blocks} ctx={{ ...ctx, card: undefined, scope: row }} /> : null

  if (view === 'modal') {
    return (
      <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogContent
          className="h-[88vh] max-h-[88vh] w-[94vw] max-w-[94vw] sm:max-w-[94vw]"
          overlayClassName="bg-black/40 supports-backdrop-filter:backdrop-blur-sm"
        >
          <DialogHeader>
            <DialogTitle>Details</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <div className="grid grid-cols-1 gap-3">{body}</div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent side="right" className="w-full sm:max-w-xl">
        <SheetHeader>
          <SheetTitle>Details</SheetTitle>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">{body}</div>
      </SheetContent>
    </Sheet>
  )
}
