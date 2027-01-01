# Bare metal: run as a service account

> Status: verified on one macOS host on 2026-12-05 (six sites, one PM2 daemon, two operators). Every check in [Verified when](#verified-when) passed there. It has not been run on Linux: the Linux-only steps (the setgid bit) are from the design, not from a run ([#2599](https://github.com/jwilleke/ngdpbase/issues/2599)).

A [direct install](./Implementation.md#1-direct-install) runs as whichever person started it. That is fine for one developer. It breaks down when several people operate the same machine: the sites, their data folders and their checkouts end up owned by whoever last ran them, and the others get permission errors or have to `sudo` to repair a file.

This page sets up the alternative: every site, and the PM2 daemon that supervises them, runs as one non-login service user. The people who operate the machine reach the files through a shared group. PM2 is started by hand or by a boot job, never by `pm2 startup`.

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
4. PM2 is started as `SVC_USER`, by hand or by a boot job that runs as root and switches to `SVC_USER`. No `pm2 startup` entry, which would start a second daemon as an operator.
5. Every step can be undone, and no operator is locked out part way through.
6. Repair scripts that write to the data (for example `fix-page-markdown --apply`) run with the site stopped, by an operator with `--as-group-member`, or as `SVC_USER`.

## The run-as rule this has to satisfy

`PUID` and `PGID` are required, and the server never runs as root. When the process is already non-root it cannot switch user, so it must already be `PUID:PGID` or it refuses to start. The check compares against the process's primary group. The full table is in [the bootstrap guide](../guides/bootstrap-developer-guide.md#run-as-user-puidpgid) and the code in [`src/utils/runAsUser.ts`](https://github.com/jwilleke/ngdpbase/blob/72c735bd6/src/utils/runAsUser.ts).

Two consequences for this setup:

- Set `PUID=SVC_UID` and `PGID=SHARED_GID` in every instance's `.env`, with the numbers filled in. Because the process's primary group has to equal `PGID`, `SHARED_GROUP` must be `SVC_USER`'s primary group, not a secondary one.
- Any ngdpbase entry point that loads `bootstrap-env.ts` runs the same check, so an operator running one directly is refused: their ids are not `PUID:PGID`. Run those through `sudo -u SVC_USER`, as the repair step in the order below does. The page-store repair script `scripts/fix-page-markdown.ts` is the exception ([#2917](https://github.com/jwilleke/ngdpbase/issues/2917)): an operator in `SHARED_GROUP` runs it without `sudo` as `--apply --as-group-member`. The mismatch becomes a warning, an account outside the group is still refused, and the server never takes this path. The script sets `umask 007`, so pages it rewrites are mode `660` in `SHARED_GROUP` but owned by the operator, not `SVC_USER`; the group keeps read and write. The read-only files migration reports take the same route with the flag alone ([#3548](https://github.com/jwilleke/ngdpbase/issues/3548)): `npm run files:migration:dry -- --as-group-member` and `npm run files:migration:copy -- --dry --as-group-member`. The real copy needs `--apply --as-group-member`; `files:migration:copy` without `--dry` or `--apply` is refused. `scripts/migrate-journal-pages.ts` never loads the start-up check, so an operator runs it directly.

## The design

### User and group

- Create `SVC_USER` with `SVC_UID`, primary group `SHARED_GROUP`, shell `/usr/bin/false`, home `PM2_HOME_DIR`, and no password. On macOS give it a uid in the hidden range, below 500, and check first that no other account has it.
- Create `SHARED_GROUP` if it does not exist, and add every operator to it. Operators need a new login session before a new group membership applies.

### Ownership and modes

- Owner `SVC_USER:SHARED_GROUP` on `PM2_HOME_DIR`, every folder in `DATA_DIRS` and every one of `CHECKOUTS`.
- Mode `u+rwX,g+rwX,o-rwx`. On Linux also set the setgid bit (`g+s`) on directories so new entries inherit `SHARED_GROUP`. On macOS a new entry takes its parent folder's group without it, so there check that every directory is in `SHARED_GROUP` and group-writable instead.
- `.env` files mode `640`: they hold secrets, and the group needs to read them.

### New files stay group-writable

The start script sets `umask 007` before PM2 starts, so a file a site creates is `660` and a folder `770`. A new file takes its parent folder's group (on Linux because of the setgid bit, on macOS always), so no ACL is needed. Add an inheriting ACL only if a check below finds a file created as `600` or `700`.

### Git

Operators run `git` in checkouts they do not own, and git refuses with "dubious ownership". Two settings fix it:

- One system-level entry per checkout: `git config --system --add safe.directory CHECKOUT`. This is what the verified host uses. The shortcut `git config --system safe.directory '*'` trusts every directory for every user on the machine, so use it only where every user is a trusted operator.
- `git config core.sharedRepository group` in each checkout, so git creates objects group-writable.

### Starting PM2

Start PM2 from a checkout, as `SVC_USER`, with its home and `PATH` set explicitly, because `sudo` does not carry the operator's environment:

```bash
sudo -u SVC_USER /bin/sh -c 'umask 007 && exec env \
  PM2_HOME=PM2_HOME_DIR/home \
  PATH=NODE_BIN:"$PATH" \
  TMPDIR=/tmp/ \
  ./node_modules/.bin/pm2 resurrect'
```

`resurrect` restarts the apps saved in `PM2_HOME`'s dump file. The `umask 007` is part of the command: the daemon and every site it starts inherit it, and without it a site creates files as `644`, which the group cannot write. A start script or boot job that wraps this command keeps the same line.

Do not register PM2 with `pm2 startup`. Remove any existing `pm2 startup` entry from the old setup, or it will start a second daemon as the old user at boot. A boot job you write yourself is a different thing; see the next section.

### Restarting after a reboot

Choose one. Without a boot hook, nothing runs after a reboot until someone starts PM2 by hand.

| Option | Cost |
| --- | --- |
| By hand | An operator runs the start command after each reboot. Nothing extra to maintain; sites are down until someone does |
| `@reboot` line in `SVC_USER`'s crontab | Sites return on their own. One more file to keep correct, and it must set the same environment as the start command. Not run on a live host |
| Boot job owned by root (a launchd daemon or a systemd unit) that runs the start command through `sudo -u SVC_USER` | Sites return on their own, and the job can wait for the data volume to mount first. This is what the verified host uses. It is a file only root can change, and it must set the same environment as the start command |

### macOS: the `noowners` volume trap

A volume mounted with `noowners` ignores file ownership: every file looks owned by the person looking, and `chown` succeeds without changing anything. An external or secondary data volume is often mounted this way. Check with `diskutil info VOLUME` and look for `Owners: Disabled`. A volume you leave that way cannot hold the group: every file on it shows the same owner to every account, so the group and mode checks do not apply to it.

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

## Recommended security improvement

On this setup every operator in `SHARED_GROUP` can read and write the sites' data folders. Folders and files open to the group stay open: the server does not close them at start, and nothing here asks you to. Close them yourself where the group should not have access.

### The setting

`ngdpbase.security.shared-group` in the instance's `app-custom-config.json`, off by default ([#2747](https://github.com/jwilleke/ngdpbase/issues/2747)). It decides the modes of the files that hold secrets: the user and credentials stores, backups, restore records, channel and consent records, and shared-folder keys.

- __Off:__ those files are `0600` in `0700` folders, owner only. At start a secret file with group or other access is cut back to `0600`.
- __On:__ those files are `0660` in `2770` folders (setgid, so a new file takes the folder's group). At start a secret file loses access for others only; its group access is kept. A file already on disk changes to `0660` when it is next written.
- __Either way:__ the server refuses to start if a secret file is owned by another account, and the instance `.env` stays `0640`.

With the setting on, the group can read and write sign-in data: password hashes, passkeys, TOTP seeds and sessions. Any member of `SHARED_GROUP` can then replace them and sign in as anyone, an administrator included. Turn it on only where every member of the group is trusted as an administrator.

### Closing a folder to the group

Where the group should not have access, the owner closes it and turns the setting off:

1. Set `ngdpbase.security.shared-group` to `false`, or remove it, so the server writes secret files owner-only again.
2. Close the folder: `sudo -u SVC_USER chmod -R u=rwX,go= PATH`. That leaves folders `0700` and files `0600`.
3. Restart the site and check with `ls -l PATH`.

Operators who need that folder then go through `sudo -u SVC_USER`.

## What could go wrong

| Symptom | Cause and fix |
| --- | --- |
| `SVC_UID` is already taken | Pick the next free id and change `PUID` to match |
| An operator is locked out after step 4 | Run `sudo diskutil disableOwnership VOLUME`, which reverses it |
| A site writes a `600` or `700` file | Add an inheriting ACL on the data folder, then fix the file |
| `pm2 resurrect` finds the old dump | Check `pm2 list` shows the same apps on the same ports as before |
| The server refuses to start, naming two sets of ids | The process is not `PUID:PGID`; start it as `SVC_USER`, or fix `PUID` / `PGID` |

## Verified when

Each of these passed on the verified macOS host on 2026-12-05. Run them again on any new host before you rely on it.

- `ps -axo user,pid,command` shows the PM2 daemon and every site owned by `SVC_USER`.
- Each operator can create and delete a file in an instance's data folder.
- A page saved through a site is group-writable and owned by `SVC_USER:SHARED_GROUP` (`ls -l`).
- `git status` in a checkout works for every operator without a "dubious ownership" error.
- Every instance's port answers.
- No entry made by `pm2 startup` exists (macOS: `launchctl list | grep -i pm2` prints nothing). A boot job you wrote yourself, with a name of your own, is expected.
