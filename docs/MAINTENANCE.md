# Maintenance

Use this reference for schema changes, release verification, catalog review and
operational diagnosis. The ordered release procedure is in
[RELEASE.md](RELEASE.md); archive and update mechanics are in
[DEPLOYMENT.md](DEPLOYMENT.md).

## Release checklist

Follow [RELEASE.md](RELEASE.md#8-release-readiness-checklist). Before changing a
schema or adding a required runtime file, also check the two sections below.

## What to test before releasing

Run destructive first-run and lifecycle checks only in a disposable test
installation. Automated checks and a successful build do not cover every
interactive or target-dependent behavior.

| Area | Check |
|---|---|
| First run | New `data/`: Overview, Packages, Terminals and Settings work; core cards show readings; eight first-party repositories are offered; Services installs by repository name |
| Auth off/on | Anonymous access works when off; enabling requires the admin password; protected API/socket access requires a session; lockout and host-side unlock work |
| Account isolation | A second account cannot see or operate another account's target or terminals; admin retains access |
| Connections | Local and SSH connect, reconnect and disconnect; unknown/changed host-key prompts; independent browser machine selection |
| Module lifecycle | Enable/disable and reload take effect immediately; disable stops pollers/streams; uninstall removes code, config, records and secrets |
| Install/update | File, URL and catalog paths grade and install; failed compile restores the prior module; reinstall/downgrade requires confirmation |
| Trust/integrity | Exact fresh catalog binding earns verification; file upload does not; edited module files are reported and refused unless `BM_DEV=1` |
| Paged data | Server filter/sort/page requests preserve counts, unread/audit/error states; stale data is labelled; selection stays in its page/scope; hidden views stop polling |
| Dynamic choices | Search and paging request the right target/scope, retain the selected value and report failed/unread responses |
| App update | Previous-version accounts, settings, credentials, sessions and installed modules survive; incompatible modules are reported/quarantined |
| Missing permissions/tools | No sudo or missing optional tools produces a useful reason; unread data is not displayed as measured zero |
| Charts | Short/long windows, card/detail layouts, axis labels, reduced motion and retained history |
| Multi-client cleanup | Detail collection runs while any authorized viewer needs it; closing/disconnecting releases the correct streams and terminals |

## Schema versions

Read the constants and validators at the paths below before changing a format.
The numbers describe independent interfaces.

| Interface | Current version | Change rule |
|---|---|---|
| `SETTINGS_VERSION`, `shared/types.ts` | 7 | Bump for a changed existing shape; add the conversion in `normalizeAppSettings()` in `shared/app-settings.ts` |
| `MODULE_API_VERSION`, `shared/modules.ts` | 2 | Bump only for a breaking runtime or renderer contract; modules with another `apiVersion` are refused |
| `registryVersion`, `shared/modules.ts` | 1 | Unsupported catalog formats produce an empty catalog |
| `REGISTRY_CACHE_VERSION`, `server/services/registry.ts` | 1 | Discard/refetch an unsupported cache; no migration required |
| `CACHE_VERSION`, `server/services/module-updates.ts` | 1 | Same discard/refetch rule for release lookup results |
| Module storage usage ledger, `server/services/module-storage.ts` | 1 | Recompute from module record files rather than migrate |
| `data/users/users.json` | 2 | Reader accepts v1/v2; v1 accounts default `sessionVersion` to 1; writer emits v2 |

Settings normalization creates a fresh known-field document, fills missing
values from defaults and rewrites an older version. Keep guarded migration
branches so old installations and imported settings still convert. Existing
migrations include module flags/widgets (v3), server/auth/update (v4), theme
(v5), Docker → Container keys (v6), and allowed Hosts/proxy trust (v7).

Optional manifest/block fields generally do not require a module API bump:
older validators ignore them. Runtime members may be absent and renderer
behavior may be silently ignored, so modules using additions must set the
appropriate `minAppVersion`. See the SDK [versioning rules](MODULE-RULESET.md#versioning).
A breaking module API bump requires compatible releases from every module
repository, plus an update to the Hello example.

The module registry (`data/user-settings/modules.json`) is normalized
field by field; a malformed optional value should degrade without preventing
server startup.

## Keeping the two required-file lists in step

| List | Purpose |
|---|---|
| `REQUIRED_ENTRIES`, `scripts/package.sh` | Files the packager requires; includes additional distribution files |
| `REQUIRED_UPDATE_ENTRIES`, `server/services/update-archive.ts` | Files the in-app updater requires to boot and rebuild |

The packaging list must contain every path the updater requires. Add a new
mandatory runtime file to both lists. Classify new root entries in the
packager's include/exclude lists too; `package.sh --check` rejects unknown ones.

## Releasing a first-party module

Module versions and releases belong to their own repositories. The current
[README module table](../README.MD#modules) lists all nine. Services uses the id
`service-fleet` because `services` is reserved for an app history stream; it is
intentionally absent from both the built-in listing and catalog.

Follow [RELEASE.md](RELEASE.md#3-releasing-a-module) to publish, then update the
catalog only after the asset exists. Preserve `minAppVersion` as well as the
version, URL, hash and review date. `OFFICIAL_MODULES` is discovery and needs an
app release to change; `registry/modules.json` is exact-archive review and is
read from the update repository without waiting for an app release.

A multi-directory repository with `<id>/`, `shared/`, tests and tooling needs a
published module zip: its default-branch source archive is not an installable
module root. See [MODULE-REPO.md](MODULE-REPO.md).

## Reviewing a community module

Before merging an entry into `registry/modules.json`:

- The catalog test accepts a `download` under a first-party owner only. Listing
  a module of another owner also needs that rule changed in
  `scripts/catalog-rules.ts`.
- Match `id`, `version` and `minAppVersion` to the manifest. Fill the direct
  download URL, exact zip SHA-256 and `verifiedAt` date.
- Re-download the published asset and check its hash. Do not vouch for an
  example URL or a module archive that has not been published.
- Review the code as well as the hash. Main code must use `ctx` for target
  access, stay inside permitted imports, stop its work on dispose and validate
  all command inputs.
- Install it in a test app. Resolve errors, review warnings, confirm destructive
  actions, and verify its missing-tool/permission behavior.
- Check specs contain no URLs, declare supported methods/streams, and use a
  sufficiently high `minAppVersion` for their features.

The catalog is cached for 24 hours and can be refreshed in Settings. Stale
entries may remain visible after a fetch failure but cannot grant verification.
Verification requires exactly one fresh entry matching id, version, source URL
and zip hash; the installer refreshes that binding again before applying a
verified install. Uploaded files have no source URL and remain unverified.
See the [registry schema](../registry/README.md).

## Logs

| Path | Contents |
|---|---|
| `data/app.log` | Lifecycle log, including startup/build information and collector start/stop messages |
| `data/update.log` | Last app update transaction |
| `data/update-result.json` | `{ ok, version, error, finishedAt, logPath }`; shown on reconnect until acknowledged |
| `data/server.pid` | Running server PID used by the launcher |
| `journalctl --user -u bored-manager -e` | Service output when a systemd user unit is registered |

## Data the app writes

| Path | Kept across an app update |
|---|---|
| `data/users/` | yes — accounts and saved targets |
| `data/secret.key` | yes — required to decrypt saved SSH/module credentials and retain the session secret |
| `data/user-settings/` | yes — settings, module registry and module configuration |
| `data/module-data/` | yes — per-machine data, records and secrets |
| `data/known-hosts.json`, `data/auth-lock.json`, `data/sessions/` | yes |
| `data/metrics/`, old logs | no |

A full backup must include the encryption key with the other data. Settings
export is only the settings document. A restored secret store without its key
retains entries but cannot read their values; modules can distinguish that from
an unset credential through `ctx.secretList()` and `ctx.secretGet()`.

Metrics expire by retention and disk limit. Settings → Data & storage shows
usage and supports explicit flush/clear. Module record sets have their own
retention/grants; clearing one module's records leaves its credentials, whereas
uninstall removes its config and entire module-data folder.

## Recurring chores

| Change | Check |
|---|---|
| Module folders | Regenerate `npm run modules:lock`, then verify |
| Shared SDK/UI contract | Update the rule set and validate real consumers with `modules:consumers`; keep runtime verification separate |
| Charts | Check both `Sparkline` and `DetailChart` |
| Dependencies | Review optional/native behavior; build/dev regenerates the bundled license list |
| RPC channels | Update `src/lib/api.ts`, `src/lib/ws-api.ts` and the Architecture channel tables; `npm test` checks agreement |
| Mandatory runtime file | Both required-file lists above |

## When an update reported an error

Read `data/update.log` and `data/update-result.json` first.

| Symptom | Handling |
|---|---|
| Could not move the old folder aside | Close processes holding it and retry; the swap has not begun |
| Repair/build failed | The transaction attempts rollback; inspect the end of the log for dependency, toolchain or disk errors |
| A sibling `<folder>.update-backup-<timestamp>` remains after interruption | Keep it until the current installation has been checked. If the new tree is broken, stop it and restore the backup to the original path |
| Quarantined modules | Update them for the app version and reinstall from Settings → Modules |

For manual recovery, keep a copy of the broken installation and its data,
unpack a known release into a clean destination, restore persistent data, and
run `./install.sh --repair`. Do not overwrite or delete the only backup before
verifying the replacement.

## Unlock and forgotten passwords

Clear lockout on the host:

```bash
./bored-manager unlock
# Standalone equivalent:
node out/server/unlock.mjs
```

Unlock clears every per-username and per-address counter immediately.

For a forgotten admin password, edit only `auth.enabled` to `false` in the
existing `data/user-settings/settings.json`, restart, set the password in
Settings → Server & users, then enable login again. With authentication off,
clients act as admin; keep access restricted while doing this.
