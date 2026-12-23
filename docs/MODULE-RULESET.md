# Module rule set

Everything a module has to satisfy to be installable, and everything it is allowed to use. This is the reference for writing one; [MODULES.md](MODULES.md) describes how the app manages them once installed. Copy [examples/hello/](examples/hello/) as a starting point.

## The short version

A module is a folder of **data + JSON**. It does not ship React. The app compiles `main/index.ts` with esbuild the first time it activates, and renders `ui/*.json` itself.

```
my-module/
  module.json              required — the manifest (apiVersion 2)
  README.md                what it does (a warning if missing)
  CHANGELOG.md             what changed per version (a warning if missing)
  main/index.ts            collectors and actions (required)
  ui/pages/<pageId>.json   one file per entry in manifest.pages
  ui/widgets/<id>.json     one file per entry in manifest.widgets
```

`.dist/main.mjs` is created by the app. Do not ship it; integrity hashing skips it.

Zip it so the folder itself is the single top-level entry, then install it from Settings → Modules. `npm run modules:pack -- my-module` does that for you.

## `module.json`

Checked by `manifestProblems()` in `shared/modules.ts`. `apiVersion` must be **2**.

| Field | Type | Required | Notes |
|---|---|---|---|
| `apiVersion` | number | yes | Must be `2`. Anything else is refused. |
| `id` | string | yes | `/^[a-z][a-z0-9-]{1,31}$/` (2–32 characters). **Must equal the folder name** when you pack. Doubles as the RPC prefix, the default history stream, and the prefix of every card id (`<id>.<widgetId>`). |
| `name` | string | yes | Shown in the sidebar and in Settings. |
| `version` | string | yes | Exactly `x.y.z`. Independent of the app's version. |
| `description` | string | yes | One sentence, shown in Settings → Modules. |
| `author` | string | yes | Free text. |
| `minAppVersion` | string | no | `x.y.z`. Installing on an older app is an **error**, not a warning. |
| `defaultEnabled` | boolean | no | Whether the module is enabled on first install. Defaults to `true`. Set `false` for optional modules (Docker). |
| `entries.main` | path | yes | Relative path to the main half, e.g. `main/index.ts`. Must exist. Must stay inside the module folder (no `..`, no absolute, no `\`). |
| `entries.renderer` | — | **forbidden** | API v1. Presence is an error: put the UI in `ui/pages/*.json` and `ui/widgets/*.json`. |
| `pages` | array | no | Sidebar pages. Omit for a widgets-only module. ≥2 pages become a dropdown. |
| `pages[].id` | string | yes | `/^[a-z][a-z0-9-]{0,31}$/` (1–32). Unique within the module. Route is `<moduleId>/<id>`. File must exist at `ui/pages/<id>.json`. |
| `pages[].label` | string | yes | Sidebar label. |
| `pages[].icon` | string | no | A lucide-react name from the whitelist below. Unknown names render as `Puzzle`. |
| `pages[].order` | number | no | Sort key among this module's pages, and among sidebar entries when there is only one page. The app's own pages sit at 0 (Overview), 70 (Packages), 80 (Terminals), 90 (Settings); the default modules use 10–66 (Services holds 33–38). |
| `widgets` | array | no | Overview cards. |
| `widgets[].id` | string | yes | Same id rules as a page. Settings/layout key is `<moduleId>.<id>`. File must exist at `ui/widgets/<id>.json`. |
| `widgets[].label` | string | yes | Name in Settings → Overview cards. |
| `widgets[].defaultEnabled` | boolean | no | Shown unless the user turns it off. Default `false`. |
| `widgets[].order` | number | no | Position among the cards before the user drags anything. Core cards use 1–7 and 10–50. |
| `streams` | array | no | Snapshot channels `ctx.emit`s. A `{ kind: "stream" }` source may only name one of these. |
| `streams[].event` | string | yes | Event name. |
| `streams[].kind` | `"series"` \| `"latest"` | yes | `series` keeps a 5-minute ring keyed by `t`; `latest` keeps one value. Use `latest` for a big table snapshot and a slim `series` for charts — a block cannot pick `.at(-1)` off a series itself. The kind also decides how the snapshot is delivered — see [How an emit is delivered](#how-an-emit-is-delivered). |
| `methods` | string[] | no | Names registered with `ctx.handle`, callable from a spec. |
| `fastInterval` | string | no | Key in `settings.refresh` this module reads (`ctx.fastIntervalMs`). |
| `slowInterval` | string | no | Key in `settings.slowRefresh` this module reads (`ctx.slowIntervalSec`). |
| `storage` | object | no | What the app should keep for this module. Omit and it is granted the defaults below, which are the caps that were fixed and undeclared before this field existed. |
| `storage.config.maxKB` | number | no | Cap on `ctx.configSet`. Default 512, ceiling 4096. |
| `storage.hostData.maxKB` | number | no | Cap on `ctx.hostDataSet`, per machine. Default 512, ceiling 4096. |
| `storage.history.streams` | string[] | no | The history streams this module writes. Each must be `<id>` or `<id>-<name>`; naming another module's is an error. |
| `storage.history.maxMB` | number | no | This module's share of `data/metrics/`. Default 64, ceiling 512. |
| `storage.records` | array | no | Append-only record sets. At most 16, and their grants are capped together at 2 GB however each was declared. |
| `storage.records[].id` | string | yes | Same id rules as a page. Becomes a directory name; unique within the module. |
| `storage.records[].label` | string | yes | Shown in Settings → Data & storage, so the user can see what is being kept and why. |
| `storage.records[].maxMB` | number | yes | Ceiling 1024 per set. |
| `storage.records[].retentionDays` | number | yes | Rows older than this are swept whether or not the set is near its cap. Ceiling 3650. |
| `storage.records[].overflow` | `"evict-oldest"` \| `"refuse"` | no | What happens at the cap. Default `evict-oldest`, which drops whole day buckets from the far end — right for telemetry, where losing last year keeps this year. `refuse` fails the append instead, for a set where a silent hole would be worse than a loud error. |
| `storage.secrets` | object | no | Credentials kept through `ctx.secretGet/secretSet`, encrypted at rest. Declare it when your module stores passwords or tokens; a module that never does can leave the whole thing out. |
| `storage.secrets.maxEntries` | number | yes | How many credentials this module keeps. Default **32** (what a manifest with no `storage.secrets` is granted), ceiling **256**. |
| `storage.secrets.maxValueKB` | number | no | Longest single value. Default **4**, which is also the ceiling — long enough for a certificate body and short enough that this cannot become general storage. |

Requests above a storage ceiling are **clamped, not refused**. Read the granted limits and `clampedBy` through `ctx.storageGrant()`. Malformed declarations (missing or duplicate record-set ids, another module's history stream) are refused.

Secrets use an entry count and per-value limit, with the default store available even when `storage.secrets` is omitted. Declare the field to request more entries and tell users that the module stores credentials.

Reserved ids: `overview`, `packages`, `terminals`, `settings`, `core`, `app`, `module`, `modules`, `system`, `top`, `services`, `metrics`. These protect core pages, history streams and `data/metrics/`.

### Icon whitelist

`src/lib/module-registry.ts` maps these lucide-react names (anything else becomes `Puzzle`):

`Activity`, `Boxes`, `Cable`, `Container`, `Cpu`, `FileText`, `FolderTree`, `Gauge`, `HardDrive`, `Info`, `Layers`, `ListTree`, `Network`, `Server`, `Settings2`, `Sparkles`, `Tag`, `Thermometer`, `Zap`.

Adding a new name means adding it to that map in the **app**, then bumping `minAppVersion` if you rely on it.

## `main/index.ts`

Default-export an `activate` function. It is called when the module is switched on, and everything it returns is optional except `dispose`.

```ts
import type { ModuleActivate } from '@shared/modules'
import { splitSections } from '@shared/shell'

const activate: ModuleActivate = (ctx) => {
  let latest: { t: number; seconds: number; uptimeLabel: string } | null = null
  let history: { t: number; uptime: number }[] = []
  let stopped = false
  const poller = ctx.createPoller('sample', async () => {
    if (!ctx.connected) return
    const res = await ctx.exec(`echo '===UP==='; cat /proc/uptime`, { timeoutMs: 10000 })
    if (stopped) return
    if (res.code !== 0 && !res.stdout) return
    const sections = splitSections(res.stdout)
    const seconds = Number.parseFloat((sections.get('UP') ?? '').trim().split(/\s+/)[0])
    if (!Number.isFinite(seconds)) return // an unread probe is not zero uptime
    latest = { t: Date.now(), seconds, uptimeLabel: `${Math.floor(seconds / 3600)}h` }
    const point = { t: latest.t, uptime: seconds / 3600 }
    history = [...history, point].filter(p => p.t >= point.t - 300000)
    ctx.emit('snapshot', latest)
    ctx.emit('series', point)
    ctx.addHistory({ t: point.t, uptime: Math.round(seconds) })
  })

  ctx.handle('reboot', async () => {
    const result = await ctx.execSudo('systemctl reboot', { timeoutMs: 10000 })
    return result.code === 0 ? { ok: true } : { ok: false, error: result.stderr || 'Reboot failed' }
  })

  return {
    applyPollers() {
      const interval = ctx.fastIntervalMs('system')
      if (ctx.connected && interval > 0) poller.start(interval)
      else poller.stop()
    },
    reset() {
      latest = null
      history = []
    },
    snapshots() {
      return { snapshot: latest, series: history }
    },
    dispose() {
      stopped = true
      poller.stop()
    }
  }
}

export default activate
```

The worked original of this is [examples/hello/main/index.ts](examples/hello/main/index.ts).

### What `ctx` offers

`ModuleContext` in `shared/modules.ts` — this table is that interface.

| Member | Purpose |
|---|---|
| `id` | The module's own id. |
| `exec(cmd, opts?)` | Run a command on the target machine (local shell or SSH). `opts`: `stdin`, `timeoutMs`, `signal` (an `AbortSignal` to kill it early - e.g. a user cancel - instead of waiting out `timeoutMs`). Over SSH the limit is handed to the target's own `timeout` when it has a usable one, so the command is killed there rather than merely abandoned; either way `timeoutMs` reports as exit code 124. |
| `execSudo(cmd, opts?)` | Same, elevated when a sudo password was given; plain `sudo -n` otherwise. |
| `stream(cmd)` / `streamSudo(cmd)` | A command that keeps running, with output arriving as it comes. |
| `connected` | Whether a target machine is connected. Check it at the top of every tick. |
| `hasSudo` | Whether commands can be elevated. |
| `createPoller(name, tick)` | A repeating job. Ticks never overlap; the app stops it on a clean close. Name it `'<id>:something'` so the services tracker attributes it to this module. |
| `fastIntervalMs(key)` | Interval in ms for a `settings.refresh` key; `0` means the user paused it. A key with no entry in `settings.refresh` reads as `normal`, not paused - declare a default in `DEFAULT_SETTINGS.refresh` only if the module wants a different starting speed. |
| `slowIntervalSec(key)` | Interval in seconds for a `settings.slowRefresh` key; `0` means manual only. A key with no entry in `settings.slowRefresh` reads back as `60`. |
| `detailMode(key)` | `'tab' \| 'always' \| 'off'` for a `settings.detailPolling` key. |
| `tabActive` | Whether **any client** is looking at one of this module's pages (`<id>` or `<id>/<page>`). |
| `streamActive(event)` | The narrower form: whether a surface that is open right now - a page of this module, or one of its Overview cards - actually reads that stream. Use it instead of `tabActive` when one collector is much more expensive than the rest and only some surfaces show what it produces (Disk gates its per-process I/O sweep this way: its File systems page and Overview card read only the slow `storage` stream). Counts `{ "kind": "stream" }` sources and a history source's `liveEvent`; a `log` block's event is never counted, since that stream is held by the block itself. Anything the app cannot answer for - a spec that failed to load, or one it has not read yet - falls back to `tabActive`, never to false. |
| `isPrimaryInstance` | True for exactly one connected machine's instance of this module at a time. Most modules never need this. It exists for the few whose slow section reaches a list the user configured rather than the machine this instance is connected through (a fleet or BMC sweep): gate the *automatic* poller on it so two connected machines do not both run the same sweep. A manual, user-pressed refresh should ignore it. |
| `emit(event, payload)` | Push data to the renderer under this event name (must match a declared stream if a block will `kind: "stream"` it; a `log` block's event does not have to be declared). Who it reaches, and whether it can be overtaken, depend on the kind — see [How an emit is delivered](#how-an-emit-is-delivered). |
| `handle(method, fn)` | Answer a call from a block. `method` **must** be in `manifest.methods` — registering anything else throws and the module fails to activate. |
| `addHistory(point, stream?)` | Append a reduced sample `{ t, ...numbers }` to this module's metrics stream on disk. Default stream name = the module id; an explicit one must be `<id>` or `<id>-<name>`, and anything else throws. |
| `configGet()` / `configSet(value)` | This module's own settings, one JSON document, shared by every target machine. `configGet()` is `null` until something is written. Stored in `data/user-settings/module-config/<id>.json`, retained across updates. Writes over the granted `storage.config.maxKB` (default 512 KB, at most 4096 KB) throw. Uninstall removes the document. |
| `onConfigChange(cb)` | Called with the new value whenever `configSet` runs — including from another connected machine's instance of this module, since a shared document is exactly the case where "another instance" is not hypothetical. Returns an unsubscribe function. |
| `hostDataGet()` / `hostDataSet(value)` | What this module remembers about the machine **currently connected** — tags, job history or saved forms. `hostDataGet()` is `null` while disconnected and `hostDataSet` does nothing then. Stored in `data/module-data/<id>/<hostKey>.json`, keyed like metrics history. Writes over the granted `storage.hostData.maxKB` (default 512 KB, at most 4096 KB, per machine) throw. |
| `hostKey` | Which machine those two are pointed at, or `null` while disconnected. |
| `recordAppend(setId, rows)` | Append dated rows to one of the sets declared in `storage.records`. Each row needs a numeric `t` in **epoch milliseconds** and may carry a `key` grouping it (a machine, an agent, a device). This is the store for anything that has to outlive the metrics window: `addHistory` is swept at `retentionHours`, which tops out at 48. Rejects on an undeclared set, a batch over 10 000 rows, a timestamp more than an hour in the future, and a full set declared `overflow: "refuse"`. |
| `recordQuery(setId, query?)` | Read rows back. `{ from, to, key, order, limit, cursor }`; oldest first unless `order: "desc"`, at most 5000 a page, `next` carries the cursor for the following one. |
| `recordDelete(setId, query?)` | Drop the rows a query names; answers how many went. |
| `secretGet(key)` | Read back one credential, decrypted. `null` means nothing was ever stored under `key`; it **rejects** when something is there and this install can no longer read it, so a module can tell "never set" apart from "lost with `data/secret.key`" and ask for the right thing. **Fetch it where you use it and never keep it in a field** — whatever a module holds can end up in a `snapshots()` payload or a `handle()` reply, and both of those reach a browser. The app promises never to expose a secret by itself; it cannot promise the same about your own answers. |
| `secretSet(key, value)` | Store or replace one credential, encrypted at rest with the install's own key. `key` matches `/^[A-Za-z0-9._@:/-]{1,128}$/` and may not contain `..`, so the natural shapes work (`machine/m1`, `host:port`, `user@address`) without a key ever reading like a path. Rejects rather than truncating a value over the grant's byte cap, and rejects when the store already holds as many entries as it was granted. |
| `secretDelete(key)` | Forget one; resolves `false` when there was nothing under `key`. |
| `secretList()` | Every key this module has stored, each with `updatedAt` and `readable` — **never a value**. Enough for your own settings page to say "saved" or "enter this one again" without plaintext going near a browser. |
| `notify(notice)` | Say one thing to whoever is using the app, wherever they are in it. Rate-limited before it is sent: one per `key` per minute, ten per module per five minutes, and it answers `ok` / `too-soon` / `too-many` / `invalid` so you can log the difference. Raise one when something has **changed**, never on a cadence. Not an alarm - nothing reaches somebody who does not have the app open. |
| `storageGrant()` | What the app agreed to keep for this module — the **granted** figures, never the requested ones, with `clampedBy` set where a request was cut down. |
| `storageUsage()` | What this module is using right now, per set, with row counts and the span each covers. For a module that wants to show its own footprint. |
| `isModuleEnabled(id)` | Whether another module is running, for an optional probe. Do **not** import that module's files. |
| `log(message)` | Write to the app log. |

### How an emit is delivered

The app routes each `ctx.emit` WebSocket frame per browser; modules need not
track browser counts or visible surfaces:

| The event | Queued | Sent to |
|---|---|---|
| A declared `latest` stream | **Coalesced** — a newer snapshot takes the place of one still waiting to go out | Browsers viewing this machine; narrowed to those showing this module when the module is tab-gated (below) |
| A declared `series` stream | Every sample, in order | Every browser viewing this machine, always |
| Anything else (a `log` block's event) | Every frame, in order | Every browser viewing this machine, always |

When login is required, machines belong to the account that connected them.
The app enforces this at send time: module events never reach another account,
regardless of the machine that browser claims to be viewing.

Coalescing `latest` preserves the newest snapshot. Series samples and log lines must all reach the browser in order: its chart ring is filled by delivery and is not replayed when a page opens.

A module is **tab-gated** when it queries at least one `detailMode(key)` and every result is `'tab'`. Query from `applyPollers()` so the app learns the mode again on settings changes. A module that never queries, or has any `'always'` mode, sends to every browser viewing the machine. A browser hidden long enough to report itself inactive shows no surfaces.

Only a tab-gated module's `latest` snapshots are withheld from browsers not showing its pages or widgets. Opening a surface immediately supplies those snapshots, including work completed while it was closed.

`ctx` is **revoked** when the module stops — switched off, reloaded, uninstalled, or on a clean close. A stray `setTimeout` or an unresolved promise holding a reference to it therefore cannot keep running commands, and cannot write back the config file that uninstalling just deleted. `dispose()` runs *before* the revocation, so it is the one place you can still use `ctx` to shut something down politely.

What revocation looks like depends on the member, because "stop touching the machine" and "take the server down" are different requirements:

| Member | After the module stops |
|---|---|
| `exec`, `execSudo`, `stream`, `streamSudo`, `recordAppend`, `recordQuery`, `recordDelete`, `secretGet`, `secretSet`, `secretDelete`, `secretList`, `storageUsage` | reject with `module "<id>" is no longer running` |
| `handle`, `createPoller`, a poller's `start` | throw the same error |
| `emit`, `addHistory`, `log`, `configSet`, `hostDataSet` | do nothing |
| `configGet`, `hostDataGet`, `hostKey` | return `null` |
| `storageGrant` | keeps answering with the grant this module was given |
| `onConfigChange` | registers nothing and returns a no-op unsubscribe |

Rejected operations must remain distinguishable from successful commands, saved records and saved credentials. Quiet operations avoid writes without leaking exceptions from detached promises. The app logs the first quiet post-stop call against the module; rejections and throws are not logged. `storageGrant` remains readable because reading it writes nothing.

Read stores into memory once and write on changes, never on every poll tick. `hostData` is private to this machine's instance; `config` is shared by all instances and may be hand-edited. Read `configGet()` fresh by default. If caching is necessary, use `onConfigChange` to replace the cache after other instances write; this does not cover hand edits made while nothing was listening.

Keep app bookkeeping about a machine in `hostData`, rather than writing it onto the target.

### Where per-machine state goes

`activate(ctx)` creates one instance per connected machine from **one bundle evaluation per build**. Keep caches, rate baselines and jobs inside its closure or returned object. Top-level mutable state is shared across machines and survives disable/enable; only constants belong there. `dispose()` ends an instance without unloading or resetting module scope.

### What the returned instance means

`ModuleMainInstance` — only `dispose` is required.

| Member | Called when |
|---|---|
| `applyPollers()` | On connect, on disconnect, on every settings change and when the visible tab changes. **Must be idempotent** — derive the intervals from `ctx` again and start/stop accordingly. |
| `reset()` | On connect and disconnect. Drop rate baselines and session totals; a counter from another machine is worse than no counter. |
| `snapshots()` | Right after a connection is established, to fill a freshly opened renderer — and again when a browser opens a page or widget of a module whose snapshots it was not being sent (see [How an emit is delivered](#how-an-emit-is-delivered)). Keys must match the event names in `streams`. Return `null` for a stream nothing has collected yet: it is read as "no reading", and pushing it would blank a block that still has the last one. |
| `slowTargets()` / `refreshSlow(target)` | When the user presses a refresh button on a slow section this module owns (`section.slowTarget`). Targets are a flat namespace shared with the app's own sections: if two running modules claim the same one, the first still answers and the clash is logged. Name yours after the module unless you mean the app's. |
| `dispose()` | When the module is switched off, reloaded, and on a clean close. Stop every poller, kill every stream. |

The app force-stops any pollers and streams `dispose()` missed and logs the count. Still stop them explicitly: this backstop handles faulty cleanup.

**Work that outlives `dispose()` is yours to stop.** A job fanning out over SSH, a `docker pull`, a manual `df` — any of them can still be waiting when the user disables the module, reloads it, or the machine disconnects. Two rules follow:

- Every fire-and-forget promise handles its own rejection. `void this.run(...)` becomes `void this.run(...).catch(...)`: nothing is awaiting it, so a rejection has nowhere else to go.
- Keep a `stopped` flag, set it in `dispose()`, and check it after **every** `await` before reporting, logging or persisting. The instance is still in memory and its awaits still resolve; what has gone is the context underneath it.

```ts
private stopped = false

dispose() {
  this.stopped = true   // set first: an await elsewhere returns into this
  this.poller.stop()
}

private async run(): Promise<void> {
  const result = await ctx.exec(cmd, { timeoutMs: 30000 })
  if (this.stopped) return      // the module is gone; there is nobody to tell
  ctx.emit('progress', parse(result.stdout))
}
```

## What a module may import

The main half is bundled with a resolver that **denies** anything else. The installer trial-compiles before writing to `modules/`, so a bad import is an error in the check panel, not a surprise after install.

| Allowed | What for |
|---|---|
| `@shared/modules` | The manifest and runtime contract types. |
| `@shared/types` | The app's data types (`SystemSnapshot`, `OkResult`, …). |
| `@shared/shell` | `splitSections`, `shQuote`, `PHYSICAL_DISK`. |
| `@shared/ss` | The `ss` command and its parser. |
| `@shared/check` | `ModuleCheckReport`, `ModuleCheckFinding` and `createCheckSession()` — what a `checkForm` block talks to. |
| `@shared/cache` | `createTtlCache()` for coalescing duplicate read-only RPC probes and briefly reusing successful results. Never cache an action. |
| `@shared/module-ui` | The Block types, `FormFieldOption`, and `FORM_COLOR_SWATCHES` when a method picks a colour on the user's behalf. The main half does not render. |
| Relative imports inside **this** module | Split `main/` into files. |
| Relative imports inside `shared/` | Only from a file that already lives in `shared/` (you will not write those). |

**Not allowed**, and the compile fails:

| Forbidden | Why |
|---|---|
| `fs`, `child_process`, any Node builtin | Talk to the target through `ctx`. |
| `express`, `react`, any npm package | The archive is only source; nothing installs packages for it. |
| `server/…`, `src/…`, `@/…` | A module never reaches into the app. |
| Another module's files | A module has to work when the other one is uninstalled. Read its data off the bus by stream name and use `ctx.isModuleEnabled(id)` for a soft dependency. |

The renderer half **has no imports**. It is JSON.

## The boundary around a module

The app enforces these runtime boundaries with exceptions or activation failure:

| Boundary | How it is enforced |
|---|---|
| Its own RPC channels | `ctx.handle` can only register `module:<id>:invoke:<method>`, and only for a `method` the manifest declares. |
| Its own events | `ctx.emit` can only push `module:<id>:event:<event>`. The renderer stores an event only if it is a declared stream. |
| Its own history | `ctx.addHistory` accepts `<id>` and `<id>-<name>`; `system`, `top`, `services` and another module's id all throw. A `{ "kind": "history" }` source may read its own streams or the app's three, never a third module's. |
| Its own config and per-host data | `configGet/Set` and `hostDataGet/Set` are bound to `<id>`; there is no call that names another module's file. Both are capped at what the manifest was granted, 512 KB by default. |
| Its own record sets | `recordAppend/Query/Delete` are bound to `<id>` and refuse a `setId` the manifest did not declare. They live under `data/module-data/<id>/records/`, so an uninstall takes them and a rolled-back upgrade restores them, without either needing to know they exist. |
| Its own secrets | `secretGet/Set/Delete/List` are bound to `<id>`; there is no call that names another module's store. One document at `data/module-data/<id>/secrets/store.json`, in the same folder as the rest, so the install transaction already snapshots, rolls back and deletes it. Uninstalling takes it; the per-module **Clear** in Settings → Data & storage deliberately does not, because that button is one confirm away and is about rows a module accumulated, not about making somebody re-enter forty passwords. |
| Its own folder | The installer compiles with a resolver that refuses anything outside the module folder and `shared/`. Nothing writes outside `modules/<id>/`, and a path that tries to escape it is refused rather than normalised. |
| Its pollers and streams | Handed out by `ctx`, tracked by the app, force-stopped when the module deactivates. |
| Its lifetime | `ctx` is revoked on deactivate; members reject, throw or become inert as listed in [How an emit is delivered](#how-an-emit-is-delivered). |
| Its rendering | Every block, every page and every Overview card is wrapped in an error boundary, so a throw shows an inline message where that block was instead of blanking the app. |

Three things are **shared on purpose**, and a module has to behave rather than be stopped:

- **The connection.** `exec`, `execSudo` and the streams all run through the one session the user opened. A tight poller or a command with no `timeoutMs` costs everybody — including the app's own collectors. Check `ctx.connected` at the top of every tick and always pass a timeout.
- **The interval keys.** `fastInterval` / `slowInterval` name keys in the app's `settings.refresh` and `settings.slowRefresh`, which is a flat namespace. Use your module's id as the key unless you deliberately mean to follow an existing one.
- **The terminal pool.** A `terminal` block opens a PTY on the server, the same kind the Terminals page opens, and it **outlives the module**: disabling or uninstalling does not close a shell the user opened from your page. That is deliberate (nobody wants their session killed because a card was toggled), but it means a `commandTemplate` should be something a user would recognise on the Terminals page. It also outlives switching the active machine: the block remembers which machine it opened against, and shows a "belongs to `<other machine>`" placeholder instead of the shell while a different one is on screen, rather than rendering someone else's session under the wrong breadcrumb.

What lives outside the module and survives uninstalling it: its keys in the app's `settings.json` (`refresh.<id>`, `overviewWidgets`, `overviewLayout`) and its metrics history under `data/metrics/`. That is so reinstalling puts the cards back where they were; see [MODULES.md](MODULES.md#what-uninstalling-removes) for the full list.

## UI specs

`ui/pages/<pageId>.json` and `ui/widgets/<widgetId>.json` share a shape: `{ "blocks": Block[] }`. A widget may also set `window` (seconds of history its charts show).

Checked by `specProblems()` in `shared/module-ui.ts`: every `type` is known, every `source` / method points at something the manifest declares, and **no string anywhere contains `http://` or `https://`**.

A page or widget that fails one of these checks is dropped from `modules:specs`'s `pages`/`widgets` map, but the reason is preserved in that payload's `pageProblems`/`widgetProblems` (keyed by id) so the client can say why instead of silently falling back.

### Widget fallbacks

- **`window` omitted** — the widget uses the Overview's history window (`overviewWindow` in settings), not a page's window picker.
- **Chart `window` omitted** — the chart uses the page/widget window above. Default live buffer is 60s if nothing else applies.
- **How often the numbers move** — the module's own poller, driven by `fastInterval` / `slowInterval` in the manifest. An `invoke` source with `intervalKey` re-calls the method at that `settings.refresh` speed **while the block is visible**; omit `intervalKey` to call once when it appears.
- **Drag handle** — the app draws it on every Overview widget. Do not add one in the spec.

### `path`

A dot-path into the resolved value (`"mem.used"`, `"gpus.0.temp"`). Arrays are indexable. Applied by the binding resolver. Omit it when the source already *is* the value (a chart series, a table array).

Details default to a right-hand drawer. Set `"detailView": "modal"` for a near-fullscreen dialog when the detail contains a full page of tables and forms. The app controls its width, backdrop and animation.

Inside `rowDetail` (and anywhere a table has opened a row), a path or arg starting with `$row.` reads from **that row**, not from the source:

```json
{ "kind": "invoke", "method": "inspect", "args": ["$row.id"] }
```

### `DataSource`

Every block that shows data has a `source`. Four kinds:

```jsonc
{ "kind": "stream", "event": "snapshot", "path": "cpu.total" }
{ "kind": "invoke", "method": "list", "args": [], "intervalKey": "processes", "path": "items" }
{ "kind": "history", "stream": "hello", "keys": ["uptime"], "liveEvent": "series" }
{ "kind": "core", "stream": "system", "path": "mem.used" }
```

| `kind` | Reads | Notes |
|---|---|---|
| `stream` | A declared `manifest.streams` event | `series` vs `latest` as declared. Unknown `event` → installer error. |
| `invoke` | A declared `manifest.methods` name | Re-polls while visible if `intervalKey` is set. `args` may contain `$row.…`. |
| `history` | Downsampled points from `data/metrics/` | `stream` is one of **your own** (`<id>`, `<id>-<name>`) or one of the app's (`system`, `top`, `services`). Another module's is an installer error — it can be uninstalled, and a chart of something the user removed is not a dependency worth having. `keys` names the numeric fields the resolved points are projected down to. A module's own history has no live buffer of its own, so it queries the server at every window; `liveEvent` names the `series` stream (defaulting to your one declared `series` stream, if you have exactly one) that appends live samples between refetches — the app's own `system`/`top`/`services` streams need no `liveEvent`, they already have a live buffer. |
| `core` | The app's own snapshot | `stream` must be `"system"`, `"top"`, or `"services"`. |

For a large table or dynamic select, an invoke source can set `"paged": true`.
The app appends a `PageQuery` **after** the source's resolved `args`:

```ts
interface PageQuery {
  offset: number
  limit: number
  filter: string
  sort: string // key ascending, -key descending, or empty for the default
}

interface DataPage<Row> {
  rows: Row[]
  total: number | null
  matching: number | null
  capped: boolean
  read: boolean
  auditing: { done: number; total: number } | null
  sort?: string
}
```

Import these types from `@shared/module-ui`. Return the page itself, without a
`source.path`. Counts and rows must describe the same query: `total` is the full
population, `matching` is its filtered count, and `null` means unknown. Set
`read: false` until the query has been read, and expose an ongoing audit through
`auditing`. `capped: true` enables the next-page control; set it while another
page is available. Never return more than `query.limit` rows. Malformed replies
are errors, rather than successful empty pages.

Filtering is debounced by 250 ms. Superseded results are ignored, polling stops
when hidden, and a refresh error retains the last page for the same query with
a stale-data message. Changing machine, method, arguments or query hides the
old query's rows. Existing non-paged sources continue to return their original
arrays or values.

### `ValueFormat`

How a raw value is printed. Maps 1–1 to the helpers in `src/lib/utils.ts`.

| Format | Input | Output |
|---|---|---|
| `bytes` | number of bytes | `1.2 GiB` |
| `rate` | bytes per second | `12.3 MiB/s` |
| `pct` | 0–100 (or 0–1 is **not** auto-scaled — send percent) | `37%` |
| `temp` | °C | `64°C` |
| `number` | a count | grouped digits |
| `text` | anything | `String(value)` |
| `duration` | an absolute `startedAt`-style **ms timestamp** | elapsed `"3h 4m"` — the block cannot compute `Date.now() - value` itself |
| `time` | an epoch **ms timestamp** | a clock reading, e.g. `"14:32:10"` |
| `datetime` | an epoch **ms timestamp** | a date and clock reading, e.g. `"1/15/2026, 2:32:10 PM"` |
| `badges` | `Array<{ label: string, color?: string }>` | coloured chips. Only useful in `table`, `list` and `keyValue`, which render cells rather than one string. `color` is any CSS colour, and it is the one place literal hex belongs — a colour the user picked is data and has to survive a theme switch. Filtering and sorting use the labels joined. |
| omit | — | `text` |

If you need a duration from **elapsed seconds** (uptime), format it in `main/` and send a string with `"format": "text"`. That is what hello does (`uptimeLabel`).

Send raw epoch milliseconds with `time`, `datetime` or `duration` so the browser uses its own locale/timezone. Server-side `toLocaleString()` fixes the display to the server's settings. ISO 8601 strings (`new Date().toISOString()`) are timezone-neutral and may be sent as text.

### `ActionSpec`

A button that calls one of `manifest.methods`. Used by `actions`, `table.rowActions`, and `form.submit`.

| Field | Meaning |
|---|---|
| `label` | Button text. |
| `method` | Must be in `manifest.methods`. |
| `argsFromRow` | Row/scope keys, **first** in the call (`kill(pid, …)`, `containerAction(id, …)`). |
| `args` | Literal args, after `argsFromRow` and before prompt/form values. May contain `$row.…`. |
| `confirm` | Question shown before the call. |
| `kind` | `"default"` \| `"danger"` — styles the button and the confirm dialog. |
| `prompt` | `{ label, input: "number" \| "text", initialKey? }` — one extra value, appended last. If both `prompt` and `confirm` are set, the prompt **is** the confirmation (no second dialog). |

Call order: `[...argsFromRow, ...args, promptOrFormValues]`.

A row action whose `argsFromRow` resolves to `null` or `undefined` on a row is **not rendered** on that row: a row with no id for the action is not something the action can be run against. Emit `null` for a row that stands for something other than one addressable thing (an aggregate, a total) and no button on it will offer to act on it.

Methods should return `{ ok: true }` or `{ ok: false, error: string }` (or throw). The UI treats `ok: false` as a failure and shows `error`.

## Block types

Every block is `{ "type": "…", … }`. Unknown `type` → installer error. A block that throws at runtime is isolated (the rest of the page still draws).

### Attention

Not a block type — a clause four of them share, listed first because the rule behind it applies to all of them. `stat`, `meter` and `pie` take an optional `attention` object; `statusCards` takes an `attentionKey` naming a boolean field on each row. Both say the same thing: **this one is owed the reader's eye right now**.

| Prop | Type | Required |
|---|---|---|
| `source` | DataSource | yes — the same sources every other block reads |
| `path` | string | no — applied **after** `source`, in addition to `source.path` |
| `op` | `"exists"` \| `"eq"` \| `"gt"` | yes |
| `value` | any | only for `eq` and `gt` |

Exactly a [`conditional`](#conditional)'s `when`, down to being checked by the same validator: `exists` is not `null`/`undefined`, `eq` is `===`, `gt` is a numeric `>`. The difference is what it is for — `when` is required and decides *whether* a block renders, while `attention` is an optional extra on a block that renders perfectly well without one.

The module declares urgency; the app controls colour, timing and animation. Use attention sparingly, for a fact the block already displays. Status colours and worst-first sorting already signal ordinary bad states. The still display must carry the complete message because the app honours `prefers-reduced-motion`.

### `section`

A card with an optional title, an optional slow-refresh control, and nested blocks.

| Prop | Type | Required |
|---|---|---|
| `title` | string | no |
| `columns` | 1–4 | no — default 1. 2/3/4 become a responsive grid. |
| `slowTarget` | string | no — shows a refresh button wired to `metrics:refreshSlow` for this name; the module must implement `slowTargets` / `refreshSlow`. |
| `slowAt` | DataSource | no — resolved and shown as the age label next to `slowTarget` (e.g. `{ "kind": "stream", "event": "storage", "path": "t" }`); without it the label just says "never". Ignored if `slowTarget` is absent. |
| `blocks` | Block[] | yes |

Full (hello's details page wraps a keyValue; disk filesystems adds a slow target and the timestamp of its last read):

```json
{
  "type": "section",
  "title": "File systems",
  "slowTarget": "storage",
  "slowAt": { "kind": "stream", "event": "storage", "path": "t" },
  "columns": 1,
  "blocks": [
    {
      "type": "table",
      "source": { "kind": "stream", "event": "storage", "path": "filesystems" },
      "columns": [{ "key": "mount", "label": "Mount" }]
    }
  ]
}
```

### `subnav`

An in-page sidebar with one block list per item. All items stay mounted so their local UI state is preserved, but invoke polling is disabled for every hidden item. Below the `md` breakpoint, the sidebar becomes a horizontally scrolling row above the content.

An item is either a **leaf**, which carries `blocks`, or a **group**, which carries `items` of its own and expands in the rail the way the app's sidebar expands a module into its pages. A group is a heading, never a destination: it has no blocks, selecting one of its leaves is what changes the pane, and a group inside a group is refused. Below `md` the group heading is hidden and its leaves join the horizontal strip directly, since a disclosure that opens downwards has nowhere to go in a row.

| Prop | Type | Required |
|---|---|---|
| `items` | `({ id, label, icon?, blocks } \| { id, label, icon?, items })[]` | yes — 1–32 items per level |
| `items[].id` | string | yes — `/^[a-z][a-z0-9-]{0,31}$/`, unique **across the whole tree** (a rail selects one id at a time, so two leaves sharing a name would both light up) |
| `items[].label` | string | yes |
| `items[].icon` | string | no — a name from the module icon whitelist |
| `items[].blocks` | Block[] | on a leaf — a group declaring `blocks` is refused |
| `items[].items` | leaf[] | on a group — 1–32 leaves, one level only |
| `initial` | string | no — the **leaf** id selected on first render, at either level; defaults to the first leaf in document order. Naming a group is refused: it has nothing to show. |

Full:

```json
{
  "type": "subnav",
  "initial": "pools",
  "items": [
    {
      "id": "dialer",
      "label": "PPPoE Dialer",
      "icon": "Cable",
      "items": [
        {
          "id": "pools",
          "label": "Pools",
          "icon": "Activity",
          "blocks": [{ "type": "section", "title": "Pools", "blocks": [] }]
        },
        {
          "id": "pool-create",
          "label": "Create a pool",
          "icon": "Sparkles",
          "blocks": [
            { "type": "note", "title": "Before you start", "lines": ["Check the target first."] }
          ]
        }
      ]
    },
    {
      "id": "jobs",
      "label": "Jobs",
      "icon": "ListTree",
      "blocks": [{ "type": "section", "title": "Recent jobs", "blocks": [] }]
    }
  ]
}
```

### `note`

Static guidance or an operational warning. It has no data source.

| Prop | Type | Required |
|---|---|---|
| `title` | string | no |
| `lines` | string[] | yes — 1–32 non-empty short paragraphs |
| `tone` | `"info"` \| `"warning"` | no — default `"info"` |

Full:

```json
{
  "type": "note",
  "title": "Connectivity warning",
  "tone": "warning",
  "lines": [
    "Stopping this rule can interrupt connected clients.",
    "Run a fresh check before applying it again."
  ]
}
```

### `stat`

A labelled value, optionally with a sparkline.

| Prop | Type | Required |
|---|---|---|
| `label` | string | yes |
| `source` | DataSource | yes |
| `format` | ValueFormat | yes (validator only errors if the value is *present and unknown*; still set it) |
| `spark` | `{ source, key }` | no — `key` is the field inside each spark point |
| `attention` | `{ source, path?, op, value? }` | no — see [Attention](#attention) |

Full:

```json
{
  "type": "stat",
  "label": "Uptime",
  "source": { "kind": "stream", "event": "snapshot", "path": "uptimeLabel" },
  "format": "text",
  "spark": { "source": { "kind": "stream", "event": "series" }, "key": "uptime" },
  "attention": { "source": { "kind": "stream", "event": "snapshot", "path": "degraded" }, "op": "eq", "value": true }
}
```

### `meter`

A labelled bar. `max` defaults to **100**. The bar is `value / max`.

| Prop | Type | Required |
|---|---|---|
| `label` | string | yes |
| `source` | DataSource | yes |
| `format` | ValueFormat | no |
| `max` | number | no |
| `attention` | `{ source, path?, op, value? }` | no — see [Attention](#attention) |

Full:

```json
{
  "type": "meter",
  "label": "Memory",
  "source": { "kind": "core", "stream": "system", "path": "mem.used" },
  "format": "bytes",
  "max": 17179869184,
  "attention": { "source": { "kind": "core", "stream": "system", "path": "mem.usedPct" }, "op": "gt", "value": 95 }
}
```

### `chart`

A line, area or bar chart.

| Prop | Type | Required |
|---|---|---|
| `title` | string | no |
| `kind` | `"line"` \| `"area"` \| `"bar"` | yes |
| `source` | DataSource | yes — should resolve to an array of `{ t, … }` |
| `series` | `{ key, label, unit?, axis?, format?, color? }[]` | no — omit to take every numeric key on the last point except `t` (for a set of series the machine decides, e.g. sensors). If present it must be non-empty. `unit` on a series is a literal suffix when there is no `format` (e.g. `"RPM"`). `axis` is `"left"` (default) or `"right"` — a right series adds a second Y-axis. `format` on a series overrides the chart-level `format` for that series' axis and tooltip. `color` is a chart token (`gpu`, `warning`, …); omit to take the next palette swatch. `stacked: true` cannot be used with a right axis. |
| `maxSeries` | number | no — cap when inferring series from keys. Ignored when `series` is declared. |
| `unit` | string | no — chart-level suffix when series are inferred (there is then no per-series `unit`). Ignored when `format` is set. |
| `decimals` | number | no — decimal places for the unit suffix or a raw number. Ignored when `format` is set. Default `0`. |
| `format` | ValueFormat | no |
| `stacked` | boolean | no — sums the series into bands, for `area` and `bar`. No effect on `line`: Recharts has nothing to stack a line into. |
| `window` | number (seconds) | no — see widget fallbacks |

Inferred series (keys come from the data):

```json
{
  "type": "chart",
  "title": "Temperature",
  "kind": "area",
  "source": { "kind": "stream", "event": "temps" },
  "format": "temp",
  "maxSeries": 8
}
```

Full:

```json
{
  "type": "chart",
  "title": "Uptime (hours, last 5 minutes)",
  "kind": "area",
  "source": { "kind": "stream", "event": "series" },
  "series": [{ "key": "uptime", "label": "Uptime", "unit": "h" }],
  "window": 300
}
```

Dual-axis (two units on one plot):

```json
{
  "type": "chart",
  "title": "Utilisation & temperature",
  "kind": "area",
  "source": { "kind": "stream", "event": "series" },
  "series": [
    { "key": "util", "label": "Utilisation", "format": "pct", "axis": "left", "color": "gpu" },
    { "key": "temp", "label": "Temperature", "format": "temp", "axis": "right", "color": "warning" }
  ]
}
```

A window longer than the live buffer should use `"kind": "history"` so old points come off disk.

### `pie`

A donut (part-of-whole snapshot). Not a `chart` kind: those are time series of `{ t, … }`. The source must resolve to one object; each slice names a numeric key on it. Colours come from `status` (`ok` / `warn` / `bad` / `unknown`) — the same tokens as `statusCards` — so a spec cannot pick a paint colour.

| Prop | Type | Required |
|---|---|---|
| `source` | DataSource | yes — an object of numeric fields |
| `slices` | `{ key, label, status }[]` | yes, non-empty. `status` is `"ok"` \| `"warn"` \| `"bad"` \| `"unknown"`. |
| `center` | `{ key, label? }` | no — number in the hole. Omit to sum the slices. `label` is the caption under that number. |
| `emptyText` | string | no — shown when the object is missing or the centre is 0 |
| `format` | ValueFormat | no — defaults to `number` |
| `attention` | `{ source, path?, op, value? }` | no — see [Attention](#attention) |

Zero slices still appear in the legend (so a missing colour means "none of these"). A widget draws a compact donut; a page draws a larger one.

Full (the Services module's Overview card):

```json
{
  "type": "pie",
  "source": { "kind": "stream", "event": "hosts", "path": "counts" },
  "center": { "key": "total", "label": "Machines" },
  "emptyText": "No machines watched yet",
  "slices": [
    { "key": "online", "label": "Normal", "status": "ok" },
    { "key": "degraded", "label": "Warning", "status": "warn" },
    { "key": "offline", "label": "Error", "status": "bad" },
    { "key": "unknown", "label": "Unknown", "status": "unknown" }
  ],
  "attention": { "source": { "kind": "stream", "event": "hosts", "path": "counts.offline" }, "op": "gt", "value": 0 }
}
```

### `keyValue`

A fixed label/value list from one resolved object.

| Prop | Type | Required |
|---|---|---|
| `source` | DataSource | yes |
| `rows` | `{ key, label, format? }[]` | yes. `key` is a path into the object (`"health.status"` is fine). |

Full (hello details):

```json
{
  "type": "keyValue",
  "source": { "kind": "stream", "event": "snapshot" },
  "rows": [
    { "key": "hostname", "label": "Hostname" },
    { "key": "kernel", "label": "Kernel" },
    { "key": "uptimeLabel", "label": "Uptime" },
    { "key": "loggedIn", "label": "Logged in users", "format": "number" }
  ]
}
```

### `list`

A short, unsorted, unfiltered list — lighter than `table`, for an Overview-sized widget.

| Prop | Type | Required |
|---|---|---|
| `source` | DataSource | yes — an array |
| `columns` | `{ key, label?, format?, align? }[]` | yes |
| `limit` | number | no — truncates the **display**, not the data on disk |
| `emptyText` | string | no |

Full:

```json
{
  "type": "list",
  "source": { "kind": "stream", "event": "snapshot", "path": "processes" },
  "columns": [
    { "key": "name" },
    { "key": "memMiB", "label": "MiB", "align": "right" }
  ],
  "limit": 3,
  "emptyText": "No compute processes on the GPU"
}
```

### `table`

Sort, filter, optional group/tree, row actions, a detail drawer.

| Prop | Type | Required |
|---|---|---|
| `source` | DataSource | yes — an array of row objects, or a paged invoke returning `DataPage` |
| `columns` | `{ key, label, format?, align?, sortable?, aggregate? }[]` | yes, non-empty. `sortable` defaults to true. `aggregate: true` shows a group total. |
| `rowKey` | string | no — field used as React key and to match the open drawer after a refresh. Defaults to the first column's key. Set it when that column is not unique. |
| `sortDefault` | `{ key, dir: "asc" \| "desc" }` | no |
| `filterKeys` | string[] | no — defaults to every text column |
| `groupModes` | `{ id, label, key, parentIdKey? }[]` | no. With `parentIdKey`, `key` is the parent id on the child (e.g. `ppid`) and `parentIdKey` is the row's own id (`pid`) — a tree. A parent id that is not in the current page of rows is treated as a root. |
| `rowActions` | ActionSpec[] | no |
| `selectable` | boolean | no — adds a tick column and a toolbar. **Requires an explicit `rowKey`**: a selection is a list of those values, and the default rowKey is whatever the first column happens to be. |
| `bulkActions` | ActionSpec[] | no — buttons over the selection. Needs `selectable: true` or the installer errors, since nothing could reach them. |
| `rowDetail` | Block[] | no — rendered in a drawer, **scoped to that row** (`$row.`). |
| `detailView` | `"drawer" \| "modal"` | no — how `rowDetail` opens; defaults to `drawer`. |
| `emptyText` | string | no |

A bulk action is called `method(selectedRowKeys[], ...args, promptValue?)` — **the array of keys comes first**, before the spec's own `args`. `argsFromRow` is **refused** on a bulk action, because there is no single row to read it from - accepting and dropping it would shift every later argument. The keys arrive in the type the rows carried: a table keyed by a numeric `pid` hands the module numbers, not strings. The header tick selects everything the current filter shows; a selection survives filtering and re-sorting but drops rows that have since gone away, so a bulk action can never name a container that no longer exists.

With `source.paged: true`, the method handles filtering and sorting; `filterKeys`
does not apply and a non-empty `groupModes` is a spec error. The table offers pages of 50, 100 or 500 rows and
shows total/matching counts, audit progress and read/error state. Bulk selection
is limited to the current page and cleared when its query or machine changes.

```json
{
  "type": "table",
  "source": { "kind": "invoke", "method": "list", "paged": true, "intervalKey": "devices" },
  "rowKey": "id",
  "columns": [{ "key": "name", "label": "Name" }]
}
```

Full (processes table, trimmed):

```json
{
  "type": "table",
  "source": { "kind": "invoke", "method": "list", "intervalKey": "processes" },
  "columns": [
    { "key": "pid", "label": "PID", "align": "right" },
    { "key": "user", "label": "User" },
    { "key": "cpu", "label": "CPU%", "format": "pct", "align": "right", "aggregate": true },
    { "key": "rssBytes", "label": "RSS", "format": "bytes", "align": "right", "aggregate": true },
    { "key": "args", "label": "Command" }
  ],
  "rowKey": "pid",
  "sortDefault": { "key": "cpu", "dir": "desc" },
  "filterKeys": ["user", "args"],
  "groupModes": [
    { "id": "user", "label": "By user", "key": "user" },
    { "id": "parent", "label": "By parent process", "key": "ppid", "parentIdKey": "pid" }
  ],
  "rowActions": [
    {
      "label": "Kill",
      "method": "kill",
      "argsFromRow": ["pid"],
      "args": ["KILL", false],
      "confirm": "Force kill this process (SIGKILL)?",
      "kind": "danger"
    },
    {
      "label": "Renice",
      "method": "renice",
      "argsFromRow": ["pid"],
      "prompt": { "label": "Nice value (-20 to 19)", "input": "number" }
    }
  ],
  "emptyText": "No processes match the filter"
}
```

Inside `rowDetail`, use `$row.` for invoke args and `argsFromRow` for actions. Example from Docker:

```json
{
  "type": "keyValue",
  "source": { "kind": "invoke", "method": "inspect", "args": ["$row.id"] },
  "rows": [{ "key": "image", "label": "Image" }]
}
```

### `statusCards`

One card per item in the resolved array, tinted by that item's own status. For a status wall over many machines, disks or nodes, where the number of cards is data rather than spec — `table` gives one row per item and cannot colour it, and `section.columns` only grids blocks the spec listed by hand.

| Prop | Type | Required |
|---|---|---|
| `source` | DataSource | yes — an array of item objects |
| `rowKey` | string | yes — React key, and what the drawer follows across refreshes |
| `titleKey` | string | yes — printed in the title row |
| `statusKey` | string | yes — `"ok"` \| `"warn"` \| `"bad"`; anything else is `unknown` (grey) |
| `subtitleKey` | string | no — a short right-aligned summary in the title row (`"5/6 running"`) |
| `attentionKey` | string | no — a **boolean** field on the item; a card whose value is `true` draws attention to itself. See [Attention](#attention) |
| `note` | `{ key, label?, startOpen? }` | no — a collapsible line under the title. No chevron is drawn when that item's note is empty. |
| `items` | see below | yes — the chips inside the card |
| `columns` | `{ default?, min?, max? }` | no — default 4, 1, 8. The reader picks a count in the toolbar; a widget is clamped to 2. |
| `rowActions` | ActionSpec[] | no — buttons in the title row |
| `rowDetail` | Block[] | no — a drawer when the card is clicked, **scoped to that item** (`$row.`) |
| `detailView` | `"drawer" \| "modal"` | no — same choice a `table` makes; defaults to `drawer`. |
| `emptyText` | string | no |

`items` describes one array on each item: `key` names it, `labelKey` / `statusKey` / `pinnedKey` name the fields on each entry (default `label` / `status` / `pinned`), `visibleRows` is how many chip rows are shown before the expand control (default 2), `pinnedFilterLabel` adds a switch that hides everything not pinned, and `emptyText` is what a card with no entries says. A plain array of strings works too — every chip is then `unknown`.

A chip is plain text (`String(labelKey)`) unless its entry also has a `formatKey` field (default `format`) naming a `ValueFormat` — then `labelKey` is a static prefix instead (may be empty) and the raw value at `valueKey` (default `value`) is rendered through it, e.g. `{ "label": "seen", "value": 1712345678000, "format": "time" }` reads "seen 14:32:10" in the viewer's own locale. This is the one way to put a timestamp in a chip without pre-formatting it server-side — see the `ValueFormat` note on `time`/`datetime` above.

Cards sort worst-first (`bad`, `warn`, `unknown`, `ok`) and then by title, numerically when the title is an IPv4 address. Chips sort pinned-first, then by the same status order. Colours come from the theme tokens, so a `statusCards` block cannot pick its own — send a status, not a colour.

`attentionKey` marks individual urgent cards. It follows [Attention](#attention), including app-controlled appearance and reduced motion; avoid marking every bad card.

Full (the Services module's wall):

```json
{
  "type": "statusCards",
  "source": { "kind": "stream", "event": "hosts", "path": "hosts" },
  "rowKey": "id",
  "titleKey": "ip",
  "statusKey": "status",
  "subtitleKey": "summary",
  "attentionKey": "unreachable",
  "note": { "key": "note", "label": "Notes" },
  "items": {
    "key": "services",
    "visibleRows": 2,
    "pinnedFilterLabel": "Watched services only",
    "emptyText": "No services reported"
  },
  "columns": { "default": 4, "min": 1, "max": 8 },
  "rowActions": [{ "label": "Probe", "method": "hostProbe", "argsFromRow": ["ip"] }],
  "rowDetail": [
    {
      "type": "keyValue",
      "source": { "kind": "invoke", "method": "hostInspect", "args": ["$row.ip"] },
      "rows": [{ "key": "hostname", "label": "Hostname" }]
    }
  ],
  "emptyText": "No machines yet"
}
```

### `log`

A live-tailed event. **Not** a declared stream — it does not have to be in `manifest.streams`. `startMethod` / `stopMethod` must be in `manifest.methods` when present.

| Prop | Type | Required |
|---|---|---|
| `event` | string | yes — `ctx.emit(event, payload)` from main. A string payload is a line; `{ id, data }` is filtered to the current scope's id. |
| `startMethod` | string | no — called once the block becomes visible (and again if scope/machine changes); not called while its page or drawer is off-screen |
| `stopMethod` | string | no — called when the block goes invisible or unmounts; when both `startMethod` and `stopMethod` are set, the host tracks one client per stream (`module:logs:start`/`module:logs:stop`) so a second viewer of the same stream attaches instead of restarting it, and the module's stop only runs once every viewer has released it (explicitly, or by its socket closing) |
| `argsFromScope` | string[] | no — field names off the current scope, passed to start/stop in order |

Keeps the last 2000 lines. Pause/resume is built in. A block with only `startMethod` (no `stopMethod`) has nothing to release, so it still calls straight into the module on mount/unmount exactly as before.

Full (Docker container drawer):

```json
{
  "type": "log",
  "event": "log",
  "startMethod": "logsStart",
  "stopMethod": "logsStop",
  "argsFromScope": ["id"]
}
```

### `terminal`

Opens an embedded PTY running a command built from the current scope. Placeholders `{{key}}` are filled from the row (dot-paths allowed: `{{id}}`).

| Prop | Type | Required |
|---|---|---|
| `label` | string | yes |
| `commandTemplate` | string | one of `commandTemplate` or `commandMethod` |
| `commandMethod` | string | a declared method returning `{ command, problem? }`; use instead of `commandTemplate` |
| `argsFromRow` | string[] | no — scope keys passed to `commandMethod` as positional args |

The terminal is a **shared** server PTY (every browser watching it sees the same thing), same as the Terminals page.

Minimal / full:

```json
{
  "type": "terminal",
  "label": "Exec shell",
  "commandTemplate": "docker exec -it {{id}} sh -c 'command -v bash >/dev/null && exec bash || exec sh'"
}
```

A `http://` in the template is an installer **error** (no URLs in specs). Do not put a remote script URL here.

Use `commandMethod` when a command needs server-side credentials. The app
invokes it on the server and sends the result directly to the terminal pool;
the browser does not compose it. The command is still typed into the shared
PTY, so viewers see it echoed, and its first 24 characters become the terminal
title. Stage secrets privately through
`ctx` and return a command naming that private path, rather than embedding a
password in a command line. A non-empty `problem` is shown instead of opening
the terminal. Exactly one command source is allowed.

### `actions`

A row of buttons.

| Prop | Type | Required |
|---|---|---|
| `actions` | ActionSpec[] | yes |

Full (hello details):

```json
{
  "type": "actions",
  "actions": [
    {
      "label": "Reboot target machine",
      "method": "reboot",
      "confirm": "Reboot the target machine now? Every open session and unsaved work on it will be interrupted.",
      "kind": "danger"
    }
  ]
}
```

### `form`

Fields plus one submit action. Field values are appended after `argsFromRow` / `args`, in field order. A field the user filled in is sent in its own type; one they left alone is sent as an empty string, `number` included (see [FormField](#formfield)). Set `kind: "danger"` on the submit to turn the button red and put a confirm dialog in front of it.

| Prop | Type | Required |
|---|---|---|
| `fields` | FormField[] | yes — see below |
| `submit` | ActionSpec | yes |
| `title` | string | no — a heading above the fields, worth having when a `rowDetail` stacks several forms |

#### `FormField`

Shared by `form` and `checkForm`. Every `key` is required and must be unique within the field list.

| Prop | Meaning |
|---|---|
| `input` | `"number"` \| `"text"` \| `"select"` \| `"checkbox"` \| `"password"` \| `"textarea"` \| `"file"` \| `"color"` |
| `options` | `{ value, label }[]`, `select` only |
| `optionsFrom` | A DataSource, `select` only. Normally resolves to `{ value, label }[]`; an invoke with `paged: true` returns `DataPage<FormFieldOption>` and receives `PageQuery` after its ordinary args. |
| `accept` | Browser file-picker filter, `file` only. Defaults to `.txt`. |
| `maxKb` | Maximum file size in KiB, `file` only. Defaults to `1024`. |
| `omitOnApply` | `checkForm` only. The full value is sent to the check, then an empty string is sent with the apply token. Use when the check freezes a large or sensitive value in its one-use token payload. |
| `placeholder` | Placeholder text. |
| `help` | One line under the field saying what it is for. |
| `initial` | What the field starts as. |
| `initialFromScope` | A scope key to start from (a table row's field), which wins over `initial`. |
| `initialFrom` | A DataSource the field starts from - usually the module's own stream - so a form that edits a saved setting opens showing what is saved. Read **once**, from the first value the source produces; after that the field belongs to whoever is typing in it, so later ticks leave it alone. `initialFromScope` still wins over it. |

Paged options load while the visible select is open. Search runs on the module
method; previous/next controls retain counts, audit and read/error state. The
selected value remains selected when it is outside the current options page.
Static lists with more than 20 options also gain local search. Non-paged
`optionsFrom` keeps the normal DataSource behavior: an invoke runs on visibility
and may poll when `intervalKey` is set; streams follow their emitted values.

A field the user left alone is sent as an **empty string**, whatever its `input` is - including `number`. `Number('')` is 0, and a module cannot tell that from a 0 somebody typed, so "leave it empty to keep what is there" is only implementable if empty stays empty. A `number` field that *was* filled in arrives as a number (and as `NaN` if the text was not numeric, which is worth rejecting). `checkbox` is always a boolean - it has no empty state, so a form that saves one always writes it; if that matters, say so in the field's `help` and have your check step report a change the user may not have meant. Everything else is a string. A `file` field reads the selected file as text in the browser and sends that text as the field value; it does not upload the file or send its filename. The picker shows the filename and size locally and rejects files over `maxKb`. A module using `omitOnApply` must issue its check token against the correspondingly blanked apply values, while retaining the checked content only in the token payload. `color` is a hex string with a swatch picker; **empty is meaningful** — a module is free to read that as "pick one for me", which is what the Container module's tags do. `password` only hides the typing; it travels on the same channel as everything else, so do not put one in something you then save to disk.

File field, minimal:

```json
{ "key": "contents", "label": "Text file", "input": "file" }
```

File field, full:

```json
{
  "key": "accounts",
  "label": "Account list",
  "input": "file",
  "accept": ".txt,text/plain",
  "maxKb": 1024,
  "help": "One account per line; the form sends the file's text content."
}
```

Minimal:

```json
{
  "type": "form",
  "fields": [{ "key": "watts", "label": "Power limit (W)", "input": "number" }],
  "submit": { "label": "Set", "method": "setPowerLimit", "argsFromRow": ["index"] }
}
```

Full (GPU auto cap, in the drawer of the GPU table — so the card is the row, not a number the user has to know, and the two caps start at the range that GPU reports):

```json
{
  "type": "form",
  "title": "Auto power cap for this GPU",
  "fields": [
    {
      "key": "idleCap",
      "label": "Idle cap (W)",
      "input": "number",
      "initialFromScope": "powerMin",
      "help": "Applied while the machine is not busy."
    },
    {
      "key": "runningCap",
      "label": "Running cap (W)",
      "input": "number",
      "initialFromScope": "powerMax",
      "help": "Applied while it is busy."
    }
  ],
  "submit": {
    "label": "Watch this GPU",
    "method": "autoCapSet",
    "argsFromRow": ["index"],
    "confirm": "Switch this GPU's power cap between the two values automatically?"
  }
}
```

### `checkForm`

Fields the user cannot apply until the module has looked at them and said what would happen. Use it for anything that changes more than one thing, cannot be undone, or depends on the state of the machine — creating containers, bulk actions, writing kernel limits.

| Prop | Type | Required |
|---|---|---|
| `fields` | FormField[] | yes — same shape as `form` |
| `checkMethod` | string | yes, in `manifest.methods` |
| `applyMethod` | string | yes, in `manifest.methods` |
| `title` | string | no |
| `argsFromScope` | string[] | no — scope keys passed to **both** methods, before the values |
| `checkLabel` / `applyLabel` | string | no — default `"Check"` and `"Confirm and apply"` |
| `kind` | `"default"` \| `"danger"` | no — `danger` makes apply destructive and puts a confirm dialog in front of it |

Call convention:

```
check: method(...argsFromScope, values)                    -> ModuleCheckReport
apply: method(...argsFromScope, { token, values })         -> { ok, error? }
```

`values` is **one object**, `Record<key, string | number | boolean>` — not positional args like `form`. A `ModuleCheckReport` (`@shared/check`) is `{ ok, token?, findings: { level, label, detail? }[] }`, where `level` is `pass` / `info` / `warning` / `error`.

The app only offers apply when the report says `ok` **and** carries a `token`. Editing any field throws the report away, so what runs is always what the report was read for. On the module side, `createCheckSession()` hands out tokens that last ten minutes, are good for one use, and are bound to the exact values that were checked — `session.take(token, values)` returns `null` for a token that is unknown, expired, already spent, or whose values have changed since.

Give the session a payload and the apply gets back whatever the check resolved:

```ts
// check
return { ok: true, token: session.issue(values, { targets }), findings }

// apply
const taken = session.take(token, values)
if (!taken) return { ok: false, error: 'that check has expired or the form changed - check again' }
runOn(taken.payload.targets)
```

Freezing a resolved list into the payload is the point, not an optimisation: the user read a report naming twelve containers, and acting on a thirteenth that appeared in the meantime is not what they agreed to. Re-verify only what another process can take from under you between check and apply (a host port, a name), and fail with a message that says to check again.

What the levels are for:

| Level | Use it for |
|---|---|
| `pass` | the resolved plan — "will create 12 containers `web-001…012` on `lan0`, ports 8080-8091". This is the thing the user is confirming. |
| `info` | something that will happen anyway: an image that has to be pulled, a colour chosen automatically. |
| `warning` | worth reading twice, does not block: an irreversible action, a memory total near the limit, an L2 network the host cannot reach. |
| `error` | blocks apply. |

Minimal:

```json
{
  "type": "checkForm",
  "title": "Create tag",
  "checkMethod": "tagCheck",
  "applyMethod": "tagApply",
  "fields": [{ "key": "name", "label": "Name", "input": "text" }]
}
```

Inside a `rowDetail`, `argsFromScope` is how the same pair serves both create and edit — the drawer passes the row's id, and the module tells the two apart by whether it got a leading argument:

```json
{
  "type": "checkForm",
  "title": "Edit tag",
  "checkMethod": "tagCheck",
  "applyMethod": "tagApply",
  "argsFromScope": ["id"],
  "fields": [{ "key": "name", "label": "Name", "input": "text", "initialFromScope": "name" }]
}
```

### `conditional`

Shows one of two block lists depending on resolved data — the usual "tool missing" pattern.

| Prop | Type | Required |
|---|---|---|
| `when` | `{ source, path?, op, value? }` | yes. `op`: `"exists"` \| `"eq"` \| `"gt"`. `path` is applied **after** `source` (in addition to `source.path`). |
| `blocks` | Block[] | yes — when the condition holds |
| `else` | Block[] | no — when it does not; omit to show nothing |

`exists` — value is not `null`/`undefined`. `eq` — `===` against `value`. `gt` — numeric `>` against `value`.

Full (GPU widget):

```json
{
  "type": "conditional",
  "when": { "source": { "kind": "stream", "event": "snapshot", "path": "available" }, "op": "eq", "value": true },
  "blocks": [
    {
      "type": "section",
      "title": "GPU",
      "blocks": [
        {
          "type": "stat",
          "label": "Utilization",
          "source": { "kind": "stream", "event": "snapshot", "path": "gpus.0.utilization" },
          "format": "pct"
        }
      ]
    }
  ],
  "else": [{ "type": "section", "title": "No GPU detected", "blocks": [] }]
}
```

## No URLs

Modules ship data, not remote scripts or images.

- **Spec** — any `http://` or `https://` anywhere in the JSON is an installer **error** (`spec contains a URL`).
- **Compiled main** — a URL that only appears in `.dist/main.mjs` is a **warning** (`external-url-in-code`). The user can still install a module they trust after reading the list.

Do not work around this with protocol-relative URLs or concatenating `"https:" + "//…"`. Put assets in the module folder if you truly need a file; the renderer will not fetch them either (CSP `'self'`).

## The checks the installer runs

Each row is one line in the result panel. **Error** blocks the install; **warning** requires confirming; **info** and **pass** are informational.

| Check id | Level when it fails | What it looks at |
|---|---|---|
| `archive` | error | `module.json` at the archive root or in its single top-level folder |
| `manifest` | error | valid JSON |
| `schema` | error | `manifestProblems()`: `apiVersion` 2, id, name, version, `entries.main`, no `entries.renderer`, pages/widgets/streams/methods |
| `entries` | error | the file `entries.main` names exists |
| `appVersion` | error | `minAppVersion` against the running app |
| `ui-specs` | error | every declared page/widget has `ui/pages/<id>.json` / `ui/widgets/<id>.json` |
| `ui-spec-schema` | error | those files parse and `specProblems()` is empty (including the no-URL rule and the history-stream namespace) |
| `compile` | error | esbuild bundle of the main half; only own files + `@shared/*` |
| `external-url-in-code` | warning | compiled `.dist/main.mjs` contains `http(s)://` |
| `source` | warning | a URL that is not a GitHub host (a local file you picked is trusted) |
| `version` | info or **warning** | new = info; same version = warning (reinstall); older = warning (downgrade) |
| `default` | warning | overwrites a module that shipped with the app (`modules.lock.json`) |
| `docs` | warning | missing `README.md` and/or `CHANGELOG.md` |
| `catalog-verified` | pass | exactly one fresh catalog entry binds the id, version, install URL and zip SHA-256; uploaded files cannot earn this check |
| `official-owner` | pass | no catalog entry matched, but the archive came from a repository under a first-party owner (`OFFICIAL_MODULE_OWNERS`). Provenance, not review: it says who published it, not that anyone checked this build |
| `unverified-source` | warning | not in the catalog, the hash does not match, and the source is not a first-party repository |
| `validator` | error | the archive could not be read safely at all - malformed data rejected before anything was staged |
| `tree-digest` | error | the staged folder could not be hashed, so the install would have nothing to pin its integrity record to |
| `compiled-output` | error | the bundle compiled, but could not be read back for the URL scan above |

The last three are the safety net rather than part of a normal install: they appear only when the staged copy cannot be read back, and each one stops the install where a silent pass would have installed something nobody had inspected.

After the checks pass, installing writes the folder and compiles in place. If that compile fails, the previous folder is restored — nothing the user was looking at changed, and the server is not restarted.

Archive size cap: **50 MB**. Download timeout: **5 minutes**.

## Versioning

- Use semantic versioning, independent of the app's version.
- Raise `minAppVersion` when you start using something a newer app added (a new `ctx` member, a new block type, a new block field, a new manifest field, a new icon). It is the only thing that stops your module being installed somewhere it cannot work.
- Older validators ignore fields they do not know, so a valid install can silently lack new behaviour. Set `minAppVersion` to **0.6.0** for secrets (`ctx.secretGet` and related methods, `storage.secrets`), attention (`attention`, `attentionKey`) or `commandMethod` on a `terminal` block (an older app refuses the install, reporting `commandTemplate` as missing); **0.5.0** for `storage` and the record store (**0.8.0** if `storage.config.maxKB` or `storage.hostData.maxKB` is above 512: older apps hold those writes to 512 KB whatever was granted); **0.4.0** for `ctx.streamActive` and `onConfigChange`. Missing runtime members throw, while unknown spec fields may simply do nothing.
- Set `minAppVersion` to **0.7.0** for grouped subnavigation or `detailView: "modal"`, and **0.8.0** for paged table/select sources (apps after 0.8.0 refuse a paged source below it; 0.8.0 itself does not). The 0.8.0 additions preserve `MODULE_API_VERSION = 2`.

- Keep `CHANGELOG.md` current: it is what the user reads in Settings → Modules → Details before overwriting a working module.

## Packaging

```bash
npm run modules:pack -- my-module            # writes scripts/my-module-1.0.0.zip
npm run modules:pack -- my-module /tmp/out   # somewhere else
npm run modules:pack -- ../elsewhere/my-module
npm run modules:pack -- docs/examples/hello  # -> scripts/hello-2.0.0.zip
```

The script applies the rules it can check locally before writing the archive (including `id` === folder name, `apiVersion` 2, every `ui/` spec exists, no `entries.renderer`), so a zip it produces will not be rejected for something it could have told you about first. The result has one top-level folder named after the module id, with forward slashes throughout. `.dist/` is not packed.

Developing the module in a repository of its own changes this in one way worth knowing: that repository's copy of the script fixes the archive timestamps instead of reading the clock, so the same source always packs to the same bytes and the `sha256` in a catalog entry becomes a property of the source rather than of one run. See [MODULE-REPO.md](MODULE-REPO.md) for that and for everything else the split adds — the vendored SDK, LF, CI, and why such a repository **must** have a published release before the app can install from it.

## Checklist before you publish

- [ ] `npm run typecheck` is clean (module `main/` is typechecked with the app).
- [ ] `npm run modules:pack -- <id>` reports no warnings.
- [ ] Every poller stops and every stream is killed in `dispose()`; the log says nothing about pollers the app had to stop for you.
- [ ] Nothing keeps using `ctx` after `dispose()` — no timer, no `.then()` on a command still in flight. Every detached promise has a `.catch()`, and every `await` inside one is followed by a `stopped` check.
- [ ] Every method the module registers is in `manifest.methods`, and every name in `methods` is actually registered.
- [ ] `applyPollers()` can be called repeatedly with no side effects.
- [ ] `reset()` clears every counter that came from the previous machine.
- [ ] Disable it, then uninstall it, with the target connected: the app log shows the pollers stopping, the page and cards go, and nothing new is written under `data/`.
- [ ] The page says something useful when the tool it needs is missing, instead of showing an empty table (`conditional`).
- [ ] Destructive methods are behind `confirm` and/or `kind: "danger"`.
- [ ] Every destructive `checkForm` sets `kind: "danger"`, and its check reports what would happen as a `pass` finding, not just an absence of errors.
- [ ] An apply method refuses a token it cannot spend, and says to check again rather than doing something approximate.
- [ ] Nothing is written on the target that belongs in `hostDataSet`, and neither store is written on a poller tick.
- [ ] Specs contain no URLs.
- [ ] `README.md` and `CHANGELOG.md` are current, and `version` was raised.

Two more if the module lives in [its own repository](MODULE-REPO.md):

- [ ] `npm run sdk:check` is clean — no vendored copy of the app's `shared/` or of its compiler has been edited locally.
- [ ] `npm run pack`, then `npm run pack -- --overwrite`, from a clean tree, print the **same** sha256. A hash that moves between runs is a hash the catalog cannot vouch for.

## Getting into the catalog

The in-app catalog is `registry/modules.json` on the configured update repo's `main` branch (default `FireStarsSoft/Bored-Manager`).

> **The release has to exist first.** An entry naming a download that has not been published is a broken install for everyone who reads the list, and a repository laid out as [MODULE-REPO.md](MODULE-REPO.md) describes has no working default-branch fallback to soften it.

1. Attach the zip to a GitHub release.
2. Hash **that exact file**: `sha256sum my-module-1.0.0.zip`.
3. Open a pull request adding one object to `registry/modules.json`. At present `tests/unit/server/registry-catalog.test.ts` accepts first-party modules only: an entry whose `download` is not under an owner in `OFFICIAL_MODULE_OWNERS` fails CI, and a module of another owner is installed from its release URL instead. The object looks like this:

```json
{
  "id": "my-module",
  "name": "My module",
  "description": "One sentence.",
  "author": "Your name",
  "homepage": "https://github.com/you/my-module",
  "version": "1.0.0",
  "minAppVersion": "0.1.0",
  "download": "https://github.com/you/my-module/releases/download/v1.0.0/my-module-1.0.0.zip",
  "sha256": "<hex of that zip>",
  "verifiedAt": "2026-08-14"
}
```

A maintainer reviews the module's **code** (not just the zip hash) before merge. See [MAINTENANCE.md](MAINTENANCE.md#reviewing-a-community-module). Until it is merged, installing the zip still works: the user gets the `unverified-source` warning and has to confirm.
