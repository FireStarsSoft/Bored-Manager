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

**The app ships no modules.** `modules/` in a release holds nothing but `modules.lock.json`, and since 0.4.3 that file records an empty set. It is still there, and still required in the archive, because it is what tells a first start that nothing on the machine is a **default module** — without it, whatever the user later installed would read as having shipped with the app.

A default module is one the lock names: it behaves exactly like a module you install yourself, with one difference — if you uninstall it, the app cannot put it back on its own. That distinction now only ever describes a module carried over from an older app.

**All nine first-party modules are released separately.** OpenWRT left in 0.4.1; GPU, Container, Services and BMC in 0.4.2; Processes, Network, Disk and Sensors in 0.4.3. Each is developed and released in its own repository and installed like any other module — from `FireStarsSoft/Bored-Manager-<name>`, from its release zip, or from the reviewed catalog. Settings lists **eight** of them without being told (see *The list Settings offers*); **Services** is deliberately not one of them, and is installed by typing its repository name. Being unlisted does not make it third-party: it is under a first-party owner, so it still installs without the unknown-source warning — see *Catalog and trust*. Processes, Network, Disk, Sensors and GPU install enabled; Container, Services, BMC and OpenWRT install **disabled** (`defaultEnabled: false`).

An app updated from an earlier version **keeps the copies it already had** (see *What an app update does to modules* below), at their existing version and on/off state — nothing disappears. What changes is that they stop being replaced by the app's own version and update from their own repository instead. Only a fresh install starts empty.

Two things stay in the app even though they look like they belong to a module, and both are deliberate:

- **The Network and Disk I/O cards on the Overview** are fed by the machine-wide rates in the `system` stream, not by those modules. They keep working when the modules are off, which is the point: a summary of the machine should not depend on which detail pages are installed.
- **The Top processes card** is fed by the app's own top-consumers collector, for the same reason. Its two extra sweeps still follow the modules that need them: `/proc/PID/io` only runs when the Disk module is installed and enabled, and the `ss` dump only when the Network module is.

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

Which of the two an install lands on is the manifest's `defaultEnabled`: a module that ships off comes up off, the same as it would if it had been in the folder at boot, and enabling it is one click in Settings → Modules. An **update** never touches that - whatever the user chose is what the module comes back as, on or off.

Disabling is what you want for "stop collecting this". Uninstalling is for "remove the code". Reload is for "I edited the files on disk".

### What stopping a module actually does

Every one of those transitions goes through the same deactivation, in this order, so a module can never be half-running:

1. Its `dispose()` is called, with a working `ctx`, so it can shut things down politely.
2. Its `ctx` is revoked — every member throws from here on, whatever reference the module kept.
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

**The built-in list is discovery, not verification.** It says where a module lives; it says nothing about the bytes of any release. It carries no version, no download URL and no hash, on purpose: those belong to a single release, and pinning them into the app would restore exactly the coupling that moving these modules into their own repositories removed. Installing from this list runs through the same checks as anything else, and only a catalog entry can make an install `catalog-verified`.

Two buttons, two different remote reads, deliberately not merged — behind one button there would be no way to tell which had failed:

| Button | Reads | Costs |
|---|---|---|
| **Refresh catalog** | one file on the update repository, through `raw.githubusercontent.com` | not part of the GitHub API budget |
| **Check for updates** | `api.github.com/repos/<repo>/releases/latest`, once per distinct repository | one request each, capped at three at a time |

Nothing here runs on its own. Opening Settings reads only what is already cached (`modules:directory`), so it costs no API budget; `modules:updatesRefresh` is the one thing that asks GitHub, and only that button reaches it. Answers are cached in `data/module-updates-cache.json` for 6 hours, a repository that fails keeps its last known answer rather than reverting to "unknown", and when GitHub reports its unauthenticated limit (60 requests an hour, shared with the app's own update check) as spent, the reset time is recorded and nothing is asked until it passes.

Which version is installed is read when the answer is assembled rather than stored with it, so a module installed a second ago already reads as up to date without spending a request to discover it.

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

A button that disappears when it cannot be used is a button nobody can ask a question about: a module nobody has checked and a module that genuinely has no release would look identical. Dimmed with a reason, they do not.

When it can be pressed it names the version — **Update to 2.3.7** — and pressing it starts exactly the check/grade/install pipeline a pasted URL starts. It does not install anything on its own; the checks come first, in the same panel.

### The panel, and where it appears

One panel, under the row the operation is about — not at the foot of the card, which is somewhere else entirely once the list is long enough to scroll. It holds, in order:

1. the phase and a progress bar, while work is running;
2. a **collapsed console** headed `Console (12 lines)`, holding the whole transcript of the operation;
3. the checks table, once the archive has been graded;
4. **Install** and **Discard**.

The transcript is one running account rather than whichever phase is current — `resolving owner/repo` → the release it picked → `downloading …` → `downloaded N bytes` → `unpacking …` → `checking against the module rules …` → `graded <id>@<version>: N passed, M warnings, K errors` → `copying into modules/<id> …` → `compiling …` → `activating …` → `<id>@<version> compiled and running`. Failures are prefixed `!!`. It is capped at the last 400 lines, trimmed from the front, and it starts empty for each new operation.

It stays **collapsed on failure**. The error already has an alert of its own directly above it; unrolling four hundred lines of compiler output to repeat that would bury the sentence saying what to do. The summary changes to `Console (12 lines) - see what failed` instead.

Which module the panel belongs to is `ModuleInstallState.moduleId`: the row whose Update button was pressed, then the id in the staged manifest as soon as that can be read. It decides **placement only** — what is installed is decided by the staged manifest and the one-use confirmation token, never by an id a client sent. An operation with no row to sit under (the manual URL box, or a picked file before its manifest is readable) draws the same panel at the foot of the card.

## Catalog and trust

`https://raw.githubusercontent.com/<settings.update.repo>/main/registry/modules.json` is the list of community modules a maintainer has reviewed. Cached in `data/registry-cache.json` for 24 hours; Settings → Modules → Catalog can force a refetch (`modules:catalogRefresh`).

Every archive the installer grades is hashed (SHA-256 of the **zip bytes**, before unpacking) and looked up by manifest `id`:

| Check id | Level | Meaning |
|---|---|---|
| `catalog-verified` | pass | The URL you installed from is a catalog entry's `download` and the zip's `sha256` matches it. Only a URL install can earn this — a picked file has no provenance to bind to an entry, so it always shows the warning below, even when it is byte-for-byte a reviewed release |
| `official-owner` | pass | No catalog entry matched, but the archive came from a repository under a first-party owner (`OFFICIAL_MODULE_OWNERS`). Provenance, not review: it says who published it, not that anybody checked this build |
| `unverified-source` | warning | Not a URL install, not listed, not a first-party repository, or the hash does not match — confirm before installing |
| `default` | warning | This would overwrite a module that **shipped with the app** (`source: "default"`) |

A GitHub host or a file you picked is `trusted` for the older "Source of the archive" warning; a zip from somewhere else is not. That is independent of the catalog: a github.com link is not automatically the reviewed version of that module, and a file on disk can still be a byte-for-byte copy of a reviewed release.

This is a trust signal, not a security boundary. A module still runs with the same access to the target machine as the app itself. sha256 only proves the bytes match what was reviewed.

**What owner-trust costs, stated plainly.** `official-owner` skips the unknown-source confirmation for every repository under a first-party owner — including one created by mistake, and one created by somebody who has taken over that account. It is a bet on the account rather than on any particular module, and it is made because the app already downloads its own updates from that same account: asking the user to vouch for it a second time, for a module, would be theatre rather than a check. It deliberately does **not** grant `catalog-verified`, which needs an entry naming one exact archive by hash — a repository is a moving target and a hash is not.

See `registry/README.md` for the file schema and [MODULE-RULESET.md](MODULE-RULESET.md#getting-into-the-catalog) for how to propose an entry.

## Where the state lives

| Path | What |
|---|---|
| `modules/<id>/` | The module itself: manifest, `main/`, `ui/`, its README and CHANGELOG. `.dist/` is compiled at runtime and is not shipped. |
| `modules/modules.lock.json` | Version and hash of every module that shipped with the release. Empty since 0.4.3, because the app ships none — it is still required, since a first start reads a module the lock does not mention as one the user installed rather than one that was built in. Generated by `npm run modules:lock`. |
| `data/user-settings/modules.json` | The app's record per module: enabled, installed version, hash, where it came from (`source`, and `repo` when that was a GitHub repository), when. |
| `data/user-settings/settings.json` | `overviewWidgets` keys like `gpu.summary`, and the `overviewLayout` positions of module cards. |
| `data/user-settings/module-config/<id>.json` | A module's **own** settings, through `ctx.configGet/configSet`. Shared by every target machine. |
| `data/module-data/<id>/<hostKey>.json` | What a module remembers about **one machine**, through `ctx.hostDataGet/hostDataSet`: tags it invented, job history, saved forms. `hostKey` is the same key the metrics history uses (`local`, or `user@host`). |
| `data/module-data/<id>/records/<setId>/<YYYYMMDD>.jsonl` | Dated rows a module keeps for the long term, through `ctx.recordAppend/recordQuery/recordDelete`: daily rollups, incident logs, audit trails. One file per set per UTC day, appended, swept on the set's own `retentionDays`. This is the one store that is not sized for a single JSON document, and the only one that outlives the metrics retention window. |
| `data/module-data/<id>/secrets/store.json` | Credentials a module keeps, through `ctx.secretGet/secretSet/secretDelete/secretList`. Every value is encrypted with `data/secret.key` — the same key that covers the app's own saved SSH passwords — and the file is written with the private permissions the other credential stores use. A subdirectory rather than a file at the root of the module's folder, because the usage walk counts every root-level `*.json` there as per-host data and would bill this as something it is not. |
| `data/module-data/usage.json` | A cache of what each module's record sets weigh, so Settings can paint before it has walked the tree. Every figure in it can be recomputed; a stale or missing ledger costs a slower render, never a wrong number. |
| `data/registry-cache.json` | Last fetched catalog. |
| `data/module-updates-cache.json` | What each module repository last said its newest release is, and the time GitHub's API limit resets if it was reported spent. Written only by Check for updates. |

The registry lives next to the settings rather than inside the module folders, for two reasons: an app update carries `data/user-settings/` over, so a custom module stays enabled across updates; and the recorded hash has to live somewhere the module itself cannot rewrite. The same reasoning puts `module-config/` there: an override the user set survives reinstalling the module that reads it.

`module-data/` is under `data/` rather than `data/user-settings/` because it belongs to a machine, not to a preference — it is closer to the metrics history than to a setting, and like the history it is not worth carrying to a different install. The two JSON documents default to 512 KB each; a module that writes more gets an exception rather than a full disk.

How much of any of it a module gets is **declared and granted** rather than fixed. A module states what it needs in its manifest's `storage` block and the app answers with what it will actually keep — clamped against `MODULE_STORAGE_CEILINGS`, and reported back through `ctx.storageGrant()` so a module reads the granted figure rather than the one it asked for. A manifest that declares nothing is granted the caps that were fixed and undeclared before the block existed, so nothing changes for a module that never asks. Secrets are the one part budgeted by **count** rather than by bytes — 32 entries of 4 KB by default, 256 at the ceiling — because the figure worth reading in a manifest is how many credentials a module keeps, and a byte budget would invite an encrypted store to be used as a second config file. Settings → Data & storage lists every module against its grant, and can clear one module's records without touching another's. That Clear takes the records and **leaves the secrets**: it is one confirm away and is about rows a module accumulated, not about making somebody re-enter every password they have saved. Uninstalling is the one thing that takes those.

Every path above is keyed by the module id, and the id is the only thing a module can put in one: `ctx` binds `<id>` itself rather than taking it as an argument, and the two segments that do come from outside (the id, the host key) are refused unless they are a plain name, so a module cannot end up sharing a file with another one. A history stream name has the same rule from the other direction — a module may write `<id>` and `<id>-<name>` and nothing else.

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

Every module folder is hashed with SHA-256: each file's relative path (NUL-terminated) and then its bytes, in sorted path order. **`.dist/` is skipped** — it is build output, rebuilt on demand, and is not in the lock file.

Sorting makes the digest independent of directory order, and hashing paths as well means renaming a file changes the hash even when no content did.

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

Each step above is journalled under `data/module-transactions/`, and the next
start rolls back whatever was in flight. Occasionally it cannot: the disk that
filled up is still full, a permission still refuses, a `data/` directory was
put back by hand without its snapshot. The app starts anyway and says so in
Settings → Modules, with the reason. Until it is settled, installing, updating
and removing modules is blocked and the module that transaction belongs to is
kept switched off - its folder may be half of one version and half of another.

**Retry recovery** runs the same pass again, which is what to use once the disk
has room or the permission is fixed; it needs no restart. **Discard** is the way
out when it will never succeed. It only stops the blocking - nothing is deleted:
the journal is kept as `<id>.json.discarded`, its snapshot of the module's
config and data stays beside it, and the previous version of the module folder
is moved to `data/module-transactions/<id>.backup` rather than removed. The
module's own folder is left exactly as the interrupted operation left it, and
the module stays switched off until you reload it (or install it again) - which
is how you tell the app the files on disk are the ones that should run.

## What an app update does to modules

`scripts/update.sh` replaces the whole app folder, which would take custom modules with it. So after restoring `data/`, the script:

1. copies back every module folder that is in the backup but **not** in the new version — a module that ships with both stays at the new version;
2. runs `install.sh --repair`;
3. if that build fails and modules were restored, moves them to `modules-disabled/` and builds once more — a module written for the previous version cannot block the update;
4. reports which modules were quarantined, in the log and in `data/update-result.json`.

To bring a quarantined module back: update its source for the new app version and install its zip from Settings → Modules.

| Data | After an app update |
|---|---|
| Default modules | replaced by the new version's |
| Custom modules | **kept**, or quarantined in `modules-disabled/` if they do not build |
| `data/user-settings/modules.json` | **kept** — enabled/disabled choices survive |
| `data/user-settings/settings.json` | kept and migrated |
| `data/users/` | **kept** (accounts and saved connections) |
| `data/secret.key` | **kept** (passwords and the session secret stay decryptable) |
| `data/user-settings/module-config/<id>.json` | **kept** — it sits inside `user-settings/`, so a rule the user changed survives the module folder being replaced |
| `data/module-data/<id>/` | **kept** — what each module remembers per machine: tags it invented, job history, saved forms, its record sets and its secret store. The credentials in that last one stay readable because `data/secret.key` is kept in the row above; restore a `data/` without it and they are not lost but they are unreadable, which `ctx.secretList()` reports per key rather than hiding |
| `data/known-hosts.json`, `data/connections.json`, `data/sessions/` | **kept** — SSH host keys, saved targets, and browsers that stay logged in |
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
