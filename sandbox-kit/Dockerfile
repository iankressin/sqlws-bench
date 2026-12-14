# Golden sandbox template for sqlbench trials. Build it with build-template.sh, not by hand.
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS node

FROM docker/sandbox-templates:shell

ARG CLAUDE_CODE_VERSION=2.1.346
ARG CODEX_VERSION=0.153.4
ARG GEMINI_CLI_VERSION=0.73.0
ARG PI_VERSION=1.8.0
# Hermes installs from its own uv.lock, with the uv version its installer pins.
ARG UV_VERSION=0.13.5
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
# The base image's npm prefix is off the PATH set below, so the CLIs install into /usr/local.
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && npm install --global --prefix /usr/local --no-fund --no-audit --no-update-notifier \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
        "@openai/codex@${CODEX_VERSION}" \
        "@google/gemini-cli@${GEMINI_CLI_VERSION}" \
        "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && npm cache clean --force

# grok ships as one native executable, and agy as a tar.gz that holds one named antigravity.
# The build pins each download by checksum.
RUN set -eu; \
    fetch() { \
        test -n "$2" && test -n "$3" || { echo "$1 needs a URL and a SHA-256 build arg" >&2; exit 1; }; \
        curl --proto '=https' --tlsv1.2 -fsSL "$2" -o "$4"; \
        echo "$3  $4" | sha256sum -c -; \
    }; \
    fetch grok "${GROK_URL:-}" "${GROK_SHA256:-}" /usr/local/bin/grok; \
    chmod 0755 /usr/local/bin/grok; \
    fetch agy "${AGY_URL:-}" "${AGY_SHA256:-}" /tmp/agy.tar.gz; \
    tar -xzf /tmp/agy.tar.gz -C /tmp antigravity; \
    install -m 0755 /tmp/antigravity /usr/local/bin/agy; \
    rm /tmp/agy.tar.gz /tmp/antigravity

# pip cannot apply the dependency overrides in Hermes's [tool.uv], so uv syncs its lock instead.
# Hermes refuses to build as a wheel, so it installs editable from the checkout, which stays.
RUN test -n "${HERMES_REF:-}" \
    && python3 -m venv /opt/uv \
    && /opt/uv/bin/pip install --no-cache-dir "uv==${UV_VERSION}" \
    && git init -q /opt/hermes-src \
    && git -C /opt/hermes-src fetch -q --depth 1 https://github.com/NousResearch/hermes-agent "${HERMES_REF}" \
    && git -C /opt/hermes-src checkout -q --detach FETCH_HEAD \
    && UV_NO_CONFIG=1 UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/opt/hermes \
        /opt/uv/bin/uv sync --project /opt/hermes-src --python /usr/bin/python3 \
            --frozen --no-dev --no-cache \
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
