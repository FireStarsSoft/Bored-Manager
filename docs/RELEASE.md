# Releasing

Everything that has to happen, in the order it has to happen, for the app and
every module to be installable, updatable and manageable afterwards.

This file is the procedure. [MAINTENANCE.md](MAINTENANCE.md) is what to know
between releases (schema versions, the required-file lists, reviewing somebody
else's module); [DEPLOYMENT.md](DEPLOYMENT.md) is what a release *is* and what
`install.sh` and `update.sh` do with it; [MODULE-REPO.md](MODULE-REPO.md) is how
a module repository is built. Where they describe the same step, this file is
the one that says when to do it.

---

## 0. Requirements

Check these **before** starting. Every one of them fails late otherwise — at the
tag, after the version bump is already committed.

| Need | Why | Check |
|---|---|---|
| Linux or WSL2 | `scripts/package.sh`, `verify-lifecycle.sh` and `install.sh` are bash and assume POSIX tools | `uname -s` |
| Node **22.12 or newer** | `engines` in `package.json`; CI runs 22 and 24, the release builds on 22 | `node -v` |
| A clean checkout on the branch you are releasing | the packager walks the working tree, not the index — an uncommitted file ships | `git status --porcelain` prints nothing |
| `gh`, authenticated, with `repo` scope | the release workflow uses it; you need it to check the result | `gh auth status` |
| Push rights **and tag rights** on the repository | a protected tag pattern fails after the commit is already pushed | `gh api repos/<owner>/<repo> --jq .permissions` |
| A clean Linux machine you can reinstall on | §6 is not optional, and it cannot be done on the machine you develop on | any VM, container or WSL distro you can reset |
| Network to `github.com`, `api.github.com`, `codeload.github.com`, `raw.githubusercontent.com` | resolving releases, downloading assets, reading the catalog | `curl -sSf https://api.github.com/rate_limit >/dev/null` |

GitHub's unauthenticated API limit is 60 requests an hour and is **shared** with
the app's own update check. If you are testing installs repeatedly, authenticate
or you will spend it and start reading rate-limit errors as bugs.

---

## 1. What am I releasing?

| Situation | Do these sections, in this order |
|---|---|
| App only | §2 → §6 → §8 |
| One module only | §3 → §5 → §6 → §8 |
| A module whose agent or router packages also changed | §4 → §3 → §5 → §6 → §8 |
| App and modules together | §4 (per module that needs it) → §2 → §3 → §5 → §6 → §8 |
| A first-party module is being added or removed from the lists | §5.2, inside whichever of the above applies |

The ordering rule behind that table, which is the one thing here worth
memorising:

> **Nothing may point at something that does not exist yet.**
>
> A catalog entry names a release, so the release goes first. A module release
> names an agent or package build, so that build goes first. The app's built-in
> list names a repository, so the repository has to have a release before the
> app claims it does.

---

## 2. Releasing the app

1. **Version** — raise it with `npm version <x.y.z> --no-git-tag-version`, which
   writes `package.json` and `package-lock.json`. The field in `package.json`
   drives the archive name, what the updater reports as installed, and the
   comparison the updater shows.

   The one-liner runs `install.sh` from `main`, so a change to it, `NODE_MIN`
   included, reaches users when it is merged and not when the tag is pushed.
   Merge such a change right before the release that needs it.
2. **Schema versions** — if a settings field changed shape, bump
   `SETTINGS_VERSION` and write the conversion. If the module contract broke,
   bump `MODULE_API_VERSION` — and read
   [MAINTENANCE.md § Schema versions](MAINTENANCE.md#schema-versions) first,
   because that one forces **every** module repository to re-release.
3. **Required files** — if the app cannot boot without a file you added, add it
   to **both** `REQUIRED_ENTRIES` in `scripts/package.sh` and
   `REQUIRED_UPDATE_ENTRIES` in `server/services/update-archive.ts`. One without
   the other produces an archive that packages cleanly and then refuses to
   install.
4. **Docs** — update `README.MD` and whichever file in `docs/` describes what
   changed, and add an entry to `docs/CHANGELOGS.MD`. The channel tables in
   `ARCHITECTURE.md` are the one part you cannot skip: `npm test` parses them
   and fails if the RPC, send, push or `/api` surface disagrees with the code in
   either direction.
5. **Checks** — all of them, locally, before the tag. Run `npm run modules:lock`
   first and commit the result if it changed.

   ```bash
   BM_MODULE_REPOS=<folder> npm run release:check
   ```

   This is the command `ci.yml` and `release.yml` run. `GATES` in
   `scripts/release-check.mjs` is the list of what it checks, with what each
   failure means; it stops at the first one and prints that.

   `BM_MODULE_REPOS` names a folder that holds the module repositories side by
   side, so the first-party modules are checked against this app's `shared/`.
   GitHub has no such folder: there the gate checks the example module only, and
   the run ends with a `NOT CHECKED` line and a warning that name the modules it
   left out. **This local run is therefore the only one that covers them.**

6. **Run it** against a real Linux target and walk the manual matrix in
   [MAINTENANCE.md § What to test before releasing](MAINTENANCE.md#what-to-test-before-releasing).
   It covers what the automated suite structurally cannot: first run, auth on
   and off, sudo and no sudo, a target missing every optional tool.
7. **Commit**, then tag and push:

   ```bash
   VERSION="$(node -p 'require("./package.json").version')"
   git tag -a "v$VERSION" -m "Bored Manager $VERSION"
   git push origin main
   git push origin "v$VERSION"
   ```

8. **Watch the workflow.** `release.yml` runs the same command on a clean Ubuntu,
   where it also compares the tag with `package.json`, and attaches the archive
   the last gate installed from. When a gate fails, nothing is published.

9. **Confirm the assets**: exactly `bored-manager-<version>.zip` and its
   `.sha256`. The updater matches that name with a regex
   (`server/services/updater.ts`), so a differently-named asset is invisible to
   every existing install.

---

## 3. Releasing a module

In the module's own repository.

1. Raise `version` in `<id>/module.json` and add a section to
   `<id>/CHANGELOG.md`. The manifest is the only place a module's version lives.
2. If the app's SDK moved under you, re-pin it: `npm run sdk:sync`, then
   `npm run sdk:check`. `npm run sdk:drift` says what the app has changed since
   the pin.
3. `npm run release:check` — `npm run check`, plus what only a release is held
   to (OpenWRT: `pin:check`). The module repos run `sdk:check` **first**, so a
   locally edited vendored copy cannot make the rest of the run answer for a module
   the app could not actually load. `template:check` follows it and holds the shared
   workflows and scripts to their source
   ([MODULE-REPO.md](MODULE-REPO.md), section 4).
4. `npm run pack`, and **write down the printed sha256**. Packing is
   byte-reproducible (a fixed zip timestamp, not the clock), so this hash is a
   property of the source rather than of one build — which is what makes it
   worth putting in a catalog entry at all.
5. Tag `v<version>` and push it. `release.yml` re-runs every check, packs, and
   asserts **exactly one** zip is attached: two would turn every install into a
   guess.
6. Confirm the published asset hashes to what step 4 printed:

   ```bash
   curl -sL <download-url> | sha256sum
   ```

   A mismatch means the builds differ. A catalog entry carrying the step 4 hash
   cannot verify the published asset; a first-party repository may still
   receive owner trust. Resolve the mismatch
   before vouching for the published archive in the catalog.

---

## 4. Agent and package sub-releases

Two repositories publish a second series of artefacts beside the module itself:
OpenWRT's router packages (`pkg-v*`) and Services' BoredAgent (`agent-v*`).

**Both use `--latest=false`, and both go before the module release.**

1. Tag the sub-release (`pkg-v1.4.0`, `agent-v1.0.0`) and let its workflow
   publish with `--latest=false`.
2. Pin it in the module's own code — `npm run pin:packages --release <x>` for
   OpenWRT, the version and sha256 in `main/agent/manifest.ts` for Services —
   and commit.
3. Only then tag the module (§3).

**Why the order and the flag both matter.** The app finds a module by asking for
the repository's `releases/latest` and taking the single module zip attached to
it. A sub-release that claims `latest` therefore hides the module from every
install: the app asks, gets a release holding router packages or an agent
tarball, finds no module zip, and reports the repository as having no release.
This has happened once, when `pkg-v1.4.0` was published before any `v*` tag
existed.

---

## 5. Catalog and lists

### 5.1 Refreshing an entry a module already has

In **this** repository, after the module's release is published, download the
asset and let the script write the entry:

```bash
curl -fsSL -o /tmp/disk-2.1.1.zip <download-url>
npm run modules:catalog-entry -- /tmp/disk-2.1.1.zip --url <download-url>
```

Put the printed entry in `registry/modules.json` in place of the module's old
one. Its `description` is the manifest's, and the Modules page shows the
catalog's: where the old entry says more (`processes` and `openwrt` do today),
keep the old `description`.
**The archive must be the downloaded asset, not a local build**: `sha256`
is taken from the file you give the script, and what installs compare it with is
the published file. It must also equal the hash from §3 step 4; §3 step 6 says
what a mismatch means. `verifiedAt` is today unless you add `--date YYYY-MM-DD`.

The script prints no entry when one breaks a rule, and
`tests/unit/server/registry-catalog.test.ts` holds the whole file to the same
rules. What no rule can see is a `minAppVersion` that was not raised with the
release, so do not edit that field by hand: the script copies it from the
manifest. Forgetting it is worse than it looks, because the catalog entry is what
the Update button reads, not the manifest inside the archive. An entry still
claiming `0.4.0` for a module that now needs `0.6.0` lights the button up for
everyone on the older app, downloads the zip, and fails at grading: the one case
the dimmed-button-with-a-reason design exists to prevent.

`registry/modules.json` on `main` **is** the catalog every install reads, live
and without an app release — which is the whole benefit and the whole risk. An
entry naming an asset that does not exist is a 404 in everyone's Settings until
the release catches up.

### 5.2 Adding or removing a first-party module

Two lists mean two different things, and a module can be in either, both or
neither:

| List | Says | Takes effect |
|---|---|---|
| `OFFICIAL_MODULES` (`shared/modules.ts`) | "this first-party module is developed at `owner/repo`" — discovery, offered in Settings out of the box | needs an app release |
| `registry/modules.json` | "a maintainer reviewed *this exact archive*, here is its hash" — verification | as soon as it is merged |
| `OFFICIAL_MODULE_OWNERS` (`shared/modules.ts`) | "this owner is ours" — provenance, no listing | needs an app release |

**Adding one** (a tenth first-party module): release the module repository
first, then in this repository change every place the id is written —
`shared/modules.ts` (`OFFICIAL_MODULES`), `registry/modules.json`, the module
table in `MAINTENANCE.md`, the counts in `docs/MODULES.md` and `README.MD`, and
the "copy one of the nine" list in `MODULE-REPO.md`. Ship it in an app release.

**Removing one from the lists without unpublishing it** — what was done to
Services in 0.5.0 — means taking it out of **both**. Removing it from
`OFFICIAL_MODULES` alone leaves it on the page, because `mergeListings` folds
catalog entries into the same list. It stays installable by repository name, and
`isOfficialModuleRepo` keeps it trusted, so the user gets an `official` badge
and no unknown-source dialog. Update the same doc set as above, and add the id
next to `service-fleet` in `uncheckedModules` (`scripts/release-rules.ts`):
otherwise `release:check` no longer says when that module was not checked.

### 5.3 What the user sees for a module with no entry

| Source | Verdict | Dialog |
|---|---|---|
| Catalog entry matches the exact archive | `catalog-verified` | none |
| No entry, repository under a first-party owner | `official-owner` | none |
| No entry, anybody else's repository | `unverified-source` | "Unverified module", must confirm |
| A file picked off disk | `unverified-source` | always — a file has no provenance to bind to |

---

## 6. Verifying the release

Do these on the clean machine from §0, not on the machine you built on.

1. **Fresh install**, the documented one-liner. It must reach a running server
   and a usable UI with no manual steps.
2. **Update from the previous version.** Install the previous release first,
   connect it, add an account and install a module, *then* update. Settings,
   accounts and any custom module must all come across; `data/` must survive.
3. **Install every module** through Settings → Modules. Each should grade
   `catalog-verified` (or `official-owner` for one with no entry), install, and
   show its page and widget without a restart.
4. **Re-check the hashes** you vouched for:

   ```bash
   curl -sL <download> | sha256sum
   ```

   against each `sha256` in `registry/modules.json`. Check it rather than assume
   it — the cost of being wrong is every user seeing an unverified warning for a
   module you reviewed.
5. **Uninstall one module** and confirm its folder, its config and its
   `data/module-data/<id>/` (records included) are gone, and that the app is
   still healthy.

---

## 7. When a release is bad

The updater follows `releases/latest` unconditionally
(`server/services/updater.ts`), so a bad release reaches everyone who presses
Check for updates. There is no yank.

| Situation | Do |
|---|---|
| Caught before anyone updated | `gh release delete <tag> --yes` and `git push --delete origin <tag>`. `releases/latest` falls back to the previous release |
| Already downloaded by users | **Roll forward, do not delete.** Fix, bump the patch version, release again. Deleting a release people already have makes their installed version unresolvable and tells them nothing |
| The catalog vouches for a bad module archive | Revert the `registry/modules.json` entry to the previous version on `main`. This takes effect within the 24-hour cache for everyone, without an app release — the fastest lever available |
| A module release breaks on an app version it claims to support | Raise its `minAppVersion` and release a patch. The gate is an **error**, not a warning, so this stops the pairing rather than warning about it |

Whatever the case, add a `docs/CHANGELOGS.MD` entry saying what went out and
what replaced it. A version that silently disappears is worse than one that is
documented as bad.

---

## 8. Release readiness checklist

All of these ticked means the app and its modules are ready to install, update
and manage. Any of them unticked means they are not, whatever the workflow said.

- [ ] Tag and `package.json` / `module.json` version agree
- [ ] `npm run release:check` passes locally with `BM_MODULE_REPOS` set, and prints no `NOT CHECKED` line
- [ ] `modules.lock.json` is regenerated and committed
- [ ] The channel tables in `ARCHITECTURE.md` match the code (`npm test` proves it)
- [ ] `CHANGELOGS.MD` (app) or `<id>/CHANGELOG.md` (module) has an entry
- [ ] The workflow published exactly the expected assets, correctly named
- [ ] Sub-releases were published `--latest=false`, **before** the module release, and are pinned in code
- [ ] Every catalog entry names an asset that exists, and its sha256 matches a re-downloaded copy
- [ ] A fresh install on a clean machine works from the documented one-liner
- [ ] An in-app update from the previous version keeps settings, accounts and custom modules
- [ ] Every module installs from Settings and grades `catalog-verified` or `official-owner`
- [ ] Uninstalling a module removes its folder, its config and its stored records

---

## Related

- [MAINTENANCE.md](MAINTENANCE.md) — schema versions, the test matrix, reviewing a community module, reading the logs
- [DEPLOYMENT.md](DEPLOYMENT.md) — what is inside a release, and what `install.sh` / `update.sh` do
- [MODULE-REPO.md](MODULE-REPO.md) — building a module repository, the vendored SDK, LF, reproducible packing
- [MODULE-RULESET.md](MODULE-RULESET.md) — the manifest, the UI spec, and every installer check
- [registry/README.md](../registry/README.md) — the catalog file's schema
