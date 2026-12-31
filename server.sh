#!/bin/bash
# ngdpbase Server Management Script
#
# Configuration: Two-tier system
# - Base defaults: config/app-default-config.json (always loaded)
# - Instance overrides: ${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-./data}}/config/app-custom-config.json
# - .env file sourced automatically if present
#
# Examples:
#   ./server.sh start              # Production (default)
#   ./server.sh start dev          # Development mode
#   ./server.sh env                # Show config file paths

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$SCRIPT_DIR/.ngdpbase.pid"

# Source .env if present. Sourcing overwrites: a value in the file beats one
# already exported in the shell or given on the command line.
# A file the invoking user cannot read (the app keeps data/.env at 640, group-readable) is
# skipped with one warning, not a shell error.
_source_env() {
  if [ ! -r "$1" ]; then
    echo "server.sh: $1 is not readable by $(id -un); skipping it. A restart by a user other than the file's owner does not load its settings." >&2
    return 0
  fi
  set -a
  source "$1"
  set +a
}

if [ -f "$SCRIPT_DIR/.env" ]; then
  _source_env "$SCRIPT_DIR/.env"
fi

# Source per-instance .env from FAST_STORAGE if present.
# FAST_STORAGE is the operational data directory (sessions, logs, users, config).
# FAST_STORAGE, else the legacy INSTANCE_DATA_FOLDER, finds the file. With neither set there is no
# folder to read (`start` refuses, #3038), so ./data/.env is not read.
_FAST="${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-}}"
if [ -n "$_FAST" ] && [ -f "$_FAST/.env" ]; then
  # PUID/PGID in data/.env are the app's to read (it warns and carries on when only that
  # file sets them, #2693). Exporting them here would make them look ambient and the
  # mismatch fatal (#1693), so the values from the shell and root .env are put back.
  _had_puid="${PUID+x}"; _keep_puid="${PUID-}"
  _had_pgid="${PGID+x}"; _keep_pgid="${PGID-}"
  _source_env "$_FAST/.env"
  if [ -n "$_had_puid" ]; then PUID="$_keep_puid"; else unset PUID; fi
  if [ -n "$_had_pgid" ]; then PGID="$_keep_pgid"; else unset PGID; fi
  unset _had_puid _keep_puid _had_pgid _keep_pgid
fi
unset _FAST

# Derive PM2 app name from config files (same priority as the app itself):
#   1. Instance override: ${FAST_STORAGE}/config/app-custom-config.json
#   2. Base default:      ./config/app-default-config.json
#   3. .env PROJECT_NAME
#   4. Directory basename
# Resolve FAST_STORAGE relative to SCRIPT_DIR if it's a relative path
_FAST_RESOLVED="${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-}}"
if [ -z "$_FAST_RESOLVED" ] || [[ "$_FAST_RESOLVED" != /* ]]; then
  _FAST_RESOLVED="$SCRIPT_DIR/${_FAST_RESOLVED:-data}"
fi
_FAST_CFG="$_FAST_RESOLVED/config/app-custom-config.json"
unset _FAST_RESOLVED
_DEFAULT_CFG="$SCRIPT_DIR/config/app-default-config.json"
# Strip ANSI colour codes; pm2 colours its banners and status tables.
_strip_ansi() { perl -pe 's/\e\[[0-9;]*m//g'; }

# Status of the pm2 app named $1. pm2 7 draws `pm2 show` as a box table whose
# rows begin with the box character (`│ status │ online │`), so the border is
# blanked before the row is matched. Older pm2 prints the row plain.
_pm2_status() {
  npx --no pm2 show "$1" 2>/dev/null | _strip_ansi | sed 's/│/ /g' | grep -E "^\s*status" | awk '{print $NF}' || true
}

# PID of whatever is listening on this instance's port, or nothing.
_port_pid() { lsof -ti tcp:"${PORT:-3000}" -sTCP:LISTEN 2>/dev/null | head -1; }

_get_app_name() {
  local v
  for f in "$_FAST_CFG" "$_DEFAULT_CFG"; do
    [ -f "$f" ] || continue
    v=$(grep -oE '"ngdpbase\.(application-name|applicationName)"[[:space:]]*:[[:space:]]*"[^"]*"' "$f" \
        | sed 's/.*"[^"]*"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/' | head -1)
    [ -n "$v" ] && echo "$v" && return
  done
  echo "${PROJECT_NAME:-$(basename "$SCRIPT_DIR")}"
}
APP_NAME="$(_get_app_name)"
unset _FAST_CFG _DEFAULT_CFG _get_app_name

# PM2 daemons, scoped to one PM2_HOME (#3091). Several users, or several PM2_HOMEs, can each run
# a daemon on one host (a shared PM2_HOME owned by a service account, a personal ~/.pm2). Nothing
# here counts, signals or kills a daemon by a host-wide pattern: a daemon is ours to manage only
# when its process title names the active PM2_HOME. PM2 titles its daemon
# `PM2 vX.Y.Z: God Daemon (<PM2_HOME>)`. Any other daemon is reported with its pid and owner and
# left alone.

# The active PM2_HOME: from the environment or .env (sourced above), else PM2's own default.
_pm2_active_home() {
  local home="${PM2_HOME:-$HOME/.pm2}"
  echo "${home%/}"
}

_proc_alive() { ps -p "$1" > /dev/null 2>&1; }
_proc_args() { ps -p "$1" -o args= 2>/dev/null || true; }
_proc_user() { ps -p "$1" -o user= 2>/dev/null | tr -d ' ' || true; }
_proc_uid() { ps -p "$1" -o uid= 2>/dev/null | tr -d ' ' || true; }

# True when pid $1 is a daemon of PM2_HOME $2.
_is_pm2_daemon_of() {
  case "$(_proc_args "$1")" in
    *"God Daemon ($2)"*) return 0 ;;
    *) return 1 ;;
  esac
}

# The pid in $1/pm2.pid, when the file is readable, holds a number, and that process is a daemon
# of $1. Prints nothing otherwise.
_pm2_pid_from_file() {
  local pid_file="$1/pm2.pid" pid
  [ -r "$pid_file" ] || return 0
  pid=$(tr -d '[:space:]' < "$pid_file" 2>/dev/null || true)
  case "$pid" in
    '' | *[!0-9]*) return 0 ;;
  esac
  if _proc_alive "$pid" && _is_pm2_daemon_of "$pid" "$1"; then
    echo "$pid"
  fi
}

# Pids (one per line) of the daemons of PM2_HOME $1.
_pm2_home_daemon_pids() {
  local pid
  for pid in $(pgrep -f "PM2.*God Daemon" 2>/dev/null || true); do
    _is_pm2_daemon_of "$pid" "$1" && echo "$pid"
  done
}

# Pids (one per line) of PM2 daemons whose PM2_HOME is not $1, whoever owns them.
_pm2_other_daemon_pids() {
  local pid
  for pid in $(pgrep -f "PM2.*God Daemon" 2>/dev/null || true); do
    _is_pm2_daemon_of "$pid" "$1" || echo "$pid"
  done
}

_pm2_warn_other_daemons() {
  local pid
  for pid in $(_pm2_other_daemon_pids "$1"); do
    echo "⚠️  Note: another PM2 daemon (pid $pid, user $(_proc_user "$pid")) is running with a different PM2_HOME; leaving it alone."
  done
}

# Function to ensure PM2 daemon is healthy (only one running for the active PM2_HOME).
# Only a stale duplicate of this PM2_HOME's daemon that this user owns is stopped.
ensure_single_pm2_daemon() {
  local home live pids pid count my_uid stopped=""
  home=$(_pm2_active_home)
  pids=$(_pm2_home_daemon_pids "$home")
  count=$(echo "$pids" | grep -c . || true)
  if [ "$count" -gt 1 ]; then
    live=$(_pm2_pid_from_file "$home")
    if [ -z "$live" ]; then
      echo "⚠️  $count PM2 daemons for PM2_HOME $home, and $home/pm2.pid does not name a live one; leaving them alone. Run: ./server.sh unlock"
    else
      my_uid=$(id -u)
      for pid in $pids; do
        [ "$pid" = "$live" ] && continue
        if [ "$(_proc_uid "$pid")" = "$my_uid" ]; then
          echo "⚠️  Stopping stale duplicate PM2 daemon (pid $pid) for PM2_HOME $home"
          kill "$pid" 2>/dev/null || true
          stopped="$stopped $pid"
        else
          echo "⚠️  Stale duplicate PM2 daemon (pid $pid, user $(_proc_user "$pid")) for PM2_HOME $home is owned by another user; leaving it alone."
        fi
      done
      if [ -n "$stopped" ]; then
        sleep 1
        for pid in $stopped; do
          _proc_alive "$pid" && kill -9 "$pid" 2>/dev/null || true
        done
      fi
    fi
  fi
  _pm2_warn_other_daemons "$home"
}

# Detect if running in container (Docker/K8s)
is_container() {
  # Check for Docker
  [ -f /.dockerenv ] && return 0
  # Check for Kubernetes
  [ -n "$KUBERNETES_SERVICE_HOST" ] && return 0
  # Check cgroup (Linux containers)
  grep -q 'docker\|kubepods\|containerd' /proc/1/cgroup 2>/dev/null && return 0
  return 1
}

# Check if dist/ is out of date relative to src/; prompt to build if so.
# Pass "starting" as $1 when called from the start flow (server not yet up).
check_build_needed() {
  local context="${1:-}"   # "starting" = server not yet running

  if [ ! -d "$SCRIPT_DIR/dist" ]; then
    echo "❌ ERROR: dist/ not found. Run: npm run build"
    exit 1
  fi

  # Find the most recently modified compiled JS in dist/
  local NEWEST_DIST
  NEWEST_DIST=$(find "$SCRIPT_DIR/dist" -name "*.js" -not -name "*.map" | xargs ls -t 2>/dev/null | head -1)

  if [ -z "$NEWEST_DIST" ]; then
    echo "⚠️  WARNING: No compiled JS found in dist/ — run: npm run build"
    return
  fi

  # Check if any TS source is newer than the newest dist file
  local STALE_SRC
  STALE_SRC=$(find "$SCRIPT_DIR/src" -name "*.ts" -not -name "*.d.ts" -newer "$NEWEST_DIST" 2>/dev/null | head -5)

  if [ -z "$STALE_SRC" ]; then
    return   # dist is up to date
  fi

  echo "⚠️  Source files are newer than dist/ — rebuild needed:"
  echo "$STALE_SRC" | while IFS= read -r f; do echo "     ${f#$SCRIPT_DIR/}"; done
  echo ""

  # Prompt user (skip in CI or non-interactive contexts)
  if [ -t 0 ] && [ -z "${CI:-}" ]; then
    printf "   Build now? [Y/n] "
    read -r BUILD_ANSWER
  else
    echo "   Non-interactive mode — building automatically..."
    BUILD_ANSWER="Y"
  fi
  case "${BUILD_ANSWER:-Y}" in
    [Yy]*)
      if [ "$context" != "starting" ]; then
        # Server may be running — stop it first
        echo "🛑 Stopping server before build..."
        "$0" stop
        sleep 1
      fi
      echo "🔨 Building..."
      if npm run build; then
        echo "✅ Build complete"
        if [ "$context" != "starting" ]; then
          echo "🚀 Restarting server..."
          "$0" start
          exit 0
        fi
      else
        echo "❌ Build failed — fix errors before starting"
        exit 1
      fi
      ;;
    *)
      echo "   Skipping build — starting with existing dist/"
      ;;
  esac
  echo ""
}

# Function to kill all ngdpbase processes (nuclear option)
# Key insight: DELETE from PM2 first to disable autorestart, THEN kill processes
kill_all_ngdpbase() {
  # STEP 1: Delete THIS app from PM2 (disables autorestart before we kill anything)
  # This must happen before any kill commands to prevent respawn race condition
  echo "   Removing from PM2 (disabling autorestart)..."
  npx --no pm2 delete "$APP_NAME" 2>/dev/null || true

  # Wait for PM2 to process the delete
  sleep 1

  # STEP 2: Now safe to kill processes - PM2 won't respawn them
  local app_pids=$(pgrep -f "node.*$SCRIPT_DIR/dist/src/app\.js" 2>/dev/null || true)
  if [ -n "$app_pids" ]; then
    echo "   Killing dist/src/app.js processes: $app_pids"
    echo "$app_pids" | xargs kill -9 2>/dev/null || true
  fi

  # STEP 3: Kill any process on port ${PORT:-3000} that's ours
  if command -v lsof &> /dev/null; then
    local port_pid=$(lsof -Pi :${PORT:-3000} -sTCP:LISTEN -t 2>/dev/null)
    if [ -n "$port_pid" ]; then
      local proc_cmd=$(ps -p "$port_pid" -o args= 2>/dev/null || true)
      if echo "$proc_cmd" | grep -q "$SCRIPT_DIR"; then
        echo "   Killing port ${PORT:-3000} holder: $port_pid"
        kill -9 "$port_pid" 2>/dev/null || true
      fi
    fi
  fi

  # STEP 4: Remove all PID files
  rm -f "$PID_FILE" "$SCRIPT_DIR"/.ngdpbase-*.pid "$SCRIPT_DIR"/server.pid
}

# Determine environment from second argument or NODE_ENV
ENV_ARG="${2:-}"
if [ -n "$ENV_ARG" ]; then
  case "$ENV_ARG" in
    dev|development)
      NPM_SCRIPT="start:dev"
      ENV_NAME="development"
      ;;
    prod|production)
      NPM_SCRIPT="start:prod"
      ENV_NAME="production"
      ;;
    test)
      NPM_SCRIPT="test"
      ENV_NAME="test"
      ;;
    *)
      NPM_SCRIPT="start"
      ENV_NAME="${NODE_ENV:-production}"
      ;;
  esac
else
  NPM_SCRIPT="start"
  ENV_NAME="${NODE_ENV:-production}"
fi

# #3038: a data folder is required to start, with no ./data fallback: FAST_STORAGE, or
# the legacy INSTANCE_DATA_FOLDER alone (accepted; the app, or the PM2 file, logs the
# one deprecation warning). Both unset or blank is refused here, as the app refuses
# it, so PM2 does not restart a server that exits at once.
_require_fast_storage() {
  if [ -n "${FAST_STORAGE//[[:space:]]/}" ] || [ -n "${INSTANCE_DATA_FOLDER//[[:space:]]/}" ]; then return 0; fi
  echo "❌ Refusing to start: FAST_STORAGE is not set. It is required: ngdpbase no longer falls back to ./data." >&2
  echo "   Set FAST_STORAGE in the environment or in $SCRIPT_DIR/.env to your instance data folder, for example FAST_STORAGE=/srv/ngdpbase/data." >&2
  echo "   The older name INSTANCE_DATA_FOLDER is also accepted, with a deprecation warning, when FAST_STORAGE is not set (#3038)." >&2
  exit 1
}

case "${1:-}" in
  start)
    _require_fast_storage

    # STEP 0: Check if dist/ is stale and offer to build
    check_build_needed "starting"

    # STEP 1: Ensure only one PM2 daemon is running
    ensure_single_pm2_daemon

    # STEP 2: Check if server is already running via PID file
    if [ -f "$PID_FILE" ]; then
      EXISTING_PID=$(cat "$PID_FILE")
      if ps -p "$EXISTING_PID" > /dev/null 2>&1; then
        echo "❌ ERROR: Server already running (PID $EXISTING_PID)"
        echo ""
        echo "Options:"
        echo "  1. Wait for startup to complete"
        echo "  2. Stop with: ./server.sh stop"
        echo "  3. Force unlock: ./server.sh unlock"
        exit 1
      else
        echo "🧹 Removing stale PID file (process $EXISTING_PID not found)..."
        rm -f "$PID_FILE"
      fi
    fi

    # STEP 3: Check if port ${PORT:-3000} is already in use
    if command -v lsof &> /dev/null; then
      PORT_PID=$(lsof -Pi :${PORT:-3000} -sTCP:LISTEN -t 2>/dev/null)
      if [ -n "$PORT_PID" ]; then
        # Check if it's OUR process (from this directory)
        PORT_CMD=$(ps -p "$PORT_PID" -o args= 2>/dev/null || true)
        if echo "$PORT_CMD" | grep -q "$SCRIPT_DIR"; then
          echo "⚠️  Found orphaned ngdpbase on port ${PORT:-3000} (PID $PORT_PID), killing..."
          kill -9 "$PORT_PID" 2>/dev/null || true
          sleep 1
        else
          echo "❌ ERROR: Port ${PORT:-3000} in use by another process (PID $PORT_PID)"
          echo ""
          echo "This process is preventing ngdpbase from starting:"
          lsof -i :${PORT:-3000} 2>/dev/null | grep LISTEN || true
          echo ""
          echo "Options:"
          echo "  1. Kill that process: kill -9 $PORT_PID"
          echo "  2. Use a different port (not yet supported)"
          exit 1
        fi
      fi
    fi

    # STEP 4: Clean up any orphaned Node processes running app.js FROM THIS DIRECTORY
    echo "🧹 Cleaning up any orphaned Node processes..."
    pgrep -f "node.*$SCRIPT_DIR/dist/src/app\.js" 2>/dev/null | xargs kill -9 2>/dev/null || true
    sleep 1

    # STEP 5: Clean up any PM2-created PID files (.ngdpbase-*.pid) and legacy files
    rm -f "$SCRIPT_DIR"/.ngdpbase-*.pid "$SCRIPT_DIR"/server.pid

    # STEP 6: Delete any existing PM2 app entry (prevents duplicates)
    npx --no pm2 delete "$APP_NAME" 2>/dev/null || true

    # The app creates its PID lock under TMPDIR. A restart by an operator
    # inherits that operator's TMPDIR (macOS /var/folders/...), which the PM2
    # daemon's user cannot write (#2690).
    if [ -d /tmp ] && [ -w /tmp ]; then
      export TMPDIR=/tmp
    fi

    # STEP 7: Start via PM2
    echo "🚀 Starting ngdpbase in $ENV_NAME mode..."
    echo "   Base config: config/app-default-config.json"
    echo "   Instance config: ${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-./data}}/config/${INSTANCE_CONFIG_FILE:-app-custom-config.json}"
    echo "   Logs: ${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-./data}}/logs/"
    npx --no pm2 start ecosystem.config.cjs --env $ENV_NAME

    # STEP 8: Wait for server to start and verify it's running
    echo "   Waiting for server to start..."
    MAX_WAIT=30
    WAIT_COUNT=0
    while [ $WAIT_COUNT -lt $MAX_WAIT ]; do
      sleep 1
      WAIT_COUNT=$((WAIT_COUNT + 1))

      # Check if PM2 shows the app as online
      PM2_STATUS=$(_pm2_status "$APP_NAME")
      if [ "$PM2_STATUS" = "online" ]; then
        break
      fi
      # The app listening on its port is the fact that matters. When the pm2
      # CLI and the daemon disagree on version (a dependency bump moved one and
      # not the other), `pm2 show` prints only an out-of-date banner and the
      # loop above would run its full 30 s against a server that is already up.
      if [ -n "$(_port_pid)" ]; then
        break
      fi

      # Check if app crashed
      if [ "$PM2_STATUS" = "errored" ] || [ "$PM2_STATUS" = "stopped" ]; then
        echo "❌ ERROR: Server failed to start (status: $PM2_STATUS)"
        echo "   Check logs: npx pm2 logs $APP_NAME --lines 50"
        rm -f "$PID_FILE"
        exit 1
      fi

      # Show progress every 5 seconds
      if [ $((WAIT_COUNT % 5)) -eq 0 ]; then
        echo "   Still waiting... ($WAIT_COUNT/$MAX_WAIT seconds)"
      fi
    done

    # STEP 9: Verify server started and write PID file
    # Only a line that IS a number is a PID. `pm2 pid` prefixes an out-of-date
    # banner in colour when CLI and daemon versions differ, and the first digits
    # in that output were `31` from the red escape code, reported here as a PID
    # that did not exist. The listening process on the port is the fallback.
    PM2_PID=$(npx --no pm2 pid "$APP_NAME" 2>/dev/null | _strip_ansi | grep -oE '^[0-9]+$' | head -1)
    [ -z "$PM2_PID" ] && PM2_PID=$(_port_pid)
    if [ -n "$PM2_PID" ] && [ "$PM2_PID" != "0" ]; then
      # Verify the process is actually running
      if ps -p "$PM2_PID" > /dev/null 2>&1; then
        echo "$PM2_PID" > "$PID_FILE"
        echo "✅ Server started (PID: $PM2_PID)"
        echo "🌐 http://${HOST:-localhost}:${PORT:-3000}"
      else
        echo "❌ ERROR: PID $PM2_PID reported but process not found"
        rm -f "$PID_FILE"
        exit 1
      fi
    else
      echo "❌ ERROR: Server failed to start - no PID detected"
      echo "   Check logs: npx pm2 logs $APP_NAME --lines 50"
      rm -f "$PID_FILE"
      exit 1
    fi

    # STEP 10: Clean up PM2-generated PID files (keep only .ngdpbase.pid as source of truth)
    rm -f "$SCRIPT_DIR"/.ngdpbase-*.pid
    ;;

  stop)
    echo "🛑 Stopping $APP_NAME..."

    # Use the comprehensive kill function
    kill_all_ngdpbase
    sleep 1

    # Verify nothing is left on port ${PORT:-3000} (retry up to 3 times for PM2 race condition)
    STOP_ATTEMPTS=0
    while [ $STOP_ATTEMPTS -lt 3 ]; do
      if command -v lsof &> /dev/null; then
        PORT_PID=$(lsof -Pi :${PORT:-3000} -sTCP:LISTEN -t 2>/dev/null)
        if [ -n "$PORT_PID" ]; then
          PORT_CMD=$(ps -p "$PORT_PID" -o args= 2>/dev/null || true)
          if echo "$PORT_CMD" | grep -q "$SCRIPT_DIR"; then
            echo "⚠️  Process still on port ${PORT:-3000} (PID $PORT_PID), retrying stop..."
            kill -9 "$PORT_PID" 2>/dev/null || true
            npx --no pm2 delete "$APP_NAME" 2>/dev/null || true
            sleep 1
            STOP_ATTEMPTS=$((STOP_ATTEMPTS + 1))
            continue
          fi
        fi
      fi
      break
    done

    # Final check
    if command -v lsof &> /dev/null; then
      PORT_PID=$(lsof -Pi :${PORT:-3000} -sTCP:LISTEN -t 2>/dev/null)
      if [ -n "$PORT_PID" ]; then
        PORT_CMD=$(ps -p "$PORT_PID" -o args= 2>/dev/null || true)
        if echo "$PORT_CMD" | grep -q "$SCRIPT_DIR"; then
          echo "❌ ERROR: Failed to stop server after 3 attempts (PID $PORT_PID)"
          echo "   Try: ./server.sh unlock"
          exit 1
        fi
      fi
    fi

    echo "✅ Server stopped"
    ;;

  restart)
    echo "🔄 Restarting $APP_NAME..."

    # Stop everything
    "$0" stop
    sleep 2

    # Start fresh
    if [ -n "$ENV_ARG" ]; then
      "$0" start "$ENV_ARG"
    else
      "$0" start
    fi
    ;;

  update)
    # "all" is this command, never a git ref. It discovers other PM2 checkouts
    # and runs each one's own `update` (no "all" argument, so this does not recurse).
    if [ "${2:-}" = "all" ]; then
      # shellcheck source=scripts/update-all.sh
      . "$SCRIPT_DIR/scripts/update-all.sh"
      ngdp_update_all "${@:3}"
      exit $?
    fi
    # Bring this checkout to the tip of master, or to <ref>, then install,
    # build and restart it. Any failure after the checkout puts the previous
    # commit back and starts that, so the instance is never left stopped.
    UPDATE_REF="${2:-}"
    UPDATE_ENV="${3:-}"
    # A site with TLS configured serves https on PORT and answers plain http
    # with a 301 to its public hostname (#1163), which may not resolve from
    # here. So each poll asks over https first, without verifying the
    # certificate (it is localhost, and only the status code is read), then
    # over http. Redirects are never followed (#2241).
    READY_HTTPS_URL="https://localhost:${PORT:-3000}/health/readiness"
    READY_HTTP_URL="http://localhost:${PORT:-3000}/health/readiness"
    READY_TIMEOUT="${UPDATE_READY_TIMEOUT:-120}"
    cd "$SCRIPT_DIR" || exit 1

    # One update per site at a time (#2694): a second one on the same checkout,
    # also reached through a symlinked path, is refused and names the first.
    # Released on exit, however the update ends; a killed one is reclaimed.
    if [ ! -f "$SCRIPT_DIR/scripts/deploy-lock.sh" ]; then
      echo "❌ Missing $SCRIPT_DIR/scripts/deploy-lock.sh. Nothing was updated."
      echo "   Restore it with: git -C $SCRIPT_DIR checkout -- scripts/deploy-lock.sh"
      exit 1
    fi
    # shellcheck source=scripts/deploy-lock.sh
    . "$SCRIPT_DIR/scripts/deploy-lock.sh"
    SITE_DIR="$(pwd -P)"
    SITE_LOCK="$(ngdp_lock_site_path "$SITE_DIR")" || exit 1
    if ! ngdp_lock_acquire "$SITE_LOCK" "update of $SITE_DIR"; then
      exit 1
    fi
    trap 'ngdp_lock_release "$SITE_LOCK"' EXIT

    DIRTY=$(git status --porcelain)
    if [ -n "$DIRTY" ]; then
      echo "❌ Refusing to update: uncommitted changes in $SCRIPT_DIR"
      echo "$DIRTY" | sed 's/^/     /'
      exit 1
    fi
    # git status hides edits to files marked assume-unchanged (lowercase tag)
    # or skip-worktree (S); a failed update's rollback would overwrite them.
    if ! HIDDEN=$(git ls-files -v); then
      echo "❌ Refusing to update: git ls-files failed in $SCRIPT_DIR"
      exit 1
    fi
    HIDDEN=$(printf '%s\n' "$HIDDEN" | grep '^[a-zS] ' || true)
    if [ -n "$HIDDEN" ]; then
      echo "❌ Refusing to update: files hidden from git status (assume-unchanged or skip-worktree) in $SCRIPT_DIR"
      echo "$HIDDEN" | cut -c3- | sed 's/^/     /'
      echo "   Clear the flag with: git update-index --no-assume-unchanged --no-skip-worktree <file>"
      exit 1
    fi

    # Writable-tree preflight (#3291). The checkout, the rollback and the build
    # rewrite files in place as the caller. A path the caller cannot write
    # stops them half way (git "unable to unlink ... Permission denied", npm
    # EACCES on a lockfile) and leaves dist/ built from another commit than the
    # checkout. So refuse here, before anything changes. `[ -w ]` and `[ -x ]`
    # honour ACLs, and root passes every check, which is correct: root can write.
    _preflight_writable() {
      local nl='
'
      local seen="$nl" bad="" nbad=0 f d p
      _pf_flag() {
        # $1 path relative to the checkout, $2 what is missing
        case "$bad" in *"$nl$1$nl"*) return 0 ;; esac
        bad="$bad$1$nl"
        nbad=$((nbad + 1))
        if [ "$nbad" -le 10 ]; then
          local mode owner group
          read -r mode _ owner group _ < <(ls -ld -- "$1" 2>/dev/null) || true
          PF_LINES="${PF_LINES:-}     $1  (${owner:-?}:${group:-?} ${mode:-?}, $2)$nl"
        fi
      }
      PF_LINES=""
      # Every directory holding a tracked path: git unlinks and creates there.
      while IFS= read -r -d '' f; do
        case "$f" in */*) d="${f%/*}" ;; *) d="." ;; esac
        case "$seen" in *"$nl$d$nl"*) continue ;; esac
        seen="$seen$d$nl"
        if [ ! -w "$d" ] || [ ! -x "$d" ]; then
          _pf_flag "$d" "directory needs write and search"
        fi
      done < <(git ls-files -z)
      # Files npm rewrites in place, even inside a writable directory.
      while IFS= read -r -d '' f; do
        case "$f" in
          package.json | package-lock.json | addons/*/package.json | addons/*/package-lock.json)
            case "${f#addons/}" in */*/*) continue ;; esac
            [ -w "$f" ] || _pf_flag "$f" "file needs write"
            ;;
        esac
      done < <(git ls-files -z)
      # What the build writes: dist/ (its parent when absent) and each node_modules/.
      if [ -d dist ]; then
        { [ -w dist ] && [ -x dist ]; } || _pf_flag "dist" "directory needs write and search"
      else
        { [ -w . ] && [ -x . ]; } || _pf_flag "." "directory needs write and search (dist/ is created here)"
      fi
      for p in node_modules addons/*/node_modules packages/*/node_modules; do
        [ -d "$p" ] || continue
        { [ -w "$p" ] && [ -x "$p" ]; } || _pf_flag "$p" "directory needs write and search"
      done
      if [ "$nbad" -gt 0 ]; then
        echo "❌ Refusing to update: $SCRIPT_DIR has $nbad path(s) this account ($(id -un)) cannot write. Nothing was changed."
        printf '%s' "$PF_LINES"
        [ "$nbad" -gt 10 ] && echo "     ...and $((nbad - 10)) more"
        echo "   Fix: the owner of each path, or an account with sudo, runs: chmod g+rwX <path> (add g+s on a directory), then run ./server.sh update again."
        return 1
      fi
      return 0
    }
    _preflight_writable || exit 1

    # Shared checkout (#3428): with the default umask 022, the checkout, npm
    # install and the build create directories 755 and files such as
    # addons/*/package*.json 644. The next operator then cannot write them and
    # the preflight above refuses their update. A checkout set up for the
    # shared group has core.sharedRepository=group
    # (docs/installation/bare-metal-service-account.md), so there the update
    # runs with umask 007: new files 660, new folders 770, as the service start
    # uses. Other checkouts keep the caller's umask. _restart puts the caller's
    # umask back while the site stops and starts, so the running site is
    # started as before, and restores this one afterwards for a rollback.
    UPDATE_UMASK=$(umask)
    case "$(git config --get core.sharedRepository 2>/dev/null || true)" in
      group | true | yes | on | 1) umask 007 ;;
    esac

    # The update needs no git hook, and a stale one aborts it: a checkout whose
    # core.hooksPath points at husky's `.husky/_` folder without its `h` file
    # makes post-checkout fail, and git then exits non-zero for a checkout that
    # worked ("Cannot check out master", #2660). So every git call that can run
    # a hook runs with hooks off, with no dependency on husky or dev packages.
    _git() { git -c core.hooksPath=/dev/null "$@"; }

    _version() { node -p "require('./package.json').version" 2>/dev/null || echo "unknown"; }
    OLD_SHA=$(git rev-parse HEAD)
    OLD_BRANCH=$(git symbolic-ref -q --short HEAD || true)
    OLD_VERSION=$(_version)
    echo "🔄 Updating $APP_NAME from $OLD_VERSION (${OLD_SHA:0:7})..."

    # npm install rewrites package-lock.json whenever it disagrees with
    # package.json (#2519), which leaves the tree dirty and makes the next
    # update refuse. The tree was clean when we started, so put the committed
    # lockfile back after every install.
    _npm_install() {
      npm install
      local rc=$?
      _git checkout -q -- package-lock.json 2>/dev/null || true
      return $rc
    }

    # Back to the commit we started from: the branch at that commit, or a
    # detached HEAD if we were not on a branch. -f drops the lockfile edits
    # npm install may have made; the tree was clean when we started.
    _checkout_old() {
      if [ -n "$OLD_BRANCH" ]; then
        _git checkout -q -f "$OLD_BRANCH" && _git reset -q --hard "$OLD_SHA"
      else
        _git checkout -q -f "$OLD_SHA"
      fi
    }

    # dist/.built-from holds the commit the current dist/ was built from. It is
    # written only after a build succeeds and cleared before one starts, so a
    # failed build, a missing dist/ or a build of another commit never matches
    # (#2532). Without a match, update always installs and builds.
    BUILD_STAMP="$SCRIPT_DIR/dist/.built-from"
    _build() {
      rm -f "$BUILD_STAMP"
      npm run build || return 1
      mkdir -p "$SCRIPT_DIR/dist" && git rev-parse HEAD > "$BUILD_STAMP"
    }
    # Online means PM2 lists this app as online. When the pm2 CLI and daemon
    # disagree on version, `pm2 show` prints only a banner, so a process
    # listening on the port counts as online too.
    _site_online() {
      local st
      st=$(_pm2_status "$APP_NAME")
      [ "$st" = "online" ] && return 0
      [ -z "$st" ] && [ -n "$(_port_pid)" ] && return 0
      return 1
    }
    _build_is_current() {
      [ -f "$BUILD_STAMP" ] && [ "$(cat "$BUILD_STAMP" 2>/dev/null)" = "$(git rev-parse HEAD)" ]
    }

    _restart() {
      local rc=0 update_umask
      update_umask=$(umask)
      umask "$UPDATE_UMASK"
      if ! "$0" stop; then
        rc=1
      else
        sleep 2
        if [ -n "$UPDATE_ENV" ]; then
          "$0" start "$UPDATE_ENV" || rc=$?
        else
          "$0" start || rc=$?
        fi
      fi
      umask "$update_umask"
      return $rc
    }

    _wait_ready() {
      echo "   Waiting for $READY_HTTPS_URL or $READY_HTTP_URL (up to ${READY_TIMEOUT}s)..."
      local waited=0 https_code http_code
      while [ "$waited" -lt "$READY_TIMEOUT" ]; do
        https_code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "$READY_HTTPS_URL" 2>/dev/null || true)
        if [ "$https_code" = "200" ]; then
          echo "   Ready: $READY_HTTPS_URL"
          return 0
        fi
        http_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$READY_HTTP_URL" 2>/dev/null || true)
        if [ "$http_code" = "200" ]; then
          echo "   Ready: $READY_HTTP_URL"
          return 0
        fi
        sleep 2
        waited=$((waited + 2))
      done
      echo "   Last readiness answer: https ${https_code:-none}, http ${http_code:-none}"
      return 1
    }

    echo "📥 Fetching..."
    if ! _git fetch --tags origin; then
      echo "❌ git fetch failed — nothing changed"
      exit 1
    fi
    if [ -n "$UPDATE_REF" ]; then
      if ! _git checkout -q "$UPDATE_REF"; then
        echo "❌ Cannot check out $UPDATE_REF — nothing changed"
        exit 1
      fi
    else
      if ! _git checkout -q master || ! _git pull -q --ff-only origin master; then
        _checkout_old
        echo "❌ master cannot be fast-forwarded (local commits, or not on master) — nothing changed"
        echo "   Never forced. Resolve by hand, then run: ./server.sh update"
        exit 1
      fi
    fi
    NEW_SHA=$(git rev-parse HEAD)
    NEW_VERSION=$(_version)

    # Nothing was pulled and the built files are from this commit: there is
    # nothing to install or build (#2532). A site that is online has nothing
    # to restart either, so stop here. A site that is stopped (or left down by
    # an earlier failure) is still started, as before.
    BUILD_CURRENT=0
    if [ "$NEW_SHA" = "$OLD_SHA" ] && _build_is_current; then
      if _site_online; then
        echo "✅ $APP_NAME is already at $NEW_VERSION (${NEW_SHA:0:7}), nothing to do"
        # Internal to `update all`, which sets it to learn that this site was
        # unchanged. Not a setting for people to use.
        if [ -n "${NGDP_UPDATE_RESULT_FILE:-}" ]; then
          echo unchanged > "$NGDP_UPDATE_RESULT_FILE" 2>/dev/null || true
        fi
        exit 0
      fi
      echo "ℹ️  $APP_NAME is already at $NEW_VERSION (${NEW_SHA:0:7}) but is not running. Starting it, no build needed."
      BUILD_CURRENT=1
    fi

    FAILED=""
    if [ "$BUILD_CURRENT" -eq 0 ]; then
      echo "📦 Installing dependencies..."
      if ! _npm_install; then
        FAILED="npm install"
      else
        echo "🔨 Building..."
        if ! _build; then
          FAILED="npm run build"
        fi
      fi
    fi
    if [ -z "$FAILED" ]; then
      echo "🚀 Restarting..."
      if ! _restart; then
        FAILED="server start"
      elif ! _wait_ready; then
        FAILED="readiness check"
      fi
    fi

    if [ -z "$FAILED" ]; then
      if [ "$BUILD_CURRENT" -eq 1 ]; then
        echo "✅ Started: $NEW_VERSION (${NEW_SHA:0:7})"
      else
        echo "✅ Updated: $OLD_VERSION (${OLD_SHA:0:7}) → $NEW_VERSION (${NEW_SHA:0:7})"
      fi
      exit 0
    fi

    echo ""
    echo "❌ Update to $NEW_VERSION (${NEW_SHA:0:7}) failed at: $FAILED"
    echo "⏪ Rolling back to $OLD_VERSION (${OLD_SHA:0:7})..."
    if _checkout_old && _npm_install && _build && _restart && _wait_ready; then
      echo "⏪ Rolled back: running $OLD_VERSION (${OLD_SHA:0:7}) again. The update did NOT happen."
      exit 1
    fi
    echo "❌ Rollback failed too. The instance may be down. Check: ./server.sh status"
    exit 2
    ;;

  status)
    echo "📊 ngdpbase Server Status"
    echo "========================"
    echo ""

    # Check for multiple PM2 daemons of this PM2_HOME (common issue). A daemon of another
    # PM2_HOME or user is not a duplicate: it is named, and never touched (#3091).
    PM2_HOME_ACTIVE=$(_pm2_active_home)
    DAEMON_COUNT=$(_pm2_home_daemon_pids "$PM2_HOME_ACTIVE" | grep -c . || true)
    if [ "$DAEMON_COUNT" -gt 1 ]; then
      echo "⚠️  WARNING: $DAEMON_COUNT PM2 daemons running for this PM2_HOME (should be 1)"
      echo "    Run: ./server.sh unlock"
      echo ""
    elif [ "$DAEMON_COUNT" -eq 0 ]; then
      echo "ℹ️  PM2 daemon not running"
      echo ""
    fi
    for _other in $(_pm2_other_daemon_pids "$PM2_HOME_ACTIVE"); do
      echo "ℹ️  Another PM2 daemon (pid $_other, user $(_proc_user "$_other")) uses a different PM2_HOME; not touched"
    done
    unset _other

    # Check PID file
    if [ -f "$PID_FILE" ]; then
      PID=$(cat "$PID_FILE")
      if ps -p "$PID" > /dev/null 2>&1; then
        echo "✅ PID Lock: Valid (PID $PID is running)"
      else
        echo "⚠️  PID Lock: Stale (PID $PID not running)"
        echo "    Run: ./server.sh unlock"
      fi
    else
      echo "❌ PID Lock: Not found (server likely not running)"
    fi

    echo ""
    echo "PM2 Status:"
    npx --no pm2 list 2>/dev/null | grep -E "(id|$APP_NAME)" || echo "   No PM2 processes found"

    echo ""
    echo "Port ${PORT:-3000}:"
    if command -v lsof &> /dev/null; then
      if lsof -Pi :${PORT:-3000} -sTCP:LISTEN -t >/dev/null 2>&1; then
        lsof -i :${PORT:-3000} | grep LISTEN || echo "   Port in use (process unknown)"
      else
        echo "   Port available"
      fi
    else
      echo "   (lsof not available - install to check port status)"
    fi

    echo ""
    echo "Node Processes (this project):"
    ps aux | grep "$SCRIPT_DIR/dist/src/app\.js" | grep -v grep || echo "   None found"

    # Check for PID file duplicates
    PID_COUNT=$(ls -1 "$SCRIPT_DIR"/.ngdpbase*.pid 2>/dev/null | wc -l | tr -d ' ')
    if [ "$PID_COUNT" -gt 1 ]; then
      echo ""
      echo "⚠️  WARNING: Multiple PID files found:"
      ls -la "$SCRIPT_DIR"/.ngdpbase*.pid 2>/dev/null
    fi
    ;;

  logs)
    npx --no pm2 logs "$APP_NAME" --lines ${2:-50}
    ;;

  env)
    echo "Configuration:"
    echo "  NODE_ENV: ${NODE_ENV:-production}"
    echo "  FAST_STORAGE: ${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-./data}}"
    echo "  SLOW_STORAGE: ${SLOW_STORAGE:-${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-./data}}}"
    echo "  INSTANCE_CONFIG_FILE: ${INSTANCE_CONFIG_FILE:-app-custom-config.json}"
    echo ""
    echo "Config files loaded:"
    echo "  1. config/app-default-config.json (base defaults)"
    CUSTOM_PATH="${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-./data}}/config/${INSTANCE_CONFIG_FILE:-app-custom-config.json}"
    if [ -f "$SCRIPT_DIR/$CUSTOM_PATH" ] || [ -f "$CUSTOM_PATH" ]; then
      echo "  2. $CUSTOM_PATH (instance overrides)"
    else
      echo "  2. $CUSTOM_PATH (not found)"
    fi
    ;;

  upgrade-pm2)
    # Reload the running PM2 daemon onto the version installed in node_modules.
    # Wraps `pm2 update` (save → kill → respawn → resurrect) so apps registered
    # by OTHER repos under this user's daemon survive the swap. Prefer this over
    # `unlock` whenever you've just bumped the pm2 dep.
    #
    # `pm2 update` is idempotent — safe to run when versions already match
    # (will simply save, kill, respawn, restore at the same version).
    PM2_BIN="$SCRIPT_DIR/node_modules/.bin/pm2"
    if [ ! -x "$PM2_BIN" ]; then
      echo "❌ pm2 not found in node_modules. Run 'npm install' first."
      exit 1
    fi
    LOCAL_PM2=$("$PM2_BIN" --version 2>/dev/null | tail -1)
    echo "🔄 Upgrading PM2 daemon to local pm2 $LOCAL_PM2..."
    echo "   (preserves apps registered by other repos sharing this user's daemon)"
    "$PM2_BIN" update
    NEW_PM2=$("$PM2_BIN" --version 2>/dev/null | tail -1)
    echo "✅ Daemon now running pm2 $NEW_PM2"
    ;;

  unlock)
    echo "🔓 Unlocking server (nuclear cleanup)..."

    # 1. Kill all ngdpbase processes
    echo "   Stopping all ngdpbase processes..."
    kill_all_ngdpbase

    # 2. Kill this PM2_HOME's daemon (unlock is a nuclear option — intentional). Only the
    #    daemon of the active PM2_HOME, and only one this user owns: never a pattern kill, so a
    #    daemon of another user or another PM2_HOME survives (#3091).
    PM2_HOME_ACTIVE=$(_pm2_active_home)
    DAEMON_PIDS=$(_pm2_home_daemon_pids "$PM2_HOME_ACTIVE")
    if [ -n "$DAEMON_PIDS" ]; then
      echo "   Killing $(echo "$DAEMON_PIDS" | grep -c .) PM2 daemon(s) of PM2_HOME $PM2_HOME_ACTIVE..."
      npx --no pm2 delete all 2>/dev/null || true
      npx --no pm2 kill 2>/dev/null || true
      sleep 1
      MY_UID=$(id -u)
      for _pid in $DAEMON_PIDS; do
        _proc_alive "$_pid" || continue
        if [ "$(_proc_uid "$_pid")" = "$MY_UID" ]; then
          kill -9 "$_pid" 2>/dev/null || true
        else
          echo "   ⚠️  PM2 daemon (pid $_pid, user $(_proc_user "$_pid")) is owned by another user; leaving it alone."
        fi
      done
      unset _pid
    fi
    _pm2_warn_other_daemons "$PM2_HOME_ACTIVE"

    # 3. Kill any remaining node processes from this directory
    echo "   Killing any remaining Node processes..."
    pgrep -f "node.*$SCRIPT_DIR" 2>/dev/null | xargs kill -9 2>/dev/null || true

    # 4. Clear PM2 logs
    echo "   Clearing PM2 logs..."
    npx --no pm2 flush 2>/dev/null || true

    sleep 1
    echo "✅ Server unlocked. Run: ./server.sh start"
    ;;

  setup)
    # Parse --config flag
    SETUP_CONFIG=""
    SETUP_ARGS=("${@:2}")
    while [ ${#SETUP_ARGS[@]} -gt 0 ]; do
      case "${SETUP_ARGS[0]}" in
        --config)
          SETUP_CONFIG="${SETUP_ARGS[1]:-}"
          SETUP_ARGS=("${SETUP_ARGS[@]:2}")
          ;;
        *)
          SETUP_ARGS=("${SETUP_ARGS[@]:1}")
          ;;
      esac
    done

    echo "🔧 ngdpbase setup"
    echo ""

    # Step 1: Install dependencies
    echo "📦 Installing dependencies..."
    if ! npm install; then
      echo "❌ npm install failed"
      exit 1
    fi
    echo ""

    # Step 2: Build
    echo "🔨 Building..."
    if ! npm run build; then
      echo "❌ Build failed — fix errors before starting"
      exit 1
    fi
    echo ""

    # Step 3: Place custom config if supplied
    if [ -n "$SETUP_CONFIG" ]; then
      if [ ! -f "$SETUP_CONFIG" ]; then
        echo "❌ Config file not found: $SETUP_CONFIG"
        exit 1
      fi
      _FAST_SETUP="${FAST_STORAGE:-${INSTANCE_DATA_FOLDER:-./data}}"
      _CONFIG_DIR="$_FAST_SETUP/config"
      mkdir -p "$_CONFIG_DIR"
      cp "$SETUP_CONFIG" "$_CONFIG_DIR/app-custom-config.json"
      echo "✅ Config installed: $_CONFIG_DIR/app-custom-config.json"
      unset _FAST_SETUP _CONFIG_DIR
      echo ""
      export HEADLESS_INSTALL=true
    fi

    # Step 4: Start server
    "$0" start
    ;;

  *)
    echo "ngdpbase Server Management"
    echo ""
    echo "Usage: $0 {setup|start|stop|restart|update|status|logs|env|upgrade-pm2|unlock} [environment]"
    echo ""
    echo "Commands:"
    echo "  setup        - Fresh-clone setup: install deps, build, and start"
    echo "                 Options: --config <path>  supply app-custom-config.json"
    echo "                          (implies HEADLESS_INSTALL=true — no wizard)"
    echo "  start [env]  - Start server (validates: no existing process, port available)"
    echo "                 env: dev, prod (default: production)"
    echo "  stop         - Stop server gracefully (with force-kill fallback)"
    echo "  restart [env]- Restart server (full stop → start cycle)"
    echo "  update [ref] [env]"
    echo "               - Pull master (or check out ref), npm install, build, restart,"
    echo "                 wait for /health/readiness (https, then http); rolls back to the old commit on failure"
    echo "                 Refuses uncommitted changes, files marked assume-unchanged or"
    echo "                 skip-worktree (so sparse checkouts too), and non-fast-forward pulls"
    echo "  update all [--dry-run] [ref] [env]"
    echo "               - Update each online ngdpbase checkout PM2 is running, by calling"
    echo "                 that checkout's own ./server.sh update. Skips a checkout that is"
    echo "                 not online, inside another repo, not yours, locked by git,"
    echo "                 detached, not on master, dirty, has files hidden from git status,"
    echo "                 ahead of origin/master, or when a git check or the fetch fails."
    echo "                 'all' is not a git ref. See docs/SERVER-MANAGEMENT.md"
    echo "  status       - Show comprehensive server status"
    echo "                 • PID lock validity"
    echo "                 • PM2 process list"
    echo "                 • Port ${PORT:-3000} availability"
    echo "                 • Node processes"
    echo "  logs [n]     - Show server logs (n = line count, default: 50)"
    echo "  env          - Show current environment and available configs"
    echo "  upgrade-pm2  - Reload the PM2 daemon onto the version in node_modules"
    echo "                 (pm2 update — save/kill/respawn/resurrect, preserves siblings)"
    echo "                 Use after bumping the pm2 dep instead of unlock."
    echo "  unlock       - Force unlock server (clears PM2, kills processes, removes locks)"
    echo "                 Use if server crashed or stuck — NUCLEAR; kills sibling apps"
    echo "                 sharing this user's PM2 daemon. Prefer upgrade-pm2 for routine"
    echo "                 daemon-binary upgrades."
    echo ""
    echo "Process Management:"
    echo "  • Single instance guaranteed via .ngdpbase.pid lock"
    echo "  • Automatic cleanup of orphaned Node processes on start"
    echo "  • Port conflict detection before startup"
    echo "  • Graceful stop with force-kill fallback"
    echo ""
    echo "Environment Examples:"
    echo "  ./server.sh start          # Production (default)"
    echo "  ./server.sh start dev      # Development"
    echo "  ./server.sh restart prod   # Restart production"
    echo "  NODE_ENV=staging ./server.sh start  # Custom environment"
    echo ""
    echo "Troubleshooting:"
    echo "  Server won't start:"
    echo "    1. Check status: ./server.sh status"
    echo "    2. Force unlock: ./server.sh unlock"
    echo "    3. Then start:   ./server.sh start"
    echo ""
    echo "  Multiple processes running:"
    echo "    ./server.sh unlock  # Clears all locks and processes"
    echo ""
    echo "Config Files (two-tier system):"
    echo "  1. config/app-default-config.json                    - Base defaults (read-only)"
    echo "  2. \${FAST_STORAGE}/config/app-custom-config.json      - Instance overrides"
    echo ""
    echo "Storage:"
    echo "  FAST_STORAGE - Operational data: sessions, logs, users, search-index, config"
    echo "  SLOW_STORAGE - Bulk content: pages, attachments, backups"
    echo "  Both default to ./data (single-drive setup)"
    echo ""
    echo "Environment:"
    echo "  .env files loaded in order: \$SCRIPT_DIR/.env, then \${FAST_STORAGE}/.env"
    echo "  Shell exports and CLI args override .env values"
    exit 1
    ;;
esac
