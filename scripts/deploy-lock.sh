# shellcheck shell=bash
# Lock helper shared by ./server.sh update (one lock per site) and update all
# (one lock for the whole run). Sourced, never run: server.sh and
# scripts/update-all.sh load it. No sudo, no flock, nothing outside the lock
# directory is written.
#
# The lock is a symlink whose target is the holder's pid: creating it is one
# atomic step that also records the pid, so there is never a lock without one.
# A lock that is anything else (an old-format directory, a file) is not ours to
# take over. A dead holder's lock is replaced under a second mkdir mutex, after
# re-reading it, so two runs cannot both reclaim it.

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  echo "scripts/deploy-lock.sh is sourced by server.sh, not run" >&2
  exit 2
fi

# The directory that holds every ngdpbase lock.
ngdp_lock_base() {
  printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/ngdpbase"
}

# Prints the lock path for the checkout at $1. The directory is canonicalised
# first (pwd -P), so a symlinked path and the real path map to the same lock.
ngdp_lock_site_path() {
  local dir hash
  dir="$(CDPATH='' cd -- "$1" 2>/dev/null && pwd -P)" || return 1
  if command -v sha256sum >/dev/null 2>&1; then
    hash="$(printf '%s' "$dir" | sha256sum | cut -c1-16)"
  elif command -v shasum >/dev/null 2>&1; then
    hash="$(printf '%s' "$dir" | shasum -a 256 | cut -c1-16)"
  else
    hash="$(printf '%s' "$dir" | cksum | tr -d ' ')"
  fi
  printf '%s/site-%s.update.lock\n' "$(ngdp_lock_base)" "$hash"
}

# Prints "pid N, started <time>", or "pid N" where ps cannot say when it started.
ngdp_lock_holder() {
  local pid="$1" started=""
  started="$(LC_ALL=C ps -p "$pid" -o lstart= 2>/dev/null | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' || true)"
  if [ -n "$started" ]; then
    printf 'pid %s, started %s' "$pid" "$started"
  else
    printf 'pid %s' "$pid"
  fi
}

# ngdp_lock_acquire <lock path> <label>: takes the lock for this shell, or
# prints why not and returns 1. The label names the holder in the messages,
# for example "update all". The caller records the path to release it on exit.
ngdp_lock_acquire() {
  local lock="$1" label="$2"
  mkdir -p "$(dirname "$lock")" || return 1
  # ln -s into an existing directory would create the link inside it, so only
  # try when nothing is at the path.
  if [ ! -e "$lock" ] && [ ! -L "$lock" ] && ln -s "$$" "$lock" 2>/dev/null; then
    return 0
  fi
  local pid=""
  if [ -L "$lock" ]; then
    pid="$(readlink "$lock" 2>/dev/null || true)"
  fi
  case "$pid" in
    ''|*[!0-9]*)
      echo "❌ ${lock} exists but holds no pid, so it was not taken over. Nothing was updated."
      echo "   If no ${label} is running, remove it and try again."
      return 1
      ;;
  esac
  if kill -0 "$pid" 2>/dev/null; then
    echo "❌ Another ${label} is already running ($(ngdp_lock_holder "$pid")). Nothing was updated."
    echo "   Wait for it to finish, then run this again."
    return 1
  fi
  local mutex="$lock.reclaim"
  if ! mkdir "$mutex" 2>/dev/null; then
    echo "❌ Another ${label} is reclaiming ${lock} (or died doing so; remove ${mutex}). Nothing was updated."
    return 1
  fi
  local now got=1
  now="$(readlink "$lock" 2>/dev/null || true)"
  if [ "$now" = "$pid" ] && rm -f "$lock" && ln -s "$$" "$lock" 2>/dev/null; then
    got=0
  else
    echo "❌ Another ${label} took the lock first. Nothing was updated."
  fi
  rmdir "$mutex" 2>/dev/null || true
  return "$got"
}

# ngdp_lock_release <lock path>: removes the lock only while it is this
# shell's own, so a lock another run took over is left alone.
ngdp_lock_release() {
  local lock="$1"
  [ -n "$lock" ] && [ -L "$lock" ] || return 0
  [ "$(readlink "$lock" 2>/dev/null || true)" = "$$" ] && rm -f "$lock"
  return 0
}
