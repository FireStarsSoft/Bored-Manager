# A module in its own repository

[MODULE-RULESET.md](MODULE-RULESET.md) is how to write a module. This is how to
ship one from a repository that is not the app's — which is how all nine
first-party modules are developed since 0.4.3, and the layout to copy if you
want release tags, CI and a catalog entry of your own.

Everything here is a property of the *repository*. Nothing in it changes what a
module is or what it may do: the manifest, the blocks, the lifecycle and every
installer check are the same whether the folder came from `modules/` in a
release or from a zip on GitHub.

---

## 1. When you need one, and when you do not

A module is a folder. Two of them are already enough:

| You want | Do this |
|---|---|
| Something for your own install | drop the folder in `modules/` and press **Reload**. No repository, no packaging, no release |
| To send it to one other person | `npm run modules:pack -- <id>` and hand over the zip |
| Versions, a changelog people read, CI, and updates that arrive in the app | a repository of its own |

The last row is the only one that needs this document. It buys four things
nothing else does: a tag that means a specific set of bytes, a CI job that
refuses a release the checks would have failed, an in-app **Update** button
that notices a new release, and a `sha256` in the catalog that a rebuild can be
held against.

It costs one thing: **the app can only install from a repository that has a
published release.** Section 9 explains why, and it is the mistake worth
knowing about before you start rather than after.

---

## 2. Starting: copy one of the nine

Do not build the scaffolding from scratch. Copy a first-party repository, then
rename. They are all the same shape:

- [Bored-Manager-Processes](https://github.com/FireStarsSoft/Bored-Manager-Processes) — the smallest of them: two pages, three methods, no streams
- [Bored-Manager-BMC](https://github.com/FireStarsSoft/Bored-Manager-BMC) — small, one page, config a user edits
- [Bored-Manager-Sensors](https://github.com/FireStarsSoft/Bored-Manager-Sensors) — one poller, five series streams, an Overview widget
- [Bored-Manager-Disk](https://github.com/FireStarsSoft/Bored-Manager-Disk) — a fast and a slow interval in one module, gated on `ctx.streamActive`
- [Bored-Manager-GPU](https://github.com/FireStarsSoft/Bored-Manager-GPU) — charts, streams, a flat `main/`
- [Bored-Manager-Network](https://github.com/FireStarsSoft/Bored-Manager-Network) — a check/apply pair that writes the target's kernel settings
- [Bored-Manager-Container](https://github.com/FireStarsSoft/Bored-Manager-Container) — two engines, bulk actions
- [Bored-Manager-Services](https://github.com/FireStarsSoft/Bored-Manager-Services) — an id that differs from the product name (`service-fleet`)
- [Bored-Manager-OpenWRT](https://github.com/FireStarsSoft/Bored-Manager-OpenWRT) — `main/` split into folders, with the size check that keeps it split

Eight places name the module. Change all eight, then `npm run check`:

| # | Where | What |
|---|---|---|
| 1 | the module folder itself | `gpu/` → `<your-id>/` |
| 2 | `<id>/module.json` | `id` **must equal the folder name** — the packer and the installer both check it |
| 3 | `package.json` `name` | the repository's npm name, not the module id |
| 4 | `package.json` `pack` script | `node scripts/package-module.mjs <id> dist` |
| 5 | `tsconfig.json` `include` | the module folder |
| 6 | `.github/workflows/release.yml` | the two `<id>/module.json` reads in the tag check and the notes |
| 7 | `scripts/check-specs.mjs`, `scripts/compile-module.mjs` | the module folder they walk |
| 8 | `README.md` | the repository name, the install table, the layout block |

`npm run check` catches 2, 5 and 7 immediately. It will not catch 4 or 6 — those
only fail at release time, which is the worst moment to find out, so read them
twice.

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
scripts/             packaging, the SDK sync, and the checks CI runs
.github/workflows/   ci.yml, release.yml, sdk-drift.yml
sdk.lock.json        which app ref the two vendored folders came from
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
| `node scripts/sync-sdk.mjs --ref v0.5.0` | yes | move the pin to a new app release, then `npm run check` |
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

> The pin necessarily lags. Right after an app release, every module repository
> is pinned to the release before it and `sdk-drift` reports differences. That
> is the expected state, not a broken one — re-pinning is a separate commit
> that touches no file inside `<id>/`, so the zip already published stays valid
> and its hash does not move.

---

## 5. `.gitattributes`, and why it is not a style preference

```
* text=auto eol=lf
```

The app hashes `modules/<id>/` **byte for byte** (`moduleFolderHash` in
`server/services/modules-host.ts`) and stores that hash when it installs. On
every start, and on every **Verify**, it hashes the folder again and compares.

A repository without that line hands a Windows contributor CRLF in their
working copy. Everything looks fine: the tests pass, the module runs, the zip
builds. Then the archive they packed hashes differently from the one CI packs,
the catalog entry stops matching, and an install made from their zip reads as
`files modified` — which the host does not merely warn about. **An integrity
that is not `ok` refuses to activate the module**, so the page and the cards
never appear and the reason is three layers away from the line ending that
caused it.

The same applies to `shared/` and `vendor/`: `sdk.lock.json` records their
hashes, so a CRLF checkout fails `sdk:check` too. `sync-sdk.mjs` writes LF
explicitly for this reason even when copying from a local checkout.

---

## 6. `npm run check`

One command, and the same one CI runs, so a pull request that passes locally
passes there:

```bash
npm run check   # sdk:check → typecheck → test → specs → compile
```

| Step | What it proves |
|---|---|
| `sdk:check` | the vendored copies are still the app's, byte for byte |
| `typecheck` | `tsc` over the module, the vendored SDK and the tests |
| `test` | Vitest over `tests/`, on the app's own `moduleHarness` |
| `specs` | every `ui/*.json` through the app's real spec validator |
| `compile` | esbuild through the app's real scope guard — catches an import a module may not make |

`npm run pack` is not in `check`; CI runs it as a separate step, because the zip
is what people install and packaging applies rules of its own. A release should
not be able to fail for something a push could have found first.

**When `main/` becomes a directory tree**, add a `size` step. OpenWRT's
`scripts/check-size.mjs` is the one to copy: it warns over 400 lines, fails over
600, and requires every cross-folder import to go through that folder's barrel
(`main/binding/index.ts`, not `main/binding/planner.ts`). The second rule is the
one that earns its keep — it is what lets a folder be rearranged without
touching a single call site, and the app's own scope guard will not check it,
because as far as the compiler is concerned the module stayed inside itself.

---

## 7. `npm run pack`, and why the same source packs to the same bytes

The repository's `scripts/package-module.mjs` is the app's own script with two
changes:

1. a module id resolves against the repository root rather than a `modules/`
   folder;
2. **every entry carries a fixed timestamp instead of the clock.**

The second is the interesting one. The zip format stores a modification time
per entry, so packing twice from the same source at two different moments
produces two different files with two different hashes. With the timestamp
fixed — and the file list sorted, the paths written with forward slashes, and
the external attributes zeroed — the archive is a function of the source alone.

That is what makes the `sha256` in `registry/modules.json` mean something. It
stops being "the hash of the file that happened to be uploaded" and becomes a
claim anyone can check by cloning the tag and packing it themselves. It is also
how a release is verified before it is announced: pack, hash, delete `dist/`,
pack again, and the two hashes must agree.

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
   the manifest, not the other way round.
2. `npm run check`, then `npm run pack`, from a clean checkout.
3. **Exactly one `.zip` is attached.** The app picks a module archive by "the
   only zip asset that is not the app's own `bored-manager-X.Y.Z.zip`", so a
   second one turns every install into an error rather than a guess. The
   `.sha256` goes up beside it.

Cutting one:

```bash
# 1. version in <id>/module.json, a section in <id>/CHANGELOG.md
npm run check && npm run pack     # note the hash
git commit -am "release <id> <version>"
git tag -a v<version> -m "<id> <version>" && git push origin v<version>
gh release view v<version>
curl -sL <download-url> | sha256sum   # must equal what pack printed
```

---

## 9. A release is not optional

**A repository with no published release cannot be installed from at all.**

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
| [MAINTENANCE.md](MAINTENANCE.md) | reviewing a community module, and releasing the app itself |
| [examples/hello/](examples/hello/) | a complete working module to copy before any of this matters |
