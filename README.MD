# Bored Manager

Bored Manager is a web UI for Linux machines, local or remote over SSH. One
server serves multiple browsers and manages a pool of connected machines. Each
browser tab chooses which machine to view.

The app includes **Overview, Packages, Terminals and Settings**. Processes,
network details, disks, sensors, GPUs, containers, service fleets, BMC and
OpenWRT are optional modules installed from **Settings → Modules**. Fresh
installs ship no modules.

## Requirements

- **Server:** Linux or WSL2, with Node.js **20.19+ on the 20.x line, or 22.12+**
  and npm. These are the requirements of the locked Vite build toolchain; the
  installer's major-version check alone does not check the full range.
- **Target:** Linux with `/proc`, `ps`, `ss` and `ip`. Modules document their
  additional tools. A sudo password enables operations that require elevation;
  readings otherwise cover what the connected user can access.
- **Client:** a current browser. The UI bundles its assets and loads no CDN.

## Installation

The installer downloads the source release, installs dependencies, builds the
app and registers a systemd user service. Default folder: `~/bored-manager`.

```bash
curl -fsSL https://raw.githubusercontent.com/FireStarsSoft/Bored-Manager/main/install.sh | bash
```

Open **`http://127.0.0.1:8686`** on the host, or `http://<server-ip>:8686` from
another device. Login is **off** and the bind address is **`0.0.0.0`** by
default: every client that can reach that address has access. Configure
**Settings → Server & users** before exposing the server beyond a trusted
network. Use TLS through a reverse proxy when remote access requires it.

Other installation examples:

```bash
# Different port; do not register a user service
curl -fsSL https://raw.githubusercontent.com/FireStarsSoft/Bored-Manager/main/install.sh | bash -s -- --port 9090 --no-service

# A release zip already downloaded
bash install.sh --source "./bored-manager-<version>.zip"
```

The bootstrap needs `curl` or `wget` and `unzip`. Run it as the user who will
own the installation. Root installation requires the explicit `BM_ALLOW_ROOT=1`
override.

| Flag | Effect |
|---|---|
| `--port <port>` | Listen port, default `8686` |
| `--host <address>` | Bind address, default `0.0.0.0` |
| `--dir <path>` | Install folder, default `~/bored-manager` |
| `--source <zip-or-url>` | Install a particular archive instead of the latest release |
| `--no-service` | Skip systemd user service registration |
| `--repair` | Reinstall dependencies and rebuild the current folder |
| `--refresh` | Reinstall the app from a clean folder; retain accounts, settings, module data and credentials. Modules absent from the source being installed, sessions, metric history and logs are deleted |
| `--renew` | Delete the installation, including data, and install from scratch |
| `--yes` | Skip the destructive `--renew` confirmation |

On an existing install, the bootstrap updates to the latest release and keeps
`data/`. Running `./install.sh` **inside** the app folder rebuilds the source
already there without downloading a new version. `--port` and `--host` change
existing settings only when passed; the installer writes them to
`data/user-settings/settings.json`. For one run,
`./run.sh --port <port> --host <address>` overrides that file, which overrides
the built-in defaults.

## Running and managing

From the installation folder:

```bash
./bored-manager start
./bored-manager stop
./bored-manager status
./bored-manager update                  # latest release, or --source <zip-or-url>
./bored-manager unlock                  # clear login lockout
./run.sh                               # run in the foreground
```

With the registered systemd user service:

```bash
systemctl --user restart bored-manager
journalctl --user -u bored-manager -e
```

`run.sh` rebuilds when sources are newer than the server bundle. Port, bind
address, allowed hostname and proxy trust changes take effect after a restart;
other settings apply immediately. A changed session idle limit applies to new login sessions.

Choose **Local machine** or provide SSH host, user and password/private key on
the connection screen. Confirm an SSH fingerprint only after checking it
against the target; host-key prompts also appear when a saved host changes.
The sidebar machine switcher adds targets, switches this tab's view and
disconnects targets from the shared pool. Terminals remain attached to the
machine where they were opened.

## Features

- **Overview:** movable, resizable cards for CPU, memory, machine-wide network
  and disk rates, top consumers and app services, with history charts. Optional
  cards and module widgets are selected in Settings; layout is saved there.
- **Packages:** package search, install/remove, upgrade and action logs. Full
  apt/dpkg support; dnf and pacman support is basic.
- **Terminals:** local or SSH PTYs, presets and custom commands. Switching
  machines preserves other machines' terminals; disconnecting a machine closes
  its terminals.
- **Collection controls:** fast and slow intervals, manual refresh and detail
  collectors that can run only while their view is visible. Missing tools and
  unread data are reported instead of presented as successful empty readings.
- **Modules:** install, enable, disable, update, verify, reload and remove
  without rebuilding the app or restarting its server. Pages use declarative
  JSON specs rendered by the app.
- **Settings:** theme/density, cards and layout, polling, metrics history
  (on or off, 1 to 48 hours kept, 200 MB by default),
  settings import/export, accounts, software updates and bundled licenses.

## Modules

Eight first-party repositories appear in Settings automatically. **Services is
intentionally unlisted**; enter `FireStarsSoft/Bored-Manager-Services` or upload
its release zip to install it. A listing
identifies a repository. Catalog verification applies only to the exact URL and
archive hash that were reviewed.

| Module | Purpose | Initially enabled | Repository |
|---|---|---|---|
| Processes | Process table, actions and app services | yes | [Bored-Manager-Processes](https://github.com/FireStarsSoft/Bored-Manager-Processes) |
| Network | Traffic, connections and host tuning | yes | [Bored-Manager-Network](https://github.com/FireStarsSoft/Bored-Manager-Network) |
| Disk & storage | Devices, I/O and file systems | yes | [Bored-Manager-Disk](https://github.com/FireStarsSoft/Bored-Manager-Disk) |
| Sensors | Temperatures, fans and other hardware readings | yes | [Bored-Manager-Sensors](https://github.com/FireStarsSoft/Bored-Manager-Sensors) |
| GPU | Monitoring and power controls | yes | [Bored-Manager-GPU](https://github.com/FireStarsSoft/Bored-Manager-GPU) |
| Container | Docker/Incus and checked bulk actions | no | [Bored-Manager-Container](https://github.com/FireStarsSoft/Bored-Manager-Container) |
| Services (`service-fleet`) | Services and jobs across an SSH fleet | no | [Bored-Manager-Services](https://github.com/FireStarsSoft/Bored-Manager-Services) |
| BMC | Out-of-band IPMI management | no | [Bored-Manager-BMC](https://github.com/FireStarsSoft/Bored-Manager-BMC) |
| OpenWRT | Router monitoring, PPPoE and LAN/WAN binding | no | [Bored-Manager-OpenWRT](https://github.com/FireStarsSoft/Bored-Manager-OpenWRT) |

Module versions, requirements and release status belong to their own
repositories. The OpenWRT support target is **500 logical WANs and 1,000
managed LAN client IPs simultaneously**, counting a shared WAN once; larger
counts warn and remain subject to technical/resource protections. Consult the
module's documentation for its runtime and router package requirements.

App updates keep installed module copies and enabled states. Only fresh
installs start empty. CPU, Memory, Network and Disk I/O summary cards continue
working independently of their optional detail modules. See
[Modules](docs/MODULES.md) for lifecycle, trust and storage details, or copy the
[Hello example](docs/examples/hello/) when writing a module.

## Security

Enable **Require login** in Settings → Server & users, or bind `127.0.0.1` for
host-only access. Enabling login requires a password for `bored-admin`; other
anonymous browsers are signed out. With login off, every client acts as
`bored-admin`.

A connected machine belongs to the account that connected it. Other accounts
cannot operate that machine or its terminals; `bored-admin` can access all
machines and manages users. Saved connections and their SSH credentials belong to each
account. Passwords are stored as scrypt hashes; saved SSH passwords and module
credentials are encrypted with the installation's `data/secret.key`.

Five wrong passwords lock the username and client address by default. Clear
lockout on the host with `./bored-manager unlock`. The default session idle limit
is zero, meaning no idle expiry. The server serves plain HTTP; reverse-proxy
Host/Origin names and loopback proxy trust are configured in Server & users.
See [Architecture](docs/ARCHITECTURE.md#users-session-lockout) for enforcement.

## History and data storage

All app data lives in `data/` inside the installation:

| Path | Contents |
|---|---|
| `user-settings/` | Settings, module registry and module config |
| `users/` | Accounts and per-user saved SSH connections |
| `secret.key` | Saved-credential encryption key and session secret |
| `known-hosts.json` | Accepted SSH host keys |
| `sessions/`, `auth-lock.json` | Login sessions and lockout counters |
| `module-data/<id>/` | Per-machine module data, records and encrypted secrets |
| `metrics/<host>/` | Hourly NDJSON metric streams |
| `metrics/_app/` | App-wide services history |
| `app.log`, `update.log`, `update-result.json` | Lifecycle and update diagnostics |

Back up `data/secret.key` with the rest of `data/`; restoring credentials
without it leaves their saved values unreadable. Settings export/import moves
the settings document, including Overview layout; it is not a complete backup
of accounts, credentials or module data.

Metrics are buffered and written every five minutes, and on clean shutdown or
disconnect. History starts when collection starts. Detail module streams need
their collector running; use **Always** when continuous detail history is
required. Settings → Data & storage controls retention, disk limits, flushing
and clearing. A hard crash can lose the unflushed batch.

## Updating the app

Use **Settings → Software update** to check the configured GitHub repository,
paste a GitHub zip URL or upload a file. **Download & test** validates the tree
and required files; **Confirm & install** backs up the folder, replaces it,
restores persistent data, rebuilds and restarts. The updater rolls back failed
installation steps. The CLI `./bored-manager update` uses the same replacement
script but does not provide the UI's full per-check grading.

Updates keep settings, accounts, saved connections, credentials, sessions and
module data. Modules are kept, or quarantined in `modules-disabled/` if the
post-update build requires it. **Metric history and old logs are not kept.**
See [Deployment](docs/DEPLOYMENT.md) for exact checks and backup behavior.

## Uninstalling

```bash
./uninstall.sh                 # remove service; leave the installation folder
./uninstall.sh --purge         # also delete the folder after confirmation
./uninstall.sh --purge --yes   # delete without a prompt
```

Run the uninstaller before deleting the folder so the systemd user service is
removed too. The installer may enable user lingering; the uninstaller does not
disable that account-wide setting.

## Troubleshooting

| Symptom | Action |
|---|---|
| Server does not stay up | Read `data/app.log` and `journalctl --user -u bored-manager -e` |
| Port already used | Choose another `--port`, or change it in Settings and restart |
| Locked out | Run `./bored-manager unlock` on the host |
| Forgotten admin password | On the host, set only `auth.enabled` to `false` in the existing settings file, restart, set a password in Server & users, then enable login again |
| Broken dependencies or native addon | Run `./install.sh --repair` with a supported Node version |
| Module reports missing tools or permissions | Read its README in Settings → Modules → Details |
| Empty long chart | Check collection mode and oldest/newest history samples in Data & storage |
| Update failed | Read `data/update.log` and the [maintenance recovery guidance](docs/MAINTENANCE.md#when-an-update-reported-an-error) |

## Documentation and development

[Documentation index](docs/README.md) links the architecture, development,
module SDK, deployment and maintenance references. Start development from
[DEVELOPMENT.md](docs/DEVELOPMENT.md). Release steps are in
[RELEASE.md](docs/RELEASE.md); changes in the current source version, and the
link to earlier versions, are in [CHANGELOGS.MD](docs/CHANGELOGS.MD).
