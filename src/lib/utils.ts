import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { now } from './clock'

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

/** Turn an unknown throw into a string a toast or form can show. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Drop samples older than `maxAgeMs` from the front of a time-ordered ring.
 *
 * `now` defaults to the ring's own newest sample, not the wall clock: a
 * backgrounded tab that missed a few ticks, or a browser clock sitting
 * minutes off from the server's, should still show its last `maxAgeMs` of
 * data instead of an empty ring because `Date.now()` did not agree with the
 * timestamps already in it.
 */
/**
 * Append a live sample to a time-ordered series. A server clock stepped
 * backwards mid-session hands out samples older than what the ring already
 * holds; appended as-is they sit out of order, and a chart draws the run of
 * them as a zig-zag across the whole plot. The overwritten stretch is dropped
 * in favour of the new sample - after a backward step there is nothing
 * truthful to keep for those timestamps anyway.
 */
export function appendByTime<T extends { t: number }>(arr: readonly T[], value: T): T[] {
  let end = arr.length
  while (end > 0 && arr[end - 1].t >= value.t) end--
  return [...arr.slice(0, end), value]
}

export function pruneByAge<T extends { t: number }>(
  arr: T[],
  maxAgeMs: number,
  now = arr.at(-1)?.t ?? Date.now()
): T[] {
  const cutoff = now - maxAgeMs
  let i = 0
  while (i < arr.length && arr[i].t < cutoff) i++
  return i > 0 ? arr.slice(i) : arr
}

export function formatBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let i = 0
  let v = bytes
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : digits)} ${units[i]}`
}

export function formatRate(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`
}

export function formatPct(v: number): string {
  return `${v.toFixed(v < 10 && v > 0 ? 1 : 0)}%`
}

export function formatTemp(v: number): string {
  return `${v.toFixed(0)}°C`
}

/** Compact count for chart axes: 1200 -> "1.2k". */
export function formatCount(v: number): string {
  if (!Number.isFinite(v)) return '0'
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(1)}k`
  return v.toFixed(0)
}

/** "1s" / "30s" / "5m" - how often a section is refreshed. */
export function formatInterval(sec: number): string {
  if (sec <= 0) return 'manual'
  if (sec < 60) return `${sec}s`
  if (sec % 3600 === 0) return `${sec / 3600}h`
  return `${Math.round(sec / 60)}m`
}

export function formatUptime(sec: number): string {
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  if (d > 0) return `${d}d ${h}h ${m}m`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

/** "5m" / "2h 3m" - elapsed time since an absolute ms timestamp (a `startedAt`-style field). */
export function formatDuration(startedAtMs: number): string {
  return formatUptime(Math.max(0, (now() - startedAtMs) / 1000))
}

/** A clock reading of an epoch ms timestamp, in this browser's own locale/timezone. */
export function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString()
}

/** Date and clock reading of an epoch ms timestamp, in this browser's own locale/timezone. */
export function formatDateTime(ms: number): string {
  return new Date(ms).toLocaleString()
}

/**
 * Copy to the clipboard, with the fallback that makes it work at all here: the
 * WebUI is served over plain http on a LAN address, which is not a secure
 * context, so navigator.clipboard does not exist in most browsers.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}
