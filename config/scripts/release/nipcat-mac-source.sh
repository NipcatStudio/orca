#!/usr/bin/env bash
set -euo pipefail
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-nipcat\.[0-9]+$ ]]
baseline="${TAG%%-*}"
target="+refs/tags/$TAG:refs/tags/$TAG"
git fetch --no-tags --filter=blob:none --depth=1 https://github.com/stablyai/orca.git "+refs/tags/$baseline:refs/tags/$baseline"
for depth in 128 256 512 1024; do
  git fetch --no-tags --filter=blob:none --depth="$depth" origin "$target"
  sha="$(git rev-parse --verify "refs/tags/$TAG^{commit}")"
  [[ "$sha" == "${EXPECTED:-$sha}" ]]
  EXPECTED="$sha"
  if git merge-base --is-ancestor "refs/tags/$baseline^{commit}" "$sha"; then
    node config/scripts/release/nipcat-privacy-gate.mjs --base "refs/tags/$baseline" --ref "$sha"
    echo "commit_sha=$sha" >>"$GITHUB_OUTPUT"
    echo "version=${TAG#v}" >>"$GITHUB_OUTPUT"
    exit 0
  fi
done
echo "Cannot verify upstream ancestry within the bounded tag history." >&2
exit 1
