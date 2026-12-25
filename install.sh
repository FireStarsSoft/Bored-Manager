#!/usr/bin/env bash
# Bored Manager installer for Linux.
#
# One-liner (bootstrap — downloads the latest release, or a zip you pass):
#   curl -fsSL https://raw.githubusercontent.com/FireStarsSoft/Bored-Manager/main/install.sh | bash
#
# In a folder that already contains the app (skip the download):
#   ./install.sh
#   ./install.sh --repair
#   ./install.sh --refresh
#   ./install.sh --renew --yes
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: install.sh [options]

  --port <n>       WebUI port (default 8686; only written when passed, or on a new install)
  --host <s>       Bind address (default 0.0.0.0; same rule as --port)
  --dir <path>     Install folder (default ~/bored-manager)
  --source <src>   Local .zip, or https URL of a .zip
  --no-service     Do not register the systemd user unit
  --repair         Reinstall dependencies and rebuild in the current app folder
  --refresh        Reinstall the app and every module; keep accounts, settings and UI config
  --renew          Delete the install folder (including all data) and install from scratch
  --yes            Skip the --renew confirmation (needed when piped: curl | bash)
  --help           Show this help

Environment:
  BM_ALLOW_ROOT=1  Allow running as root (data would live in /root)
EOF
}

# The oldest Node.js this version builds and runs on: "engines" in package.json,
# written out because the one-liner runs before there is a package.json to read.
# tests/unit/scripts/node-version.test.ts keeps the two equal.
NODE_MIN="22.12.0"

PORT=8686
HOST=0.0.0.0
DIR="${HOME}/bored-manager"
SOURCE=""
NO_SERVICE=0
REPAIR=0
REFRESH=0
RENEW=0
YES=0
PORT_SET=0
HOST_SET=0

while [ $# -gt 0 ]; do
  case "$1" in
    --port)
      [ $# -ge 2 ] || { echo "ERROR: --port needs a value" >&2; exit 2; }
      PORT="$2"
      PORT_SET=1
      shift 2
      ;;
    --host)
      [ $# -ge 2 ] || { echo "ERROR: --host needs a value" >&2; exit 2; }
      HOST="$2"
      HOST_SET=1
      shift 2
      ;;
    --dir)
      [ $# -ge 2 ] || { echo "ERROR: --dir needs a value" >&2; exit 2; }
      DIR="$2"
      shift 2
      ;;
    --source)
      [ $# -ge 2 ] || { echo "ERROR: --source needs a value" >&2; exit 2; }
      SOURCE="$2"
      shift 2
      ;;
    --no-service) NO_SERVICE=1; shift ;;
    --repair) REPAIR=1; shift ;;
    --refresh) REFRESH=1; shift ;;
    --renew) RENEW=1; shift ;;
    --yes|-y) YES=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

DIR="${DIR/#\~/${HOME}}"

die() { echo "ERROR: $1" >&2; exit 1; }
step() { echo "==> $1"; }

# Path of this script when it is a real file (not `curl | bash`). Used to find
# tsx / seed-settings.ts during verify-lifecycle dummy installs.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)" || SCRIPT_DIR=""

find_tsx() {
  if [ -x node_modules/.bin/tsx ]; then
    printf '%s' node_modules/.bin/tsx
    return 0
  fi
  if [ -n "${SCRIPT_DIR:-}" ] && [ -x "$SCRIPT_DIR/node_modules/.bin/tsx" ]; then
    printf '%s' "$SCRIPT_DIR/node_modules/.bin/tsx"
    return 0
  fi
  command -v tsx
}

find_seed_script() {
  if [ -f scripts/seed-settings.ts ]; then
    printf '%s' scripts/seed-settings.ts
    return 0
  fi
  if [ -n "${SCRIPT_DIR:-}" ] && [ -f "$SCRIPT_DIR/scripts/seed-settings.ts" ]; then
    printf '%s' "$SCRIPT_DIR/scripts/seed-settings.ts"
    return 0
  fi
  return 1
}

# Write or repair settings.json from DEFAULT_SETTINGS (scripts/seed-settings.ts).
seed_settings() {
  mkdir -p data/user-settings
  chmod 700 data 2>/dev/null || true
  chmod 700 data/user-settings 2>/dev/null || true
  local tsx seed action
  tsx="$(find_tsx)" || die "need tsx to write settings (run npm install --include=dev first)"
  seed="$(find_seed_script)" || die "scripts/seed-settings.ts is missing"
  local args=(--file data/user-settings/settings.json --port "$PORT" --host "$HOST")
  [ "${PORT_SET:-0}" -eq 1 ] && args+=(--port-set)
  [ "${HOST_SET:-0}" -eq 1 ] && args+=(--host-set)
  action="$("$tsx" "$seed" "${args[@]}")" || die "could not seed settings"
  action="$(printf '%s' "$action" | tr -d '\r' | tail -n 1)"
  case "$action" in
    created) step "Wrote data/user-settings/settings.json" ;;
    repaired) step "Repaired data/user-settings/settings.json" ;;
    updated) step "Updated server.port/host in data/user-settings/settings.json" ;;
    kept) step "Keeping existing data/user-settings/settings.json" ;;
    *) step "Settings: $action" ;;
  esac
}

read_settings_port() {
  local file="${1:-data/user-settings/settings.json}"
  local fallback="${2:-$PORT}"
  if command -v node >/dev/null 2>&1 && [ -f "$file" ]; then
    node --input-type=commonjs -e '
      try {
        const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const n = Number(s && s.server && s.server.port);
        process.stdout.write(Number.isInteger(n) && n > 0 && n < 65536 ? String(n) : process.argv[2]);
      } catch { process.stdout.write(process.argv[2]); }
    ' "$file" "$fallback" 2>/dev/null && return 0
  fi
  printf '%s' "$fallback"
}

# First RFC1918 IPv4 that is not docker0 / libvirt's default virbr0.
pick_lan_ip() {
  local addrs a
  addrs="$(hostname -I 2>/dev/null || true)"
  [ -n "${addrs:-}" ] || addrs="$(hostname -i 2>/dev/null || true)"
  for a in $addrs; do
    case "$a" in
      *:*) continue ;;
      127.*) continue ;;
      172.17.*) continue ;;
      192.168.122.*) continue ;;
      10.*|192.168.*) printf '%s' "$a"; return 0 ;;
      172.1[6-9].*|172.2[0-9].*|172.3[0-1].*) printf '%s' "$a"; return 0 ;;
    esac
  done
  printf '%s' '127.0.0.1'
}

wait_for_http() {
  local port="$1" i
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:${port}/"; then
        return 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -qO- --timeout=2 "http://127.0.0.1:${port}/" >/dev/null; then
        return 0
      fi
    else
      return 1
    fi
    sleep 1
  done
  return 1
}

if [ "$((REPAIR + REFRESH + RENEW))" -gt 1 ]; then
  die "use only one of --repair, --refresh, --renew"
fi

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  die "invalid --port: $PORT"
fi

pkg_name() {
  local file="$1/package.json"
  [ -f "$file" ] || return 1
  if command -v node >/dev/null 2>&1; then
    node --input-type=commonjs -e "try{process.stdout.write(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).name||'')}catch(e){}" "$file" 2>/dev/null && return 0
  fi
  sed -n 's/^[[:space:]]*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$file" | head -n 1
}

is_bm_install() {
  [ -f "$1/package.json" ] && [ "$(pkg_name "$1")" = 'bored-manager' ]
}

abs_dir() {
  (cd "$1" && pwd)
}

same_path() {
  [ -d "$1" ] && [ -d "$2" ] && [ "$(abs_dir "$1")" = "$(abs_dir "$2")" ]
}

stop_running_app() {
  local dir="$1"
  systemctl --user stop bored-manager 2>/dev/null || true
  local pidfile="$dir/data/server.pid"
  [ -f "$pidfile" ] || return 0
  local pid
  pid="$(tr -d ' \n' < "$pidfile" || true)"
  if [ -n "$pid" ] && [ "$pid" != "0" ] && kill -0 "$pid" 2>/dev/null; then
    step "Stopping running process $pid"
    kill "$pid" 2>/dev/null || true
    local n=0
    while kill -0 "$pid" 2>/dev/null; do
      n=$((n + 1))
      if [ "$n" -ge 40 ]; then
        kill -9 "$pid" 2>/dev/null || true
        break
      fi
      sleep 0.25
    done
  fi
  rm -f "$pidfile"
}

remove_shortcuts() {
  rm -f "$HOME/.local/share/applications/bored-manager.desktop"
  local desktop=""
  if command -v xdg-user-dir >/dev/null 2>&1; then
    desktop="$(xdg-user-dir DESKTOP 2>/dev/null || true)"
  fi
  if [ -z "$desktop" ] || [ "$desktop" = "$HOME" ]; then
    desktop="$HOME/Desktop"
  fi
  rm -f "$desktop/bored-manager.desktop"
  command -v update-desktop-database >/dev/null 2>&1 && \
    update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
}

remove_user_unit() {
  systemctl --user disable --now bored-manager 2>/dev/null || true
  rm -f "$HOME/.config/systemd/user/bored-manager.service"
  systemctl --user daemon-reload 2>/dev/null || true
}

confirm_destructive() {
  local prompt="$1"
  if [ "$YES" -eq 1 ]; then
    return 0
  fi
  if [ ! -t 0 ]; then
    die "$prompt Pass --yes to confirm without a prompt."
  fi
  echo "$prompt"
  local ans=""
  read -r -p "Type YES to confirm: " ans
  [ "${ans:-}" = "YES" ] || die "Aborted."
}

# Runs before anything is written. --repair needs it too: that is how an update
# started by an older version, which does not check this itself, gets here.
require_node() {
  local found=""
  if command -v node >/dev/null 2>&1; then
    found="$(node -v)"
    if [ "$(printf '%s\n' "$NODE_MIN" "${found#v}" | sort -V | head -n 1)" = "$NODE_MIN" ]; then
      echo "  Node.js $found OK"
      return 0
    fi
    echo "ERROR: Node.js $NODE_MIN or newer is required (found $found)." >&2
  else
    echo "ERROR: Node.js was not found; $NODE_MIN or newer is required." >&2
  fi
  cat >&2 <<EOF
Install it with nvm (https://github.com/nvm-sh/nvm):
  nvm install ${NODE_MIN%%.*}
or from your distribution, if its nodejs package is new enough.
Then run the install command from the README in a shell where 'node -v' shows
the new version, ending in "bash -s -- --dir <folder>" if the app is not in
~/bored-manager. An existing install is updated in place: its data is kept, and
its service starts using that Node.js.
EOF
  exit 1
}

# --- repair: stay in the app folder, reinstall deps, rebuild -----------------
repair_app() {
  [ -f package.json ] || die "run --repair from the app folder (no package.json here)"
  [ "$(pkg_name .)" = 'bored-manager' ] || die "this folder is not a Bored Manager install"
  step 'Installing npm dependencies...'
  npm install --include=dev
  step "Removing ssh2's optional native bindings (pure-JS fallback is used)..."
  rm -rf node_modules/cpu-features \
         node_modules/ssh2/lib/protocol/crypto/build 2>/dev/null || true
  step 'Probing node-pty (optional, for local terminals)...'
  NODE_PTY_OK=0
  if npm install node-pty --no-save >/dev/null 2>&1; then
    if node --input-type=commonjs -e "require('node-pty')" >/dev/null 2>&1; then
      NODE_PTY_OK=1
    fi
  fi
  if [ "$NODE_PTY_OK" -eq 1 ]; then
    echo "  node-pty ready (native PTY for local terminals)"
  else
    rm -rf node_modules/node-pty
    echo "  node-pty unusable on this machine - removed it."
    echo "  Local terminals will use the 'script' fallback (still works)."
  fi
  # Vite parses the root tsconfig's project references. Older release zips
  # omitted tsconfig.test.json; a stub is enough for the build to proceed.
  if [ ! -f tsconfig.test.json ]; then
    printf '%s\n' '{ "compilerOptions": { "noEmit": true, "skipLibCheck": true }, "include": [] }' > tsconfig.test.json
  fi
  step 'Building the app...'
  npm run build
  # run.sh rebuilds when a source file is newer than the bundle. Unpacking a
  # release zip can leave sources with a later mtime than the file the build
  # just wrote, so stamp it now rather than pay for a full rebuild on the very
  # first start.
  touch out/server/index.mjs
}

if [ "$REPAIR" -eq 1 ]; then
  echo "==> Bored Manager repair"
  require_node
  repair_app
  seed_settings
  echo "==> Repair complete."
  exit 0
fi

# --- environment -------------------------------------------------------------
if [ "$(id -u)" -eq 0 ] && [ "${BM_ALLOW_ROOT:-}" != "1" ]; then
  die "refusing to run as root (data would live in /root). Re-run as a normal user, or set BM_ALLOW_ROOT=1"
fi

require_node

# npm is a separate package on Debian/Ubuntu, so a machine can have a perfectly
# good Node and no npm at all. repair_app runs `npm install` and `npm run
# build`, several hundred lines below and after the tree has already been
# copied into place - so finding out there is checked here instead, where the
# message can still be acted on without anything having been written.
if ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: npm was not found, and the build needs it."
  echo "On Ubuntu / Kali:"
  echo "  sudo apt update && sudo apt install -y npm"
  echo "If you installed Node.js with nvm, npm comes with it - re-open the shell."
  exit 1
fi
echo "  npm $(npm -v) OK"

if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
  die "need curl or wget (sudo apt install -y curl)"
fi
if ! command -v unzip >/dev/null 2>&1; then
  die "need unzip (sudo apt install -y unzip)"
fi

download() {
  local url="$1" dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fL --retry 3 -o "$dest" "$url"
  else
    wget -qO "$dest" "$url"
  fi
}

verify_sha256() {
  local zip="$1" sumfile="$2"
  [ -f "$sumfile" ] || return 1
  local expected actual
  expected=$(awk 'NF{print $1; exit}' "$sumfile")
  [ -n "$expected" ] || return 1
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$zip" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$zip" | awk '{print $1}')
  else
    echo "WARNING: no sha256sum/shasum; skipping checksum"
    return 0
  fi
  [ "$expected" = "$actual" ] || die "SHA-256 mismatch (expected $expected, got $actual)"
  step "SHA-256 verified"
}

try_verify_zip() {
  local zip="$1" sumfile="${2:-}"
  if [ -n "$sumfile" ] && [ -f "$sumfile" ]; then
    verify_sha256 "$zip" "$sumfile" || die "checksum verification failed"
    return 0
  fi
  if [ -f "${zip}.sha256" ]; then
    verify_sha256 "$zip" "${zip}.sha256" || die "checksum verification failed"
    return 0
  fi
  echo "WARNING: no SHA-256 file next to the archive; skipping verification."
}

# --- in-place vs bootstrap ---------------------------------------------------
# SCRIPT_DIR (set near the top of the script) is kept as-is here: find_tsx()
# and find_seed_script() rely on it as a fallback for the rest of the run, and
# clobbering it to "" whenever --source is a zip broke that fallback (needed
# when the target install's own npm install could not fetch tsx).
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
INPLACE=0
INPLACE_DIR=""
if [ -z "$SOURCE" ] && [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ]; then
  INPLACE_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
  if [ "$(pkg_name "$INPLACE_DIR")" = 'bored-manager' ]; then
    INPLACE=1
  fi
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/bm-install.XXXXXX")"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT
CUSTOM_MODULES_KEEP="$TMP/custom-modules"

SRC=""
if [ "$INPLACE" -eq 1 ]; then
  step "In-place install from $INPLACE_DIR"
  SRC="$INPLACE_DIR"
else
  ZIP=""
  if [ -n "$SOURCE" ] && [ -f "$SOURCE" ]; then
    case "$SOURCE" in
      *.zip|*.ZIP) ZIP="$(cd "$(dirname "$SOURCE")" && pwd)/$(basename "$SOURCE")" ;;
      *) die "--source file must be a .zip (got $SOURCE)" ;;
    esac
    [ -f "$ZIP" ] || die "zip not found: $SOURCE"
    step "Using local zip $ZIP"
    try_verify_zip "$ZIP" "${ZIP}.sha256"
  elif [ -n "$SOURCE" ]; then
    case "$SOURCE" in
      http://*|https://*)
        ZIP="$TMP/source.zip"
        step "Downloading $SOURCE"
        download "$SOURCE" "$ZIP"
        if download "${SOURCE}.sha256" "$ZIP.sha256" 2>/dev/null; then
          try_verify_zip "$ZIP" "$ZIP.sha256"
        else
          try_verify_zip "$ZIP"
        fi
        ;;
      *) die "--source is neither an existing .zip nor a URL: $SOURCE" ;;
    esac
  else
    step 'Resolving the latest GitHub release...'
    API_URL='https://api.github.com/repos/FireStarsSoft/Bored-Manager/releases/latest'
    JSON=""
    HTTP_STATUS=""
    # -f/--fail would discard the body on a non-2xx status (including the 404
    # a repo with no releases yet returns), which is exactly the case that
    # needs telling apart from "the API was unreachable" below - so the plain
    # status code is captured instead and checked explicitly.
    if command -v curl >/dev/null 2>&1; then
      RESPONSE="$(curl -sSL --max-time 15 -H 'User-Agent: bored-manager-installer' \
        -w '\n%{http_code}' "$API_URL" 2>/dev/null || true)"
      HTTP_STATUS="$(printf '%s' "$RESPONSE" | tail -n 1)"
      JSON="$(printf '%s' "$RESPONSE" | sed '$d')"
    else
      WGET_HEADERS="$TMP/release-api-headers.txt"
      JSON="$(wget -qO- --timeout=15 --server-response \
        --header='User-Agent: bored-manager-installer' "$API_URL" 2>"$WGET_HEADERS" || true)"
      HTTP_STATUS="$(grep -oE 'HTTP/[0-9.]+ [0-9]+' "$WGET_HEADERS" 2>/dev/null | tail -n 1 | awk '{print $2}')"
    fi

    if [ "$HTTP_STATUS" = '404' ]; then
      FALLBACK='https://codeload.github.com/FireStarsSoft/Bored-Manager/zip/refs/heads/main'
      ZIP="$TMP/source.zip"
      step "No release published yet - downloading $FALLBACK"
      download "$FALLBACK" "$ZIP"
      echo "WARNING: source zip of main has no release checksum."
    else
      ASSET="$(printf '%s' "$JSON" | grep -oE 'https://[^"]+/bored-manager-[^"/]+\.zip' | grep -v '\.sha256$' | head -n 1 || true)"
      SUM_ASSET="$(printf '%s' "$JSON" | grep -oE 'https://[^"]+/bored-manager-[^"/]+\.zip\.sha256' | head -n 1 || true)"
      if [ "$HTTP_STATUS" = '200' ] && [ -n "$ASSET" ]; then
        ZIP="$TMP/source.zip"
        step "Downloading $ASSET"
        download "$ASSET" "$ZIP"
        if [ -n "$SUM_ASSET" ]; then
          download "$SUM_ASSET" "$ZIP.sha256"
          try_verify_zip "$ZIP" "$ZIP.sha256"
        else
          try_verify_zip "$ZIP"
        fi
      else
        case "$HTTP_STATUS" in
          ''|000) STATUS_DESC='unreachable' ;;
          *) STATUS_DESC="status $HTTP_STATUS" ;;
        esac
        die "could not resolve the latest release from the GitHub API ($STATUS_DESC). Check your network connection, or pass --source <url-or-zip> to install a specific build."
      fi
    fi
  fi

  EXTRACT="$TMP/extract"
  mkdir -p "$EXTRACT"
  step 'Unpacking...'
  unzip -q "$ZIP" -d "$EXTRACT"
  if [ -f "$EXTRACT/package.json" ]; then
    SRC="$EXTRACT"
  else
    FOUND=""
    COUNT=0
    for d in "$EXTRACT"/*; do
      [ -f "$d/package.json" ] || continue
      FOUND="$d"
      COUNT=$((COUNT + 1))
    done
    [ "$COUNT" -eq 1 ] || die "could not find a unique app folder (package.json) in the archive"
    SRC="$FOUND"
  fi
  [ "$(pkg_name "$SRC")" = 'bored-manager' ] || die "the archive is not a Bored Manager source tree"
fi

# --- write into --dir --------------------------------------------------------
# An assignment takes its status from the LAST substitution on the right, and
# that was basename, which always succeeds - so `|| DIR="$DIR"` never fired and
# a --dir whose parent does not exist collapsed to /<basename> instead. Create
# the parent first, then resolve it, so a bad path fails loudly.
DIR_PARENT="$(dirname "$DIR")"
mkdir -p "$DIR_PARENT" || die "cannot create the parent folder $DIR_PARENT"
DIR_PARENT="$(cd "$DIR_PARENT" && pwd)" || die "cannot resolve the parent folder $DIR_PARENT"
DIR="$DIR_PARENT/$(basename "$DIR")"

copy_into() {
  local from="$1" to="$2"
  local item name
  shopt -s dotglob nullglob
  for item in "$from"/*; do
    [ -e "$item" ] || continue
    name="$(basename "$item")"
    # data/ is created/kept on the target. node_modules and out are rebuilt
    # by --repair; .git is the developer's checkout, not part of an install.
    case "$name" in
      data|node_modules|out|.git) continue ;;
    esac
    rm -rf "$to/$name"
    cp -a "$item" "$to/"
  done
  shopt -u dotglob nullglob
}

# If the source tree lives inside the folder we are about to wipe, copy it
# out first so --refresh / --renew cannot delete their own source.
stage_source_if_inside() {
  local dest="$1"
  [ -d "$SRC" ] || return 0
  [ -d "$dest" ] || return 0
  case "$(abs_dir "$SRC")/" in
    "$(abs_dir "$dest")/"*)
      step "Source is inside $dest - staging a copy first"
      local staged="$TMP/staged-src"
      mkdir -p "$staged"
      copy_into "$SRC" "$staged"
      SRC="$staged"
      ;;
  esac
}

# What --refresh keeps from data/. auth-lock.json (and its .bak recovery copy)
# holds the login lockouts (server/auth.ts); only ./bored-manager unlock may
# lift them, so a reinstall keeps them too.
KEEP_ITEMS=(
  data/user-settings
  data/users
  data/secret.key
  data/known-hosts.json
  data/connections.json
  data/module-data
  data/auth-lock.json
  data/auth-lock.json.bak
)

preserve_user_data() {
  local from="$1" keep="$2"
  local rel
  mkdir -p "$keep"
  for rel in "${KEEP_ITEMS[@]}"; do
    if [ -e "$from/$rel" ]; then
      mkdir -p "$keep/$(dirname "$rel")"
      cp -a "$from/$rel" "$keep/$rel"
    fi
  done
}

restore_user_data() {
  local keep="$1" to="$2"
  local rel
  for rel in "${KEEP_ITEMS[@]}"; do
    if [ -e "$keep/$rel" ]; then
      mkdir -p "$to/$(dirname "$rel")"
      rm -rf "$to/$rel"
      cp -a "$keep/$rel" "$to/$rel"
    fi
  done
}

# A module is source code inside modules/, so copy_into() replacing that
# folder wholesale from $SRC would take a module the user installed
# themselves with it. Set aside every module that looks real (has a
# module.json) before copy_into runs, then bring back whichever of them the
# new version does not ship - a module present in both is left at the new
# version, mirroring scripts/update.sh's step 5b.
stage_custom_modules() {
  local from="$1"
  rm -rf "$CUSTOM_MODULES_KEEP"
  [ -d "$from/modules" ] || return 0
  mkdir -p "$CUSTOM_MODULES_KEEP"
  local old name
  shopt -s nullglob
  for old in "$from"/modules/*; do
    [ -d "$old" ] || continue
    name="$(basename "$old")"
    [ -f "$old/module.json" ] || continue
    cp -a "$old" "$CUSTOM_MODULES_KEEP/"
  done
  shopt -u nullglob
}

restore_custom_modules() {
  local to="$1"
  [ -d "$CUSTOM_MODULES_KEEP" ] || return 0
  mkdir -p "$to/modules"
  local kept name
  shopt -s nullglob
  for kept in "$CUSTOM_MODULES_KEEP"/*; do
    [ -d "$kept" ] || continue
    name="$(basename "$kept")"
    if [ -d "$to/modules/$name" ]; then
      step "Module '$name' ships with the new version - keeping the new one."
      continue
    fi
    if cp -a "$kept" "$to/modules/"; then
      step "Custom module '$name' carried over."
    else
      echo "WARNING: could not carry the module '$name' over." >&2
    fi
  done
  shopt -u nullglob
}

EXISTING=0
if [ -e "$DIR" ]; then
  if is_bm_install "$DIR"; then
    EXISTING=1
  elif [ -z "$(ls -A "$DIR" 2>/dev/null || true)" ]; then
    EXISTING=0
  else
    die "$DIR already exists and is not a Bored Manager install. Choose another --dir."
  fi
fi

if [ "$RENEW" -eq 1 ]; then
  if [ "$EXISTING" -eq 1 ]; then
    confirm_destructive "This will permanently delete $DIR (the app and all of its data) and install a fresh copy."
    step "Renew: removing the existing install at $DIR"
    stop_running_app "$DIR"
    remove_user_unit
    remove_shortcuts
    stage_source_if_inside "$DIR"
    rm -rf "$DIR"
  fi
  EXISTING=0
fi

if [ "$REFRESH" -eq 1 ] && [ -e "$DIR" ] && is_bm_install "$DIR"; then
  step "Refresh: reinstalling into $DIR (keeping accounts, settings and UI config)"
  echo "    Custom modules, metrics history, sessions and logs will be deleted."
  stop_running_app "$DIR"
  stage_source_if_inside "$DIR"
  KEEP="$TMP/keep"
  preserve_user_data "$DIR" "$KEEP"
  rm -rf "$DIR"
  mkdir -p "$DIR"
  copy_into "$SRC" "$DIR"
  restore_user_data "$KEEP" "$DIR"
elif [ "$EXISTING" -eq 1 ]; then
  if same_path "$SRC" "$DIR"; then
    step "In-place update of $DIR (source is the install folder; keeping data/)"
    stop_running_app "$DIR"
  else
    step "Updating existing install at $DIR (keeping data/)"
    stop_running_app "$DIR"
    stage_custom_modules "$DIR"
    copy_into "$SRC" "$DIR"
    restore_custom_modules "$DIR"
  fi
else
  step "Installing into $DIR"
  mkdir -p "$DIR"
  copy_into "$SRC" "$DIR"
fi

cd "$DIR"
repair_app
chmod +x run.sh bored-manager install.sh uninstall.sh scripts/*.sh 2>/dev/null || true

# --- settings: port / host ---------------------------------------------------
SETTINGS="data/user-settings/settings.json"
seed_settings

SHOW_PORT="$(read_settings_port "$SETTINGS" "$PORT")"
IP="$(pick_lan_ip)"

# --- systemd user unit -------------------------------------------------------
SERVICE_OK=0
if [ "$NO_SERVICE" -eq 1 ]; then
  echo "  Skipping systemd (--no-service)."
elif ! command -v systemctl >/dev/null 2>&1; then
  echo "WARNING: systemctl not found (common on some WSL setups)."
  echo "         Start the app with:  $DIR/bored-manager start"
else
  UNIT_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  # systemd user services get a minimal PATH of their own (no ~/.nvm, no
  # user-local Node install) - it does not inherit this login shell's PATH.
  # Bake in the PATH node/npm were actually found on so run.sh's bare `node`
  # and `npm` calls resolve the same way here as they just did above.
  awk -v dir="$DIR" -v path="$PATH" '{ gsub(/%DIR%/, dir); gsub(/%PATH%/, path); print }' \
    "$DIR/scripts/bored-manager.service" > "$UNIT_DIR/bored-manager.service"
  if systemctl --user daemon-reload \
     && systemctl --user enable bored-manager \
     && systemctl --user restart bored-manager; then
    # Whether the service should survive logout depends on it being enabled,
    # not on whether the HTTP probe below happens to catch it up in time -
    # tying linger to that probe meant a slow-starting service never got it.
    # $USER is unset in some non-login shells (a bare `su`, some containers),
    # so it falls back to id -un rather than passing an empty username.
    loginctl enable-linger "${USER:-$(id -un)}" 2>/dev/null \
      || echo "WARNING: could not enable linger — the service will stop on logout"
    if wait_for_http "$SHOW_PORT"; then
      SERVICE_OK=1
    else
      echo "WARNING: bored-manager.service is enabled but http://127.0.0.1:${SHOW_PORT} did not answer."
      journalctl --user -u bored-manager -n 40 --no-pager 2>/dev/null || true
    fi
  else
    echo "WARNING: could not enable the user service."
    echo "         Start the app with:  $DIR/bored-manager start"
  fi
fi

if [ "$SERVICE_OK" -ne 1 ] && [ "$NO_SERVICE" -ne 1 ]; then
  if [ -x "$DIR/bored-manager" ]; then
    "$DIR/bored-manager" start || true
    if wait_for_http "$SHOW_PORT"; then
      SERVICE_OK=1
    fi
  fi
fi

echo ""
echo "==> Bored Manager is installed"
echo "    Folder:  $DIR"
if [ "$SERVICE_OK" -eq 1 ]; then
  echo "    Service: bored-manager.service (user) — enabled and started"
elif [ "$NO_SERVICE" -eq 1 ]; then
  echo "    Service: not registered"
else
  echo "    Service: enabled but not reachable — see the warning above"
fi
echo "    URL:     http://127.0.0.1:${SHOW_PORT}"
if [ "$IP" != "127.0.0.1" ]; then
  echo "    LAN:     http://${IP}:${SHOW_PORT}"
fi
echo ""
echo "    $DIR/bored-manager start"
echo "    $DIR/bored-manager stop"
echo "    $DIR/bored-manager status"
echo "    $DIR/bored-manager update"
echo "    $DIR/bored-manager unlock"
echo ""
echo "    Login is off by default. Anyone who can reach the URL has full access."
echo "    Turn it on in Settings → Server & users, or bind 127.0.0.1 if this machine is enough."
