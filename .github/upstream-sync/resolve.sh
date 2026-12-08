#!/bin/sh
# Finish an in-progress merge of Casperjuel/aula-mcp.
#
# Overlay files are the ones this fork patches mechanically. On a conflict
# we take upstream's copy and let apply-fork.ts put the fork behavior back.
# Fork-owned files are kept (ours). Any other conflict is left for a person.
#
# Exit 0: the index is ready to commit (merge resolved, overlay applied).
# Exit 1: a conflict this script does not own. The caller aborts the merge.
set -eu

overlay="
homeassistant-addon/config.yaml
homeassistant-addon/run.sh
homeassistant-addon/Dockerfile
homeassistant-addon/build.yaml
repository.yaml
README.md
docs/home-assistant.md
homeassistant-addon/README.md
"

ours="
FORK.md
homeassistant-addon/CHANGELOG.md
homeassistant-addon/fork-persist.sh
homeassistant-addon/apply-fork.ts
homeassistant-addon/apply-fork.test.ts
homeassistant-addon/persist.test.ts
homeassistant-addon/addon-version.ts
homeassistant-addon/addon-version.test.ts
homeassistant-addon/bump-addon-version.ts
.github/workflows/upstream-sync.yml
.github/upstream-sync/resolve.sh
.github/upstream-sync/body-clean.md
.github/upstream-sync/body-conflicts.md
"

contains() {
  list=$1
  needle=$2
  printf '%s\n' "$list" | grep -Fxq "$needle"
}

unmerged=$(git diff --name-only --diff-filter=U || true)
blocked=""
for file in $unmerged; do
  if contains "$overlay" "$file"; then
    git checkout --theirs -- "$file"
    git add -- "$file"
  elif contains "$ours" "$file"; then
    git checkout --ours -- "$file"
    git add -- "$file"
  else
    blocked="${blocked}${file}
"
  fi
done

if [ -n "$blocked" ]; then
  echo "upstream sync cannot resolve these files:"
  printf '%s' "$blocked"
  exit 1
fi

bun homeassistant-addon/apply-fork.ts
git add -- \
  homeassistant-addon/config.yaml \
  homeassistant-addon/run.sh \
  homeassistant-addon/Dockerfile \
  homeassistant-addon/build.yaml \
  repository.yaml \
  README.md \
  docs/home-assistant.md \
  homeassistant-addon/README.md \
  homeassistant-addon/fork-persist.sh
