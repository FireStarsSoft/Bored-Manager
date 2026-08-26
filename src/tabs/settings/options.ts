import type {
  CollectorSettings,
  Density,
  DetailPollingMode,
  RefreshSpeed,
  SessionIdleUnit,
  Theme
} from '@shared/types'
import {
  HISTORY_RETENTION_OPTIONS,
  HISTORY_WINDOW_OPTIONS,
  SLOW_REFRESH_OPTIONS
} from '@shared/types'

/** The option lists every Settings card selects from, in one place. */

export const SPEED_OPTIONS: Array<{ value: RefreshSpeed; label: string }> = [
  { value: 'high', label: 'High (1s)' },
  { value: 'normal', label: 'Normal (2s)' },
  { value: 'low', label: 'Low (5s)' },
  { value: 'paused', label: 'Paused' }
]

export const SLOW_OPTIONS = SLOW_REFRESH_OPTIONS.map((o) => ({ value: String(o.value), label: o.label }))

/**
 * `moduleId` is the module that polls on that interval, so a group can be left
 * out while its module is switched off - an interval for something that is not
 * running is a setting with no effect.
 *
 * Neither entry left here has one, and that is the point: since 0.4.3 the app
 * ships no modules, so the only keys worth a hand-written description are the
 * two the app collects on itself, and both are always live. Every module gets
 * its group from `extraIntervalGroups` below instead, built out of the
 * manifest's own `fastInterval`/`slowInterval`.
 */
export const INTERVAL_GROUPS: Array<{
  label: string
  moduleId?: string
  fast?: { key: string; desc: string }
  slow?: { key: string; desc: string }
}> = [
  {
    label: 'System',
    fast: { key: 'system', desc: 'CPU, memory, load average, total network and disk rates' }
  },
  // No moduleId: this key also drives the Overview top-consumers card,
  // which the app itself samples regardless of whether the Processes
  // module is enabled - so unlike every other group here, it cannot be
  // hidden along with a switched-off module.
  {
    label: 'Processes',
    fast: {
      key: 'processes',
      desc: 'The process table (while the Processes module is installed and on) and the top consumers on the Overview cards (always)'
    }
  }
]

/**
 * A module not covered by one of the curated groups above still declares a
 * fastInterval/slowInterval key it wants control over (see shared/modules.ts
 * ModuleManifest), and that key defaulting to normal when unseeded
 * (modules-host's fastIntervalMs) is not the same as the Settings page
 * offering a way to change or pause it. Synthesize one group per such
 * module, named after the module itself since there is no hand-written
 * description to show.
 */
export function extraIntervalGroups(
  modules: ReadonlyArray<{
    manifest: { id: string; name: string; fastInterval?: string; slowInterval?: string }
  }>
): typeof INTERVAL_GROUPS {
  // Dedupe by the settings key itself, not by moduleId: a curated group can
  // cover a module's key without naming it as its moduleId (Processes, whose
  // fast key also drives an app-owned Overview card), and a module is free
  // to deliberately share another module's key instead of using its own id.
  const coveredFast = new Set(
    INTERVAL_GROUPS.map((g) => g.fast?.key).filter((key): key is string => Boolean(key))
  )
  const coveredSlow = new Set(
    INTERVAL_GROUPS.map((g) => g.slow?.key).filter((key): key is string => Boolean(key))
  )
  const extras: typeof INTERVAL_GROUPS = []
  for (const { manifest } of modules) {
    const fastKey = manifest.fastInterval && !coveredFast.has(manifest.fastInterval)
      ? manifest.fastInterval
      : undefined
    const slowKey = manifest.slowInterval && !coveredSlow.has(manifest.slowInterval)
      ? manifest.slowInterval
      : undefined
    if (!fastKey && !slowKey) continue
    extras.push({
      label: manifest.name,
      moduleId: manifest.id,
      fast: fastKey ? { key: fastKey, desc: `How often ${manifest.name} refreshes` } : undefined,
      slow: slowKey ? { key: slowKey, desc: `How often ${manifest.name} sweeps in the background` } : undefined
    })
  }
  return extras
}

export const RETENTION_OPTIONS = HISTORY_RETENTION_OPTIONS.map((o) => ({
  value: String(o.value),
  label: o.label
}))

/**
 * Only what the app itself collects. Everything a module collects is switched
 * with the module, in Settings -> Modules.
 */
export const COLLECTOR_LIST: Array<{ key: keyof CollectorSettings; label: string; desc: string }> = [
  { key: 'cpu', label: 'CPU', desc: 'Usage, per-core stats and load average' },
  { key: 'memory', label: 'Memory', desc: 'RAM and swap usage' },
  {
    key: 'network',
    label: 'Network rates',
    desc: 'Machine-wide download/upload for the Overview card'
  },
  { key: 'disk', label: 'Disk rates', desc: 'Machine-wide read/write for the Overview card' },
  { key: 'packages', label: 'Packages', desc: 'Package manager tab (loads on demand)' }
]

export const DETAIL_OPTIONS: Array<{ value: DetailPollingMode; label: string }> = [
  { value: 'tab', label: 'While page/card is visible' },
  { value: 'always', label: 'Always (background)' },
  { value: 'off', label: 'Off' }
]

export const OVERVIEW_DETAIL_OPTIONS: Array<{ value: DetailPollingMode; label: string }> = [
  { value: 'tab', label: 'While Overview is open' },
  { value: 'always', label: 'Always (background)' },
  { value: 'off', label: 'Off' }
]

export const DETAIL_COLLECTORS: Array<{
  key: keyof import('@shared/types').DetailPollingSettings
  label: string
  desc: string
}> = [
  {
    key: 'network',
    label: 'Network detail collector',
    desc: 'Connections, per-process bandwidth'
  },
  { key: 'disk', label: 'Disk detail collector', desc: 'Per-device stats, per-process I/O' },
  {
    key: 'gpu',
    label: 'GPU metrics',
    desc: 'nvidia-smi metrics; tab mode leaves gaps in history while no GPU page/card is visible'
  },
  {
    key: 'sensors',
    label: 'Hardware sensors',
    desc: 'Temperatures, fans and power; tab mode leaves gaps in history while hidden'
  },
  {
    key: 'container',
    label: 'Container metrics',
    desc: 'Docker/Incus stats; tab mode leaves gaps in history while no page/card is visible'
  },
  {
    key: 'overviewTop',
    label: 'Overview top consumers',
    desc: 'Which processes use the most CPU, memory, disk and network'
  }
]

export const DENSITY_OPTIONS: Array<{ value: Density; label: string }> = [
  { value: 'low', label: 'Low - HD screens (larger UI)' },
  { value: 'medium', label: 'Medium - Full HD' },
  { value: 'high', label: 'High - 2K+ (compact UI)' }
]

export const THEME_OPTIONS: Array<{ value: Theme; label: string }> = [
  { value: 'dark', label: 'Dark' },
  { value: 'light', label: 'Light' },
  { value: 'system', label: 'System - follow this device' }
]

export const WINDOW_OPTIONS = HISTORY_WINDOW_OPTIONS.map((o) => ({
  value: String(o.value),
  label: o.label
}))

/**
 * Overview widgets the app itself provides. The ones modules contribute are
 * listed underneath these, grouped per module (see OverviewCardsCard).
 */
export const CORE_WIDGETS: Array<{ id: string; label: string; desc: string; defaultEnabled?: boolean }> = [
  { id: 'appServices', label: 'App services', desc: 'What Bored Manager itself is running, and its cost', defaultEnabled: true },
  { id: 'perCoreCpu', label: 'Per-core CPU', desc: 'Usage bar for every CPU core' },
  { id: 'loadUptime', label: 'Load & uptime', desc: 'Load average 1/5/15 min and uptime' },
  { id: 'topProcesses', label: 'Top processes', desc: 'Five busiest processes by CPU' }
]



export const IDLE_UNITS: Array<{ value: SessionIdleUnit; label: string }> = [
  { value: 'minute', label: 'Minutes' },
  { value: 'hour', label: 'Hours' },
  { value: 'day', label: 'Days' }
]

