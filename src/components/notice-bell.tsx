import * as React from 'react'
import { Bell, Trash2 } from 'lucide-react'
import type { ModuleNoticeEvent } from '@shared/modules'
import { useApp } from '@/state/store'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

/**
 * What modules have said, for somebody who was not at the desk when they said
 * it.
 *
 * A toast is the interruption and this is the record. The two answer different
 * questions - "something just happened" against "what did I miss" - and only
 * the second one survives a walk to the kitchen. A fleet going critical at
 * three in the morning is exactly the case the toast alone cannot serve.
 *
 * It is deliberately modest: the server already caps the inflow hard (see
 * `MODULE_NOTICE_MIN_INTERVAL_MS`), so this is a short list rather than an
 * inbox, and nothing here is unread state worth syncing between browsers.
 */

const LEVEL_DOT: Record<ModuleNoticeEvent['level'], string> = {
  error: 'bg-destructive',
  warning: 'bg-warning',
  info: 'bg-muted-foreground'
}

function when(t: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return new Date(t).toLocaleString()
}

export function NoticeBell(): React.JSX.Element | null {
  // Defaulted rather than assumed: this sits in the header on every page, and
  // a crash here would take the whole dashboard with it over a list that was
  // simply not there yet.
  const notices = useApp((s) => s.moduleNotices) ?? []
  const readAt = useApp((s) => s.noticesReadAt) ?? 0
  const markRead = useApp((s) => s.markNoticesRead)
  const clear = useApp((s) => s.clearModuleNotices)
  const [open, setOpen] = React.useState(false)

  // Nothing has ever been said: a bell with no history behind it is furniture.
  if (notices.length === 0) return null

  const unread = notices.filter((notice) => notice.t > readAt).length
  const newest = [...notices].reverse()

  return (
    <Popover
      open={open}
      onOpenChange={(next: boolean) => {
        setOpen(next)
        if (next) markRead()
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={`Notices${unread > 0 ? `, ${unread} new` : ''}`}>
              <span className="relative inline-flex">
                <Bell aria-hidden />
                {unread > 0 && (
                  <span
                    aria-hidden
                    className="absolute -right-1 -top-1 min-w-3.5 rounded-full bg-destructive px-1 text-[0.6rem] font-medium leading-3.5 text-destructive-foreground"
                  >
                    {unread > 9 ? '9+' : unread}
                  </span>
                )}
              </span>
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>What your modules have said</TooltipContent>
      </Tooltip>

      <PopoverContent align="end" className="w-90 p-0">
        <div className="flex items-center justify-between border-b border-border px-3 py-2">
          <span className="text-xs font-medium">Notices</span>
          <Button variant="ghost" size="icon-sm" onClick={clear} aria-label="Clear these notices">
            <Trash2 aria-hidden />
          </Button>
        </div>
        <ul className="max-h-96 overflow-y-auto">
          {newest.map((notice) => (
            <li
              key={`${notice.moduleId}:${notice.key}:${notice.t}`}
              className="flex gap-2 border-b border-border px-3 py-2 last:border-b-0"
            >
              <span
                aria-hidden
                className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', LEVEL_DOT[notice.level])}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-xs font-medium">{notice.title}</span>
                  <span className="shrink-0 text-[0.65rem] text-muted-foreground">
                    {when(notice.t)}
                  </span>
                </div>
                {notice.body && (
                  <p className="mt-0.5 text-[0.7rem] leading-snug text-muted-foreground">
                    {notice.body}
                  </p>
                )}
                <span className="mono text-[0.65rem] text-muted-foreground">{notice.moduleId}</span>
              </div>
            </li>
          ))}
        </ul>
        <p className="border-t border-border px-3 py-2 text-[0.65rem] text-muted-foreground">
          Kept while the server is running. Clearing hides them here and nowhere else.
        </p>
      </PopoverContent>
    </Popover>
  )
}
