#!/usr/bin/env bash
set -euo pipefail
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-nipcat\.[0-9]+$ ]]
if [[ $(git rev-parse --is-shallow-repository) == true ]]; then
  git fetch --no-tags --depth=1 --filter=blob:none origin "+refs/tags/$TAG:refs/tags/$TAG"
fi
git rev-parse --verify "refs/tags/$TAG^{commit}" >/dev/null
archive="$(mktemp "$RUNNER_TEMP/yaml.XXXXXXXX")"
trap 'rm -f "$archive"' EXIT
curl --fail --silent --show-error --retry 3 --max-time 30 https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz -o "$archive"
[[ $(openssl dgst -sha512 -binary "$archive" | openssl base64 -A) == '3NxN8+78OdzbT7C/WjGsyfPAtJaN3FNDsWxv7Y7mcDsT/oOmgW8BpyQQFFBnvZE3j9Y2Sdz1ULFLezL7Eb2yFw==' ]]
modules=config/scripts/release/node_modules/yaml
mkdir -p "$modules"
tar -xzf "$archive" --strip-components=1 -C "$modules"
