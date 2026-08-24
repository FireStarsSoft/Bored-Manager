# Changelog

All notable changes to the Network module. Versions are independent of the app's.

## 3.1.2

- README brought level with the v2 pages: no per-interface chart or session
  totals on Traffic (the chart is machine-wide; per-interface rates live in
  the Interfaces table) and no sudo warning badge - reduced visibility without
  root is described in prose instead.

## 3.1.1

- **Fixed: "Bandwidth by process" listed a "(no process info)" row with a pid
  of -1 and a Terminate button that could only ever answer "invalid pid".**
  That row is not a process - it is every socket `ss` could not attribute to
  one (another user's without sudo, or a kernel-side one) - so it is now
  published with no pid and named "(sockets with no process info)", and the
  app does not offer row actions on a row that has nothing for them to act
  on.

## 3.1.0

- Fixed: the Host tuning page bound ~14 blocks straight to the `netTunables` RPC, each polling the fast interval on its own; a shared cache kept that down to one probe per tick, but its TTL was half the tick, so the sysctl/proc probe still ran twice as often as the interval said. Those values are now read by one poller (gated on a Network page being the open tab) and pushed as a `tunables` stream; `netTunables` is gone.
- Fixed: the "Rules in force" panel on the same page re-read module-config.json on the same fast tick for a value that only changes when Save/Reset is pressed. It is now pushed the moment the rules change instead of polled; `rulesEffective` is gone.

## 3.0.6

- **Fixed: a process that stopped talking on the network stayed in "Bandwidth
  by process" forever, as a 0-connection/0-rate row, and could hand its
  accumulated session totals to an unrelated process that later reused its
  pid.** Each pid's session total now ages out once its last live socket has
  been gone for 5 minutes (or the tracked-pid count grows unreasonably large,
  in which case the oldest go first); a pid that comes back under a different
  name after having had no live socket is treated as the new process it is,
  starting from zero rather than inheriting the old one's numbers.
- **Fixed: applying one Host tuning value that the kernel actually rejected
  still got written to `/etc/sysctl.d/99-bored-manager.conf`,** so every
  later apply (including the "Scale for N addresses" form) re-persisted the
  bad line and failed again at the `sysctl -p` step until someone edited the
  file by hand. "Check" now refuses a key this kernel does not report at all,
  and "Apply" only ever writes a key whose `sysctl -w` just succeeded -
  skipping the file entirely if none did - and drops any previously-persisted
  key the kernel no longer reports.

## 3.0.5

- **Fixed: the Interfaces table's IP addresses column and the TCP quality &
  routing panel's DNS servers row showed a raw comma-joined list** (e.g.
  "10.0.0.5, fe80::1") instead of one chip per address. Both now render as
  badges, matching every other multi-value field in the app.

## 3.0.4

- **Fixed: saving one validation bound on the Host tuning page could silently
  reset the other two to their defaults.** The bounds form is not prefilled
  with what is already saved, so leaving a field empty is the normal way to
  say "not this one" - but applying used to replace the whole document with
  only the field(s) just submitted. It now merges onto whatever is already
  saved.

## 3.0.3

- **Added: the Interfaces and TCP quality & routing sections now have a
  refresh button and age label for the cached interface inventory**
  (addresses, link speed, gateway, DNS). It previously only ever re-read on
  its own TTL, with no way to force a re-read or see when it last ran.

## 3.0.2

- **Fixed: the Traffic chart always showed the last five minutes, ignoring
  the page's chart window, and could never show more even with metrics
  history enabled.** It now honours the window like every other chart, and
  can go back as far as history is kept.
- **Fixed: the on-disk history recorded the connection count under `conn`
  while the live chart used `connCount`** - the same mismatch as the Disk
  module's IOPS keys, and the same fix.

## 3.0.1

- Coalesces the Host tuning page's duplicate `netTunables` reads into one target probe per refresh interval, instead of running the same `/proc/sys`, neighbour and conntrack command once for every bound field.

## 3.0.0

- New **Host tuning** page: the kernel limits that decide how many containers a machine can actually hold — the neighbour (ARP) table, file descriptors, inotify watches, conntrack and the queue sizes — shown next to how close the machine is to each one.
- **Scale for N container addresses**: enter how many addresses you are planning for and the page works out what each limit would have to be. Every proposal only ever raises a value, so a machine already tuned higher keeps what it has.
- Values can also be set one at a time, with the checks that matter: the three neighbour thresholds have to increase, `fs.file-max` should be at least twice what is open, `nf_conntrack_max` at least twice what is tracked, and the local port range has to be a valid `low high` pair.
- Anything applied goes to the running kernel with `sysctl -w` **and** to `/etc/sysctl.d/99-bored-manager.conf`, which this module owns and rewrites in full — so the page can show what is merely live against what will survive a reboot.
- How high a value may be set is itself configurable, on the same page, for a machine that genuinely needs more than the defaults allow.
- Without sudo the page is read-only and says so up front.

## 2.0.0

- Moved to API v2: the UI is declared in `ui/pages/*.json` (Traffic + Connections). The app renders the pages; this module no longer ships React. Install, update and reload no longer rebuild or restart the app.

## 1.0.0

- First version as a Bored Manager module. The probes, the tables and the charts are unchanged.
- Killing the process behind a connection now runs `kill -TERM` from this module instead of going through the Processes feature, so the page keeps working when the Processes module is disabled or uninstalled.
- The whole module can be disabled or uninstalled in Settings → Modules. The Overview's Network card is unaffected - it belongs to the app and is fed by the core system stream.
