# Golden sandbox template for sqlbench trials. Build it with build-template.sh, not by hand.
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS node

FROM docker/sandbox-templates:shell

ARG CLAUDE_CODE_VERSION=2.1.346
ARG CODEX_VERSION=0.153.4
ARG GEMINI_CLI_VERSION=0.73.0
ARG PI_VERSION=1.8.0
ARG GROK_URL
ARG GROK_SHA256
ARG AGY_URL
ARG AGY_SHA256
ARG HERMES_REF

USER root

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && npm install --global --no-fund --no-audit --no-update-notifier \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
        "@openai/codex@${CODEX_VERSION}" \
        "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
        "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && npm cache clean --force

# grok and agy ship as single native executables; the build pins each by checksum.
RUN set -eu; \
    fetch() { \
        test -n "$2" && test -n "$3" || { echo "$1 needs a URL and a SHA-256 build arg" >&2; exit 1; }; \
        curl --proto '=https' --tlsv1.2 -fsSL "$2" -o "/usr/local/bin/$1"; \
        echo "$3  /usr/local/bin/$1" | sha256sum -c -; \
        chmod 0755 "/usr/local/bin/$1"; \
    }; \
    fetch grok "${GROK_URL:-}" "${GROK_SHA256:-}"; \
    fetch agy "${AGY_URL:-}" "${AGY_SHA256:-}"

RUN test -n "${HERMES_REF:-}" \
    && python3 -m venv /opt/hermes \
    && /opt/hermes/bin/pip install --no-cache-dir \
        "git+https://github.com/NousResearch/hermes-agent@${HERMES_REF}" \
    && ln -s /opt/hermes/bin/hermes /usr/local/bin/hermes

COPY --chmod=0755 sqlbench /usr/local/bin/sqlbench
COPY --chmod=0644 gateway-ca.crt /usr/local/share/ca-certificates/sqlbench-gateway.crt
RUN update-ca-certificates \
    && install -d -o agent -g agent /workspace /tmp/clean

# Node, requests, and httpx skip the system CA store unless these point them at it.
# /tmp/clean/bin comes first so binaries an augmentation profile stages there win.
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/sqlbench-gateway.crt \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    PATH=/tmp/clean/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER agent
WORKDIR /workspace
