#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$repo_root"

require_cmd() {
  local cmd="$1"
  local hint="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    printf 'error: missing required command "%s" (%s)\n' "$cmd" "$hint" >&2
    exit 1
  fi
}

printf '==> Checking host prerequisites\n'
require_cmd mise "install from https://mise.jdx.dev"
require_cmd just "install with: cargo install just"
require_cmd shellcheck "install with: brew install shellcheck"
require_cmd docker "install Docker Desktop >= 29"
require_cmd sbx "install Docker Sandboxes CLI (sbx >= 0.56)"
require_cmd psql "install PostgreSQL client (libpq)"
require_cmd duckdb "install with: brew install duckdb"
require_cmd cargo "install Rust toolchain from https://rustup.rs"

printf '  mise:       %s\n' "$(mise --version)"
printf '  just:       %s\n' "$(just --version)"
printf '  shellcheck: %s\n' "$(shellcheck --version | sed -n '2p')"
printf '  docker:     %s\n' "$(docker --version)"
printf '  sbx:        %s\n' "$(sbx --version)"
printf '  psql:       %s\n' "$(psql --version)"
printf '  duckdb:     %s\n' "$(duckdb --version)"
printf '  cargo:      %s\n' "$(cargo --version)"

printf '\n==> Installing pinned Bun runtime from mise.toml\n'
mise trust --yes "$repo_root/mise.toml" >/dev/null 2>&1 || true
mise install
printf '  bun:        %s\n' "$(mise exec -- bun --version)"

printf '\n==> Installing workspace dependencies\n'
mise exec -- bun install

printf '\n==> Running full anti-slop verification gate (just check)\n'
just check

printf '\nSetup complete. All anti-slop checks passed.\n'
