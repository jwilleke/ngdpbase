# Bare metal: run as a service account

> Status: design, not yet verified on a live host. The steps below have not been run end to end. Nothing here is a claim that it works until the checks at the end have passed on a real machine and this notice is removed ([#2599](https://github.com/jwilleke/ngdpbase/issues/2599)).

A [direct install](./Implementation.md#1-direct-install) runs as whichever person started it. That is fine for one developer. It breaks down when several people operate the same machine: the sites, their data folders and their checkouts end up owned by whoever last ran them, and the others get permission errors or have to `sudo` to repair a file.

This page sets up the alternative: every site, and the PM2 daemon that supervises them, runs as one non-login service user. The people who operate the machine reach the files through a shared group. No launchd or systemd unit is involved; PM2 is started by hand.

It applies to a host with several operators and one or more instances. Docker and Kubernetes deployments already pick their user through `runAsUser` or `PUID` / `PGID`; see the [run-as user rules](../guides/bootstrap-developer-guide.md#run-as-user-puidpgid).

## Prior work

Checked on 2026-11-30 before writing this page. Nothing documents a shared service user for a direct install, so this page is not a redesign of anything that exists.

- `docs/`: `git grep` for "service account", "service user" and `safe.directory` finds only unrelated mentions (an agent API, a consent manager, an auth provider). The run-as rules are in [the bootstrap guide](../guides/bootstrap-developer-guide.md#run-as-user-puidpgid) and [startup-process.md](./startup-process.md); this page builds on them and does not repeat them.
- Pull requests: `gh search prs "service account"` finds only this one.
- Issues, open and closed: [#2599](https://github.com/jwilleke/ngdpbase/issues/2599) asked for this page. [#2459](https://github.com/jwilleke/ngdpbase/issues/2459) (a separate SSH user for an assistant on one Mac) is closed and covers one extra login, not a service user or shared group.

## Placeholders

Every value below is a placeholder. Choose your own and use the same ones throughout.

| Placeholder | Meaning |
| --- | --- |
| `SVC_USER` | The service user. No password, no login shell |
| `SVC_UID` | Its numeric user id. Must be free on this machine |
| `SHARED_GROUP` | The group every operator belongs to. It is also the service user's primary group |
| `SHARED_GID` | That group's numeric id |
| `PM2_HOME_DIR` | The service user's home, which is also where PM2 keeps its state (its `home` subfolder is `PM2_HOME`) |
| `DATA_DIRS` | Each instance's `FAST_STORAGE` and, if you want it shared, `SLOW_STORAGE` folder |
| `CHECKOUTS` | Each instance's clone of this repository |
| `NODE_BIN` | The folder holding the `node` the sites run on |
| `VOLUME` | The volume holding the data, if it is not the boot volume (macOS section below) |

## Requirements

1. Every site and the PM2 daemon run as `SVC_USER`, never as an operator.
2. Each operator can read and write the data folders, the checkouts and the PM2 home through `SHARED_GROUP`.
3. Files a site creates stay group-writable without anyone running `chown`.
4. PM2 is started by hand as `SVC_USER`. No launchd job, no systemd unit.
5. Every step can be undone, and no operator is locked out part way through.
6. Repair scripts that write to the data (for example `fix-page-markdown --apply`) run as `SVC_USER`, with the site stopped.

## The run-as rule this has to satisfy

`PUID` and `PGID` are required, and the server never runs as root. When the process is already non-root it cannot switch user, so it must already be `PUID:PGID` or it refuses to start. The check compares against the process's primary group. The full table is in [the bootstrap guide](../guides/bootstrap-developer-guide.md#run-as-user-puidpgid) and the code in [`src/utils/runAsUser.ts`](https://github.com/jwilleke/ngdpbase/blob/72c735bd6/src/utils/runAsUser.ts).

Two consequences for this setup:

- Set `PUID=SVC_UID` and `PGID=SHARED_GID` in every instance's `.env`, with the numbers filled in. Because the process's primary group has to equal `PGID`, `SHARED_GROUP` must be `SVC_USER`'s primary group, not a secondary one.
- Any ngdpbase entry point that loads `bootstrap-env.ts` runs the same check, so an operator running one directly is refused: their ids are not `PUID:PGID`. Run those through `sudo -u SVC_USER`, as the repair step in the order below does.

## The design

### User and group

- Create `SVC_USER` with `SVC_UID`, primary group `SHARED_GROUP`, shell `/usr/bin/false`, home `PM2_HOME_DIR`, and no password. On macOS give it a uid in the hidden range, below 500, and check first that no other account has it.
- Create `SHARED_GROUP` if it does not exist, and add every operator to it. Operators need a new login session before a new group membership applies.

### Ownership and modes

- Owner `SVC_USER:SHARED_GROUP` on `PM2_HOME_DIR`, every folder in `DATA_DIRS` and every one of `CHECKOUTS`.
- Mode `u+rwX,g+rwX,o-rwx`, with the setgid bit (`g+s`) on directories so new entries inherit `SHARED_GROUP`.
- `.env` files mode `640`: they hold secrets, and the group needs to read them.

### New files stay group-writable

The start script sets `umask 007` before PM2 starts, so a file a site creates is `660` and a folder `770`. A new file takes its parent folder's group, so with the setgid bit no ACL is needed. Add an inheriting ACL only if a check below finds a file created as `600` or `700`.

### Git

Operators run `git` in checkouts they do not own, and git refuses with "dubious ownership". Two settings fix it:

- `git config --system safe.directory '*'`, once per machine. This trusts every directory for every user on the machine, so use it only where every user is a trusted operator. The narrower choice is one `safe.directory` entry per checkout.
- `git config core.sharedRepository group` in each checkout, so git creates objects group-writable.

### Starting PM2

Start PM2 from a checkout, as `SVC_USER`, with its home and `PATH` set explicitly, because `sudo` does not carry the operator's environment:

```bash
sudo -u SVC_USER env \
  PM2_HOME=PM2_HOME_DIR/home \
  PATH=NODE_BIN:$PATH \
  TMPDIR=/tmp/ \
  ./node_modules/.bin/pm2 resurrect
```

`resurrect` restarts the apps saved in `PM2_HOME`'s dump file. The start script that wraps this sets `umask 007` first.

Do not register PM2 with launchd or systemd (`pm2 startup`). Remove any existing `pm2 startup` entry from the old setup, or it will start a second daemon as the old user at boot.

### Restarting after a reboot

Open choice, not yet decided. Without a boot hook, nothing runs after a reboot until someone starts PM2 by hand.

| Option | Cost |
| --- | --- |
| By hand | An operator runs the start command after each reboot. Nothing extra to maintain; sites are down until someone does |
| `@reboot` line in `SVC_USER`'s crontab | Sites return on their own. One more file to keep correct, and it must set the same environment as the start command |

### macOS: the `noowners` volume trap

A volume mounted with `noowners` ignores file ownership: every file looks owned by the person looking, and `chown` succeeds without changing anything. An external or secondary data volume is often mounted this way. Check with `diskutil info VOLUME` and look for ownership being disabled.

Order matters:

1. `chown` and `chmod` everything while ownership is still ignored.
2. Then run `sudo diskutil enableOwnership VOLUME`.

Done in this order, the owners recorded on disk are the ones you set. Enabling ownership first leaves the files owned by whichever operators created them, and the sites cannot write them. To reverse it: `sudo diskutil disableOwnership VOLUME`.

## Order of work

A person with `sudo` runs these.

1. Stop every site: `pm2 stop all`, then `pm2 kill`. Back up every `.env` and the PM2 home.
2. Create `SHARED_GROUP` if needed, create `SVC_USER`, and add operators to the group.
3. Set ownership and modes on the paths above. Read back `ls -ln` on one data folder and one checkout and confirm `SVC_UID` and `SHARED_GID`.
4. On macOS with a `noowners` volume: `sudo diskutil enableOwnership VOLUME`, then confirm with `diskutil info VOLUME`.
5. Set `PUID` and `PGID` in every `.env`. Remove the old PM2 startup entry.
6. Start PM2 as `SVC_USER`. Run any repair script as `SVC_USER` with the site stopped.

## What could go wrong

| Symptom | Cause and fix |
| --- | --- |
| `SVC_UID` is already taken | Pick the next free id and change `PUID` to match |
| An operator is locked out after step 4 | Run `sudo diskutil disableOwnership VOLUME`, which reverses it |
| A site writes a `600` or `700` file | Add an inheriting ACL on the data folder, then fix the file |
| `pm2 resurrect` finds the old dump | Check `pm2 list` shows the same apps on the same ports as before |
| The server refuses to start, naming two sets of ids | The process is not `PUID:PGID`; start it as `SVC_USER`, or fix `PUID` / `PGID` |

## Verified when

Each of these has to pass on a live host before the status notice at the top is removed.

- `ps -axo user,pid,command` shows the PM2 daemon and every site owned by `SVC_USER`.
- Each operator can create and delete a file in an instance's data folder.
- A page saved through a site is group-writable and owned by `SVC_USER:SHARED_GROUP` (`ls -l`).
- `git status` in a checkout works for every operator without a "dubious ownership" error.
- Every instance's port answers.
- No launchd or systemd entry for PM2 exists (macOS: `launchctl list | grep -i pm2` prints nothing).
