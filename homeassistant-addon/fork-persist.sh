#!/bin/sh
# Persistent MitID session for the lasne add-on.
#
# Upstream stores tokens at /config/aula-mcp (the HA config share). This
# fork's installed session already lives on the add-on volume, which
# Supervisor keeps across stop, update, rebuild, and a Home Assistant
# reboot, and drops only on uninstall. run.sh sets TOKEN_DIR and calls
# migrate_aula_tokens. This file is fork-owned so an upstream sync can
# take run.sh and reapply the hook without re-merging the copy logic.
#
# A bundle at /config/aula-mcp (or /homeassistant/aula-mcp, the old default
# mount) is imported when the destination has no tokens.json. The same
# bundle is not imported again after logout: logout deletes tokens.json on
# purpose, and copying the old bundle back would sign the user in again.
# Replacing that bundle changes its fingerprint and imports it once more.

migrate_aula_tokens() {
  dest=$1
  shift
  mkdir -p "$dest"
  if [ -f "$dest/tokens.json" ]; then
    return 0
  fi
  marker=$dest/.legacy-import
  for src in "$@"; do
    if [ ! -f "$src/tokens.json" ]; then
      continue
    fi
    # mtime + size identifies the bundle we last copied. GNU stat is
    # available in the add-on image (Debian) and on the dev machines that
    # run the migration test.
    fp=$(stat -c '%Y:%s' "$src/tokens.json")
    id="$src $fp"
    if [ -f "$marker" ] && [ "$(cat "$marker")" = "$id" ]; then
      echo "aula-mcp: legacy tokens at $src already imported; not signing back in"
      continue
    fi
    echo "aula-mcp: migrating tokens from $src to $dest"
    # `.` so dotfiles (.key) are included. Overwrites a leftover .key from
    # a previous logout; that key belongs to the deleted tokens.json and
    # cannot decrypt this bundle.
    cp -a "$src"/. "$dest"/
    # cp may have carried a marker out of the source. Record this source
    # after the copy so a later logout stays logged out.
    printf '%s\n' "$id" > "$marker"
    return 0
  done
}

# Sourced from run.sh. $0 stays run.sh, so --migrate-only is run.sh's
# argument. `exit` leaves the add-on entrypoint as well as this file.
if [ "${1:-}" = "--migrate-only" ]; then
  shift
  migrate_aula_tokens "$@"
  exit 0
fi
