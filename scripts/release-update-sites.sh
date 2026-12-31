#!/usr/bin/env bash
# Update the six Mac pm2 sites to an ngdpbase release tag.
# Run on the Mac as cwillecke (zsh login shell), by piping it to bash:
#   ssh cwillecke@192.168.68.111 'bash -s -- <command> [site] [--apply]' < update-sites.sh
# Commands:
#   preflight                 read-only checks on all six sites
#   backup-fairways-block    print the sudo block jwilleke runs to tar The Fairways data/
#   backup-fairways-check    check that a fresh, complete backup exists (read-only)
#   update <site> [--apply] [--skip-backup]   core update of one site to the tag
#   addons-pull [--apply]     pull the add-ons checkout to main, build association (run before update fairways)
#   verify                    version, user, health of all six sites
# Without --apply, a mutating command prints what it would do and changes nothing.
# Sites: fairways accounting jimstest encrypted yourphr addons
set -u
TAG="${TAG:-v5.50.0}"
VERSION="${TAG#v}"
ADDONS_MIN_SHA="c565513b3092fc96180131fc6ac7fb3711288d36"
ADDONS_REPO_URL="https://github.com/jwilleke/ngdpbase-addons.git"
GH=/Volumes/hd2A/workspaces/github
ADDONS_CHECKOUT="$GH/ngdpbase-addons"

export PM2_HOME=/Volumes/hd2A/ngdp-pm2/home
export TMPDIR=/tmp/
export PATH=/Volumes/hd2A/ngdp-tools/node/bin:$GH/ngdpbase/node_modules/.bin:$PATH

# name|pm2 app|checkout|port
SITES="fairways|The Fairways|$GH/fairways-base|2121
accounting|Accounting Dev|$GH/ngdpbase-accounting|3003
jimstest|jimstest|$GH/ngdpbase|3000
encrypted|ngdp-encrypted|$GH/ngdpbase-encrypted|3002
yourphr|ngdpbase-yourphr|$GH/ngdpbase-yourphr|3921
addons|ngdpbase-addons|/Volumes/hd2A/test-instances/ngdpbase-addons-instance|3004"

site_field() { # <key> <field 1-4>
  printf '%s\n' "$SITES" | awk -F'|' -v k="$1" -v f="$2" '$1==k{print $f}'
}

die() { echo "FAIL: $*" >&2; exit 1; }

health() { # <port>: prints https and http codes; returns 0 when either is 200
  local s h
  s=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "https://localhost:$1/health/readiness" 2>/dev/null || true)
  h=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://localhost:$1/health/readiness" 2>/dev/null || true)
  echo "https=$s http=$h"
  [ "$s" = "200" ] || [ "$h" = "200" ]
}

pm2_row() { # <app>: status, restarts, app user, uptime start (no env printed)
  pm2 jlist 2>/dev/null | APP="$1" node -e '
    const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const p = j.find(x => x.name === process.env.APP);
    if (!p) { console.log("not in pm2"); process.exit(1); }
    console.log(`status=${p.pm2_env.status} restarts=${p.pm2_env.restart_time} pid=${p.pid} since=${new Date(p.pm2_env.pm_uptime).toISOString()}`);'
}

app_user() { ps -o user= -p "$(pm2 pid "$1" 2>/dev/null | grep -oE '^[0-9]+$' | head -1)" 2>/dev/null | tr -d ' '; }

version_of() { node -p "require('$1/package.json').version" 2>/dev/null || echo unknown; }

cmd_preflight() {
  local bad=0 key app dir port
  echo "tag $TAG on origin: $(git ls-remote --tags https://github.com/jwilleke/ngdpbase.git "refs/tags/$TAG" | cut -c1-12)"
  [ -n "$(git ls-remote --tags https://github.com/jwilleke/ngdpbase.git "refs/tags/$TAG")" ] || die "tag $TAG is not on origin yet"
  printf '%s\n' "$SITES" | while IFS='|' read -r key app dir port; do
    echo "== $key ($app)"
    echo "  pm2:     $(pm2_row "$app")"
    echo "  version: $(version_of "$dir") at $(git -C "$dir" describe --tags --always) on $(git -C "$dir" symbolic-ref -q --short HEAD || echo DETACHED)"
    echo "  dirty:   $(git -C "$dir" status --porcelain | wc -l | tr -d ' ') file(s); hidden: $(git -C "$dir" ls-files -v | grep -c '^[a-zS] ')"
    echo "  env:     $( [ -r "$dir/data/.env" ] && echo readable || echo 'not readable by cwillecke (server.sh will print Permission denied)')"
    echo "  health:  $(health "$port")"
  done
  echo "== add-ons checkout"
  echo "  HEAD $(git -C "$ADDONS_CHECKOUT" rev-parse --short HEAD), dirty $(git -C "$ADDONS_CHECKOUT" status --porcelain | wc -l | tr -d ' ') file(s); origin main now: $(git ls-remote "$ADDONS_REPO_URL" refs/heads/main | cut -c1-12)"
  df -h /Volumes/hd2A | tail -1
  echo "preflight done: read the output; any dirty tree, DETACHED head, or health not 200 stops the run."
}

cmd_backup_fairways_block() { # prints the block jwilleke pastes in Terminal on the Mac; cwillecke has no sudo and cannot read data/users or data/consent
  cat <<BLOCK
# Run as a user with sudo, on the Mac. The Fairways keeps running; the copy is a tar of data/.
STAMP=\$(date +%Y%m%d-%H%M%S)
DEST=$GH/fairways-data-backup-\$STAMP-from-$(version_of "$GH/fairways-base").tgz
sudo tar -czf "\$DEST" -C $GH/fairways-base data && sudo chown ngdpsvc:ngdp "\$DEST" && sudo chmod 640 "\$DEST" && ls -l "\$DEST"
BLOCK
}

cmd_backup_fairways_check() { # read-only: is there a fresh, complete backup?
  local f listing
  f=$(ls -t "$GH"/fairways-data-backup-*.tgz 2>/dev/null | head -1)
  [ -n "$f" ] || die "no $GH/fairways-data-backup-*.tgz; run the backup block first"
  [ -n "$(find "$f" -mmin -120)" ] || die "$f is older than 2 hours; make a fresh one"
  listing=$(tar -tzf "$f") || die "$f is not a readable tar.gz"
  echo "$f: $(du -h "$f" | cut -f1), $(printf '%s\n' "$listing" | wc -l | tr -d ' ') entries"
  printf '%s\n' "$listing" | grep -q '^data/users/' || die "no data/users/ in the backup"
  printf '%s\n' "$listing" | grep -q '^data/consent/' || die "no data/consent/ in the backup"
  printf '%s\n' "$listing" | grep -q '^data/association.db' || die "no data/association.db in the backup"
  echo "$f" > /tmp/fairways-backup-path.txt
  echo "backup ok. Rollback: stop the site, sudo tar -xzf $f -C $GH/fairways-base, start the site."
}

cmd_update() { # <site> <apply> <skip-backup>
  local key="$1" apply="$2" skip_backup="$3" app dir port old_sha old_ver new_ver
  app=$(site_field "$key" 2); dir=$(site_field "$key" 3); port=$(site_field "$key" 4)
  [ -n "$dir" ] || die "unknown site $key (fairways accounting jimstest encrypted yourphr addons)"
  [ -z "$(git -C "$dir" status --porcelain)" ] || die "$key: working tree is dirty"
  [ "$(git -C "$dir" symbolic-ref -q --short HEAD)" = master ] || die "$key: not on master; resolve by hand"
  if [ "$key" = fairways ]; then
    if [ "$skip_backup" = 1 ]; then
      echo "WARNING: SKIPPING BACKUP. --skip-backup was given: fairways data/ has no verified backup, and a failed update cannot be restored from one." >&2
    else
      [ -s /tmp/fairways-backup-path.txt ] || die "fairways: run backup-fairways-check first (after the sudo backup block), or pass --skip-backup to update without a backup"
    fi
  fi
  old_sha=$(git -C "$dir" rev-parse --short HEAD); old_ver=$(version_of "$dir")
  echo "$key: $old_ver ($old_sha) -> $VERSION. Steps: fetch tags; merge --ff-only $TAG into master; ./server.sh update master (install, build, restart, wait for readiness)."
  if [ -e "$dir/data/.env" ] && [ ! -r "$dir/data/.env" ]; then
    echo "  WARNING: $dir/data/.env is not readable by cwillecke; server.sh prints Permission denied and skips it (ngdpbase#2648)."
  fi
  if [ "$key" = yourphr ]; then
    echo "  yourphr: PUID=480 PGID=501 are exported for the run (ngdpbase#2648). server.sh sources data/.env LAST, so a readable data/.env with PUID=501 PGID=20 would override them: it must stay mode 600."
    if [ -r "$dir/data/.env" ] && grep -Eq '^(PUID=501|PGID=20)$' "$dir/data/.env"; then die "yourphr data/.env is readable and sets PUID=501 PGID=20; the start would be refused. chmod it back to 600 (sudo) or edit it, then retry"; fi
  fi
  [ "$apply" = 1 ] || return 0
  cd "$dir" || die "cannot cd $dir"
  # Shared checkout (#3428): the merge below creates new directories and files
  # before ./server.sh update runs, so it needs the same umask 007 there. The
  # caller's umask is put back before ./server.sh update, which decides its own.
  local caller_umask
  caller_umask=$(umask)
  case "$(git config --get core.sharedRepository 2>/dev/null || true)" in
    group | true | yes | on | 1) umask 007 ;;
  esac
  git fetch --tags origin || die "$key: fetch failed, nothing changed"
  git merge-base --is-ancestor HEAD "$TAG" || die "$key: $TAG is not a fast-forward of this checkout, nothing changed"
  git merge --ff-only "$TAG" || die "$key: ff merge refused, nothing changed"
  umask "$caller_umask"
  # `update master` = git checkout master (no pull), so the site lands exactly on the tag, on the master branch.
  if [ "$key" = yourphr ]; then
    PUID=480 PGID=501 ./server.sh update master
  else
    ./server.sh update master
  fi
  local rc=$?
  [ $rc -eq 0 ] || die "$key: server.sh update exited $rc (it rolls back to $old_sha itself; read its output, do not continue to the next site)"
  new_ver=$(version_of "$dir")
  [ "$new_ver" = "$VERSION" ] || die "$key: version is $new_ver, wanted $VERSION"
  echo "$key: pm2 $(pm2_row "$app"); user $(app_user "$app"); health $(health "$port")"
  health "$port" >/dev/null || die "$key: readiness is not 200"
  echo "$key: updated $old_ver ($old_sha) -> $new_ver ($(git rev-parse --short HEAD))"
}

cmd_addons_pull() { # <apply>: run BEFORE update fairways, so Fairways restarts once
  local apply="$1" dir="$ADDONS_CHECKOUT" a=addons/association cfg=addons/association/config/default-config.json
  [ -z "$(git -C "$dir" status --porcelain)" ] || die "add-ons checkout is dirty"
  echo "would: fetch main from $ADDONS_REPO_URL by https (the checkout's origin is ssh and fails here), ff-only merge,"
  echo "       require HEAD to contain $ADDONS_MIN_SHA, then npm install + npm run build in $a. No restart: update fairways restarts the site."
  echo "NOTE: $dir is also on the add-on path of Accounting Dev and the addons test instance. Their running processes keep the code they loaded until their own restart in this run."
  [ "$apply" = 1 ] || return 0
  cd "$dir" || die "cannot cd $dir"
  # Shared checkout (#3428): the merge, npm install and build below create files here.
  case "$(git config --get core.sharedRepository 2>/dev/null || true)" in
    group | true | yes | on | 1) umask 007 ;;
  esac
  git fetch "$ADDONS_REPO_URL" main || die "fetch failed, nothing changed"
  git merge --ff-only FETCH_HEAD || die "ff merge refused, nothing changed"
  git merge-base --is-ancestor "$ADDONS_MIN_SHA" HEAD || die "HEAD does not contain $ADDONS_MIN_SHA"
  ( cd "$a" && npm install && git checkout -q -- package-lock.json 2>/dev/null; npm run build ) || die "association build failed; nothing restarted. Rollback: git -C $dir checkout <old sha>, rebuild"
  [ -f "$cfg" ] || die "$cfg is missing; the add-ons checkout is not the expected add-on. Nothing was restarted. Read git status and git log in $dir."
  node -e 'const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(Object.prototype.hasOwnProperty.call(d["ngdpbase.permissions.definitions"] || {}, "association-event-post") ? 0 : 1)' "$cfg" || die "$cfg lacks association-event-post, or is not valid JSON. Nothing was restarted. Check the file at $(git rev-parse --short HEAD) in $dir."
  [ -z "$(git status --porcelain)" ] || die "checkout is dirty after the build; read git status"
  echo "add-ons at $(git rev-parse --short HEAD), association built with association-event-post."
}

cmd_verify() {
  local key app dir port bad=0
  printf '%s\n' "$SITES" | while IFS='|' read -r key app dir port; do
    v=$(version_of "$dir")
    h=$(health "$port"); rc=$?
    printf '%-10s version=%s %s user=%s health: %s\n' "$key" "$v" "$(pm2_row "$app")" "$(app_user "$app")" "$h"
  done
}

CMD="${1:-}"; ARG2="${2:-}"; APPLY=0; SKIP_BACKUP=0
for a in "$@"; do
  [ "$a" = "--apply" ] && APPLY=1
  [ "$a" = "--skip-backup" ] && SKIP_BACKUP=1
done
case "$CMD" in
  preflight) cmd_preflight ;;
  backup-fairways-block) cmd_backup_fairways_block ;;
  backup-fairways-check) cmd_backup_fairways_check ;;
  update) cmd_update "$ARG2" "$APPLY" "$SKIP_BACKUP" ;;
  addons-pull) cmd_addons_pull "$APPLY" ;;
  verify) cmd_verify ;;
  *) sed -n 2,14p "$0" 2>/dev/null || echo "usage: preflight | backup-fairways-block | backup-fairways-check | update <site> [--skip-backup] | addons-pull | verify [--apply]"; exit 2 ;;
esac
