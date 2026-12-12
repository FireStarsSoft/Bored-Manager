# Modules

How the app manages the modules it has. For writing one, see [MODULE-RULESET.md](MODULE-RULESET.md).

## What is a module and what is not

Everything except four pages is a module:

| Stays in the app | Is a module |
|---|---|
| Overview, Packages, Terminals, Settings | Everything else. Nine of them are first-party — Processes, Network, Disk & storage, Sensors, GPU, Container, Services, BMC, OpenWRT — and none is shipped with the app |
| The connection layer (local shell / SSH) | |
| The `system` metrics stream: CPU, memory, machine-wide network and disk rates, load, uptime | |
| The top-consumers collector that feeds the Overview cards | |
| The services tracker (what the app itself is running) | |
| The metrics history on disk, the app updater, the session registry | |

**Fresh installs ship no modules.** The release's `modules/` contains only the required, empty `modules.lock.json`. A module named in that lock is a **default module**; the empty lock prevents later user installs from being mistaken for defaults. Uninstalling a default module does not let the app restore it automatically.

All nine first-party modules are developed and released separately under
`FireStarsSoft/Bored-Manager-<name>`. Settings lists eight automatically.
**Services is intentionally absent from the built-in list and catalog**:
enter `FireStarsSoft/Bored-Manager-Services`, paste its release URL or upload
its module zip. An install by repository name or repository URL retains first-party owner
trust; a direct zip URL or an uploaded file is unverified. Processes, Network, Disk, Sensors and GPU
install enabled; Container, Services, BMC and OpenWRT install **disabled**
(`defaultEnabled: false`).

**Compatibility:** releases 0.4.1–0.4.3 moved the first-party modules out of the app (OpenWRT in 0.4.1; GPU, Container, Services and BMC in 0.4.2; Processes, Network, Disk and Sensors in 0.4.3). Upgrades retain existing copies, versions and enabled states; those modules then update from their own repositories. Only a fresh install starts empty. See [What an app update does to modules](#what-an-app-update-does-to-modules).

Overview cards remain in the app independently of installed detail pages:

- **Network and Disk I/O** use machine-wide rates from the `system` stream and keep working when those modules are off.
- **Top processes** uses the app's top-consumers collector. Its extra `/proc/PID/io` sweep requires Disk installed and enabled; the `ss` dump requires Network installed and enabled.

## The lifecycle

```mermaid
flowchart LR
  notInstalled[Not installed] -->|"install: check, write, compile"| enabled[Enabled]
  notInstalled -->|"install, defaultEnabled: false"| disabled[Disabled]
  enabled -->|"toggle (instant)"| disabled
  disabled -->|"toggle (instant)"| enabled
  enabled -->|"update / reload"| enabled
  enabled -->|"uninstall"| notInstalled
  disabled -->|"uninstall"| notInstalled
```

| Action | Rebuild the app? | Restart the server? | Why |
|---|---|---|---|
| Enable / disable | no | no | Only a flag in `data/user-settings/modules.json`. Pollers stop, the page and cards disappear, immediately. |
| Reload | no | no | Recompile `main/` → `.dist/main.mjs`, cache-bust `import()`, activate again. |
| Install / update / uninstall | no | no | The module is a folder. esbuild compiles its main half; the renderer already knows how to draw `ui/*.json`. |

New installs follow `defaultEnabled`; updates preserve the user's enabled state. Enable a disabled module in Settings → Modules. Disable to stop collection, uninstall to remove code, and reload after editing files on disk.

### What stopping a module actually does

Every stop, reload, update or uninstall uses this deactivation order:

1. Its `dispose()` is called, with a working `ctx`, so it can shut things down politely.
2. Its `ctx` is revoked: retained references cannot issue commands or write state. Members reject, throw or become inert as listed in [the revocation table](MODULE-RULESET.md#how-an-emit-is-delivered).
3. Its RPC channels are unregistered, so a browser that still has the page open gets an error rather than reaching code that is no longer supposed to run.
4. Every poller `ctx.createPoller` handed out is stopped and every command `ctx.stream` started is killed. Anything left at this point is a bug in the module and is logged as one.

Uninstalling does that **before** it deletes anything, and updating does it before the old folder is moved aside — otherwise a poll tick would land in the middle of the swap. The one thing that survives is a PTY opened from a `terminal` block: it belongs to the terminal pool, like a tab on the Terminals page, and closing it is the user's call.

## Four ways to install

Settings → **Modules** accepts the same three kinds of source as the app updater, plus a list it ships with:

1. **The list in the app** — pick a module from Official & catalog modules and press Install. No typing; it resolves to (2) or to the catalog's reviewed archive. See [The list Settings offers](#the-list-settings-offers).
2. **`owner/repo` or a GitHub repo URL** — latest release zip, or the default-branch source zip if there is no release.
3. **A zip URL** (`https://…/*.zip`).
4. **A file** picked in the browser (`POST /api/modules/check-file`).

The catalog (below) is (2) with a reviewed hash. Whichever one starts it, the rest is the same pipeline: download to the OS temp folder, unpack, grade, then copy into `modules/<id>/` and compile. Nothing is written into the app folder before you have seen the checks.

> The default-branch fallback in (2) only works when the repository *is* the module — `module.json` at its root, or in a single directory inside the archive. A repository laid out like the first-party module repositories (the module in `<id>/`, alongside `shared/`, `vendor/`, `tests/` and `scripts/`) has no root the installer can find, so it needs a **published release** with the module zip attached. That is why the list below shows such a repository as having nothing to install rather than offering a button that could only fail.

Dev: drop the folder in `modules/` yourself and Reload. `npm run modules:pack -- <path>` builds a zip the installer will accept.

## The list Settings offers

Settings → **Modules** shows one list built from two sources that mean different things, plus what is installed:

| Source | Where it lives | What it asserts |
|---|---|---|
| The built-in list | `OFFICIAL_MODULES` in `shared/modules.ts`, compiled into the app | "This first-party module is developed at `owner/repo`." Always present, works offline, needs an app release to change |
| The community catalog | `registry/modules.json` on the update repository | "A maintainer reviewed *this exact archive*, and here is its hash." Changes without an app release |
| An installed module | `data/user-settings/modules.json` | "This copy came from `owner/repo`." Recorded at install time, and it overrides both of the above — someone running their own fork must be told about their fork's releases |
| A first-party owner | `OFFICIAL_MODULE_OWNERS` in `shared/modules.ts` | "This repository is ours, whether or not any list names it." Not a source of listings — it adds nothing to the list — but it decides whether a repository the user typed in is shown as `official` and installs without the unknown-source confirmation |

The built-in list supplies repository locations without release versions, URLs or hashes. Every install still runs the standard checks; only a matching catalog entry earns `catalog-verified`.

The two refresh buttons read separate sources:

| Button | Reads | Costs |
|---|---|---|
| **Refresh catalog** | one file on the update repository, through `raw.githubusercontent.com` | not part of the GitHub API budget |
| **Check for updates** | `api.github.com/repos/<repo>/releases/latest`, once per distinct repository | one request each, capped at three at a time |

Opening Settings reads the cached `modules:directory`; only **Check for updates** (`modules:updatesRefresh`) queries GitHub. Results are cached in `data/module-updates-cache.json` for 6 hours. A failed repository retains its last known answer. When GitHub reports the unauthenticated limit exhausted (60 requests/hour, shared with app updates), the app waits until the recorded reset time.

The installed version is read when assembling the answer, so a new install updates its displayed status without another request.

## Updating a module where it is listed

Every installed module's row carries an **Update** button next to Uninstall. It is **always rendered**, and dimmed when there is nothing to update to, with the reason as its tooltip:

| The row is dimmed because | The tooltip says |
|---|---|
| another module operation is running | `Another module operation is running` |
| neither list names it and no repository was recorded at install time | `The app does not know where this module came from - install it from a repository once and it will` |
| nothing has asked its repository yet | `Not checked yet - press Check for updates` |
| the repository has published nothing | `<owner/repo> has no release yet` |
| the installed version is the newest release | `<version> is the latest release` |
| that one repository could not be read | whatever GitHub said |
| the newest release needs a newer app | `Needs Bored Manager <min>+ (this is <app>)` |

When available, the button names the target version, such as **Update to 2.3.7**, and opens the same check/grade/install pipeline as a pasted URL. Installation still requires reviewing the checks.

### The panel, and where it appears

The operation panel sits under its module row and shows:

1. phase and progress while running;
2. a collapsed `Console (12 lines)` transcript;
3. the checks after grading;
4. **Install** and **Discard**.

The transcript covers resolution, download, unpacking, grading, copying, compilation and activation. Failures use `!!`. Each operation starts empty and retains its last 400 lines. On failure it stays collapsed with `Console (12 lines) - see what failed`; the error alert appears above it.

`ModuleInstallState.moduleId` controls placement: first the row whose Update button was pressed, then the staged manifest id once available. The staged manifest and one-use confirmation token determine what is installed; a client-supplied id does not. Manual URLs or files without a readable manifest use the same panel at the card's foot.

## Catalog and trust

`https://raw.githubusercontent.com/<settings.update.repo>/main/registry/modules.json` is the list of community modules a maintainer has reviewed. Cached in `data/registry-cache.json` for 24 hours; Settings → Modules → Catalog can force a refetch (`modules:catalogRefresh`).

Every archive the installer grades is hashed (SHA-256 of the **zip bytes**, before unpacking) and looked up by manifest `id`:

| Check id | Level | Meaning |
|---|---|---|
| `catalog-verified` | pass | Exactly one fresh catalog entry matches the source URL, module id/version and zip SHA-256. Only URL installs can earn this; uploaded files have no source URL, even when their bytes match a reviewed release |
| `official-owner` | pass | No catalog entry matched, but the archive came from a repository under a first-party owner (`OFFICIAL_MODULE_OWNERS`). Provenance, not review: it says who published it, not that anybody checked this build |
| `unverified-source` | warning | No exact catalog binding and no first-party source provenance; uploaded files always receive this check. Confirm before installing |
| `default` | warning | This would overwrite a module that **shipped with the app** (`source: "default"`) |

A GitHub host or a file you picked is `trusted` for the separate "Source of the
archive" check. That does not grant catalog verification. Stale catalog data
may remain visible but cannot verify an install. Before applying an install
that earned `catalog-verified`, the installer refreshes the catalog and requires
the same unique id/version/URL/hash binding; a changed entry requires a new
check.

This is a trust signal, not a security boundary. A module still runs with the same access to the target machine as the app itself. sha256 only proves the bytes match what was reviewed.

`official-owner` skips unknown-source confirmation for **every** repository under a first-party owner, including accidental repositories or a compromised account. It trusts the same account that publishes app updates. It does not grant `catalog-verified`, which requires one exact archive's hash.

See the [registry schema](../registry/README.md) and [MODULE-RULESET.md](MODULE-RULESET.md#getting-into-the-catalog) for how to propose an entry.

## Where the state lives

| Path | What |
|---|---|
| `modules/<id>/` | The module itself: manifest, `main/`, `ui/`, its README and CHANGELOG. `.dist/` is compiled at runtime and is not shipped. |
| `modules/modules.lock.json` | Required default-module version/hash inventory; empty on current fresh installs. Generated by `npm run modules:lock`. |
| `data/user-settings/modules.json` | The app's record per module: enabled, installed version, hash, where it came from (`source`, and `repo` when that was a GitHub repository), when. |
| `data/user-settings/settings.json` | `overviewWidgets` keys like `gpu.summary`, and the `overviewLayout` positions of module cards. |
| `data/user-settings/module-config/<id>.json` | A module's **own** settings, through `ctx.configGet/configSet`. Shared by every target machine. |
| `data/module-data/<id>/<hostKey>.json` | What a module remembers about **one machine**, through `ctx.hostDataGet/hostDataSet`: tags it invented, job history, saved forms. `hostKey` is the same key the metrics history uses (`local`, or `user@host`). |
| `data/module-data/<id>/records/<setId>/<YYYYMMDD>.jsonl` | Dated rows a module keeps for the long term, through `ctx.recordAppend/recordQuery/recordDelete`: daily rollups, incident logs, audit trails. One file per set per UTC day, appended, swept on the set's own `retentionDays`. This is the one store that is not sized for a single JSON document, and the only one that outlives the metrics retention window. |
| `data/module-data/<id>/secrets/store.json` | Credentials a module keeps, through `ctx.secretGet/secretSet/secretDelete/secretList`. Every value is encrypted with `data/secret.key` — the same key that covers the app's own saved SSH passwords — and the file is written with the private permissions the other credential stores use. A subdirectory rather than a file at the root of the module's folder, because the usage walk counts every root-level `*.json` there as per-host data and would bill this as something it is not. |
| `data/module-data/usage.json` | A cache of what each module's record sets weigh, so Settings can paint before it has walked the tree. Every figure in it can be recomputed; a stale or missing ledger costs a slower render, never a wrong number. |
| `data/registry-cache.json` | Last fetched catalog. |
| `data/module-updates-cache.json` | What each module repository last said its newest release is, and the time GitHub's API limit resets if it was reported spent. Written only by Check for updates. |

The registry and module config live under `data/user-settings/` so app updates retain enabled states, integrity records and user overrides. Per-machine data lives under `data/module-data/`. Config and per-host JSON documents each default to 512 KB; excess writes throw.

Manifest `storage` requests are clamped to `MODULE_STORAGE_CEILINGS`; use `ctx.storageGrant()` to read actual limits and `clampedBy`. Omitting `storage` preserves the default grants. Secrets default to 32 entries of 4 KB, with a 256-entry ceiling.

Settings → Data & storage shows usage against grants. A module's **Clear** removes its records and leaves credentials; uninstall removes both. `ctx` binds storage to the module id. Plain-name validation of module ids and host keys prevents path sharing, and history writes are limited to `<id>` and `<id>-<name>`.

### What uninstalling removes

| Path | Uninstall | Why |
|---|---|---|
| `modules/<id>/` | **removed** | The code, after the module has been stopped. |
| `data/user-settings/module-config/<id>.json` | **removed** | Only that module knew its shape; nothing else can ever read it again. |
| `data/module-data/<id>/` | **removed** | Same, for every machine at once — including `records/`, so a module's dated rows go with it, and `secrets/`, so its credentials go too. Rows still buffered in RAM when the uninstall lands are dropped rather than flushed, which is what stops the folder reappearing a few seconds later. |
| `data/user-settings/modules.json` entry | **removed** | Nothing on disk backs it any more. |
| `settings.json` → `refresh.<key>`, `slowRefresh.<key>` | kept | A module-declared interval key is not filtered out of the settings file, so the speed the user chose is still there if the module comes back. |
| `settings.json` → `overviewWidgets`, `overviewLayout` | kept | Reinstalling puts the cards back where they were rather than at the end of the grid. Orphan keys are ignored by the Overview and hidden in Settings. |
| `data/metrics/<host>/<id>-*.jsonl` | kept | It belongs to the machine, not to the module, and it ages out on the normal retention. Settings → Data & storage → **Clear history** removes it early, along with everything else's. |

An **update** never comes through here — `install()` swaps the folder in place — so upgrading a module keeps its config, its per-host data and its history.

## Integrity

Module integrity uses SHA-256 over each file's NUL-terminated relative path and bytes, in sorted path order. Directory ordering cannot affect it; renames do. **`.dist/` is excluded** because it is rebuilt on demand.

The hash is recorded at install time, from the lock file for the modules that shipped with the app. It is checked at every start and whenever you press **Verify**:

| Result | Meaning |
|---|---|
| `ok` | The files are exactly what was installed. |
| `modified` | Something on disk differs. Editing a module during development does this — it is a fact, not an accusation. The badge says "files modified". In production the host refuses to activate a modified module; with `BM_DEV=1` it still runs. |
| `unknown` | The folder could not be read. |

A module with no recorded hash (installed by an older build, or a release without a lock file) adopts what is on disk rather than reporting a false positive.

## The checks, then the install transaction

Each row in the result panel is `pass`, `info`, `warning` or `error`:

- an **error** blocks the install (wrong `apiVersion`, invalid id, missing `ui/` spec, esbuild/import failure, app too old, …);
- a **warning** needs confirming — reinstalling the same version, downgrading, overwriting a default module, an unverified catalog hash, a URL in compiled main, missing README/CHANGELOG, an untrusted download host;
- **info** explains what would happen: new module, or `1.0.0 -> 2.0.0`.

The version comparison against what is installed: newer is an `info`, same or older is a `warning` you have to confirm, and the confirmation dialog spells out which of the three it is. An `unverified-source` warning gets its own dialog ("Unverified module").

Then:

1. Stop the version that is running (if any), so nothing is polling out of a folder that is about to move.
2. Move `modules/<id>/` aside to `modules/<id>.backup-<timestamp>` (if it existed).
3. Copy the new folder into place.
4. Compile `main/` to `.dist/main.mjs` (the same compile the checker already ran in a temp dir).
5. **Succeeded**: record the version and the new hash, delete the backup, activate (or leave disabled). No restart.
6. **Failed**: delete the new folder, move the backup back and start it again. Nothing the user was looking at changed.

The full check table is in [MODULE-RULESET.md](MODULE-RULESET.md#the-checks-the-installer-runs).

### When an interrupted operation cannot be undone

Each step is journalled under `data/module-transactions/`; the next start rolls back interrupted work. If rollback fails (for example, full disk, permissions or a missing data snapshot), the app starts with a reason in Settings → Modules. It blocks installs, updates and removals, and keeps the affected module disabled until resolved.

**Retry recovery** repeats rollback without restarting after the underlying problem is fixed. **Discard** removes the block while retaining evidence: the journal becomes `<id>.json.discarded`, its config/data snapshot remains, and the previous module folder moves to `data/module-transactions/<id>.backup`. The interrupted module folder is unchanged and stays disabled until explicitly reloaded or reinstalled.

## What an app update does to modules

`scripts/update.sh` replaces the whole app folder, which would take custom modules with it. So after restoring `data/`, the script:

1. copies back every module folder that is in the backup but **not** in the new version — a module that ships with both stays at the new version;
2. runs `install.sh --repair`;
3. if that build fails and modules were restored, moves them to `modules-disabled/` and builds once more — a module written for the previous version cannot block the update;
4. reports which modules were quarantined, in the log and in `data/update-result.json`.

To bring a quarantined module back: update its source for the new app version and install its zip from Settings → Modules.

| Data | After an app update |
|---|---|
| Modules included in both releases | replaced by the new version's copy; current releases include none |
| Custom modules | **kept**, or quarantined in `modules-disabled/` if they do not build |
| `data/user-settings/modules.json` | **kept** — enabled/disabled choices survive |
| `data/user-settings/settings.json` | kept and migrated |
| `data/users/` | **kept** (accounts and saved connections) |
| `data/secret.key` | **kept** (passwords and the session secret stay decryptable) |
| `data/user-settings/module-config/<id>.json` | **kept** — it sits inside `user-settings/`, so a rule the user changed survives the module folder being replaced |
| `data/module-data/<id>/` | **kept** — what each module remembers per machine: tags it invented, job history, saved forms, its record sets and its secret store. The credentials in that last one stay readable because `data/secret.key` is kept in the row above; restore a `data/` without it and they are not lost but they are unreadable, which `ctx.secretList()` reports per key rather than hiding |
| `data/known-hosts.json`, `data/connections.json`, `data/auth-lock.json`, `data/sessions/` | **kept** — SSH host keys, saved targets, login lockouts, and browsers that stay logged in |
| `data/metrics/` (chart history) | deleted, a module's own streams with it |


## Settings a module reads

A module does not get its own settings section in the app's Settings. It reads the app's, through `ctx`:

| Setting | Read with |
|---|---|
| Update intervals → fast | `ctx.fastIntervalMs('gpu')` |
| Update intervals → slow | `ctx.slowIntervalSec('storage')` |
| Data collection → detail collectors | `ctx.detailMode('network')` |

The interval keys are open-ended, so a module can declare one of its own in `fastInterval` / `slowInterval` and read it the same way. Keys with no label in the UI still show their interval on the badge.

A module with settings of its **own** — limits, thresholds, anything the app has no opinion about — keeps them in `ctx.configGet/configSet` and gives itself a page for them, the way the Container module's *Module settings* page does. That keeps the app's Settings about the app.

## Migrating from before modules existed

A settings file with `settingsVersion` below 3 has a switch per feature and a fixed list of extended Overview cards. On the first start of a current build that file is rewritten through v3 (module enable flags, `overviewWidgets`), v4 (server/auth/update), v5 (theme), v6 (`docker` → `container` interval and widget keys) and v7 (the Host allowlist and reverse-proxy trust under `server`). The conversion only ever *disables*: a module you have since switched on is not turned off again by an old file.

The same conversion runs when you **import** a settings file exported by an older version.

## When a module is renamed

A module is keyed by its folder name, so renaming one would otherwise arrive as a brand new module at its own `defaultEnabled` — silently taking away a page somebody was using. `RENAMED_MODULES` in `server/services/modules-host.ts` maps the old id to the new one and moves the registry entry across at boot: the enabled flag and the install date follow, the version and hash are recomputed from the folder that is actually on disk, and the old entry is dropped. If an update unpacked over a previous install and left the old folder behind, it comes back as a new, switched-off module rather than running alongside its own successor — remove it in Settings → Modules.

Anything the settings file names has to move at the same time, which is a `SETTINGS_VERSION` bump: the interval keys under `refresh` / `slowRefresh`, and the `<id>.<widget>` keys in `overviewWidgets` and `overviewLayout`. v6 is the worked example (`docker` → `container`).
