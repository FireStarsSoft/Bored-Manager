# Changelog

Changes for the current source version. Notes for 0.7.0 and every earlier
version (0.7.0, 0.6.1, 0.6.0, 0.5.0, 0.4.3 to 0.4.0, 0.3.7 to 0.3.0, 0.1.0,
0.0.1) are no longer in this file. They are kept, complete, in this file as of
the `v0.7.0` tag: `git show v0.7.0:docs/CHANGELOGS.MD`, or
[docs/CHANGELOGS.MD at v0.7.0](https://github.com/FireStarsSoft/Bored-Manager/blob/v0.7.0/docs/CHANGELOGS.MD).
Published artifacts are listed in
[GitHub Releases](https://github.com/FireStarsSoft/Bored-Manager/releases).
Modules keep their own changelogs in their repositories; installed copies are
available in Settings → Modules → Details.

An **Unreleased** entry describes source changes, not a published artifact or
completed acceptance. Current compatibility and migration guidance remains in
[MODULE-RULESET.md](MODULE-RULESET.md#versioning),
[MODULES.md](MODULES.md#what-an-app-update-does-to-modules) and
[MAINTENANCE.md](MAINTENANCE.md#schema-versions).

## Unreleased

**For operators**

- **Node.js 22.12 is the minimum.** 0.8.0 also runs on Node.js 20.19. The
  installer refuses an older Node.js before it changes anything, and so do the
  in-app update check and `scripts/update.sh` of this version. The updater of
  0.8.0 and earlier does not look: it moves the app aside, the new installer
  refuses, and the old version is put back.

**For module authors**

- **A paged source without `minAppVersion` 0.8.0 is a spec error.** The installer
  refuses such a module, and an installed one does not show that page. 0.8.0
  accepts it.

## 0.8.0

**For module authors**

- **Paged invoke sources.** An `invoke` source of a `table`, or of a select's
  `optionsFrom`, can set `paged: true`. The app then appends one `PageQuery`
  (`offset`, `limit`, `filter`, `sort`; a leading `-` sorts descending) after
  the source's own `args`, and the method returns a `DataPage` (`rows`, `total`,
  `matching`, `capped`, `read`, `auditing`). The module filters, sorts and cuts
  the page; the app does none of that for a paged source. A reply that is not a
  valid `DataPage`, or that carries more rows than `limit`, is shown as an
  error, not as an empty page. `paged` is refused on any other block, together
  with `path`, and on a table that declares `groupModes`.
- **A spec that uses `paged: true` needs an app >= 0.8.0.** Declare
  `minAppVersion: "0.8.0"` in the module manifest. `MODULE_API_VERSION` is
  still 2, so the API version does not stop an older app from loading such a
  module; only `minAppVersion` does. Sources without `paged` behave as before.
- **Paged tables** show matching/total counts as the module reports them
  (`Unknown` when a count is `null`, "Not read yet" when `read` is false, the
  audit progress when `auditing` is set), page sizes of 50, 100 and 500, and
  Previous/Next. Search is sent to the module after a 250 ms pause. When a
  refresh fails, the rows already read stay on screen, marked stale. Row
  selection covers the current page only and is cleared when the page, search,
  sort or machine changes. Polling stops while the block or the browser tab is
  hidden.
- **Paged selects** read options only while the list is open, search on the
  module side, and page with Previous/Next options.
- **`npm run modules:consumers`** type-checks and compiles other module
  repositories against this app's SDK, manifest rules and UI spec rules
  (`scripts/check-module-consumers.mjs`, needs `--module` and `--out`).

**For operators**

- **Larger RPC frames.** The largest inbound WebSocket frame goes from 2 MiB to
  16 MiB, and the per-socket inbound queue from 8 MiB to 16 MiB. That leaves
  room for a checked module form whose `file` field allows a 4 MiB text bundle
  (the default is 1 MiB). This raises what one client can
  send, and what the server buffers for it, to the same figures. It applies equally when
  authentication is off: then any client that can reach the port can send
  16 MiB frames. The request rate, the queue length (64 frames) and the 8 MiB
  cap on one outbound message are unchanged.
- **SSH host key fingerprints** are shown the way OpenSSH prints them,
  `SHA256:` followed by unpadded base64, on the three screens that ask to trust
  a host. They were shown as hex before, which does not match what
  `ssh-keygen -lf` prints. The stored value is unchanged. The SSH host-key
  error message uses the same form.
- **Login lockouts survive updates.** `install.sh --refresh` now keeps
  `data/auth-lock.json` and its `.bak` recovery copy, and in-app updates started
  from this version onward carry them over too. The in-app update *to* 0.8.0
  still runs the previous version's updater, so that one update still lifts
  lockouts.

**For module authors (storage)**

- **A declared `storage.config.maxKB` / `storage.hostData.maxKB` is honoured.**
  Writes were held to a flat 512 KB whatever the manifest declared; now the
  module's own grant applies, 512 KB by default and 4096 KB at most. A module
  that declared less than 512 is now held to what it declared. A module that
  declares more than 512 needs `minAppVersion: "0.8.0"`: older apps keep the
  512 KB cap.

**Fixes and small changes**

- The preset buttons on the Terminals page (Shell, watch nvidia-smi, glances,
  lazydocker), Update lists, Upgrade all and Autoremove on the Packages page,
  and reconnecting to a saved machine no longer fail. Each leaves out an
  optional value, which reached the server as `null` and was refused. Versions
  0.3.3 to 0.7.0 have this fault.
- A terminal that cannot be opened now says why, on the Terminals page and in a
  module's `terminal` block, and so does a package action. A refused request
  used to show nothing.
- After a switch to another machine, the Packages page shows and changes only
  the machine on screen. Upgrade and Install in a row could still run on the
  machine shown before, and a late answer or an open confirmation of that machine
  stayed on the page. Versions 0.3.3 to 0.7.0 have this fault.
- Long-window chart thinning (the server's `downsample` and the browser's
  `thin`) no longer counts a missing value as 0. Each value is averaged over the
  samples that read it, and a bucket with no reading leaves a gap. The
  Overview page's cards leave a missing stored value out too.
- The highest label on a chart's axis stays on one line. "10.7 KB/s" used to
  wrap and lose its upper half.
- The handle that moves an Overview card no longer sits on the title of a module
  card that starts with a titled section: the module's icon now stands beside the
  title, as on the built-in cards.
- On a phone the Overview is one column of cards, in the order of the wide
  layout, with their titles in full. Dragging there changes only the order, and
  resizing needs a wider screen.
- The interval label on a module's Overview card stands in the header row of the
  card's first section. It used to cover the refresh button on File systems and
  Container resources. On a card without such a row, such as the fleet status
  wall of Services, the label and the handle still float over the content.
- Tabs stand above their text and the open one is marked, in Settings → Modules
  → Details and on the Terminals page. The styles looked for marks the tab
  component does not set. The same rules draw the separator lines and the joined
  corners of button groups, such as the time window picker.
- The buttons of the "no password yet" and "new address is not live yet" notices
  in Settings stand under the text. They used to push the text away from its icon.
- A searchable select shows the "Select…" placeholder when nothing is
  selected, shows the value when the selected option has an empty label, and
  `SelectField` keeps its `size` when it switches to the searchable form.
- The module rules page lists `commandMethod` on a `terminal` block among the
  fields that need a newer app (0.6.0; an older app refuses the install).

- A `stat` sparkline no longer draws a value that was not read as 0. A point
  whose value is missing or not a finite number is left without a value.
- A select with more than 20 options becomes a searchable list. This applies to
  every select built on the app's select field, not only to module forms.
- Libraries with known security faults are updated: `multer`, `body-parser`,
  `proxy-addr`, `qs`, `es-toolkit` and `ws` in the shipped app, and several
  build tools. `npm audit` reports none on 23 December 2026.
- The root version in `package-lock.json` was still 0.4.0; it now matches
  `package.json`.
- `npm run modules:catalog-entry` prints the catalog entry for a downloaded module
  release, and a unit test checks every entry of `registry/modules.json`.
- `scripts/package.sh --check` knows `CLAUDE.local.md` as a development
  leftover that is not packaged.
