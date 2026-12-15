#!/usr/bin/env bash
# Builds the golden sandbox template and saves it in the local sbx image store,
# so trials boot it offline with --pull=never.
#
# usage: build-template.sh <linux sqlbench binary> <gateway CA cert> [template tag]
# Required environment: GROK_URL GROK_SHA256 AGY_URL AGY_SHA256 HERMES_REF.
# GROK_URL names a Linux executable and AGY_URL a tar.gz that holds one named antigravity,
# both for this host's architecture. AGY_SHA256 is the checksum of the tar.gz.
set -euo pipefail

fail() {
  echo "build-template: $*" >&2
  exit 1
}

[[ $# -ge 2 && $# -le 3 ]] || fail "usage: build-template.sh <sqlbench binary> <gateway CA cert> [tag]"
gate_binary=$1
gateway_ca=$2
tag=${3:-sqlbench-agents:v1}
[[ $tag == *:* ]] || fail "tag must look like name:version, got $tag"
[[ -f $gate_binary ]] || fail "no sqlbench binary at $gate_binary"
[[ -f $gateway_ca ]] || fail "no gateway CA cert at $gateway_ca"
for name in GROK_URL GROK_SHA256 AGY_URL AGY_SHA256 HERMES_REF; do
  [[ -n ${!name:-} ]] || fail "$name must be set"
done

kit_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
base_tag="${tag%%:*}-base:${tag#*:}"
builder="sqlbench-template-$$"
context=$(mktemp -d)
builder_created=false

cleanup() {
  if [[ $builder_created == true ]]; then
    sbx rm --no-input --force "$builder" >/dev/null || echo "build-template: could not remove $builder" >&2
  fi
  rm -rf "$context"
}
trap cleanup EXIT

cp "$kit_dir/Dockerfile" "$context/Dockerfile"
cp "$gate_binary" "$context/sqlbench"
cp "$gateway_ca" "$context/gateway-ca.crt"

docker build \
  --build-arg "GROK_URL=$GROK_URL" \
  --build-arg "GROK_SHA256=$GROK_SHA256" \
  --build-arg "AGY_URL=$AGY_URL" \
  --build-arg "AGY_SHA256=$AGY_SHA256" \
  --build-arg "HERMES_REF=$HERMES_REF" \
  --tag "$base_tag" \
  "$context"
docker image save --output "$context/base.tar" "$base_tag"
sbx template load "$context/base.tar"

builder_created=true
sbx create --no-input --no-progress --name="$builder" --template="$base_tag" \
  --pull=never --skills=off --static-mcp=none "$kit_dir/shell"
for bin in claude codex gemini grok pi agy hermes sqlbench; do
  sbx exec --no-input --no-progress "$builder" sh -c "command -v $bin" >/dev/null ||
    fail "$bin is missing from the template"
done
# sbx asks before it snapshots a running sandbox, and the exec calls above started it.
sbx stop "$builder" >/dev/null
sbx template save --no-input "$builder" "$tag"
echo "build-template: saved $tag"
