set shell := ["bash", "-euo", "pipefail", "-c"]

default: check

fmt:
    mise exec -- bun run format

fmt-check:
    mise exec -- bun run format:check

lint:
    mise exec -- bun run lint

deadcode:
    mise exec -- bun run deadcode

policy:
    mise exec -- bun run policy

shell-lint:
    shellcheck setup.sh

test:
    mise exec -- bun test

check: fmt-check lint deadcode policy shell-lint test
