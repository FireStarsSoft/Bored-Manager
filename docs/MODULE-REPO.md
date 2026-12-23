# A module in its own repository

[MODULE-RULESET.md](MODULE-RULESET.md) covers module authoring. This guide covers
separate repositories, used by all nine first-party modules since 0.4.3, with
release tags, CI and catalog entries. Repository layout does not change the
manifest, blocks, lifecycle or installer checks: the same rules apply to
`modules/` folders in a release and GitHub zips.

---

## 1. When you need one, and when you do not

A module can be shared without a separate repository:

| You want | Do this |
|---|---|
| Something for your own install | drop the folder in `modules/` and restart the server (**Reload** only rebuilds a module the app already lists). No repository, no packaging, no release |
| To send it to one other person | `npm run modules:pack -- <id>` and hand over the zip |
| Versions, a changelog people read, CI, and updates that arrive in the app | a repository of its own |

Only the last row needs this guide: tags pin bytes, CI refuses failed releases,
the in-app **Update** button discovers releases, and catalog `sha256` values
can be checked against rebuilds. **The repository layout below requires a
published release**; section 9 explains the archive-layout constraint.

---

## 2. Starting: copy one of the nine

Use the [Hello example](examples/hello/) for a small module, or copy a
first-party repository when you need its SDK, CI and packaging setup. Check its
current scripts rather than assuming every repository has the same commands:

- [Bored-Manager-Processes](https://github.com/FireStarsSoft/Bored-Manager-Processes) — the smallest of them: two pages, three methods, no streams
- [Bored-Manager-BMC](https://github.com/FireStarsSoft/Bored-Manager-BMC) — small, one page, config a user edits
- [Bored-Manager-Sensors](https://github.com/FireStarsSoft/Bored-Manager-Sensors) — one poller, five series streams, an Overview widget
- [Bored-Manager-Disk](https://github.com/FireStarsSoft/Bored-Manager-Disk) — a fast and a slow interval in one module, gated on `ctx.streamActive`
- [Bored-Manager-GPU](https://github.com/FireStarsSoft/Bored-Manager-GPU) — charts, streams, a flat `main/`
- [Bored-Manager-Network](https://github.com/FireStarsSoft/Bored-Manager-Network) — a check/apply pair that writes the target's kernel settings
- [Bored-Manager-Container](https://github.com/FireStarsSoft/Bored-Manager-Container) — two engines, bulk actions
- [Bored-Manager-Services](https://github.com/FireStarsSoft/Bored-Manager-Services) — id `service-fleet`; intentionally unlisted, installed by repository name or release zip
- [Bored-Manager-OpenWRT](https://github.com/FireStarsSoft/Bored-Manager-OpenWRT) — `main/` split into folders, with the size check that keeps it split

These are the usual places to rename, then run the copied repository's checks:

| # | Where | What |
|---|---|---|
| 1 | the module folder itself | `gpu/` → `<your-id>/` |
| 2 | `<id>/module.json` | `id` **must equal the folder name** — the packer and the installer both check it |
| 3 | `package.json` `name` | the repository's npm name, not the module id |
| 4 | `package.json` `boredManager.moduleId` | the module id; the shared scripts and workflows read it here and nowhere else |
| 5 | `package.json` `pack` script | `node scripts/package-module.mjs <id> dist` |
| 6 | `tsconfig.json` `include` | the module folder |
| 7 | `README.md` | the repository name, the install table, the layout block |

Search the copied repository for its old id and repository name. Validate the
pack command and workflow separately; typechecking alone does not exercise
them.

---

## 3. What is in the repository

```
<id>/                the module, and nothing else — this folder is what ships
  module.json          manifest: pages, widgets, streams, methods
  main/                the main half, compiled by the app at install time
  ui/pages/*.json      page specs
  ui/widgets/*.json    Overview widget specs
  README.md            what the module does — shown in Settings → Details
  CHANGELOG.md         module versions, independent of the app's
shared/              vendored copy of the app's shared/ — what `@shared/*` means
vendor/              vendored copy of the app's module compiler, plus two shims
tests/               unit tests for main/, on the app's own module harness
scripts/             packaging, the SDK sync, the release steps, and the checks CI runs
.github/workflows/   ci.yml, release.yml, sdk-drift.yml
.nvmrc               the Node line the release and the drift check run on
sdk.lock.json        which app ref the two vendored folders came from
template.lock.json   hashes of the files every module repository shares
.gitattributes       LF, everywhere — see section 5
```

**Nothing that is not part of the module goes into `<id>/`.** No test, no
script, no CI config, no `node_modules`. The app hashes that folder byte for
byte and compares it with what it recorded at install time; a stray file is not
a cosmetic problem, it is a different hash.

---

## 4. `sdk.lock.json` and `scripts/sync-sdk.mjs`

A module's main half is compiled **by the app**, and the compiler allows it to
import exactly two things: its own files, and `@shared/*` — which resolves to
the *app's* `shared/` folder, not to anything shipped with the module.

Outside the app, that folder does not exist. So the repository keeps a copy of
it, pinned to one app ref and hashed:

```json
{
  "version": 1,
  "repo": "FireStarsSoft/Bored-Manager",
  "ref": "v0.4.2",
  "files": [{ "from": "shared/modules.ts", "to": "shared/modules.ts", "sha256": "…" }]
}
```

`vendor/module-compiler.ts` is vendored for the same reason and for one more:
`npm run compile` then runs the app's **real** scope guard rather than a
re-implementation of it that could quietly disagree about what an import is
allowed to reach. `vendor/store.ts` and `vendor/modules-host.ts` are the only
two files written here rather than copied — they answer the two questions the
compiler asks its host (where is the app root, where is a module folder), which
is what lets the compiler itself stay a byte-for-byte copy.

**Vendor all of `shared/`, not the two files you happen to import.** Those files
import each other, and a partial copy fails to typecheck the first time the app
adds a cross-import — a failure that looks like your bug and is not.

Four commands, and when each is the right one:

| Command | Online? | Use it |
|---|---|---|
| `node scripts/sync-sdk.mjs --check` | no | in CI, and first in `npm run check`: did someone edit a copy? |
| `node scripts/sync-sdk.mjs` | yes | after a merge conflict mangled one; re-fetches at the current pin |
| `node scripts/sync-sdk.mjs --ref v0.6.0` | yes | move the pin to a new app release, then `npm run check` |
| `node scripts/sync-sdk.mjs --against main` | yes | what has the app changed since the pin? Run weekly by `sdk-drift.yml` |

`--check` runs first in `npm run check` on purpose: everything after it
typechecks and compiles against the vendored copy, so a locally edited copy
would make the whole run answer for a module the app cannot actually run.

**A vendored file is never the place to fix anything.** If `shared/` is wrong,
it is wrong in the app.

The drift job is a weekly question, not a failure. A module compiled against an
older SDK still installs and still runs — `minAppVersion` is what actually
gates that. Re-pin when you want something the newer app added, and after the
app cuts a release your module's next one should be built against.

The pin may lag an app release. Re-pinning SDK/tooling outside `<id>/` does not
change the module archive's source. It still needs compatibility checks before
the next release; a hash pin alone does not establish runtime compatibility.

### The files every module repository shares

The three workflows, `.nvmrc`, `vitest.config.ts` and the scripts for the sync,
the packer, the specs, the compile step and the release are the same in every
first-party repository, byte for byte. Their source is
[`module-template/`](module-template/) here. Each repository records their hashes in
`template.lock.json`, which has the format of `sdk.lock.json` and is read by the
same script through `--lock`:

| Command | Online? | Use it |
|---|---|---|
| `npm run template:check` | no | in `npm run check`, right after `sdk:check`: did someone edit a copy? |
| `npm run template:sync` | yes | copy the files again from this repository's `main` |
| `npm run template:sync -- --from <app checkout>` | no | the same, from a local checkout |

A change is made in `module-template/` first, then copied to every repository:

```bash
for r in <module repositories>; do (cd "$r" && npm run template:sync -- --from <app checkout>) || break; done
```

The loop copies the files a lock names. For a file that is new in `module-template/`,
first add its entry (`from`, `to`, an empty `sha256`) to each `template.lock.json`.

What differs between repositories stands in their `package.json`:
`boredManager.moduleId`, and `release:check`, the checks a release has to pass.
That is `npm run check`, plus what only a release is held to; OpenWRT adds
`pin:check` there. A repository that needs its own version of a shared file leaves
that file out of its `template.lock.json`: the missing entry is the record.

---

## 5. `.gitattributes`, and why it is not a style preference

```
* text=auto eol=lf
```

The app hashes `modules/<id>/` **byte for byte** (`moduleFolderHash` in
`server/services/modules-host.ts`) and stores that hash when it installs. On
every start, and on every **Verify**, it hashes the folder again and compares.

A checkout with different line endings produces different bytes and archive
hashes from CI. It therefore cannot match the reviewed catalog hash. Changing
line endings **after installation** makes the folder stop matching its recorded
hash; activation refuses that modified folder unless `BM_DEV=1` is set. Packing and installing an
unchanged CRLF folder does not by itself make its install-time integrity record
incorrect.

The same applies to `shared/` and `vendor/`: `sdk.lock.json` records their
hashes, so a CRLF checkout fails `sdk:check` too. `sync-sdk.mjs` writes LF
explicitly for this reason even when copying from a local checkout.

---

## 6. `npm run check`

Repositories using the first-party template run these checks locally and in CI.
Use their `package.json` and workflow as the command reference:

```bash
npm run check   # sdk:check → template:check → typecheck → test → specs → compile
```

| Step | What it proves |
|---|---|
| `sdk:check` | the vendored copies are still the app's, byte for byte |
| `template:check` | the files every module repository shares are still the shared ones |
| `typecheck` | `tsc` over the module, the vendored SDK and the tests |
| `test` | Vitest over `tests/`, on the app's own `moduleHarness` |
| `specs` | every `ui/*.json` through the app's real spec validator |
| `compile` | esbuild through the app's real scope guard — catches an import a module may not make |

`npm run pack` is not in `check`; CI runs it as a separate step, because the zip
is what people install and packaging applies rules of its own. A release should
not be able to fail for something a push could have found first. For the same
reason CI then runs the two release steps of `scripts/release-module.mjs`, the
tag check and the notes, and does all of this on every Node line the module
supports.

For a large `main/` tree, add repository-specific size and import-boundary
checks where they help maintainability. The app's compiler enforces the module
boundary; it does not enforce internal architecture or file-length limits.

When changing the app's SDK, use its `npm run modules:consumers -- --module
<fixed-module-folder> --out <new-output-directory>` checker as well. Repeat
`--module` for multiple consumers. This validates real source and UI specs
against the current host types/compiler; it does not replace runtime tests.

---

## 7. `npm run pack`, and why the same source packs to the same bytes

The repository's `scripts/package-module.mjs` is the app's own script with four
changes:

1. a module id resolves against the repository root rather than a `modules/`
   folder;
2. **every entry carries a fixed timestamp instead of the clock;**
3. an archive that is already there is replaced only with `--overwrite`;
4. the archive's `sha256` is written beside it, in a folder that is made when it
   is missing.

The second is the interesting one. The zip format stores a modification time
per entry, so packing twice from the same source at two different moments
produces two different files with two different hashes. With the timestamp
fixed — and the file list sorted, the paths written with forward slashes, and
the external attributes zeroed — the archive is a function of the source alone.

That is what makes the `sha256` in `registry/modules.json` mean something. It
stops being "the hash of the file that happened to be uploaded" and becomes a
claim anyone can check by cloning the tag and packing it themselves. It is also
how a release is verified before it is announced: pack, hash, delete `dist/`,
pack again, and the two hashes must agree. The packer does not replace an archive
that is already there, because its name is that of a version somebody may have
published; `npm run pack -- --overwrite` rebuilds one on purpose.

```bash
npm run pack                      # dist/<id>-<version>.zip and its .sha256
sha256sum dist/<id>-*.zip
```

---

## 8. `release.yml`: what a tag does

> The full release sequence — including the agent and package sub-releases that
> have to go **before** a module tag, and the catalog step that has to go after
> — is in [RELEASE.md](RELEASE.md). What follows is what this repository's own
> workflow does with the tag once you push it.


Pushing `v<version>` publishes straight from the runner, so that job re-checks
everything a push would have and three things a push cannot:

1. **The tag matches `<id>/module.json`.** The manifest is the only place the
   version lives — the app reads it from there — so the tag has to agree with
   the manifest, not the other way round. `scripts/release-module.mjs tag`
   compares them.
2. `npm run release:check`, then `npm run pack`, from a clean checkout.
3. **Exactly one `.zip` is attached.** The app picks a module archive by "the
   only zip asset that is not the app's own `bored-manager-X.Y.Z.zip`", so a
   second one turns every install into an error rather than a guess. The
   `.sha256` goes up beside it. `scripts/release-module.mjs notes` refuses
   anything else. CI runs both commands of that script on every pull request, so
   what is left for the tag to show is the tag trigger, what `release:check` adds
   to `check`, and the upload.

Cutting one:

```bash
# 1. version in <id>/module.json, a section in <id>/CHANGELOG.md
npm run release:check && npm run pack     # note the hash
git commit -am "release <id> <version>"
git tag -a v<version> -m "<id> <version>" && git push origin v<version>
gh release view v<version>
curl -sL <download-url> | sha256sum   # must equal what pack printed
```

---

## 9. A release is not optional

**A repository using the multi-directory layout above needs a module release.**

Given `owner/repo`, the installer asks for the latest release and falls back to
the default branch's source zip if there is none. That fallback works only when
the repository *is* the module — `module.json` at the archive root, or in a
single directory inside it, which is all `findArchiveRoot`
(`server/services/download.ts`) looks for.

A repository laid out as section 3 describes unpacks to a root holding
`<id>/`, `shared/`, `vendor/`, `tests/`, `scripts/` and the rest. There is no
single directory, and no `module.json` at the top. The fallback finds nothing
and the install ends in `MODULE_ARCHIVE_INVALID`.

So the app does not offer it. A repository whose latest-release check comes back
`no-release` shows a dimmed button and says so, rather than an enabled one that
could only fail. The same is true of the **Update** button on an installed
module (section 11).

The practical consequence: **cut the release before you add a catalog entry,
and before you tell anyone the repository name.** An entry pointing at a
download that does not exist is a broken install for everyone who reads the
list.

---

## 10. Getting listed

Two lists, and they assert different things:

| | The built-in list | The community catalog |
|---|---|---|
| Lives in | `OFFICIAL_MODULES` in `shared/modules.ts`, compiled into the app | `registry/modules.json` on the update repository's `main` |
| Says | "this first-party module is developed at `owner/repo`" | "a maintainer reviewed *this exact archive*, and here is its hash" |
| Carries | id, name, description, repo. **No version, no URL, no hash** | version, download URL, `sha256`, `minAppVersion`, `verifiedAt` |
| Changing it needs | an app release | a merged pull request |
| Can grant `catalog-verified` | **no** | yes |
| Works offline | yes | only from cache |

The built-in list is **discovery, not verification**. It carries no hash on
purpose: a hash belongs to one release, and pinning one into the app would
restore exactly the coupling that moving these modules out of the app repository
removed.

Only the catalog can make an install `catalog-verified`, and only when the
download URL you installed from *is* the entry's `download` and the zip's
`sha256` matches. A file picked from disk never earns it — there is no
provenance to bind to an entry — even when it is byte for byte a reviewed
release.

To propose an entry, see
[MODULE-RULESET.md § Getting into the catalog](MODULE-RULESET.md#getting-into-the-catalog).
A maintainer reviews the **code**, not just the hash. Until it merges,
installing still works; the user confirms past an `unverified-source` warning.

---

## 11. What a user sees

In **Settings → Modules**:

- Your module appears in the lower list if either list names it, **or** if it is
  installed and the app recorded the repository it came from. That last case is
  how a module someone found themselves still gets told about its own releases.
- **Check for updates** asks `api.github.com/repos/<repo>/releases/latest`, once
  per distinct repository, and caches the answer for six hours. Nothing asks
  GitHub on its own — opening Settings reads only the cache.
- Every installed module's row carries an **Update** button next to Uninstall.
  It is always there, and dimmed when there is nothing to update to, with the
  reason as its tooltip: no release yet, not checked yet, already the latest,
  the app is too old for this release's `minAppVersion`, or the app does not
  know where the module came from.
- Pressing it opens a panel **under that module's own row** — a progress bar,
  and a collapsed console holding the whole transcript: `resolving owner/repo`,
  the release it picked, bytes downloaded, unpacked, `graded <id>@<version>`,
  then the checks and an Install button. Nothing is written before the user has
  seen the checks, exactly as for a pasted URL.

Two things that decide how that reads for your module:

- **`CHANGELOG.md` is what they read before overwriting a working module.** It
  is one of the two files Settings → Details fetches. A version with no entry
  is a version nobody can evaluate.
- **`minAppVersion` is the only thing that stops your module being installed
  somewhere it cannot work.** Raise it the moment you use something a newer app
  added — a new `ctx` member, a new block type, a new icon.

---

## 12. Working on it without packing anything

The fastest loop, and the one to use while a bug is still being hunted:

```bash
cp -a <id>/ /path/to/install/modules/<id>/
# Settings → Modules → Reload
```

Reload recompiles the folder on disk and brings the module back to life — no
restart, no zip, no install transaction. Edit, copy, Reload.

It skips real things, though, so it is a development loop and not a test:
packaging, grading, the install transaction and activation all happen on the
other path. Before a release, install the **zip** at least once — from
**Settings → Modules → From file** — and use the module from that install.
That is where a file left out of the archive, or a line ending that moved,
actually shows up.

Expect `unverified-source` on a picked file. It is correct: a file has no
source to bind to a catalog entry.

---

## Related

| | |
|---|---|
| [MODULE-RULESET.md](MODULE-RULESET.md) | writing the module: manifest, `main/index.ts`, every block, every installer check |
| [MODULES.md](MODULES.md) | how the app manages modules: lifecycle, catalog, integrity, what an app update does to them |
| [MAINTENANCE.md](MAINTENANCE.md) | reviewing a community module and maintaining schema/file contracts |
| [RELEASE.md](RELEASE.md) | the ordered app/module/package release procedure |
| [examples/hello/](examples/hello/) | a complete working module to copy before any of this matters |
