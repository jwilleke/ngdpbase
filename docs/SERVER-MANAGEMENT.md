# Server Management - Best Practices & Issue #167 Solution

__Purpose:__ Define ideal server management practices and document the solution to GitHub issue #167 (multiple instances running)

__Status:__ ✅ __IMPLEMENTED AND TESTED__ (Session 2025-12-06)

## Problem Definition (SOLVED)

### What's Wrong

1. __Multiple server instances__ running at once (PIDs 45254, 5754, 9905, etc.)
2. __No proper process validation__ before starting new server
3. __Stale PID files__ not cleaned up (`.ngdpbase.pid` becomes outdated)
4. __PM2 and server.sh managing independently__ - not coordinated
5. __Old processes__ continue serving cached responses after restart
6. __Form changes__ not reflected (old process still running old code)

### Evidence from Session 2025-12-06

```bash
# Multiple processes found simultaneously:
PID 45254  - Running old code (serving cached forms)
PID 5754   - From restart attempt
PID 9905   - From another restart attempt

# After killing old process:
kill 45254
# THEN form updates finally appeared

# Root cause:
- server.sh restart doesn't verify old process is gone
- PM2 creates separate PID management
- No validation that only ONE process should run
```

## Solution Implemented

### 7-Step Startup Process (in server.sh)

```
./server.sh start
    ↓
STEP 1: Validate existing PID file
    ├─ Check if .ngdpbase.pid exists
    ├─ If yes: Is process alive?
    │   ├─ YES → ERROR: Server already running, suggest stop/unlock
    │   └─ NO → Remove stale PID, continue
    └─ If no: Continue
    ↓
STEP 2: Check port 3000 availability
    ├─ Using: lsof -Pi :3000
    ├─ If in use → ERROR: Show what's using it, suggest kill or unlock
    └─ If free: Continue
    ↓
STEP 3: Kill orphaned Node processes
    ├─ pkill -9 -f "node.*app\.js"
    └─ Sleep 1 second for cleanup
    ↓
STEP 4: Remove legacy PID files
    ├─ rm -f .ngdpbase-*.pid (PM2 artifacts)
    ├─ rm -f server.pid (deprecated format)
    └─ Continue
    ↓
STEP 5: Start via PM2
    ├─ npx pm2 start ecosystem.config.js --env {environment}
    └─ Sleep 1 second for startup
    ↓
STEP 6: Write .ngdpbase.pid (single source of truth)
    ├─ Get PM2 process ID
    ├─ Write to .ngdpbase.pid
    └─ Report success with PID
    ↓
STEP 7: Clean PM2 artifacts
    ├─ rm -f .ngdpbase-*.pid (remove any PM2-generated files)
    └─ Ensures ONLY .ngdpbase.pid exists
```

### Testing Results ✅

- ✅ Single instance enforcement: ONE `.ngdpbase.pid`, ONE Node process
- ✅ Duplicate prevention: Second start blocks with helpful error
- ✅ Graceful shutdown: Stop command works with force-kill fallback
- ✅ Clean restart: Process replaced with new PID
- ✅ Port conflict detection: Prevents startup if port in use
- ✅ Stale PID cleanup: Removes orphaned lock files

## Implementation Details

### 1. Enhance server.sh

__Key improvements:__

```bash
start_server() {
  # 1. Validate no existing process
  if [ -f "$PID_FILE" ]; then
    EXISTING_PID=$(cat "$PID_FILE")
    if ps -p "$EXISTING_PID" > /dev/null 2>&1; then
      echo "❌ ERROR: Server already running (PID $EXISTING_PID)"
      echo "Options:"
      echo "  1. Wait for startup to complete"
      echo "  2. Stop with: ./server.sh stop"
      echo "  3. Force unlock: ./server.sh unlock"
      exit 1
    else
      echo "⚠️  Removing stale PID file (process $EXISTING_PID not found)"
      rm -f "$PID_FILE"
    fi
  fi

  # 2. Check port availability
  if lsof -Pi :3000 -sTCP:LISTEN -t >/dev/null; then
    USING_PID=$(lsof -Pi :3000 -sTCP:LISTEN -t)
    echo "❌ ERROR: Port 3000 in use by PID $USING_PID"
    echo "Kill with: kill -9 $USING_PID"
    exit 1
  fi

  # 3. Kill orphaned Node processes
  echo "🧹 Cleaning orphaned Node processes..."
  pkill -9 -f "node.*app.js" 2>/dev/null || true
  sleep 1

  # 4. Start via PM2
  echo "🚀 Starting ngdpbase in $ENV mode..."
  pm2 start app.js --name "ngdpbase-ngdpbase" ...

  # 5. Store PID
  echo $! > "$PID_FILE"

  echo "✅ Server started (PID: $!)"
}
```

### 2. Stop Procedure

The stop sequence is PM2-aware to prevent the respawn race condition (see issue #231).
PM2's `autorestart: true` will respawn killed processes unless the app is deleted from PM2 first.

__Key insight:__ Delete from PM2 FIRST before killing processes. This disables autorestart
before any kills happen, preventing the respawn race condition.

```bash
kill_all_ngdpbase() {
  # STEP 1: Delete ALL PM2 apps FIRST (disables autorestart before we kill anything)
  # This must happen before any kill commands to prevent respawn race condition
  echo "   Removing from PM2 (disabling autorestart)..."
  npx --no pm2 delete "$APP_NAME" 2>/dev/null || true
  npx --no pm2 delete all 2>/dev/null || true

  # Wait for PM2 to process the delete
  sleep 1

  # STEP 2: Now safe to kill processes - PM2 won't respawn them
  local app_pids=$(pgrep -f "node.*$SCRIPT_DIR/app\.js" 2>/dev/null || true)
  if [ -n "$app_pids" ]; then
    echo "   Killing app.js processes: $app_pids"
    echo "$app_pids" | xargs kill -9 2>/dev/null || true
  fi

  # STEP 3: Kill any process on port 3000 that's ours
  # ... (lsof check with $SCRIPT_DIR ownership verification)

  # STEP 4: Remove all PID files
  rm -f "$PID_FILE" "$SCRIPT_DIR"/.ngdpbase-*.pid "$SCRIPT_DIR"/server.pid
}
```

The `stop` command also includes a retry loop (up to 3 attempts) to handle the race
where PM2 respawns a process between stop and delete. After retries, it reports an
error and directs the user to `./server.sh unlock`.

__Key insight:__ Always delete the PM2 app entry *before* killing node processes.
Otherwise `autorestart: true` immediately respawns what you just killed.

### 3. Status Checking

```bash
status_check() {
  # 1. Check .ngdpbase.pid
  if [ -f "$PID_FILE" ]; then
    PID=$(cat "$PID_FILE")
    if ps -p "$PID" > /dev/null 2>&1; then
      echo "✅ Server running (PID: $PID)"
    else
      echo "⚠️  Stale PID file found (PID: $PID not running)"
      echo "   Run: ./server.sh unlock"
    fi
  else
    echo "⛔️ No server running"
  fi

  # 2. Check PM2
  echo ""
  echo "PM2 Status:"
  pm2 list | grep ngdpbase

  # 3. Check port
  echo ""
  echo "Port 3000:"
  lsof -i :3000 || echo "Not in use"

  # 4. Check orphaned processes
  echo ""
  echo "Node processes:"
  ps aux | grep "node.*app.js" | grep -v grep || echo "None"
}
```

### 4. Unlock/Reset

```bash
unlock_server() {
  echo "🔓 Unlocking server..."

  # 1. Run comprehensive kill (stops PM2 apps, kills processes, cleans PIDs)
  kill_all_ngdpbase

  # 2. Delete all PM2 apps then kill the daemon of the active PM2_HOME. Only a daemon whose
  #    process title names this PM2_HOME, and only one this user owns, is ever signalled;
  #    another user's or another PM2_HOME's daemon is left alone (#3091).
  npx --no pm2 delete all 2>/dev/null || true
  npx --no pm2 kill 2>/dev/null || true
  # kill -9 only the pids of "God Daemon (<PM2_HOME>)" that are still alive, never a pkill -f

  # 3. Kill any remaining node processes from this directory
  pgrep -f "node.*$SCRIPT_DIR" | xargs kill -9 2>/dev/null || true

  # 4. Clear PM2 logs
  npx --no pm2 flush 2>/dev/null || true

  echo "✅ Server unlocked. Run: ./server.sh start"
}
```

## Single PID File Standard

__Decision:__ Use ONLY `.ngdpbase.pid`

__Never create:__

- `server.pid`
- `.ngdpbase-*.pid`
- Any PM2 generated PID files

__Rules:__

1. PID file contains: single integer (the process ID)
2. Only written by server.sh during startup
3. Only removed by server.sh during shutdown
4. Readable by: `cat .ngdpbase.pid` to get the PID
5. Cleaned up on crash: `./server.sh unlock`

The server process keeps its own single-instance lock, separate from this file: `<os.tmpdir()>/ngdpbase-<hash of the checkout path>.pid` (`src/utils/pidLock.ts`, [#1687](https://github.com/jwilleke/ngdpbase/issues/1687)). It used to share the name `.ngdpbase.pid` in the checkout, which made the container image unable to start as any user but root.

## PM2 Configuration

### Current Setup (PM2 handles restart/monitoring)

```javascript
// ecosystem.config.js
module.exports = {
  apps: [
    {
      name: "ngdpbase-ngdpbase",
      script: "app.js",
      env: {
        NODE_ENV: "production"
      },
      env_development: {
        NODE_ENV: "development"
      },
      // Process management
      instances: 1,  // Single instance only
      exec_mode: "fork",  // Not cluster mode
      watch: false,  // We manage restarts via server.sh
      autorestart: true,  // Restart if it crashes
      max_memory_restart: "500M",
      error_file: "./data/logs/pm2-error.log",
      out_file: "./data/logs/pm2-out.log",
      log_file: "./data/logs/pm2-combined.log",
      // Safety
      kill_timeout: 5000,
      listen_timeout: 3000
    }
  ]
};
```

### Restart Strategy (via server.sh, not PM2)

```bash
restart_server() {
  echo "🔄 Restarting ngdpbase..."

  # Stop gracefully
  ./server.sh stop

  # Wait for full shutdown
  sleep 2

  # Verify it's gone
  if [ -f "$PID_FILE" ]; then
    PID=$(cat "$PID_FILE")
    if ps -p "$PID" > /dev/null 2>&1; then
      echo "⚠️  Force killing PID $PID"
      kill -9 "$PID"
    fi
  fi

  # Start fresh
  ./server.sh start $ENV

  echo "✅ Restart complete"
}
```

## Updating an Instance

`./server.sh update [<ref>] [env]` brings a source-run instance to new code and restarts it, in one
command ([#2208](https://github.com/jwilleke/ngdpbase/issues/2208)).

```bash
./server.sh update            # tip of master
./server.sh update v5.41.0    # a tag or commit
./server.sh update master dev # restart in development mode
```

In order, it:

1. Takes the site's lock, then refuses if `git status --porcelain` shows uncommitted changes,
   and lists them. A second `update` of the same checkout (the path is resolved with `pwd -P`,
   so a symlinked path is the same site) exits 1 and names the holder's pid and start time;
   the lock is released on exit, and one left by a killed update is reclaimed. See
   [Update locks](#update-locks).
2. Notes the current commit and the version in `package.json`.
3. Runs `git fetch --tags origin`, then `git pull --ff-only origin master` (no ref) or
   `git checkout <ref>`. A pull that is not a fast-forward is refused; nothing is ever forced.
   If nothing was pulled (the commit is the one it started from) and `dist/.built-from` holds
   that same commit, and PM2 lists the app as online, it prints
   `<app> is already at <version> (<sha>), nothing to do`, runs no install, build or restart,
   and exits 0 ([#2532](https://github.com/jwilleke/ngdpbase/issues/2532)). If the app is not
   online (stopped, or left down by an earlier failure), it says so, skips install and build,
   and restarts it as step 6 does. A successful build writes
   `dist/.built-from` with the commit it built; a build starts by deleting it, so a failed
   build, a missing `dist/` or a build of another commit never matches and the update does the
   full job. A site built before this existed has no such file, so its next update builds once.
   A different `<ref>`, or a pull that brought new commits, always does the full job below.
4. Runs `npm install`, every time (see `.claude/commands/othersites.md` step 2 for why).
   Then it puts the committed `package-lock.json` back (`git checkout -- package-lock.json`),
   because `npm install` rewrites a lockfile that disagrees with `package.json` and the next
   update would refuse the dirty tree ([#2519](https://github.com/jwilleke/ngdpbase/issues/2519)).
   CI checks that `npm install --package-lock-only` leaves the lockfile unchanged.
5. Runs `npm run build`.
6. Restarts the same way `restart` does: `stop`, then `start` with the env argument, if given.
7. Waits for `/health/readiness` on `localhost:$PORT` to answer 200, up to
   `UPDATE_READY_TIMEOUT` seconds (default 120). `PORT` comes from the `.env` files, as for
   `start`. Every 2 seconds it asks `https://localhost:$PORT/health/readiness` without checking
   the certificate (`curl -sk`), then `http://localhost:$PORT/health/readiness`, and stops at the
   first 200. It prints both URLs while it waits and the one that answered. A site with TLS
   configured answers plain http with a 301 to its public hostname
   ([#1163](https://github.com/jwilleke/ngdpbase/issues/1163)); that redirect is never followed,
   since the hostname may not resolve from the host itself
   ([#2241](https://github.com/jwilleke/ngdpbase/issues/2241)). On a timeout it prints the last
   answer from each.
8. Prints `<old version> (<old sha>) → <new version> (<new sha>)`.

Steps 1 and 3 refuse before anything changes. If install, build, start or the readiness check
fails, it checks the old commit out again (back on the branch it was on), installs, builds,
restarts and waits for readiness, says it rolled back, and exits 1. If the rollback fails too it
exits 2 and says the instance may be down. It never prompts.

The server keeps running the old code while install and build run, so the only downtime is the
restart itself.

## Updating every checkout on this host

`./server.sh update all [--dry-run] [ref] [env]` asks PM2 which ngdpbase checkouts are running
and updates each one by calling that checkout's own `./server.sh update [ref] [env]`, one at a
time, with the checkout you ran it from last. Run it from any checkout that has this command.
The word `all` is the command, not a git ref. `./server.sh update v1.2.3` is unchanged. To check
out a ref that is literally named `all`, run `./server.sh update refs/heads/all` on that one
checkout.

```bash
./server.sh update all --dry-run
./server.sh update all
./server.sh update all v5.43.0
```

There is no configuration. Every checkout PM2 runs is updated unless it is skipped for one of
these reasons, each printed as one line under the checkout's name:

| Printed reason | When |
| --- | --- |
| `skip: not online in PM2` | PM2 lists it as stopped or errored. It is left stopped. |
| `skip: not the top of its own git repository` | The directory sits inside another repo, so git would act on the parent. |
| `skip: owned by another user` | The directory is not owned by the user running the command, and its group is not one of that user's groups with group read, write and execute. |
| `skip: git index is locked (another git command is running)` | `.git/index.lock` exists. |
| `skip: detached HEAD, not on a branch` | The checkout is not on a branch. |
| `skip: on branch <name>, not master` | The checkout is on a branch other than `master`, even one with no commits of its own. It is not switched to `master`. |
| `skip: git status failed, so uncommitted changes could not be ruled out` | `git status` exited with an error. |
| `skip: N uncommitted or untracked file(s), first: <file>` | `git status` shows changes, staged or not, or untracked files. |
| `skip: git ls-files failed, so hidden changes could not be ruled out` | `git ls-files -v` exited with an error. |
| `skip: files hidden from git status (assume-unchanged or skip-worktree)` | A tracked file is marked `git update-index --assume-unchanged` or `--skip-worktree`. `git status` does not show edits to it, and a failed update's rollback might overwrite them. To keep a local edit, clear the mark with `git update-index --no-assume-unchanged --no-skip-worktree <file>` and commit or move the edit. A sparse checkout is refused too, because `git sparse-checkout` marks every file outside the sparse set skip-worktree; update it by hand, since clearing the marks would undo the sparse layout. |
| `skip: could not fetch origin/master to check for local commits` | The fetch before the ahead check failed. |
| `skip: cannot compare with origin/master, so local commits could not be ruled out` | `origin/master` does not exist in the checkout after the fetch, or `git rev-list` failed. |
| `skip: N commit(s) ahead of origin/master` | The branch has commits that are not on `refs/remotes/origin/master`. The full ref name is used, so a local branch or tag named `origin/master` cannot hide them. |

### PM2 daemons of other users or other PM2_HOMEs

Several PM2 daemons can run on one host: the service account's shared daemon and a personal
`~/.pm2` daemon of any user. `server.sh start`, `status` and `unlock` manage only the daemon of
the active PM2_HOME: `PM2_HOME` from the environment or `.env`, else `$HOME/.pm2`. PM2 titles its
daemon `PM2 vX.Y.Z: God Daemon (<PM2_HOME>)`, and that title, with `<PM2_HOME>/pm2.pid`, is how
`server.sh` tells the daemon of the active home from any other (#3091).

- One daemon for the active home, or none: nothing is printed and nothing is stopped.
- A second daemon for the active home that `pm2.pid` does not name, owned by the user running
  `server.sh`: `start` stops it and keeps the one in `pm2.pid`. When another user owns it, or
  `pm2.pid` names no live daemon, `server.sh` warns and stops nothing.
- A daemon of another PM2_HOME, whoever owns it: reported with its pid and owner, never signalled.
- `unlock` runs `pm2 delete all` and `pm2 kill`, then `kill -9` only the pids of the active home's
  daemon that are still alive and owned by the current user. It never runs a host-wide `pkill`.

### Under the service account (no sudo)

When PM2 and the sites run as a service account, an operator in that account's group runs the
command with no sudo, pointing at the service account's PM2 daemon:

```bash
export PM2_HOME=/Volumes/hd2A/ngdp-pm2/home
./server.sh update all --dry-run
./server.sh update all
```

Before it stops anything, `update all` (a dry run too) checks every online checkout and refuses
with a non-zero exit, naming the checkout and the file, when:

- `data/.env` exists but the running user cannot read it. A restart would start the site without
  its settings, for example on the default port.
- `.husky/_` exists but the running user cannot write it. `npm install` would fail there after the
  site was stopped.

Nothing was stopped or updated when you see this. Fix the file's mode or group (the checkout's
group needs read on `data/.env` and write on `.husky/_`), then run it again. Every start,
including the rollback restart, sets `TMPDIR=/tmp` so the app can create its PID lock instead of
using the operator's own temporary directory.

A skipped checkout is not touched, so `update`'s rollback (`git checkout -f`, `git reset --hard`)
never runs on it. It does not pull before the per-checkout `update`, which fetches and
fast-forwards itself; it does fetch `origin/master` first, so the ahead check is current. A
`--dry-run` fetches nothing and compares against the last fetch. A checkout on another branch is
skipped even when a ref is given; run `./server.sh update [ref]` in it by hand to move it.

Plain `./server.sh update` also refuses, before it changes anything, a checkout with files marked
assume-unchanged or skip-worktree, and lists them. That includes a sparse checkout; update one by
hand.

Before any git check, `update all` unsets every inherited `GIT_*` variable except `GIT_SSH`,
`GIT_SSH_COMMAND` and `GIT_TERMINAL_PROMPT`. A `GIT_DIR` or `GIT_INDEX_FILE` left by a git hook,
a shell or a `.env` would otherwise make the checks read another repository. A `GIT_*` variable
that cannot be unset, because a `.env` declared it `readonly`, stops the run with exit 2 before
any check, naming the variable.

To pass an env with no ref, give an empty ref: `./server.sh update all "" production` runs
`./server.sh update "" production` in each checkout, which updates to the tip of `master` and
starts in production.

It refuses to run as root, because it would run `npm` and the build as root in other users'
trees. PM2 `watch` restarts a process when files change. It is not a release update, and it does
not include or exclude a checkout.

Checkouts are updated one at a time. One failure does not stop the others. Two `update all`
runs do not overlap: the lock is a symlink in `~/.config/ngdpbase/update-all.lock` whose target
is the holder's pid, and the second run exits and updates nothing. A lock that holds no pid is
never taken over; remove it by hand once you know nothing is running. A dead holder's lock is
replaced. `--dry-run` shows the same plan with no `update` run, and takes no lock.

#### Update locks

Both commands use the helper in `scripts/deploy-lock.sh`. `update all` holds one lock for the
run, `update-all.lock`. A single-site `update` holds `site-<hash of the real checkout path>.update.lock`.
Both are symlinks under `${XDG_CONFIG_HOME:-~/.config}/ngdpbase/` whose target is the holder's
pid. The refusal reads `Another update of <path> is already running (pid N, started <time>)`;
the time is left out where `ps` cannot give it. Each `update` that `update all` runs takes its
site lock, so a hand-run `update` on a site `update all` is on is refused too. Nothing needs
sudo. A lock that holds no pid is never taken over; remove it by hand once you know nothing is
running.

The command ends with a summary: updated (or would update), unchanged (already at that commit
with a matching build, so nothing was installed, built or restarted; not shown in a dry run),
not online, held by git (any of the other skip reasons), and failed. An unchanged checkout is
still checked for uncommitted changes first, so a held checkout is never counted as unchanged.
A checkout is recognised only when the PM2 working directory itself holds its `server.sh`.
Exit codes:

| Code | When |
| --- | --- |
| 0 | Every online checkout was updated or unchanged (or would be updated, in a dry run), or PM2 runs no processes at all. |
| 1 | A checkout was held by git, or its update failed. |
| 2 | Nothing was updated because: an unknown option, more than two arguments, `all` given as the ref, a ref or env that starts with `-` or holds a space, a recursive `update all`, a `GIT_*` variable set read-only, it was run as root, no temporary directory could be made, another `update all` holds the lock (or the lock holds no pid), `node` or `scripts/update-all-scan.mjs` is missing, or the PM2 list could not be read or was not usable. |
| 3 | PM2 lists processes but none is an ngdpbase checkout. |

PM2 can print a notice before its process list, for example `In-memory PM2 is out-of-date` when
the PM2 daemon is older than the installed PM2. Those lines are ignored: the list is the one
line of `pm2 jlist` output that is a JSON array. When no line is, or more than one is, the run
stops with exit 2 and updates nothing. Control characters in a PM2 app name are shown as `?`. A
PM2 directory, or its real path, that holds a control character is not treated as a checkout.

The child `update` is started with a clean environment plus `PATH`, `HOME`, and the ssh/proxy
variables git and npm need (`UPDATE_READY_TIMEOUT` too). It then loads that checkout's own
`.env`. The raw PM2 list is never printed. It is reduced to name, directory, script, status and
watch before it is read, and the process environment is dropped.

## Validation Steps (Pre-Start Checklist)

Before starting server, `./server.sh start` should verify:

1. ✅ __No existing PID file__ or stale PID file can be removed
2. ✅ __Port 3000 is available__ (nothing listening)
3. ✅ __No orphaned Node processes__ running
4. ✅ __PM2 daemon is running__ (or can be started)
5. ✅ __Configuration files exist__ (default + environment)
6. ✅ __Logs directory exists__ (./data/logs/)
7. ✅ __Permission to write PID file__ (.ngdpbase.pid)

## Error Messages (User-Friendly)

### Error: Server Already Running

```
❌ ERROR: Server already running (PID 5754)

This means a server process is already active. You have two options:

1. If server is working fine:
   → Just wait, it may still be starting up
   → Check status with: ./server.sh status

2. If you need to restart:
   → Stop first with: ./server.sh stop
   → Then start again with: ./server.sh start

3. If server crashed (unresponsive):
   → Force unlock with: ./server.sh unlock
   → Then start fresh with: ./server.sh start

More info:
  - Check logs: ./server.sh logs
  - Manual cleanup: ./server.sh force-unlock (if desperate)
```

### Error: Port Already in Use

```
❌ ERROR: Port 3000 in use by PID 12345

This means another process has claimed port 3000.

Options:
1. If it's an old ngdpbase process:
   → Kill it with: kill -9 12345
   → Or: ./server.sh force-unlock

2. If it's a different application:
   → Either stop that application
   → Or change ngdpbase port in config
   → Restart ngdpbase

Check what's using port 3000:
  lsof -i :3000
```

## Testing Checklist

- [ ] Fresh start: `./server.sh start` (no previous state)
- [ ] Double start: `./server.sh start` twice → second fails gracefully
- [ ] Graceful stop: `./server.sh stop` → server stops cleanly
- [ ] Crash recovery: Kill process, `./server.sh start` → works
- [ ] Stale PID: Manually delete PID file, `./server.sh start` → works
- [ ] Port conflict: Start another app on 3000, `./server.sh start` → fails with helpful error
- [ ] Restart: `./server.sh restart dev` → stops old, starts new
- [ ] Unlock: `./server.sh unlock` → clears all locks
- [ ] Status: `./server.sh status` → accurate info
- [ ] PM2 name mismatch: `pm2 start app.js --name ngdpbase` then `./server.sh stop` → still stops (#231)
- [ ] Stop retry: verify port 3000 is free after `./server.sh stop` (no PM2 respawn race)

## Documentation Updates Needed

1. Update `SERVER.md` with new validation logic
2. Add troubleshooting for multiple instances
3. Document `./server.sh unlock` usage
4. Add "What to do if server won't start" section
5. Reference issue #167 as solved

## Performance Impact

- __Startup time:__ Add 1-2 seconds for validation checks
- __Shutdown time:__ Graceful stop + verification = 3 seconds
- __Memory:__ No change (no new processes)
- __PID file overhead:__ Negligible (64 bytes)

## Backwards Compatibility

- Existing `./server.sh` commands work unchanged
- New error messages are user-friendly
- `.ngdpbase.pid` location unchanged
- PM2 ecosystem file unchanged
- Configuration files unchanged

## Implementation Priority

1. __Critical (fixes #167):__
   - Process validation before start
   - Stale PID cleanup
   - Single PID file enforcement
   - Orphaned process cleanup

2. __High (prevents issues):__
   - Port availability check
   - Error messages improvement
   - Force unlock capability

3. __Nice to have:__
   - Daemon mode (background startup)
   - Auto-restart on file changes (development)
   - Health check endpoint
   - Metrics collection

## References

- GitHub Issue #167: Multiple server instances running
- GitHub Issue #231: server.sh stop fails to stop server (PM2 respawn race)
- Current `SERVER.md`: Process management documentation
- `./server.sh`: Implementation file
- `ecosystem.config.js`: PM2 configuration

## Success Criteria

✅ Only ONE Node.js process running at any time
✅ Only ONE `.ngdpbase.pid` file exists
✅ Stale processes cleaned up on start
✅ Clear error messages for conflicts
✅ Graceful stop/restart works reliably
✅ Form changes reflected immediately after restart
✅ No orphaned processes after crashes

## Docker & Kubernetes Deployment

### Current Implementation (Bare Metal / VMs)

__Strategy:__ Option A - Keep PM2 for process management

- __Best For:__ Development, on-premises servers, single-machine deployments
- __PM2 Features Used:__
  - Auto-restart on crash (`autorestart: true`)
  - Memory-limit enforcement (1G max)
  - Log rotation
  - Single instance mode (instances: 1)
  - Graceful shutdown timeout
- __Coordinator:__ `server.sh` manages PM2, enforces single instance via `.ngdpbase.pid`
- __Stop strategy (fix for #231):__ Delete PM2 app entries *before* killing node processes.
  This prevents PM2's `autorestart` from respawning killed processes. The stop command
  includes a `pm2 stop all` / `pm2 delete all` fallback to handle PM2 name mismatches,
  plus a retry loop to handle the respawn race condition.

### Docker Deployment (Recommended)

__Strategy:__ Option C - Simple Node process (no PM2)

- __Architecture:__ Node runs as PID 1 in container (`CMD ["node", "app.js"]`)
- __Not affected by #231:__ Docker does not use PM2 or `server.sh`. The container
  runtime handles process lifecycle, so the PM2 respawn race does not apply.
- __Container Handles:__
  - Process restart (via restart policy: `unless-stopped`)
  - Logging (via log driver: `json-file` with rotation)
  - Resource limits (via `--memory` and `--cpus` flags)
  - Health checks (via `HEALTHCHECK` instruction)
- __Single Instance Enforcement:__ One process per container, enforced by Docker

__Benefits:__

- ✅ Cleaner process model (standard Docker practices)
- ✅ No PM2 overhead in lightweight containers
- ✅ Direct signal forwarding (SIGTERM → app)
- ✅ Smaller image size (no PM2 dependency)
- ✅ Better resource efficiency
- ✅ Immune to PM2 respawn race (#231)

__Implementation:__

```dockerfile
# Dockerfile.prod
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY . .

# Run Node directly (not via PM2)
CMD ["node", "app.js"]

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health/liveness', (r) => process.exit(r.statusCode === 200 ? 0 : 1))"
```

__Docker Compose:__

```yaml
version: '3.8'
services:
  ngdpbase:
    image: ngdpbase:latest
    ports:
      - "3000:3000"
    environment:
      - NODE_ENV=production
    volumes:
      - ./pages:/app/pages              # Wiki pages
      - ./users:/app/users              # User data
      - ./attachments:/app/attachments  # Uploads
      - ./config:/app/config            # Custom config
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "curl", "-f", "http://localhost:3000/health"]
      interval: 30s
      timeout: 3s
      retries: 3
    # Resource limits
    deploy:
      resources:
        limits:
          cpus: '1'
          memory: 512M
        reservations:
          cpus: '0.5'
          memory: 256M
```

### Kubernetes Deployment

__Strategy:__ Option C variant - Simple Node process with K8s orchestration

- __Pod Model:__ Node runs as PID 1, K8s manages lifecycle
- __Not affected by #231:__ Like Docker, K8s does not use PM2 or `server.sh`.
  Pod restart policies and liveness probes handle process lifecycle.
- __Kubernetes Handles:__
  - Pod restart (via restart policy)
  - Scaling (via Deployment replicas)
  - Health checks (via liveness/readiness probes)
  - Resource management (via requests/limits)
  - Service discovery (via Service)
  - ConfigMaps for environment variables
  - PersistentVolumes for data storage

__Implementation:__

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ngdpbase
  labels:
    app: ngdpbase
spec:
  replicas: 2  # Or 1 if you want single instance
  selector:
    matchLabels:
      app: ngdpbase
  template:
    metadata:
      labels:
        app: ngdpbase
    spec:
      containers:
      - name: ngdpbase
        image: ngdpbase:latest
        imagePullPolicy: IfNotPresent
        ports:
        - containerPort: 3000
          name: http
        env:
        - name: NODE_ENV
          value: "production"
        resources:
          requests:
            memory: "256Mi"
            cpu: "250m"
          limits:
            memory: "512Mi"
            cpu: "1000m"
        livenessProbe:
          httpGet:
            path: /health/liveness
            port: 3000
          initialDelaySeconds: 30
          periodSeconds: 10
          timeoutSeconds: 3
          failureThreshold: 3
        readinessProbe:
          httpGet:
            path: /health/readiness
            port: 3000
          initialDelaySeconds: 10
          periodSeconds: 5
          timeoutSeconds: 3
          failureThreshold: 1
        volumeMounts:
        - name: pages
          mountPath: /app/pages
        - name: users
          mountPath: /app/users
        - name: attachments
          mountPath: /app/attachments
      volumes:
      - name: pages
        persistentVolumeClaim:
          claimName: ngdpbase-pages
      - name: users
        persistentVolumeClaim:
          claimName: ngdpbase-users
      - name: attachments
        persistentVolumeClaim:
          claimName: ngdpbase-attachments
---
apiVersion: v1
kind: Service
metadata:
  name: ngdpbase
spec:
  type: LoadBalancer
  selector:
    app: ngdpbase
  ports:
  - protocol: TCP
    port: 80
    targetPort: 3000
    name: http
```

__Important Notes for Kubernetes:__

- Each Pod gets its own `.ngdpbase.pid` (isolated file system)
- Single instance per Pod enforced automatically
- Use `replicas: 1` to enforce single instance globally (or use StatefulSet)
- Stateless design allows horizontal scaling if needed
- PersistentVolumes shared across replicas for data consistency

### Migration Path: Bare Metal → Docker → Kubernetes

1. __Today (Current):__ PM2 + server.sh (working, tested)
2. __Next (Docker):__ Remove PM2, use simple Node in containers
3. __Future (K8s):__ Standard K8s Deployment with PersistentVolumes

All strategies keep `.ngdpbase.pid` locking mechanism:

- __Bare Metal:__ Enforces single instance per machine
- __Docker:__ Enforces single instance per container
- __Kubernetes:__ Enforces single instance per Pod (via shared filesystem)

### Health Check Endpoint Recommendation

For all deployment models, add `/health` endpoint to `app.js`:

```javascript
// app.js
app.get('/health', (req, res) => {
  // Simple check that server is responsive
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});
```

This enables:

- Container health checks (Docker HEALTHCHECK)
- Kubernetes liveness/readiness probes
- Load balancer health verification
- Monitoring system integration
