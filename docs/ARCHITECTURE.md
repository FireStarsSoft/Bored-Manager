# Architecture

How Bored Manager is put together, and why. For the module system specifically, see [MODULES.md](MODULES.md). For writing a module, see [MODULE-RULESET.md](MODULE-RULESET.md).

## The idea

The app batches reads from existing target tools (`/proc`, `ps`, `ss`, `ip`, `lsblk`, `df`, `dpkg`/`apt`, `nvidia-smi`, `docker`, `sensors`), diffs counters and draws the results. One executor interface has local-shell and SSH implementations; both use the same code path.

The Linux **server** serves every browser through one shared target pool. Each target has independent executors, collectors, module runtimes, history buffers, package services and terminals. Browsers choose active targets independently; adding or disconnecting a target changes the shared pool.

## Process layout

```mermaid
flowchart TB
  subgraph browsers [Browsers]
    spa["SPA: React + Zustand"]
  end
  subgraph host [Linux host]
    http["Express: static SPA + /api"]
    ws["WebSocket /ws"]
    rpc["rpc.ts: 4 JSON frames"]
    ipc["ipc.ts: services + applyPollers"]
    pool["machines.ts: shared target pool"]
    ctx["MachineContext: executor + services"]
    hostMod["modules-host.ts"]
    hist["history.ts"]
    track["services-tracker.ts"]
    auth["auth + users + sessions"]
  end
  targets["Target machines: local shell and SSH"]

  spa -->|"HTTP /api, static"| http
  spa -->|"invoke / send"| ws
  ws --> rpc
  rpc --> ipc
  ipc --> pool
  pool --> ctx
  ipc --> hostMod
  ipc --> hist
  ipc --> track
  ipc --> auth
  ctx --> targets
  ipc -->|"event push:* / module:*"| spa
```

| File | Owns |
|---|---|
| `server/index.ts` | HTTP server, `/ws` upgrade, heartbeat ping/pong every 30s, `unlock` subcommand, SIGINT/SIGTERM → `cleanClose()` |
| `server/ws-upgrade.ts` | The gate every `/ws` upgrade passes: shutting down, Host, path, origin, session - in that order, so nothing anonymous reaches the session store |
| `server/http.ts` | Express app: CSP, session cookie `bm.sid`, static `out/renderer/`, SPA fallback, `/api` router |
| `server/rpc.ts` | The four JSON frames, per-socket `activeTab` / `username` / `sessionId`, broadcast |
| `server/ipc.ts` | RPC wiring and `applyPollers()` — the single place that decides what runs for each target |
| `server/machines.ts` | The shared `MachinePool`; each `MachineContext` owns one manager, core collectors, package service and history buffer |
| `server/connection.ts` | One target's `ConnectionManager`: connect, disconnect, `exec` / `execSudo` / `stream` / `streamSudo` |
| `server/executors/local.ts`, `ssh.ts` | The two implementations. `ssh.ts` is imported lazily so a broken native binding can only affect a connect attempt, never startup |
| `server/session-registry.ts` | Process-wide safety net for resources that have to be released on close; per-machine teardown happens before pool removal |
| `server/services/*` | The app's own collectors and services (see below) |
| `server/auth.ts` | Login, logout, lockout, session gate on `/api` |
| `modules/<id>/main/` | A module's main half, compiled at runtime to `modules/<id>/.dist/main.mjs` |
| `modules/<id>/ui/` | A module's page and widget JSON specs |
| `src/` | The renderer: React, Tailwind, Radix, recharts, react-grid-layout, xterm.js |
| `src/modules/` | `BlockRenderer` + binding: every module page is built from specs, not from React the module shipped |
| `shared/` | Types and pure helpers used by the server **and** by modules |

## What the app itself collects

| Service | Reads | Emits |
|---|---|---|
| `services/metrics.ts` | `/proc/stat`, `/proc/meminfo`, `/proc/net/dev`, `/proc/diskstats`, `/proc/uptime`, `/proc/loadavg`, `hostname` | the `system` snapshot: CPU per core, memory, machine-wide network and disk rates, load, uptime |
| `services/top.ts` | `ps` and `/proc/PID/stat`, and optionally `/proc/PID/io` and `ss` | the busiest processes per resource, for the Overview cards |
| `services/services-tracker.ts` | Node's own CPU/RSS, `ps` for live children, poller tick timings | the `services` snapshot: what Bored Manager itself is running |
| `services/packages.ts` | `dpkg`/`apt`, `dnf`, `pacman` | installed and upgradable packages, and streamed action output |
| `services/terminals.ts` | a PTY on the target | the Terminals page — shared by every browser |
| `services/history.ts` | — | writes the metrics streams to `data/metrics/` |
| `services/updater.ts` | a GitHub zip / URL / uploaded file | the in-app app update |
| `services/modules-host.ts` | `modules/*` | discovery, integrity, compile, activation, `modules:specs` |
| `services/module-installer.ts` | a module zip | installing, updating, removing and reloading modules |
| `services/module-storage.ts`, `services/module-secrets.ts` | `data/module-data/`, `data/secret.key` | what each module was granted and what it is using, and the credentials it keeps — one `secrets/store.json` per module, values encrypted with the install's key. Both are reached through `ctx` inside the server; **no RPC channel carries a secret**, and the only thing that crosses the socket is the count in `modules:storage` |
| `services/registry.ts` | `registry/modules.json` on the update repo | the community catalog (cached 24h in `data/registry-cache.json`) |
| `services/official-modules.ts` | — | merges the built-in first-party list with the catalog into the one list Settings offers. Pure: `repo` is where to look, `reviewed` is what somebody checked, and only the second can earn an install verification |
| `services/module-updates.ts` | `api.github.com/repos/<repo>/releases/latest` | what each module repository has released (cached 6h in `data/module-updates-cache.json`). Reached only by Check for updates, three requests at a time, and stops asking when GitHub reports its limit spent |
| `services/users.ts` | `data/users/users.json` | accounts (`bored-admin` is created on first boot) |

Everything else — the process table, network detail, disk detail, sensors, GPU, containers, the agent fleet (`service-fleet`), BMC, OpenWRT — lives in a module. The app ships none of them: all nine are first-party but developed and released outside this repository, and arrive by being installed. Eight are offered in Settings out of the box; `service-fleet` is first-party but unlisted, and is installed by typing its repository name.

## WebSocket RPC

Endpoint: `ws://<host>:<port>/ws`. Heartbeat ping/pong every **30s**. The browser reconnects with backoff 1→5s.

Four JSON frames:

| Direction | Shape |
|---|---|
| Client → server, needs a reply | `{ "kind": "invoke", "id": number, "channel": string, "args": unknown[] }` |
| Server → client, the reply | `{ "kind": "result", "id": number, "value": unknown }` or `{ "kind": "error", "id": number, "message": string }` |
| Client → server, fire and forget | `{ "kind": "send", "channel": string, "args": unknown[] }` — `ui:activeTab`, `term:write`, `term:resize` |
| Server → client, push | `{ "kind": "event", "channel": string, "payload": unknown }` |

A restart is the case the client is built around, and it is a noisy one: every interval-polled block, the history chart and whatever the Settings tab is watching all fail within the same second, and again on every reconnect attempt. So a frame written while the socket is down waits in an outbox for the reconnect that is already scheduled rather than dialling one of its own, and `isTransportNoise()` keeps `SERVER_SHUTTING_DOWN`, `UNAUTHORIZED` and a dropped socket out of the toasts while the connection is not up - the reconnect banner says it once. `store.noticeError()` is the single place that decides; a catch block calls it instead of `showNotice`.

Handovers are the other case. A socket only ever answers for itself (`this.socket !== socket` guards its own handlers, and `disconnect()` detaches them before closing), because closing one connection and opening the next happen in the same turn while the first one's close event arrives after both - and a second `connect()` is handed the waiter the first is already holding rather than replacing it. Switching the login on is the same handover deliberately: the server closes the caller's socket with 4401 the moment the setting lands, so the store's `reauthPending` flag marks that close as one this browser asked for, and `adoptSession()` brings up the socket that replaces it instead of `requireLogin()` tearing the page down.

Inbound frames and the per-socket queue are capped at 16 MiB (`RPC_LIMITS.maxPayload` and `maxQueuedBytes`). That leaves room for a checked form whose `file` field allows a 4 MiB text bundle (`maxKb: 4096`; the default is 1 MiB) together with a populated paste fallback, including JSON escaping of line breaks. The app sets no ceiling on `maxKb`, so a module must still validate the size itself before processing the text. Outbound results retain an 8 MiB per-message cap so a visibility-gated thousand-row table can return in one reply. Queue length and request rate remain bounded separately. Those limits live in `server/rpc.ts`.

When auth is on, an expired session closes the socket with code **4401** - including at the upgrade itself, which completes the handshake purely so it can close with that code: a browser is told nothing about a handshake that never completed, so a raw 401 there is indistinguishable from a dropped cable and the page reconnects for ever. The reason follows the session cookie (`session expired` when one was presented, `login required` when there was none), because once the record is gone the username is null either way. HTTP 401 is the matching status on `/api/*`.

The surface is typed once in `src/lib/api.ts` and implemented by `src/lib/ws-api.ts`. Adding a module never means adding a channel by hand: `ctx.handle` registers under `module:<id>:invoke:<method>` and the host removes it again when the module is switched off.

### Channels

**Invoke** (request/response):

| Channel | Purpose |
|---|---|
| `conn:connect` / `conn:reconnect` | add a local/SSH target to the shared pool, or reconnect saved credentials server-side |
| `conn:disconnect(machineId)` / `conn:status` | remove one target / list every connected target |
| `conn:list` / `conn:delete` | saved SSH hosts for **this** user. There is deliberately no channel that reads one back: a saved password only ever leaves the server as part of a `conn:reconnect` the server itself builds |
| `metrics:history(machineId)` | latest `system` / `top` / `services` plus each module's snapshots for one target |
| `metrics:refreshSlow(machineId, target)` | take one slow reading now (`df`, `lsblk`, Docker df, …) |
| `history:query` / `history:stats` / `history:flush` / `history:purge` / `history:folder` | metrics on disk; `folder` returns the path string |
| `packages:overview` / `packages:search` / `packages:action` / `packages:cancel` / `packages:state` | the Packages page; `machineId` is the first argument |
| `term:create(machineId, …)` / `term:list` / `term:buffer` / `term:dispose` | terminals, tagged with their target |
| `term:createForModule(machineId, moduleId, method, args, …)` | opens a PTY whose command line a module composed on the server, from `commandMethod` on a `terminal` block. The command does not pass through the browser, which is the whole point: it is how a module opens a session with a credential behind it - IPMI Serial-over-LAN - by staging the secret itself and answering with a command that names only a path |
| `settings:get` / `settings:patch` / `settings:set` | the settings document. `patch` is what the UI uses: it names only what changed and the server merges it into what is in force, so two browsers changing different things cannot undo each other. `set` replaces the whole document and is what the facade still exposes for a caller that genuinely has one; nothing in the UI uses it, because a whole-document write from a browser is how a stale copy overwrites somebody else's change. Either way every client is told through `push:settings`. Changing `server.port` / `server.host` needs a restart |
| `auth:users` / `auth:createUser` / `auth:deleteUser` / `auth:setPassword` / `auth:setEnabled` | accounts; enabling auth requires `bored-admin` to already have a password |
| `modules:list` / `modules:enabledIds` / `modules:specs` | installed modules and their UI specs. The list carries no file contents: it is pushed to every browser whenever any module changes. `modules:enabledIds` is diagnostics-only - the renderer derives the same set from `modules:list` and never calls it |
| `modules:docs(id)` | one module's own `README.md` / `CHANGELOG.md`, read when its Details dialog opens |
| `modules:setEnabled` / `modules:verify` / `modules:reload` | toggle, re-hash, recompile+reimport without restarting |
| `modules:installState` / `modules:checkUrl` / `modules:install` / `modules:uninstall` / `modules:cancel` | the install pipeline. `ModuleInstallState.log` is one running transcript of the whole operation - appended to across every phase and capped at the last 400 lines, rather than replaced per phase - because what makes it worth showing is the sequence, not whichever step happens to be running when someone looks. `checkUrl` takes an optional second argument, and `moduleId` in the pushed state carries it back: it is which row Settings anchors the progress panel under, overwritten by the staged manifest's own id the moment that can be read. Placement only - what gets installed is decided by that manifest and the one-use confirmation token |
| `modules:recover` / `modules:discardTransaction(transactionId)` | an install/uninstall that was interrupted and could not be rolled back: retry the recovery, or give up on that one journal so the rest can run again |
| `modules:catalog` / `modules:catalogRefresh` | community catalog (cache / force refetch) |
| `modules:directory` / `modules:updatesRefresh` | every module the app can offer: the built-in first-party list (`OFFICIAL_MODULES` in `shared/modules.ts`) merged with the catalog, each row carrying what its own repository last said about its releases. `directory` reads only the two server-side caches, so opening Settings costs no GitHub API budget; `updatesRefresh` is the one thing that asks `api.github.com`, and only a user pressing Check for updates reaches it. Which version is installed is read when the answer is assembled rather than cached, so a module installed a second ago is already up to date |
| `modules:storage` / `modules:clearStorage(id)` | what each installed module was granted and what it is using, and dropping one module's record sets. Both answer with the whole picture rather than the one module that changed, so Settings never has to merge a partial reply into a list it is already showing. Usage is walked on demand rather than read from `data/module-data/usage.json`: that ledger is a cache for the first paint, and a figure the user is about to act on has to be the real one |
| `update:state` / `update:check` / `update:checkRepo` / `update:cancel` / `update:apply` / `update:consumeResult` | in-app app update |
| `app:info` / `app:restart` / `app:ping` | version + restart the server process. `app:ping` is diagnostics-only - no renderer code calls it |
| `module:logs:start` / `module:logs:stop` | one `log` block's stream, held by every browser watching it rather than by whoever asked first. A block that names both a `startMethod` and a `stopMethod` routes through these instead of invoking the module directly (`LogBlock.tsx`): the first watcher starts the stream, the last one to let go stops it, and a socket that closes without stopping - a shut tab, a crash, a lost network - drops its hold with it. Two browsers on the same log therefore attach to the one stream instead of restarting it under each other |
| `module:<id>:invoke:<method>` | a module method registered with `ctx.handle` |

**Send** (no reply): `ui:activeMachine`, `ui:activeTab`, `term:write`, `term:resize`.

**Events** (server → every client, unless noted):

| Channel | Payload |
|---|---|
| `push:hello` | `{ version, buildTime, settingsVersion, now }`, once per socket right as it opens — `now` is this server's own `Date.now()` at that instant. See "The clock" below. The store also compares `version` against the bundle's own `__APP_VERSION__`: a mismatch means this tab predates an update or restart the server has already picked up, and it reloads itself at once, or - if a terminal block is open, the one piece of state a reload would actually lose - leaves a persistent "Reload this tab to match it" toast instead. |
| `push:settings` | the settings document after any write, so no browser keeps a stale copy to overwrite it with |
| `push:conn-status` | the pool after a change, so coalescing cannot lose a transition. Sent per socket, not broadcast: with a login required a client is only told about machines it may use |
| `push:conn-lost` | `{ machineId }` when one SSH session drops, to that machine's account only - the id is `user@host`, deliberately without the port: two ports on the same host are the same machine, so dialling a second port replaces the live connection (the connect form warns when that is about to happen) |
| `push:system` / `push:top` | `{ machineId, data }` from one target; each browser ignores machines it is not viewing. Everything machine-scoped goes through `sendToMachine`, which narrows the audience to the account that opened that machine - `activeMachine` is set by the browser and says what it is showing, never what it may see |
| `push:services` | global cost of the Bored Manager process |
| `packages:log` / `packages:state` | live apt/dnf/pacman output |
| `term:data` / `term:exit` | terminal I/O, sent to every socket of the account that opened the shell. Output is coalesced on a 16 ms leading edge (first chunk after a quiet moment goes at once, the rest of the window rides along in one event, flushed early at 128 KiB): a PTY hands over a chunk per read, and one event each would fill the 64-frame outbound queue on any noisy command. `term:buffer` closes the open window before answering and reports the sequence number its text reaches; every `term:data` carries that same counter, so a view that subscribes and asks for the replay in the same breath can drop the events the replay already held - a reply is written straight to the socket while an event waits in a queue behind an authorization check, so the two do not arrive in a fixed order |
| `push:update` / `push:modules` / `push:modules-list` | updater / installer progress and the installed-module list |
| `push:module-notices` | the notice backlog, sent once per socket as it opens - what modules said while that browser was not connected. Its own event rather than a burst of `push:module-notice`, so arriving does not fire a row of toasts for things that already happened. Held in memory only (`MODULE_NOTICE_HISTORY`): these describe what is true now, and a module re-announces anything still true after a restart |
| `push:module-notice` | one module's `ctx.notify` - `{ moduleId, key, level, title, body?, t }`, sent to every browser rather than only the ones showing that module, because the point of a notice is reaching somebody who is looking at something else. Rate-limited server-side before it is sent at all (one per key per minute, ten per module per five minutes: see `module-notices.ts`), since the obvious place for a module to call it is inside a poller |
| `push:update-result` | what `update.sh` wrote to `data/update-result.json`, once per socket right as it opens - kept in memory and sent to every browser that connects (not just whichever one asks first) until one of them acknowledges it with `update:consumeResult` |
| `module:<id>:event:<event>` | `{ machineId, data }` from one machine's module instance. A stream the manifest declares `latest` is replaceable (the renderer keeps one value for it, so a snapshot queued behind a newer one is data nothing reads); a `series` sample and an undeclared event - what a `log` block tails - are every frame. A module whose `detailMode` answers are all `'tab'` collects only while one of its own surfaces is open, so its `latest` snapshots - and only those, a `series` ring being the browser's own and never re-sent - go only to the sockets showing it, and opening a surface is answered with that module's `snapshots()` first (`ui:activeTab` in ipc.ts). See `ModulesHost.emitDelivery` |

### HTTP (outside the socket)

Static files and the SPA are always served (the login form is part of the SPA). With auth on, every `/api/*` except `/api/auth/*` needs a valid session.

| Method | Path |
|---|---|
| POST | `/api/auth/login`, `/api/auth/logout` |
| GET | `/api/auth/status` |
| GET | `/api/settings/export` |
| POST | `/api/settings/import` |
| POST | `/api/modules/check-file` |
| POST | `/api/update/check-file` |

## Many clients, many connections

Each WebSocket has its own `activeMachine` and `activeTab`. `RpcRouter.activeTabsByMachine()` groups visible pages by target. A collector in `detailPolling` mode `tab` runs only while at least one client is viewing that tab **on that machine**; activity on another target cannot wake it. Every enabled module gets an isolated main instance and context per connected machine.

`push:conn-status` carries the complete shared pool after every add, reconnect, disconnect or loss. The renderer stores only its active selection and session reconnect list in `sessionStorage`; no credential is written there. Saved SSH credentials remain **per user** on the server (`data/users/<username>/connections.json`) and `conn:reconnect` consumes them without returning secrets to the browser. With auth off, everything belongs to `bored-admin`.

A restart empties the pool, so `ipc.ts` also keeps `data/users/<username>/last-machines.json` - no secret, just enough to redial a target: `local`, or an SSH host/port/username to look back up in `connections.json`. `connectTarget` records it on every successful connect and `conn:disconnect` removes it, so it always reflects what was actually live, whether or not `settings.server.reconnectOnStart` (off by default) is on. That setting only reads `bored-admin`'s list - boot opens no session to attribute it to otherwise - and redials local unconditionally, an SSH entry only where a password was saved; anything else is skipped and logged rather than guessed. The renderer's own `sessionMachines` (a browser tab's memory of what it had open, independent of the server's list) surfaces the same "this session" reconnect affordance on the Connect screen as the sidebar switcher already offered once a machine was up, via the shared `useReconnectSessionMachine` hook (`src/lib/session-reconnect.ts`).

Terminals belong to a machine, not to a browser tab. `term:list` includes `machineId`; changing the active machine filters the visible terminal set while the other PTYs continue running. Disconnecting that machine disposes only its terminals.

## Users, session, lockout

- Auth is **off** by default. Every client then acts as `bored-admin`.
- With auth **on**, a machine belongs to the account that connected it (`MachineContext.owner`, set once - reconnecting never transfers it). `mayReach()` in `ipc.ts` is the single gate: `conn:status` and `push:conn-status` are sent per socket rather than broadcast, `requireMachine()` answers another account's machine exactly like one that is not connected, and every module method is checked against the machine id it names. A terminal is scoped the same way by `TerminalService`, and its id is random rather than sequential because the id *is* the capability to write into that shell. `bored-admin` reaches everything; `auth:createUser` / `deleteUser` / `setEnabled` and changing another account's password are its alone.
- Cookie `bm.sid`, HttpOnly, SameSite=Lax, secret from `data/secret.key`, store `data/sessions/`. Rolling idle: `auth.sessionIdle` default `{ value: 0, unit: "hour" }` means no expiry.
- On the socket, `createSocketAuthorizer()` (auth.ts) is the equivalent of `requireSession` plus `rolling`, and it runs for **every** inbound frame and every batch of outbound events - so both halves are approximate on purpose. A session read is reused for up to `SESSION_READ_MAX_AGE_MS` (2 s) via `SessionController.getCached`, and the deadline is rewritten at most once per `touchIntervalMs()` - a tenth of the deadline **that session actually carries**, clamped to 1-60 s, or **0** (never) when nothing expires. That deadline is `sessionDeadlineMs()`: the `originalMaxAge` written into the session at login, or failing that the `ttl` the store was built with at startup. It is deliberately not `auth.sessionIdle`, which can be changed while the server runs while neither of the two things enforcing it can - reading the current setting would roll a deadline that is not the one about to expire. The file store answers a read with a `readFile` and a touch with a read *plus* an atomic rewrite, so done literally that is disk I/O per metrics tick and an fsync per keystroke. What stays exact: anything revoked through `SessionController` (`revokeSession`/`revokeUsername` drop the cached read), a socket claiming a username its stored session does not have (which revokes rather than only refusing), and a password change - `sessionIsCurrent()` re-checks the accounts on every call, and that file is cached against its own inode/size/mtime, taken both before and after the read so a save that lands mid-read is never masked, and an edit made on the host is picked up on the next check.
- Lockout is per username and per client address: `data/auth-lock.json`. After `auth.maxFailures` (default **5**) wrong passwords, that account or address returns HTTP 423 until `./bored-manager unlock` (or `node out/server/unlock.mjs`, a standalone entry so clearing a lockout does not have to load the whole server) on the host. Unlock clears every counter.
- Passwords are scrypt hashes in `data/users/users.json` (`version: 2`). Deleting a user deletes `data/users/<username>/` as well. `bored-admin` cannot be deleted.

The app serves **plain HTTP**. Use it on a trusted LAN, or put TLS in front of it.

## Batching: one command per tick

Over SSH, a roundtrip costs far more than the command itself. So each collector builds **one** shell command per tick with `===NAME===` marker lines between the parts, and `splitSections()` (in `shared/shell.ts`) splits the output back into named sections:

```sh
echo '===STAT==='; cat /proc/stat; echo '===MEM==='; cat /proc/meminfo; ...
```

Two consequences worth knowing:

- Disabling a collector does not just hide a card, it **shortens the command**. Nothing is read that nobody looks at.
- A section can be conditional inside the same roundtrip. The Network module appends its inventory probes only when the cached copy has expired; the Sensors module runs its sysfs fallback only when `sensors` printed nothing.

## Two speeds per category

What changes every second and what changes every few minutes are collected on separate intervals:

| Fast (1–5s) | Slow (30s–30min, or manual) |
|---|---|
| CPU, memory, network and disk rates, sensors, GPU, containers, per-process counters, visible BMC tables | mount usage and inodes (`df`), the block device list (`lsblk`), Docker disk usage (`docker system df`), interface addresses / MTU / link speed / gateway / DNS, BMC power sweep, service-fleet SSH sweep |

An installed module picks its own two keys the same way, through `manifest.fastInterval` / `slowInterval`; Settings synthesizes an Intervals group for one the app has no hand-written description for.

Slow sections show how long ago they were read and carry a refresh button (`metrics:refreshSlow`). Starting a stopped poller or changing its interval ticks immediately; starting one again with the same interval is a no-op. Modules with slow pollers also remember their applied configuration so unrelated settings do not re-run `df`, `docker system df`, or a remote sweep.

## Rates come from counter diffs

Nothing on a Linux target reports a rate; everything reports a monotonic counter. Every rate in the app is `(now - before) / seconds`, which means:

- the first tick after connecting produces no rates (there is nothing to diff against);
- `reset()` on connect and disconnect is not optional — a counter from a different machine would produce a nonsense spike;
- a counter that wrapped or a device that disappeared is clamped at 0 rather than shown as negative;
- `seconds` itself comes from `performance.now()` (a monotonic clock local to this server process), not `Date.now()` — an admin stepping this server's own wall clock (`date -s`, an NTP correction) must not turn one tick's byte delta into a thousand-fold rate spike. See "The clock" below for the equivalent concern on the browser side.

## The clock

Two clocks are in play, and neither is trusted to agree with the other: this server's `Date.now()`, and each browser's. A few rules keep that from surfacing as wrong numbers:

- **Every sample is stamped by the server**, never the browser — `t` on a `SystemSnapshot`, a module's stream point, a history point, is always this server's `Date.now()` at the moment it was taken.
- **A live ring is windowed relative to its own newest sample**, not the browser's `Date.now()` (`pruneByAge` in `src/lib/utils.ts`, `useWindowedSeries` in `src/lib/history.ts`) — otherwise a browser clock running a few minutes off from the server's would blank a chart (too far "ahead") or never age anything out of it (too far "behind"), independent of whether the data itself is stale.
- **`history:query` takes a `windowSec`, not a `fromMs`/`toMs`** — the server computes `to = Date.now()` itself, so the query window is anchored to the same clock the stored samples are.
- **The browser learns the gap to the server's clock** from `push:hello`'s `now` field (`src/lib/clock.ts`'s `setServerOffset`); anything computed from a server-issued timestamp against "now" — an "`Ns ago`" age, a `duration`/`time`/`datetime` `ValueFormat` — reads through `src/lib/clock.ts`'s `now()` instead of `Date.now()` directly, so it stays correct even when the two clocks disagree.
- **A module never pre-formats a timestamp itself** — see the `ValueFormat` note on `time`/`datetime` in `docs/MODULE-RULESET.md`. Formatting server-side bakes in this machine's locale/timezone, not the viewer's.

## The polling decision

`applyPollers()` in `ipc.ts` is the only place that starts or stops the **core** collectors. It runs on pool changes, machine/tab selection, settings changes and socket close, and it is idempotent:

```
applyPollers()
├─ group active tabs by machine
├─ for each connected machine
│  ├─ configure its collectors from the shared settings
│  ├─ derive desired state; start/keep/stop system and top independently
│  └─ configure its fixed history buffer
├─ modulesHost.configure(settings, tabsByMachine) + apply()
│  └─ per enabled module × machine: activate/deactivate and applyPollers()
└─ start/keep the app-wide services poller only while the pool is non-empty
```

The `core:services` poller is **not** gated by a tab — it reports on the app's own upkeep whether or not anyone is looking at the Overview card. A module's `applyPollers()` is called with the same guarantees, which is why it has to re-derive its intervals from `ctx` rather than remember them.

For a module in `detailPolling: "tab"` mode, `ctx.tabActive` means either one of its pages is open or one of its enabled Overview widgets is visible on that machine. `ctx.streamActive(event)` narrows that to the surfaces which actually read that stream, worked out from the module's own spec files - what lets Disk run its per-process I/O sweep for the Devices page without running it for the File systems card beside it. GPU, Sensors and Container default to `"always"` to preserve continuous history, but can opt into this mode in Settings; the GPU auto-cap watcher and all slow monitoring sweeps remain independent. A browser hidden for 30 seconds advertises no active tab until it becomes visible again.

GPU metrics are the one fast collector implemented as a long-running target stream: `nvidia-smi -lms` keeps NVML initialised while a bounded per-sample query updates compute processes. Stream startup/exit retries with backoff; three consecutive failures switch that connection to the older per-tick command path. The module kills the stream whenever its interval changes, its tab-gated surface disappears, the target disconnects, or the module is disabled.

## Modules at runtime

A module is a folder, not code compiled into the app's bundle.

1. `modules-host` reads every `modules/<id>/module.json` from disk.
2. The first time a module activates, esbuild bundles `entries.main` to `modules/<id>/.dist/main.mjs` (only `@shared/*` and the module's own files are allowed — see [MODULE-RULESET.md](MODULE-RULESET.md)). The build is keyed on the hash of the module folder, which the integrity check has just computed anyway, plus the digest of the bundle it produced, so re-activating an unchanged module does not run esbuild again — while a `.dist/main.mjs` replaced behind the app's back is rebuilt rather than imported (`.dist` is build output and deliberately outside the integrity hash). **Reload** drops that record and rebuilds regardless.
3. The host `import()`s that file with `?v=<sha256 of the bundle>` and calls its `activate` once per connected machine. One evaluation of the code serves every machine: a per-machine namespace meant a copy of the module for each connection that ESM can never release, and the parameter being the bundle's own digest means a rebuild producing identical bytes reuses what is already loaded. Per-machine state belongs in `activate`'s closure — see [MODULE-RULESET.md](MODULE-RULESET.md#where-per-machine-state-goes).
4. `modules:specs` sends each enabled module's `ui/pages/*.json` and `ui/widgets/*.json` to the renderer, parsed and validated once per version of those files rather than per asking browser.

The renderer never executes module code. `src/modules/BlockRenderer.tsx` walks the spec; `src/modules/binding.ts` resolves each `DataSource`:

| `kind` | Reads |
|---|---|
| `stream` | the module bus (`ctx.emit` of a declared stream) |
| `invoke` | `module:<id>:invoke:<method>`, re-polled while the block is visible if `intervalKey` is set |
| `history` | downsampled points from `data/metrics/`, with the module's `liveEvent` stream appended live between refetches |
| `core` | the app's own `system`, `top`, or `services` snapshot |

Paged tables and dynamic selects use an invoke source with `paged: true`.
`src/modules/paged-source.ts` appends a `PageQuery`, validates the `DataPage`
reply and handles visibility, polling, query changes and stale/error state.
Filtering and sorting happen in the module method; the renderer does not fetch
the entire dataset first. See the [SDK contract](MODULE-RULESET.md#datasource).

Two of the block shapes are the app's rather than the spec's, and a module only names which one it wants. A `subnav` item that carries `items` instead of `blocks` is a **group**: it expands in the rail the way the sidebar expands a module into its pages, one level deep, and selection stays a leaf id throughout - the pane, the `initial` and the fallback all read the flattened leaf list, so a rail whose first entry is a group still opens on something. And `table`/`statusCards` take `detailView: "modal"` to open a clicked row nearly full-screen over a dimmed page instead of in the right-hand drawer, for a detail that is a page in its own right. Neither lets a spec reach the width, the scrim or the timing: the same division that keeps `attention` the app's to draw.

There is deliberately no fifth kind for a secret. `ctx.secretGet` is a main-process call and its answer stays there: a spec cannot bind to one, and nothing pushes one down the socket. A module that wants its own settings page to show whether a credential is set binds to a `snapshots()` field it filled from `ctx.secretList()`, which carries keys and timestamps and never values.

## Services tracker: measured vs estimated

`services-tracker.ts` answers "what is Bored Manager costing":

| Kind | CPU / RAM | What it is |
|---|---|---|
| `self` | **measured** — Node `process.cpuUsage()` delta and `rss` | the server process |
| `stream` / `shell` with a local `pid` | **measured** — one `ps -o pid=,pcpu=,rss=` for every live child | a `docker logs -f`, a PTY, … |
| `stream` / `shell` over SSH | no local pid, so no CPU/RAM | the command is on the other machine |
| `poller` | **not** a real CPU reading | the command lives a few milliseconds; `ps` cannot sample it |

That `ps` always runs on the server's own host, whatever machine is connected — the pids are this process's own children, so nowhere else can answer for them. An entry is retired only when the kernel says the process is gone (`process.kill(pid, 0)` → `ESRCH`), never because one sweep printed no row for it: a sweep that times out or cannot run leaves the list intact, just without a reading for that tick.

For a poller the UI shows `estCostPct` = `lastTickMs / intervalMs * 100`, labelled as an **estimate**: how much of that poller's own budget the last tick used, not a share of the machine. A poller ages out of the snapshot once it has gone quiet for longer than two of its own intervals, or one interval plus twice its last tick — whichever is longer, since a tick is only reported once it finishes and a sweep slower than its own interval is not a sweep that stopped.

The reduced history stream is named `services`: `{ t, cpu, mem, count }`.

## State in the renderer

| Store | Holds |
|---|---|
| `src/state/store.ts` (Zustand) | Shared machine list, this tab's `activeMachineId`, settings, active page, installed modules, and the active machine's core rings/terminals/notices |
| `src/lib/module-bus.ts` (Zustand) | Every module's snapshots, keyed `<moduleId>:<event>` |

Keeping module data out of the app store is what makes a module removable: nothing in the core references `s.gpu` any more, and a module that is off simply stops being written to.

## Charts

`src/components/charts.tsx` has two components over recharts:

| | `Sparkline` | `DetailChart` |
|---|---|---|
| Used by | Overview cards (and compact widgets) | detail pages |
| Value ticks | 3 | 4 |
| Time ticks | 3 | 5 |

Both label the time axis (clock time, with seconds for ranges up to 10 minutes) and the value axis in the unit being measured, and both draw a reference grid in **both** directions.

Data comes from `useWindowedSeries` in `src/lib/history.ts`. The core `system` stream has a real live buffer: ranges up to 10 minutes are served straight from it. A module's own `history` source has no such buffer under its archive stream name, so it queries the server (`history:query`) at every window — its 30-minute RAM ring answers a 60-second window as fast as a longer one — with the module's `liveEvent` stream appended so the chart still moves between refetches. A `stream`-kind chart (the module's own live ring, capped at `LIVE_WINDOW_SEC`) is cut down to the requested window the same way.

A widget spec that omits `window` inherits the Overview's history window. A page chart that omits `window` inherits the page's window picker.

## History on disk

```
data/metrics/<local | user@host>/<stream>-<YYYYMMDDHH>.jsonl
data/metrics/_app/services-<YYYYMMDDHH>.jsonl
```

NDJSON, one reduced sample per line, one file per stream per hour. Every machine context writes its own `system` and module streams. The app-wide `services` stream lives under `_app`, because it measures the one server process rather than a target.

- Samples are buffered in RAM and appended **once every five minutes** in a single append (plus on quit, on disconnect, and before clearing). A hard crash loses at most one batch.
- A 30-minute RAM ring answers short ranges without touching the disk.
- At every write, files older than the retention are deleted, and if the folder exceeds its cap the oldest hours go until it is under again.
- Old data is read line by line and averaged down to ~600 points before it reaches the renderer, so a 24-hour chart never loads a whole file.

## Clean close

Everything the app creates on a target is registered somewhere that gets disposed. Disconnecting one machine stops only its pollers, package action, module instances, history timer and terminals, then closes its executor. `cleanClose()` repeats that teardown for every pool entry, flushes `_app`, drains the process-wide registry with a 5-second budget and closes all remaining executors. Nothing is left running on any target.
