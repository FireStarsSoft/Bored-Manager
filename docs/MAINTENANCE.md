# Maintenance

The schema versions that need care, what to test before a release, reviewing a community module, and reading the logs when something goes wrong.

**The release procedure itself lives in [RELEASE.md](RELEASE.md)** — prerequisites, then every step in order for the app, a module, an agent or package series, and the catalog. This file is what to know *around* that procedure; it is deliberately not a second copy of it.

## Release checklist

Moved to **[RELEASE.md](RELEASE.md)**, which covers the app, modules, the agent
and package sub-releases, the catalog, verification and rollback in one
sequence. Two things that used to live in this list stayed here because they are
about knowing rather than doing:

- **[Schema versions](#schema-versions)** — which numbers to bump, and what a
  bump costs. `MODULE_API_VERSION` is the expensive one: it forces every module
  repository to re-release.
- **[Keeping the two required-file lists in step](#keeping-the-two-required-file-lists-in-step)**
  — `REQUIRED_ENTRIES` and `REQUIRED_UPDATE_ENTRIES`. Getting one without the
  other produces an archive that packages cleanly and then refuses to install.

## What to test before releasing

Not exhaustive — the things that break quietly:

| Area | Check |
|---|---|
| First run | Delete `data/`, start: density is auto-detected, the sidebar has only Overview, Packages, Terminals and Settings, the Overview still shows CPU/memory/network/disk with top consumers, and Settings → Modules lists the **eight** listed first-party repositories without being told and offers an install for each. Services is not among them by design; typing `FireStarsSoft/Bored-Manager-Services` installs it with an `official` badge and no unknown-source dialog |
| Auth off / on | With auth off, the UI is usable with no login. Enable it (after setting `bored-admin`'s password): `/api/*` is 401 until login; lockout after 5 failures; `./bored-manager unlock` clears it |
| Enable / disable | Toggle each module: its page and cards appear and disappear at once, and `data/app.log` shows no poller left behind |
| Reload | Edit a module file, press Reload: the new spec/main runs, no server restart |
| Install | Pack a module, install it from file, from a URL, and from the catalog: its widget appears, can be dragged, and its position survives a restart |
| Update a module | Install a higher, an equal and a lower version: info / warning / warning, and the confirmation dialog names the right one |
| Unverified module | A zip whose sha256 is not in the catalog: the "Unverified module" dialog; the same bytes as a catalog entry: `catalog-verified`, no extra dialog |
| Broken module | Install one that does not compile, or that imports `fs`: the compile check errors, the previous folder is restored |
| Integrity | Edit a file in a module folder, press Verify: "files modified" |
| App update with modules | Update over an install that has a custom module: the module is still there afterwards |
| Charts | 30s and 24h, on an Overview card and a detail page: axis labels are clear of the plot, the grid is visible in both directions |
| Sudo and no sudo | Connect without a sudo password: per-process network and disk figures degrade with a stated reason instead of showing nothing |
| Missing tools | A target with no `nvidia-smi`, no `docker`, no `lm-sensors`: each page says what is missing |
| Clean close | Stop the server while a container log stream and a terminal are open: nothing is left running on the target |
| Many clients | Two browsers: connect from A, B follows; a `tab` collector runs while either has the page open |

## Schema versions

Six numbers version an interface, and each has its own rule.

### `SETTINGS_VERSION` (`shared/types.ts`) — **7**

Bump when an existing field **changes shape**, not when one is added — a new field is filled from the defaults automatically.

The conversion goes in `normalizeAppSettings()` in `shared/app-settings.ts`:

- read the old field from the raw object (typed through a `LegacySettings` interface, not `any`);
- write the new shape;
- keep the old branch guarded by the version, so a file two versions old still converts.

`loadSettings()` rewrites the file immediately when the version on disk differs.

- v3 → v4 moved `lastUpdateUrl` to `update.lastUrl` and filled `server` / `auth` / `update`.
- v4 → v5 carried a pre-theme file over as dark (the only theme that build had).
- v5 → v6 renamed the Docker module's interval keys and Overview widget ids to `container`.
- v6 → v7 added `server.allowedHosts` (extra Host/Origin names) and `server.trustProxy` (trust forwarding headers from a loopback reverse proxy).

### `MODULE_API_VERSION` (`shared/modules.ts`) — **2**

Bump when the contract in `ModuleContext` or `ModuleMainInstance` changes in a way that breaks an existing module, **or** when the renderer half's shape changes (v2 replaced `entries.renderer` with `ui/*.json`). The app refuses any module whose `apiVersion` is not exactly this number, so a bump means **every module has to be updated and repackaged**: all nine first-party repositories (table below), each of which needs its own release afterwards, plus the worked example in `docs/examples/hello/`, which is the only module left in this repository.

Adding an optional member to `ModuleContext` is not a breaking change and does not need a bump. Nor is adding an optional *manifest* field: `manifestProblems()` checks the fields it knows and ignores the rest, so a manifest carrying something a older app has never heard of still installs there. The same holds for an optional field on an existing *block*: `specProblems()` validates what it knows and never rejects a spec for carrying more, so an older renderer draws the block and ignores the clause. That is what let the `storage` block reach all nine module repositories in 0.5.0, and `storage.secrets` plus the `attention` clause do the same in 0.6.0 — and it is worth being deliberate about, because a bump would have stopped every installed module until its repository re-released.

The cost of not bumping is that an older app fails **quietly** in the spec case: the block renders and simply never asks for attention. `minAppVersion` is what makes that loud again, so a module using either of the 0.6.0 additions declares `0.6.0` — see the versioning rules in [MODULE-RULESET.md](MODULE-RULESET.md#versioning).

### `registryVersion` (`shared/modules.ts`) — **1**

Version of `registry/modules.json`. A file the app does not speak is treated as an empty catalog, not as an error.

### `REGISTRY_CACHE_VERSION` (`server/services/registry.ts`) — **1**

Version of `data/registry-cache.json`. Bump when the cached shape changes; a
cache the app does not speak is discarded and refetched, so there is no
conversion to write.

### `CACHE_VERSION` (`server/services/module-updates.ts`) — **1**

Version of `data/module-updates-cache.json`, which holds what each module
repository last said its newest release is. Same rule as above: unrecognised
means refetch, never error.

### Module storage ledger (`data/module-data/usage.json`) — **1**

Written by `server/services/module-storage.ts`. Deliberately *not* in the list
of things that need a conversion: it is a cache of figures every one of which
can be recomputed by walking the record folders, so a version the app does not
recognise is simply rewritten on the next flush.

### `users.json` `version` — **2**

`data/users/users.json`. `read()` ignores a missing/invalid file and accepts version 1 or 2; a version-1 file (no per-user `sessionVersion`) is treated as if every account's were 1, so an old file still loads. `write()` always emits `version: 2`. Bump again only if the shape changes further.

The module registry file (`data/user-settings/modules.json`) is normalised field-by-field with a fallback, so a missing or unexpected value degrades instead of throwing.

## Keeping the two required-file lists in step

The list of files a release cannot be missing appears twice on purpose — once where an archive is produced and once where one is accepted:

| Place | Role |
|---|---|
| `REQUIRED_ENTRIES` in `scripts/package.sh` | what the packager refuses to publish without (a **superset**: `modules/modules.lock.json`, `registry/modules.json`, `docs/MODULE-RULESET.md`, `scripts/update.sh`, …) |
| `REQUIRED_UPDATE_ENTRIES` in `server/services/update-archive.ts` | what the in-app updater refuses to install without (the files needed to boot and rebuild) |

The packager's list must include everything the updater checks, or a zip built here can fail the in-app check. When you add a core file, add it to **both**.

## Releasing a first-party module

Every first-party module is maintained outside this repository and reaches users through Settings → Modules rather than through a release here. There are nine, and the app ships none of them:

| Module | id | Repository | Left the app in | Notes |
|---|---|---|---|---|
| Processes | `processes` | [FireStarsSoft/Bored-Manager-Processes](https://github.com/FireStarsSoft/Bored-Manager-Processes) | 0.4.3 | |
| Network | `network` | [FireStarsSoft/Bored-Manager-Network](https://github.com/FireStarsSoft/Bored-Manager-Network) | 0.4.3 | |
| Disk & storage | `disk` | [FireStarsSoft/Bored-Manager-Disk](https://github.com/FireStarsSoft/Bored-Manager-Disk) | 0.4.3 | |
| Sensors | `sensors` | [FireStarsSoft/Bored-Manager-Sensors](https://github.com/FireStarsSoft/Bored-Manager-Sensors) | 0.4.3 | |
| GPU | `gpu` | [FireStarsSoft/Bored-Manager-GPU](https://github.com/FireStarsSoft/Bored-Manager-GPU) | 0.4.2 | |
| Container | `container` | [FireStarsSoft/Bored-Manager-Container](https://github.com/FireStarsSoft/Bored-Manager-Container) | 0.4.2 | |
| Services | `service-fleet` | [FireStarsSoft/Bored-Manager-Services](https://github.com/FireStarsSoft/Bored-Manager-Services) | 0.4.2 | **unlisted** - not in `OFFICIAL_MODULES`, no catalog entry; trusted through `isOfficialModuleRepo` |
| BMC | `bmc` | [FireStarsSoft/Bored-Manager-BMC](https://github.com/FireStarsSoft/Bored-Manager-BMC) | 0.4.2 | |
| OpenWRT | `openwrt` | [FireStarsSoft/Bored-Manager-OpenWRT](https://github.com/FireStarsSoft/Bored-Manager-OpenWRT) | 0.4.1 | |

The repository is named `-Services` but the module id stays `service-fleet`: `services` is in `RESERVED_MODULE_IDS`, and `package-module.mjs` requires the folder name to equal the manifest id.

Each module release is a two-repository step, in this order:

1. In the module repo: bump `<id>/module.json`, add a changelog section, `npm run check`, tag `v<version>` and push. Its release workflow re-runs every check, packs `<id>-<version>.zip` and attaches it with a `.sha256`.
2. Here: update that module's object in `registry/modules.json` — `version`, `download` (the new release asset), `sha256` (the value in the release notes) and `verifiedAt`. Nothing else changes.

**A module repository is not installable until step 1 has published a release.** These repositories keep the module in `<id>/` alongside `shared/`, `vendor/`, `tests/` and `scripts/`, so the default-branch source zip has no root `findArchiveRoot` can find (`server/services/download.ts`) and typing the repository name into Settings ends in `MODULE_ARCHIVE_INVALID`. Settings shows such a repository as `no-release` with its Install button disabled, which is the honest answer, but it does mean a module split out of this repository has to be released before the app stops shipping it — which is the order all nine were done in.

### Where a module id is written down more than once

| Place | Effect of getting it wrong |
|---|---|
| `<id>/module.json` and the folder name | `package-module.mjs` refuses to pack |
| `modules/modules.lock.json` (empty since 0.4.3) | a module in the lock is `source: 'default'`; one the lock has stopped mentioning becomes `'zip'` on the next start |
| `OFFICIAL_MODULES` in `shared/modules.ts` | which repository Check for updates asks about |
| `registry/modules.json` | which archive an install can be verified against |

Note the asymmetry: adding a module to the **built-in list** means editing `shared/modules.ts` and shipping an app release, while adding a **catalog** entry takes effect for every install as soon as it is merged. That is the trade — the built-in list is always there and works offline, the catalog changes without waiting for anyone to update.

The archive is packed with a fixed timestamp rather than the clock, so the same source always packs to the same bytes: `npm run pack` in the module repo prints the sha256 a published release must have, and `curl -sL <download> | sha256sum` confirms the entry after the fact. A mismatch is not fatal — the module still installs, the user just gets the `unverified-source` warning — so check it rather than assume it.

**Never add the entry before the release exists.** This repository's `main` *is* the catalog every install reads, so an object pointing at an unpublished asset is a 404 in everyone's Settings → Modules until the release catches up. Until an entry lands, installing from the repository name or from the zip still works - for a first-party repository it grades `official-owner` and installs without a dialog; for anybody else's it raises the `unverified-source` warning.

**Eight of the nine have an entry.** Each was added only after its release was
published, and each is refreshed the same way when that repository tags a new
one: `npm run pack` in the module repo prints the `sha256` the published asset
must have, `verifiedAt` is the day it was reviewed.

**Services deliberately has none, and is not in `OFFICIAL_MODULES` either.** It
is installed by typing `FireStarsSoft/Bored-Manager-Services` into Settings.
Removing it from the catalog was not enough on its own: `mergeListings` folds
catalog entries into the same list, so an entry would have kept it on the page
that it was supposed to be off. Do not "fix" its absence from either list by
adding it back - it is off both on purpose, and `isOfficialModuleRepo` is what
keeps it trusted anyway.

The object follows the same shape for all the listed ones - Disk as the worked
example:

```json
{
  "id": "disk",
  "name": "Disk & storage",
  "description": "Throughput, IOPS, latency and utilisation per block device, every disk and partition on the machine, file system usage with inodes, and I/O per process.",
  "author": "Bored Manager",
  "homepage": "https://github.com/FireStarsSoft/Bored-Manager-Disk",
  "repo": "FireStarsSoft/Bored-Manager-Disk",
  "version": "2.1.1",
  "minAppVersion": "0.4.0",
  "download": "https://github.com/FireStarsSoft/Bored-Manager-Disk/releases/download/v2.1.1/disk-2.1.1.zip",
  "sha256": "<sha256 of that exact asset>",
  "verifiedAt": "<YYYY-MM-DD>"
}
```

## Reviewing a community module

Someone opens a pull request that adds one object to `registry/modules.json`. Before merge:

- [ ] `id` matches the module's `module.json`; `version` / `minAppVersion` / `download` / `sha256` / `verifiedAt` (`YYYY-MM-DD`) are filled.
- [ ] `sha256` is of **that exact zip** (`sha256sum` / `Get-FileHash`), not of the unpacked folder.
- [ ] `download` is a GitHub release asset, reachable without a login. (This
  holds for the shipped `hello` entry too: its zip is not produced by CI, so a
  release that moves it needs `npm run modules:pack -- docs/examples/hello`
  and the asset attached by hand - until then the entry is illustrative.)
- [ ] The module installs on a current app: every installer check is `pass` or an accepted `warning` (missing docs is a warning — ask for README/CHANGELOG).
- [ ] `main/index.ts` only talks to the target through `ctx`; no `fs` / `child_process` / other modules / npm packages.
- [ ] Specs have no `http://` or `https://`. A URL in compiled main is a warning — read it, do not rubber-stamp.
- [ ] Destructive methods (`reboot`, `kill`, `rm`) are behind `confirm` (or `kind: "danger"`) in the spec.
- [ ] `dispose()` stops every poller and stream. `applyPollers()` is idempotent. `reset()` drops counters.
- [ ] The page degrades with a stated reason when the tool it needs is missing.

Then merge. The app picks the new catalog up within 24 hours, or immediately after Catalog → Refresh. Updating an entry (new reviewed version) is the same checklist with a new `sha256` and `verifiedAt`.

## Logs

| File | Contents |
|---|---|
| `data/app.log` | App lifecycle, written synchronously so it survives a crash. Keeps the history of every run, one separator with the pid per run. The first line prints the build timestamp — compare it to be sure which bundle is running. |
| `data/update.log` | The log of the last app update, copied in by `update.sh` |
| `data/update-result.json` | `{ ok, version, error, finishedAt, logPath }` — read at the next start and pushed to every browser that connects until one of them acknowledges it |
| `data/server.pid` | The running server |
| `journalctl --user -u bored-manager -e` | When the systemd user unit is registered |

Startup diagnosis: the last line of `app.log` tells you how far it got. `listening on http://…` means it is up. Look for `client N connected` and poller start/stop lines.

## Data the app writes

| Path | Kept across an app update |
|---|---|
| `data/users/` | yes |
| `data/secret.key` | yes — and it has to be, or every saved SSH password **and** every credential a module keeps under `data/module-data/<id>/secrets/` becomes undecryptable at once. It is not rotated and has no envelope, so a `data/` restored without it keeps the entries and loses the values; `ctx.secretList()` reports those as unreadable per key so a module can ask for them again rather than authenticating with nothing |
| `data/user-settings/settings.json` | yes, migrated |
| `data/user-settings/modules.json` | yes |
| `data/module-data/` | yes |
| `data/known-hosts.json` | yes |
| `data/sessions/` | yes |
| `data/metrics/` | no |
| `data/*.log` | no |

The metrics folder is self-limiting: at every write, files older than the retention are deleted, and if the total exceeds the cap (200 MB by default) the oldest hours are dropped. Settings → Data & storage shows the exact figures and has *Write now* and *Clear history*.

## Recurring chores

| When | What |
|---|---|
| Every release | the checklist above |
| After touching `modules/` | `npm run modules:lock` |
| After changing a chart | check both `Sparkline` and `DetailChart` — they share the layout constants |
| After adding a dependency | check it has no native component (see the note in [DEVELOPMENT.md](DEVELOPMENT.md)); `licenses.mjs` picks it up for Settings → About on the next `build`/`dev` |
| After changing an RPC channel | update `Api` in `src/lib/api.ts` **and** `src/lib/ws-api.ts`; the first is the only type the renderer sees |
| After adding a core file | both `REQUIRED_ENTRIES` lists |

## When an update reported an error

The next start shows an error notice; the detail is in `data/update.log` and `data/update-result.json`. The common cases:

1. **"Could not move ... aside"** — a process still holds a file in the app folder. Close terminals pointing at it and try again. **Nothing has been changed** at this point.
2. **"install.sh --repair exited with code ..."** — installing dependencies or building failed (no network to npm, missing system libraries, out of disk space). The script already rolled back, so the old version is back; the end of `update.log` has what npm said.
3. **A `<folder-name>.update-backup-<timestamp>` folder is still next to the app folder** — that is the backup of the old version. Normally it is deleted on success or restored on rollback; if it is still there the machine was switched off mid-update. If the current app works, delete that folder; if it is broken or incomplete, delete the app folder and rename the backup back.
4. **Modules listed as quarantined** — they are in `modules-disabled/`. Update each for the new app version and install its zip from Settings → Modules.

Installing by hand is always a way out: unpack the new zip over the app folder (keeping `data/`) and run `./install.sh --repair`.

## Unlock and forgotten passwords

**Lockout** (HTTP 423 after too many wrong passwords): on the host,

```bash
./bored-manager unlock
# same thing:
node out/server/unlock.mjs
```

That clears `data/auth-lock.json`. Failures are counted per username and per client address; unlock wipes every counter. The server reads the file on every login attempt, so this takes effect immediately.

**Forgotten `bored-admin` password:** there is no reset in the UI on purpose. On the host, set `auth.enabled` to `false` in `data/user-settings/settings.json`, restart, open Settings → Server & users, set a new password, then turn auth back on. (With auth off you are `bored-admin` without logging in.)
