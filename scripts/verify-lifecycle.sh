#!/usr/bin/env bash
# Lifecycle checks for install/update/uninstall. Used by the maintainer on Linux/WSL.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# update.sh ends by waiting for Enter; nobody is there to press it.
exec </dev/null

lf() {
  local f="$1"
  local tmp
  tmp="$(mktemp)"
  tr -d '\r' < "$f" > "$tmp"
  cat "$tmp" > "$f"
  rm -f "$tmp"
}

for f in install.sh uninstall.sh run.sh bored-manager scripts/update.sh scripts/package.sh scripts/verify-lifecycle.sh; do
  lf "$f"
done
chmod +x install.sh uninstall.sh run.sh bored-manager scripts/*.sh

bash -n install.sh
bash -n uninstall.sh
bash -n bored-manager
bash -n run.sh
bash -n scripts/update.sh
echo "SYNTAX_OK"

echo "node=$(command -v node >/dev/null && node -v || echo missing)"
echo "npm=$(command -v npm >/dev/null && npm -v || echo missing)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/bm-lifecycle.XXXXXX")"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

# --- keep this machine's own Bored Manager out of it ---
# The scripts under test stop and disable the user service and delete its unit
# and shortcuts, whatever --dir says. So they get a HOME of their own and stubs
# for every tool that reaches the session. npm keeps its cache and its config.
NPM_CACHE="$(npm config get cache)"
NPM_USERCONFIG="$(npm config get userconfig)"
export npm_config_cache="$NPM_CACHE" npm_config_userconfig="$NPM_USERCONFIG"
# XDG_* can name the real folders and, with the bus address, the real service.
unset "${!XDG_@}" DBUS_SESSION_BUS_ADDRESS
export HOME="$WORK/home"
CALLS="$WORK/calls.txt"
mkdir -p "$HOME" "$WORK/stubs"
# They fail, as on a machine without a user service manager, so update.sh goes
# on to start the app through ./bored-manager.
for tool in systemctl loginctl journalctl sudo notify-send xdg-user-dir update-desktop-database; do
  cat > "$WORK/stubs/$tool" <<EOF
#!/usr/bin/env bash
echo "$tool \$*" >> "$CALLS"
exit 1
EOF
  chmod +x "$WORK/stubs/$tool"
done
export PATH="$WORK/stubs:$PATH"

# --- dummy app tree so we do not need a full npm build ---
DUMMY="$WORK/dummy"
mkdir -p "$DUMMY/scripts" "$DUMMY/data" "$DUMMY/modules/hello" "$DUMMY/src"
cat > "$DUMMY/package.json" <<'EOF'
{
  "name": "bored-manager",
  "version": "0.3.1-test",
  "scripts": { "build": "node -e \"require('fs').mkdirSync('out/server',{recursive:true});require('fs').writeFileSync('out/server/index.mjs','ok\\n')\"" }
}
EOF
cat > "$DUMMY/install.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "--repair" ]; then
  mkdir -p out/server
  printf 'ok\n' > out/server/index.mjs
  echo "dummy repair ok"
  exit 0
fi
echo "dummy install has no bootstrap" >&2
exit 2
EOF
cat > "$DUMMY/run.sh" <<'EOF'
#!/usr/bin/env bash
exec true
EOF
cat > "$DUMMY/bored-manager" <<'EOF'
#!/usr/bin/env bash
echo "dummy $*"
exit 0
EOF
cat > "$DUMMY/uninstall.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$DUMMY/scripts/update.sh" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "$DUMMY/scripts/bored-manager.service" <<'EOF'
[Service]
WorkingDirectory=%DIR%
ExecStart=%DIR%/run.sh
Environment=PATH=%PATH%
EOF
printf '%s\n' '{"id":"hello"}' > "$DUMMY/modules/hello/module.json"
printf '%s\n' 'ok' > "$DUMMY/src/index.html"
mkdir -p "$DUMMY/shared" "$DUMMY/server/services"
cp "$ROOT/scripts/seed-settings.ts" "$DUMMY/scripts/seed-settings.ts"
cp "$ROOT/shared/types.ts" "$ROOT/shared/app-settings.ts" "$ROOT/shared/validation.ts" "$DUMMY/shared/"
# The seeder writes settings.json the same durable way the server does, so the
# dummy tree needs that helper too - it imports nothing but node builtins.
cp "$ROOT/server/services/private-file.ts" "$DUMMY/server/services/private-file.ts"
chmod +x "$DUMMY"/*.sh "$DUMMY/bored-manager" "$DUMMY/scripts"/*.sh
if ! grep -q 'settingsVersion.:6' "$ROOT/install.sh"; then
  :
else
  echo "ERROR: install.sh still contains a settingsVersion 6 stub" >&2
  exit 1
fi

make_zip() {
  local dest="$1"
  if command -v zip >/dev/null 2>&1; then
    (cd "$WORK" && zip -qr "$dest" dummy)
  else
    python3 - "$WORK" "$dest" <<'PY'
import sys, zipfile, os
root, dest = sys.argv[1], sys.argv[2]
base = os.path.join(root, "dummy")
with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as z:
    for dirpath, _, files in os.walk(base):
        for name in files:
            full = os.path.join(dirpath, name)
            z.write(full, os.path.relpath(full, root).replace("\\", "/"))
PY
  fi
}

ZIP="$WORK/dummy.zip"
make_zip "$ZIP"

INSTALLER="$ROOT/install.sh"
DIR1="$WORK/install-a"
DIR2="$WORK/install-b"

echo "==> fresh install"
bash "$INSTALLER" --source "$ZIP" --dir "$DIR1" --port 8790 --no-service
test -f "$DIR1/package.json"
test -f "$DIR1/data/user-settings/settings.json"
grep -q '"port":8790\|"port": 8790' "$DIR1/data/user-settings/settings.json"
grep -q '"auth"' "$DIR1/data/user-settings/settings.json"
test -f "$DIR1/out/server/index.mjs"

mkdir -p "$DIR1/data/users/alice" "$DIR1/data/module-data/hello" "$DIR1/modules/custom"
printf '%s\n' '{"ok":1}' > "$DIR1/data/users/users.json"
printf '%s\n' 'secret' > "$DIR1/data/secret.key"
printf '%s\n' 'hosts' > "$DIR1/data/known-hosts.json"
printf '%s\n' '{"id":"custom"}' > "$DIR1/modules/custom/module.json"
printf '%s\n' 'metric' > "$DIR1/data/metrics.log"
mkdir -p "$DIR1/data/metrics"
printf '%s\n' 'old' > "$DIR1/data/metrics/x.jsonl"
printf '%s\n' 'locally-edited' > "$DIR1/modules/hello/local-edit.txt"

echo "==> --repair heals the v0.3.4 installer stub"
printf '%s\n' '{"settingsVersion":6,"server":{"port":8790,"host":"0.0.0.0"}}' \
  > "$DIR1/data/user-settings/settings.json"
(cd "$DIR1" && bash "$INSTALLER" --repair)
grep -q '"port":8790\|"port": 8790' "$DIR1/data/user-settings/settings.json"
grep -q '"auth"' "$DIR1/data/user-settings/settings.json"

echo "==> update in place keeps port and users"
# bump dummy version so we can see the copy
sed -i 's/0.3.1-test/0.3.2-test/' "$DUMMY/package.json"
make_zip "$ZIP"
bash "$INSTALLER" --source "$ZIP" --dir "$DIR1" --no-service
grep -q '"port":8790\|"port": 8790' "$DIR1/data/user-settings/settings.json"
test -f "$DIR1/data/users/users.json"
test -f "$DIR1/data/secret.key"
grep -q '0.3.2-test' "$DIR1/package.json"

echo "==> update keeps a custom module the new version does not ship, replaces a shipped one"
test -f "$DIR1/modules/custom/module.json"
test -d "$DIR1/modules/hello"
test ! -e "$DIR1/modules/hello/local-edit.txt"

echo "==> an older Node.js is refused before anything is changed"
# Says it is Node.js 20 and otherwise is the real one.
mkdir -p "$WORK/old-node"
cat > "$WORK/old-node/node" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "-v" ]; then echo v20.19.4; exit 0; fi
exec "$(command -v node)" "\$@"
EOF
chmod +x "$WORK/old-node/node"
sed -i 's/0.3.2-test/0.3.3-test/' "$DUMMY/package.json"
make_zip "$ZIP"
rm -rf "$DIR1/out"
refuse_old_node() {
  if PATH="$WORK/old-node:$PATH" bash "$INSTALLER" "$@" 2> "$WORK/refused.txt"; then
    echo "ERROR: install.sh $* accepted Node.js 20" >&2
    exit 1
  fi
  grep -q 'or newer is required (found v20.19.4)' "$WORK/refused.txt"
  grep -q 'bash -s -- --dir <folder>' "$WORK/refused.txt"
}
refuse_old_node --source "$ZIP" --dir "$DIR1" --no-service
grep -q '0.3.2-test' "$DIR1/package.json"
(cd "$DIR1" && refuse_old_node --repair)
test ! -e "$DIR1/out"

echo "==> --refresh drops custom modules, keeps users/settings"
bash "$INSTALLER" --refresh --source "$ZIP" --dir "$DIR1" --no-service
test -f "$DIR1/data/users/users.json"
test -f "$DIR1/data/secret.key"
grep -q '"port":8790\|"port": 8790' "$DIR1/data/user-settings/settings.json"
test ! -e "$DIR1/modules/custom"
test ! -e "$DIR1/data/metrics/x.jsonl"

echo "==> --renew --yes wipes everything"
bash "$INSTALLER" --renew --yes --source "$ZIP" --dir "$DIR1" --port 8687 --no-service
test ! -e "$DIR1/data/users/users.json"
test ! -e "$DIR1/data/secret.key"
grep -q '"port":8687\|"port": 8687' "$DIR1/data/user-settings/settings.json"

echo "==> update.sh rollback"
APP="$WORK/live"
STAGE="$WORK/stage"
mkdir -p "$APP/data/users" "$APP/scripts" "$STAGE/scripts"
printf '%s\n' '{"name":"bored-manager","version":"1.0.0"}' > "$APP/package.json"
printf '%s\n' '{"name":"bored-manager","version":"9.9.9"}' > "$STAGE/package.json"
printf '%s\n' 'keep-me' > "$APP/data/users/users.json"
printf '%s\n' 'old' > "$APP/keep.txt"
cat > "$APP/install.sh" <<'EOF'
#!/usr/bin/env bash
echo "old repair"
exit 0
EOF
cat > "$STAGE/install.sh" <<'EOF'
#!/usr/bin/env bash
echo "new repair should fail"
exit 7
EOF
cat > "$APP/bored-manager" <<'EOF'
#!/usr/bin/env bash
echo "start-stub"
exit 0
EOF
cp "$APP/bored-manager" "$STAGE/bored-manager"
cp "$ROOT/scripts/update.sh" "$WORK/update.sh"
chmod +x "$APP/install.sh" "$STAGE/install.sh" "$APP/bored-manager" "$WORK/update.sh"
if bash "$WORK/update.sh" -AppDir "$APP" -StagingDir "$STAGE" -AppPid 0 -NewVersion 9.9.9; then
  echo "ERROR: update.sh should have failed" >&2
  exit 1
fi
test -f "$APP/keep.txt"
test -f "$APP/data/users/users.json"
grep -q '1.0.0' "$APP/package.json"
test -f "$APP/data/update-result.json"
grep -q '"ok": false' "$APP/data/update-result.json"

echo "==> update.sh refuses a version that needs a newer Node.js, before the swap"
printf '%s\n' '{"name":"bored-manager","version":"9.9.9","engines":{"node":">=999.0.0"}}' > "$STAGE/package.json"
if bash "$WORK/update.sh" -AppDir "$APP" -StagingDir "$STAGE" -AppPid 0 -NewVersion 9.9.9 > "$WORK/refused.txt" 2>&1; then
  echo "ERROR: update.sh went on without the Node.js the new version needs" >&2
  exit 1
fi
grep -q "Version 9.9.9 needs Node.js 999.0.0 or newer.*Nothing was changed.*bash -s -- --dir '$APP'" "$APP/data/update-result.json"
if grep -q 'Moving the current installation' "$WORK/refused.txt"; then
  echo "ERROR: update.sh moved the app before it checked Node.js" >&2
  exit 1
fi
grep -q '1.0.0' "$APP/package.json"

mkdir -p "$APP/data/sessions"
printf '%s\n' 'session-data' > "$APP/data/sessions/abc123.json"

echo "==> update.sh success + quarantine field"
printf '%s\n' '{"name":"bored-manager","version":"2.0.0","engines":{"node":">=20.0.0"}}' > "$STAGE/package.json"
cat > "$STAGE/install.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mkdir -p out/server
printf 'ok\n' > out/server/index.mjs
echo "new repair ok"
exit 0
EOF
chmod +x "$STAGE/install.sh"
bash "$WORK/update.sh" -AppDir "$APP" -StagingDir "$STAGE" -AppPid 0 -NewVersion 2.0.0
grep -q '2.0.0' "$APP/package.json"
test -f "$APP/out/server/index.mjs"
test -f "$APP/data/users/users.json"
test -f "$APP/data/sessions/abc123.json"
grep -q '"ok": true' "$APP/data/update-result.json"
grep -q '"quarantined"' "$APP/data/update-result.json"

echo "==> uninstall --purge --yes"
mkdir -p "$DIR2"
printf '%s\n' '{"name":"bored-manager"}' > "$DIR2/package.json"
cp "$ROOT/uninstall.sh" "$DIR2/uninstall.sh"
chmod +x "$DIR2/uninstall.sh"
UNIT="$WORK/home/.config/systemd/user/bored-manager.service"
MENU_ENTRY="$WORK/home/.local/share/applications/bored-manager.desktop"
DESKTOP_ICON="$WORK/home/Desktop/bored-manager.desktop"
mkdir -p "$(dirname "$UNIT")" "$(dirname "$MENU_ENTRY")" "$(dirname "$DESKTOP_ICON")"
touch "$UNIT" "$MENU_ENTRY" "$DESKTOP_ICON"
: > "$CALLS"
bash "$DIR2/uninstall.sh" --purge --yes
test ! -e "$DIR2"
test ! -e "$UNIT"
test ! -e "$MENU_ENTRY"
test ! -e "$DESKTOP_ICON"
grep -qx 'systemctl --user disable --now bored-manager' "$CALLS"

echo "LIFECYCLE_OK"
