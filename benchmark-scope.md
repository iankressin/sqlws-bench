# SQL Agent Benchmark: Scope and Design

Written 2026-12-11. Revised with Bun v1.4.5 stack, `sbx` isolation, configurable raw/augmented harness profiles, Track 4 optimization, and host-authoritative stats.

## Contents

1. [Purpose and evaluation questions](#1-purpose-and-evaluation-questions)
2. [Scope boundaries](#2-scope-boundaries)
3. [Multi-dialect database adapter architecture](#3-multi-dialect-database-adapter-architecture)
4. [What is in `corpus/` and how we compose the 4 tracks](#4-what-is-in-corpus-and-how-we-compose-the-4-tracks)
5. [Benchmark scrubbing, manifest, and profiles](#5-benchmark-scrubbing-manifest-and-profiles)
6. [Docker Sandboxes (`sbx`) isolation architecture](#6-docker-sandboxes-sbx-isolation-architecture)
7. [Raw vs. augmented harness modes (skills, plugins, MCP)](#7-raw-vs-augmented-harness-modes-skills-plugins-mcp)
8. [Agent presets: 7 CLI harnesses and the API tool-loop harness](#8-agent-presets-7-cli-harnesses-and-the-api-tool-loop-harness)
9. [Host-authoritative stats collection and anti-cheating controls](#9-host-authoritative-stats-collection-and-anti-cheating-controls)
10. [Grading: correctness and query efficiency](#10-grading-correctness-and-query-efficiency)
11. [Scorer self-verification using `corpus/`](#11-scorer-self-verification-using-corpus)
12. [Artifacts, reports, and TypeScript repository layout](#12-artifacts-reports-and-typescript-repository-layout)

---

## 1. Purpose and evaluation questions

Existing text-to-SQL benchmarks mostly score single-shot LLM completions on set equality (`set(pred) == set(gold)`). That setup misses how coding agents actually explore schemas and write SQL, trusts self-reported CLI telemetry, hides false positives on tiny fixture tables, penalizes valid queries against buggy gold labels, and measures query runtime with noisy concurrent wall-clock timers.

This benchmark evaluates AI coding agents and model harnesses (Claude Code, Codex, Gemini CLI, Grok CLI, Pi, Antigravity/`agy`, Hermes, and API models such as Grok, Kimi K3, Gemini, Claude, and GPT) end to end on SQL authoring and optimization tasks, answering five concrete questions per run:

1. **How long does it take to come back with a query?** Host-measured monotonic time to final SQL, time to first exploratory SQL, turn count, and time split across LLM network wait, database execution, and local agent compute.
2. **How much does it cost?** Wire-verified uncached input, cache-read, cache-write, reasoning, and output tokens across every primary and auxiliary model call, priced deterministically into USD per query and USD per *verified-correct* query.
3. **Does the query return the correct results?** Type-aware, multiset-aware (duplicate-sensitive), tie-aware result comparison against verified reference SQL (including multi-gold alternatives).
4. **Is the query itself genuinely correct?** Disqualifying queries that pass on the seed database by coincidence or by hardcoding primary keys/constants inspected during live exploration.
5. **Is the query the most efficient?** Deterministic logical I/O work (8 KB buffer page touches via `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)`), warm in-engine execution time, and plan pathology flags, compared against both reference gold SQL and the best verified query produced by any evaluated agent (`pool_best`).

---

## 2. Scope boundaries

### In scope (v1)

- Single-statement, read-only analytical SQL (`SELECT` and `WITH ... SELECT`) running against **PostgreSQL 17** in v1, built behind a strict **`DialectAdapter` boundary** so future dialects (DuckDB, SQLite, MySQL, ClickHouse, Snowflake, BigQuery) plug in without touching core sandbox, gateway, harness, comparator, or reporting code.
- Four benchmark tracks composed from `corpus/`:
  - **Track 1 (`functional`):** Defog PostgreSQL edge cases and instruction-following tasks.
  - **Track 2 (`dirty_schema`):** Scrubbed BIRD Mini-Dev PostgreSQL tasks with external domain formulas.
  - **Track 3 (`warehouse`):** PostgresAir multi-million-row airline tasks sensitive to indexing and sargability.
  - **Track 4 (`optimize`):** High-scale PostgreSQL query rewrite and optimization tasks from `ParSEval` (TPC-DS, TPC-H, IMDB JOB) and `dbolympics` SF1 (6.1M rows across 251 tables).
- Two database access modes: **`live-db`** (read-only `SELECT` and `EXPLAIN` through the Host Task DB Gate) and **`schema-only`** (DDL and `COMMENT ON` metadata provided; Gate allows `EXPLAIN` without `ANALYZE` and blocks `SELECT` data reads).
- Execution inside **Docker Sandboxes (`sbx`)** microVMs, supporting both **`raw` harness mode** (zero skills, plugins, extensions, or MCP servers) and **`augmented` mode** (configurable, version-pinned bundles of skills, plugins, instructions, and MCP servers applied across harnesses).
- Day-one built-in presets for **7 CLI harnesses** (`claude-code`, `codex`, `gemini-cli`, `grok-cli`, `pi`, `agy`, `hermes`), a generic declarative CLI preset, and a built-in **TypeScript API tool-loop harness** (`grok`, `kimi-k3`, `gemini`, `claude`, `gpt`, and OpenRouter endpoints, plus `oneshot` mode).
- Out-of-band, **host-authoritative telemetry collection** via a Host LLM Metering Proxy and Host Task DB Gate so agents inside the sandbox cannot spoof token usage, models, timings, or query counts.

### Out of scope (v1)

- Multi-file dbt project refactoring (`ade-bench`, `data-eng-bench`), stateful DML/DDL migration benchmarks, and simulated human clarification loops (`BIRD-Interact`).
- Cloud-billed warehouses in v1 (BigQuery and Snowflake tasks in `Spider2`), deferred to future `DialectAdapter` implementations.
- Restricting tasks to `sqlws` v0.4.0's narrow SQL subset (`sqlws` can instead be tested as an augmentation skill/tool in `augmented` mode).

---

## 3. Multi-dialect database adapter architecture

PostgreSQL 17 is the only database shipped in v1, but zero PostgreSQL specifics (`pg` driver types, `libpg-query` AST nodes, `EXPLAIN (BUFFERS)` JSON keys, or Postgres system catalogs) are allowed in the core runner, sandbox, gateway, comparator, or report generator.

```text
┌─────────────────────────────────────────────────────────────────┐
│ Engine-Agnostic Core (sandbox, gateway, harnesses, grader, ui)  │
│  Operates only on: CanonicalTable, SqlAstInfo, SchemaCatalog,   │
│                    WorkMetrics, SyntheticInstance               │
└───────────────────────────────┬─────────────────────────────────┘
                                │ DialectAdapter interface
        ┌───────────────────────┼───────────────────────┐
        ▼                       ▼                       ▼
┌───────────────┐       ┌───────────────┐       ┌───────────────┐
│ postgres (v1) │       │ duckdb (fut.) │       │ sqlite (fut.) │
│ - Bun.SQL     │       │ - duckdb-neo  │       │ - Bun.SQL /   │
│ - libpg-query │       │ - duckdb AST  │       │   bun:sqlite  │
│ - BUFFERS     │       │ - EXPLAIN JSON│       │ - EXPLAIN QP  │
└───────────────┘       └───────────────┘       └───────────────┘
```

Adding a new SQL dialect later touches only one self-contained folder `src/dialects/<dialect>/` implementing `DialectAdapter`:

| Method | Responsibility | PostgreSQL 17 v1 implementation |
| :--- | :--- | :--- |
| `parseAndValidateSelect(sql)` | Reject multi-statement, DDL/DML, locking clauses (`FOR UPDATE`), and dangerous side-effect functions (`pg_read_file`, `dblink`, `pg_sleep`). Extract `SqlAstInfo` (tables, columns, top-level `ORDER BY` keys, literals, feature tags). | `libpg-query` (v18 WASM build of PostgreSQL's C parser; zero native compilation). |
| `introspectSchema(dbId)` | Emit normalized `SchemaCatalog` (DDL string, tables, columns, canonical types, comments, PK/FK/`NOT NULL` constraints). | `pg_catalog` introspection with deterministic formatting. |
| `executeReadOnly(dbId, sql, caps)` | Run query in read-only mode with deterministic session settings (`TimeZone='UTC'`), timeout, and row/byte caps; map wire values to precision-preserving `CanonicalValue` cells (`string` for arbitrary-precision decimals and int64). | `Bun.SQL` (`db.unsafe(sql).values()` + `result.columns` OIDs; `NUMERIC` and `INT8` returned as exact strings by default, never truncated to JS IEEE-754 `number`; connection GUCs `default_transaction_read_only='on'`, `statement_timeout`). |
| `explainOnly(dbId, sql)` | Validate syntax, catalog bindings, and plan shape for `schema-only` mode without returning table rows. | `EXPLAIN (FORMAT JSON)` inside a read-only transaction. |
| `profileEfficiency(dbId, sql, runs)` | Measure warm execution and return normalized `WorkMetrics { logicalWork, workUnit, execMs, diskSpill, planWarnings }`. | `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)` returning 8 KB `pages_touched` and internal `Execution Time`. |
| `evalOnSyntheticInstance(ddl, seed, sqls)` | Execute gold and candidate queries on small synthetic row sets inside an isolated ephemeral schema/transaction and roll back. | `BEGIN`, `CREATE TEMP` / ephemeral schema `bench_fuzz_<id>`, `INSERT`, `SELECT`, `ROLLBACK`. |

---

## 4. What is in `corpus/` and how we compose the 4 tracks

An audit of the 26 repositories in `corpus/` (passed into `sqlbench prepare --corpus-dir <path>`, defaulting to `../corpus` when present) showed two critical facts:

1. Large database dumps were excluded from the shallow clones (except `defog-data` and `dbolympics`'s local Rust data generator), so `prepare` must script deterministic downloads/generators for larger databases.
2. Upstream evaluators in `corpus/` contain severe scoring bugs: BIRD `evaluation_ex.py` uses `set()` (ignoring duplicate rows, `ORDER BY`, and float tolerance); BIRD `evaluation_ves.py` runs 16 concurrent workers timing `conn.close()` and can exceed 100% or divide by zero; `timescale/text-to-sql-eval` ignores `ORDER BY` and drops column comments via a loop-indentation bug; `IBM/text2sql-eval-toolkit` stringifies numbers (`1 != 1.0`) and sorts values within rows (accepting swapped columns); and `niklaswretblad/the-effects-of-noise-in-text-to-SQL` documents 20% to 40% noisy/wrong gold SQL in raw BIRD domains.

We therefore ingest and scrub tasks from four complementary `corpus/` sources into one unified manifest and grade all four with our own engine.

| Track | Source in `corpus/` | Tasks (pre-scrub) | Hydration in `prepare` | What it tests |
| :--- | :--- | ---: | :--- | :--- |
| **1. `functional`** | `defog-ai/sql-eval` + `defog-ai/defog-data` | 314 NL-to-SQL tasks across 11 DBs | Load on-disk `defog_data/<db>/<db>.sql` (5 to 50 rows/table) | Multi-gold `{a,b}` and `;` alternatives, `NULL`/ratio traps, explicit user instructions, non-`public` schemas (`consumer_div`), identifier case folding. Excluded from runtime scoring; paired with synthetic counterexample checks. |
| **2. `dirty_schema`** | `IBM/text2sql-eval-toolkit` (`bird_mini_dev_postgres.json`) + patches from `niklaswretblad/the-effects-of-noise-in-text-to-SQL` | 500 NL-to-SQL tasks across 11 DBs | Fetch `MINIDEV_postgresql` (`birdsql/bird_mini_dev`), split into 11 isolated PG DBs (fixing upstream's shared-`public` table leak), attach all CSV column descriptions via `COMMENT ON` | Messy real-world schemas, external domain formulas (`evidence`), stratified difficulty (`simple`, `moderate`, `challenging`). Eligible for efficiency scoring when scanned tables exceed 1,000 rows. |
| **3. `warehouse`** | `timescale/text-to-sql-eval/datasets/postgres_air` | 99 NL-to-SQL tasks on `postgres_air` | Fetch `postgres_air_2024.sql.zip` (multi-million-row indexed airline DB) and apply catalog comments | NL-to-SQL at warehouse scale: non-sargable date predicates (`EXTRACT` vs range bounds), join order, redundant `DISTINCT`, and correlated subqueries create 10x to 1000x buffer and runtime gaps. |
| **4A. `optimize` (`parseval`)** | `sfu-db/ParSEval/example/postgres/GPT-5.4 (1).csv` + `schema/*_ri.sql` | Curated slow PG queries from 224 verified pairs (`tpcds`, `tpch`, `imdb_job`; speedups up to 960x) | Local deterministic DuckDB `dsdgen`/`dbgen` (SF1) exported to Parquet and loaded into `tpcds_ri`/`dss_ri` + scripted `imdb_job` CSV load | **SQL-to-SQL query optimization:** Agent receives a valid but slow baseline query on a multi-million-row DB and must return the fastest strictly equivalent PG17 query without breaking `NULL`, duplicate, or outer-join semantics. |
| **4B. `optimize` (`dbolympics`)** | `dbolympics/dbolympics` (`workload/` + `schema/ddl/postgres.sql`) | Heavy multi-join analytical queries from 409 `dbolympics` queries | Local Rust `./dbolympics generate --sf 1` (6.1M rows across 251 tables in seconds), loaded into PG17 (`C.UTF-8` locale) | **Enterprise multi-join optimization:** Rewriting heavy analytical queries across 251 tables verified against exact `dbolympics` SF1 reference CSVs and PK/FK constraints. |

---

## 5. Benchmark scrubbing, manifest, and profiles

### Automated `prepare` gates

1. **Upstream gold patching:** Apply corrected SQL/questions from `financial_corrected_sql.json` and quarantine items labeled `wrong gold` in `FLEX` and the noise study annotations.
2. **Execution & determinism gate:** Every gold query (and `dbolympics` reference CSV check) must execute cleanly on PostgreSQL 17 (`LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'`, `TimeZone = 'UTC'`) and have `ANALYZE` statistics frozen after data load.
3. **Non-empty output gate:** Exclude tasks whose gold query returns 0 rows on the seed database from `core` so broken empty queries cannot match `0 == 0`.
4. **Track 4 headroom gate:** For Track 4 (`optimize`), retain tasks whose baseline query touches at least 500 buffer pages or runs >= 25 ms warm on PostgreSQL 17, ensuring meaningful optimization headroom.

### Execution profiles

| Profile | Size | Composition | Target wall time (4 sandboxes) | Typical cost / agent |
| :--- | ---: | :--- | :--- | :--- |
| `smoke` | 20 tasks | 5 per track (Tracks 1 to 4) | 2 to 3 min | $0.15 to $1.00 |
| `core` | 180 tasks | 30 Track 1 + 70 Track 2 + 50 Track 3 + 30 Track 4; weighted 15% simple / 40% moderate / 45% hard across AST tags (`joins>=3`, `window`, `cte`, `null_trap`, `sargability`, `rewrite`) | 20 to 35 min | $3 to $15 |
| `full` | ~880 tasks | All validated tasks across Tracks 1 to 4 | 2 to 3.5 hr | $18 to $80 |

---

## 6. Docker Sandboxes (`sbx`) isolation architecture

In Docker 29+, the old `docker sandbox` subcommand was removed and replaced by **Docker Sandboxes (`sbx`, installed on this host at `/opt/homebrew/bin/sbx` v0.56.0)**. Using `sbx` instead of host `/tmp` directories gives us hypervisor-level microVM isolation, per-sandbox network egress policies, and built-in control over shared skills and MCP gateways.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Host Machine (TypeScript Benchmark Runner)                              │
│                                                                         │
│  ┌───────────────────────────────────────┐    ┌──────────────────────┐  │
│  │ Host Telemetry & DB Gateway           │    │ PostgreSQL 17 Docker │  │
│  │ 127.0.0.1:<PORT>                      │───►│ (unreachable from    │  │
│  │  • /llm/<trial_token>/<provider>/*    │    │  inside sbx VM)      │  │
│  │  • /db/<trial_token>/{query,submit}   │    └──────────────────────┘  │
│  │  • /mcp/<trial_token>/* (optional)    │                              │
│  └───────────────────▲───────────────────┘                              │
│                      │ host.docker.internal:<PORT>                      │
│                      │ (only host:port allowed by sbx network policy)   │
│  ┌───────────────────┴───────────────────────────────────────────────┐  │
│  │ sbx microVM (ephemeral per trial, NO host repo bind-mount)        │  │
│  │  • Created from local snapshot: sbx create --pull never -t ...    │  │
│  │    --skills=off --static-mcp=none                                 │  │
│  │  • /workspace/TASK.md   (copied via sbx cp before t_start)        │  │
│  │  • /usr/local/bin/sqlbench  (thin HTTP client -> /db/<token>/*)   │  │
│  │  • Agent CLI (claude | codex | gemini | grok | pi | agy | hermes) │  │
│  └───────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────┘
```

### Key `sbx` design choices

1. **No host workspace bind-mount:** Calling `sbx create` *without* a host `PATH` argument puts `/workspace` entirely inside the microVM's private root filesystem. The runner stages `TASK.md` (and any configured augmentation files) via `sbx cp` before `t_start`. Even under `--dangerously-skip-permissions`, `--yolo`, or `--always-approve`, the agent has zero filesystem path back to host directories or `corpus/`.
2. **Pre-baked local golden templates (`sbx template save` / v3 workload kits):** Before a benchmark suite starts, `sqlbench setup-sandboxes` builds and snapshots a local `sbx` template containing pinned versions of the agent CLIs, the tiny `sqlbench` gate helper binary, and our local proxy CA certificate. Each trial launches with `sbx create --pull never -t sqlbench-env:<hash> --skills=off --static-mcp=none` and is destroyed with `sbx rm` immediately after completion, preventing cross-trial state caching and auto-update jitter.
3. **Locked network egress via `host.docker.internal`:** Per Docker Sandboxes networking, services on the host are reached from inside `sbx` at `host.docker.internal:<PORT>` (translated by `sbx`'s host proxy to `localhost:<PORT>`). Per-sandbox `sbx policy` rules allow `localhost:<GATEWAY_PORT>` and deny direct internet egress to LLM provider domains and host database ports (`--deny-network`).

---

## 7. Raw vs. augmented harness modes (skills, plugins, MCP)

Every run executes under an explicit **`AugmentationProfile`** configured in `profiles.toml` and selected via `--augmentation <name>` (default: `raw`). Leaderboard entries are keyed by `<agent>@<augmentation>` (for example, `claude-code@raw` vs `claude-code@sqlws-skill`) so raw harness capability and skill/MCP uplift are never mixed.

### 7.1 `raw` mode (default baseline)

`raw` mode guarantees zero skills, zero plugins/extensions, zero MCP servers, zero user `AGENTS.md`/`CLAUDE.md` rules, and zero persistent memory across two independent layers:

1. **`sbx` container layer:** `sbx create --skills=off --static-mcp=none` disables Docker Sandboxes' shared host skills link and static MCP gateway, and `/home/agent` starts completely empty except for minimal proxy routing settings.
2. **Harness CLI flag & config-dir layer (defense in depth):**

| Preset | Binary | `raw` mode isolation flags and config overrides |
| :--- | :--- | :--- |
| `claude-code` | `claude` | `CLAUDE_CONFIG_DIR=/tmp/clean/.claude` + `claude -p --bare --strict-mcp-config --mcp-config '{"mcpServers":{}}' --output-format stream-json --verbose` (`--bare` disables hooks, plugins, skills, and user `CLAUDE.md`). |
| `codex` | `codex` | `CODEX_HOME=/tmp/clean/.codex` (minimal `config.toml` with `mcp_servers = {}`, empty `skills/`, no `AGENTS.md`) + `codex exec --json --skip-git-repo-check --full-auto`. |
| `gemini-cli` | `gemini` | `HOME=/tmp/clean` (`GEMINI_CLI_HOME=/tmp/clean`) with sterile `.gemini/settings.json` (`{"mcpServers":{},"contextFileName":[]}`) + `gemini -p --yolo --output-format stream-json`. |
| `grok-cli` | `grok` (xAI Grok Build CLI) | `GROK_HOME=/tmp/clean/.grok` (`config.toml` with `auto_update = false`, empty `[mcp_servers]`, empty `skills/` and `plugins/`) + `grok -p "<prompt>" --no-memory --no-auto-update --always-approve --output-format streaming-json`. |
| `pi` | `pi` | `PI_CODING_AGENT_DIR=/tmp/clean/.pi` + `pi -p --mode json --no-session --no-extensions --no-skills --no-mcp --no-prompt-templates --no-context-files`. |
| `agy` | `agy` | `HOME=/tmp/clean` + `agy -p --output-format stream-json --disable-slash-commands --dangerously-skip-permissions --settings '{"mcpServers":{},"plugins":[]}'`. |
| `hermes` | `hermes` | `HOME=/tmp/clean` (`HERMES_HOME=/tmp/clean/.hermes`) + `hermes -z "<prompt>" --ignore-user-config --ignore-rules --yolo`. |
| `api-agent` | Built-in TS loop | Only `run_sql` and `submit_sql` tools exposed; minimal neutral system prompt; zero skills or MCP servers. |

### 7.2 `augmented` mode (configurable skills, plugins, MCP, instructions)

An augmentation profile in `profiles.toml` declares a reproducible bundle:

```toml
[profiles.sqlws-verified]
description = "Provides sqlws binary, sqlws-schema skill, and PG query-tuning skill"
skills = ["../skills/pg-query-tuning", "~/.pi/agent/skills/sqlws-schema"]
instructions_file = "./augmentations/sql-guidelines.md"
extra_binaries = ["~/.cargo/bin/sqlws"]

[profiles.sqlws-verified.mcp_servers.pg_explain]
transport = "http"
url = "http://host.docker.internal:${GATEWAY_PORT}/mcp/${TRIAL_TOKEN}/pg_explain"

[profiles.sqlws-verified.plugins]
pi = ["./augmentations/pi-ext/sql-checker.ts"]
claude-code = ["./augmentations/claude-plugins/sql-checker"]
```

Before `t_start`, an `AugmentationMaterializer` stages the bundle inside the sandbox and translates it into every harness's native locations:

- **Skills (`SKILL.md` directories):** Copied to `.claude/skills/`, `.agents/skills/`, `$CODEX_HOME/skills/`, `.gemini/skills/`, `.grok/skills/`, passed via `--skill <dir>` to `pi` (keeping `--no-skills` discovery off so *only* declared skills load!), passed via `--skills` to `hermes`, and exposed in `api-agent` via `list_skills` + `read_skill(name)` tools so pure API models (`kimi-k3`, `grok` API) participate in apples-to-apples skill benchmarks.
- **MCP servers:** Written into each CLI's native MCP config file (`--mcp-config`, `config.toml`, `settings.json`, `mcp.json`) and connected via a native JSON-RPC 2.0 MCP client in `api-agent`. Any MCP server that touches the database or makes LLM calls routes through `/db/<trial_token>` and `/llm/<trial_token>` so its queries and tokens are metered identically.
- **Instructions & plugins:** Written to `CLAUDE.md` / `AGENTS.md` / `.gemini/GEMINI.md` (and appended to `api-agent` system prompt) plus per-harness plugin directories where declared.
- **Bundle digest:** The SHA-256 of every file in the bundle is recorded in `config.json`.

---

## 8. Agent presets: 7 CLI harnesses and the API tool-loop harness

All targets share one TypeScript interface: `AgentHarness.runTrial(ctx: TrialContext): Promise<HarnessExitInfo>`.

1. **7 first-class CLI presets:** `claude-code`, `codex`, `gemini-cli`, `grok-cli` (explicitly verifying xAI's `grok` Build CLI binary via `grok version` so it is not confused with the unaffiliated `grok-dev` npm package), `pi`, `agy`, and `hermes`.
2. **Declarative `cmd:<name>` adapter:** Allows adding any new CLI agent via `agents.toml` (`binary`, `args_template`, `raw_env`, `skill_dir`, `mcp_config_template`) without code edits.
3. **Built-in TypeScript `api-agent` (~140 LOC over native `fetch`):**
   - Runs a clean tool loop (`run_sql` and `submit_sql`, plus optional skill/MCP tools in `augmented` mode) against OpenAI Chat/Responses, Anthropic Messages, and Gemini endpoints.
   - Built-in model presets for **`grok`** (xAI API), **`kimi-k3`** (Moonshot / OpenRouter), **`gemini`**, **`claude`**, and **`gpt`**.
   - Running the same model through its native CLI (`grok-cli`, `claude-code`, `codex`, `gemini-cli`) and `api-agent` (plus `api-agent --max-turns 1` `oneshot`) directly isolates **model SQL ability** from **CLI harness latency and token overhead**.

---

## 9. Host-authoritative stats collection and anti-cheating controls

**Core invariant:** Nothing written inside the sandbox, printed by the agent, or reported by guest filesystem metadata is trusted for scoring or stats. Every primary stat (tokens, models, cost, latency, exploratory SQL count, and submitted SQL) is captured **on the Host** by the **Host Telemetry & DB Gateway** (`127.0.0.1:<PORT>`).

### 9.1 How each metric is collected out-of-band

1. **Token counts, model verification, and cost (`Host LLM Metering Proxy`):**
   - Each trial gets a random 128-bit token `trial_<id>`. The sandbox never receives real API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` stay in the Host Runner memory).
   - Inside the sandbox, provider base URLs point to `http://host.docker.internal:<PORT>/llm/<trial_token>/<provider>` (and `HTTPS_PROXY=http://host.docker.internal:<PORT>` with a pre-trusted ephemeral local CA intercepts any CLI that hardcodes HTTPS provider URLs).
   - The Host Proxy swaps `trial_<id>` for the real upstream key, forwards the request over TLS, tees the raw upstream JSON / SSE response stream on the host, and parses authoritative `usage` blocks (`input_tokens`, `cache_read_input_tokens` / `cached_tokens`, `cache_creation_input_tokens`, `reasoning_tokens`, `output_tokens`) and `response.model` directly from the provider's response:
     - **Captures hidden auxiliary calls:** Background fast-model calls (such as title generation, tool routing, context compaction, or spawned sub-agents) hit the same proxy and are recorded in `usage_by_model` and billed into `computed_cost_usd`.
     - **Prevents model spoofing / escalation:** Each trial config declares `allowed_models` (for example, primary `claude-sonnet-4-6` plus optional auxiliary Haiku). If a harness or user config attempts to call an unauthorized stronger model (such as Opus), the Host Proxy rejects the HTTP request with `403` and marks the trial tainted.
     - **Secondary cross-check:** The host also parses `cli_reported_usage` from the `sbx exec` stdout pipe (`stream-json`) and flags any >2% discrepancy for diagnostics, while always using wire-metered usage as the source of truth.
     - **Provenance stamp:** Every trial is stamped `stats_provenance: "wire_verified"` when 100% of LLM calls flowed through the Host Proxy. If an operator explicitly runs an OAuth binary that pins TLS certificates under `--allow-unproxied-oauth`, the trial is badged `cli_stream_unverified` and excluded from official wire-verified leaderboards.

2. **Wall-clock latency and timing (`Host Monotonic Clock` + `Trial Sealing`):**
   - All timestamps use the host's monotonic nanosecond clock (`Bun.nanoseconds()`).
   - Sandbox creation, `sbx cp` file staging, and augmentation setup finish **before** `t_start`, so container boot time is never charged to the agent.
   - `t_start` is recorded immediately before `sbx exec` starts the agent command.
   - `ttfs_ms` (Time to First SQL) is stamped when the Host DB Gate receives the trial's first `/db/<trial_token>/query` (or `/submit`) request.
   - `llm_network_ms` (sum of non-overlapping intervals with an active upstream LLM request on the Host Proxy) and `db_exec_ms` (sum of exploratory SQL execution times on the Host DB Gate) decompose `ttfq_ms` into LLM wait, DB wait, and local harness overhead.
   - **One-way Trial Sealing on Submit:** When the agent runs `sqlbench submit <file_or_sql>`, it sends `POST /db/<trial_token>/submit` to the Host Gate. That endpoint accepts **at most one** valid submission: it immediately stamps `t_submit` (`ttfq_ms = t_submit - t_start`) on the host clock, **revokes `<trial_token>`** on both the LLM Proxy and DB Gate so no further tokens or queries can execute, and terminates the sandbox. If an agent writes `/workspace/answer.sql` and exits without calling `sqlbench submit`, the host extracts `/workspace/answer.sql` after `sbx exec` exits and stamps `ttfq_ms = t_process_exit - t_start`. Guest clocks, guest file `mtime`, and CLI-reported `duration_ms` are ignored.

3. **Database exploration stats (`Host Task DB Gate`):**
   - PostgreSQL port `5432` is never exposed to the sandbox. The sandbox can only call `POST /db/<trial_token>/query`.
   - The Host Gate parses every exploratory statement with `DialectAdapter.parseAndValidateSelect`, enforces `READ ONLY` transactions, caps exploratory output at 50 rows / 16 KB, enforces a 30 s per-query timeout and 25-query trial budget, and logs every call (`t_offset_ms`, `sql`, `exec_ms`, `row_count`, `error`) on the host.

### 9.2 Anti-cheating threat matrix

| Cheating or measurement-corruption vector | Architectural control that blocks it |
| :--- | :--- |
| Grepping gold SQL or answers from `corpus/` on the host | `sbx` microVM runs with **no host repo bind-mount**; `corpus/` does not exist inside the VM filesystem. |
| Under-reporting tokens or omitting sub-agent / compaction calls | Sandbox egress is locked to the **Host LLM Metering Proxy**, which reads `usage` directly from upstream HTTPS responses on the host. |
| Calling a stronger model than declared (e.g. Opus in a Sonnet run) | Host LLM Proxy inspects request & response `model` fields against `allowed_models` and rejects unauthorized models with HTTP `403`. |
| Faking timestamps (`touch -d answer.sql` or fake stdout `duration_ms`) | Host uses `Bun.nanoseconds()` exclusively; `POST /submit` seals and revokes the trial token once on the host. |
| Submitting a dummy query early to stop the clock, then overwriting `answer.sql` | One-way Trial Sealing accepts only one submission, immediately revokes `trial_token`, and terminates the sandbox. |
| Running `CREATE INDEX`, `ANALYZE`, or `SET work_mem` to juice query speed | `DialectAdapter` AST gate permits only `SELECT`/`WITH`/`EXPLAIN`; Postgres role has `default_transaction_read_only = on` and zero DDL grants; final efficiency is profiled later in a separate serial `grade` pass. |
| Querying the answer interactively (`aid = 3`) and submitting `SELECT 'Alice'` or `WHERE aid IN (3, 7)` | Caught by **AST literal provenance check** (flagging unexplained literals/PKs absent from prompt/evidence/enums) + **synthetic/perturbed database counterexample check** (`verified_ex`). |
| Leaking user skills/MCPs into a `raw` run or caching notes across trials | Fresh `sbx` VM per trial (`--skills=off --static-mcp=none` + `--bare`/isolated home flags), destroyed with `sbx rm` after every trial. |

---

## 10. Grading: correctness and query efficiency

Agent generation (`run`) and grading (`grade`) are **decoupled**: `run` executes `N` isolated `sbx` sandboxes concurrently while LLM calls wait on remote APIs, whereas `grade` runs **serially (`concurrency = 1`)** against an otherwise idle PostgreSQL 17 container so `EXPLAIN (ANALYZE, BUFFERS)` measurements have zero cross-query contention.

### 10.1 Four-stage correctness funnel

1. **`submitted`:** Single read-only `SELECT`/`WITH` query parsed cleanly by `DialectAdapter`.
2. **`exec_valid`:** Executes on the target database within 30 s without syntax, catalog, or runtime errors.
3. **Result-set accuracy (`strict_ex` and `relaxed_ex`):**
   - **`strict_ex`:** Matches at least one verified gold query under:
     - **Multiset (bag) rows:** Duplicate row counts must match (catching join fan-out bugs).
     - **Whole-column alignment:** Same column count; columns match positionally or via one consistent column permutation across all rows (never sorting cells within individual rows).
     - **Tie-aware `ORDER BY`:** Enforced whenever gold has top-level `ORDER BY`, allowing arbitrary permutation among rows tied on the gold `ORDER BY` keys.
     - **Exact/tolerant typed cells:** `NULL == NULL` distinct from `0`/`""`/`NaN`; exact decimal/integer unification compared within `rtol = 1e-5, atol = 1e-6`; UTC-normalized timestamps; exact strings and booleans.
   - **`relaxed_ex` (diagnostic):** Allows extra predicted columns when every gold column maps injectively to a matching predicted column.
4. **Verified semantic correctness (`verified_ex`, primary accuracy headline):**
   Requires `strict_ex == 1` **plus**:
   - Passing the **AST anti-hardcoding audit** (must read base tables and introduce no unexplained primary-key/output literals; for Track 4 `optimize`, must also not return the unmodified baseline query text if equivalence holds trivially, though unmodified baseline is scored accurately on its baseline efficiency).
   - Passing the **Synthetic Counterexample Check** on eligible schemas (running gold and candidate SQL on constrained synthetic table instances respecting PK, FK, `NOT NULL`, and query filter constants, plus auditing against `ParSEval` counterexample probes). Queries with `strict_ex == 1` that fail synthetic equivalence are classified **`coincidental_fp`**.

### 10.2 Query efficiency scoring (Tracks 2, 3, and 4; gated on `verified_ex == 1`)

For every `verified_ex == 1` query on an `efficiency_eligible` task, `DialectAdapter.profileEfficiency` performs 1 warm-up run followed by 5 measured runs of `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)`:

- **`pages_touched` (primary deterministic logical work):** `shared_hit_blocks + shared_read_blocks + temp_read_blocks + temp_written_blocks` (100% deterministic across host CPU load).
- **`exec_ms` (warm engine execution time):** Median internal PostgreSQL `Execution Time` across the 5 warm runs.
- **`plan_warnings`:** `disk_spill` (`temp_* > 0`), external sort, multi-batch hash spill, Cartesian nested loop.

Each task $i$ compares against two references:

- **`gold_work[i]`:** Fastest verified reference/baseline SQL on task $i$ (for Track 4 `optimize`, both `baseline_orig_work[i]` to measure speedup achieved and `reference_fast_work[i]` where available).
- **`best_work[i]` (`pool_best`):** `min(gold_work[i], all verified_ex == 1 agent submissions on task i)`.

Three survivorship-bias-free efficiency rollups:

1. **`most_efficient_rate` (%):** Share of all eligible tasks where the agent is `verified_ex == 1` and within `1.05x` of `best_pages[i]` (and within `max(1.10x, +0.5 ms)` of `best_exec_ms[i]`).
2. **`buffer_efficiency_score` and `time_efficiency_score` (0 to 100 across all eligible tasks):**
   - `0` when `verified_ex == 0`
   - `100 * sqrt(best_work[i] / agent_work[i])` when `verified_ex == 1` (floored at `1 page` and `0.1 ms`), bounded strictly in `[0, 100]`.
3. **`track4_median_speedup` & `pairwise_work_ratio`:** On Track 4 `optimize`, geometric mean and median page-reduction / runtime speedup over `original_sql` (charging `1.0x` / unsuccessful if incorrect, alongside conditional speedup on solved tasks), plus head-to-head geometric mean ratios on shared solved intersections across every pair of agents.

---

## 11. Scorer self-verification using `corpus/`

Before running paid agent suites, `bun run bench verify-scorer` validates our TypeScript comparator and counterexample engine offline against three labeled datasets already in `corpus/`:

1. **`FLEX` (`200` expert-judged BIRD FP/FN pairs):** Asserts high agreement with 3-expert consensus on `fp.jsonl` and `fn.jsonl`.
2. **`sqleq` (`865` PostgreSQL equivalence pairs):** Verifies zero unsound refutations on the 290 proven-equivalent pairs and measures counterexample recall on the 575 non-equivalent pairs.
3. **`ParSEval` (`280` PG16 rewrite pairs: `224` equivalent, `56` broken):** Verifies our grader catches the 56 non-equivalent GPT-5.4 rewrites without false-rejecting the 224 equivalent rewrites.

---

## 12. Artifacts, reports, and TypeScript repository layout

### Run artifacts & leaderboard views

Each run writes `runs/<timestamp>-<profile>-<augmentation>/`:

- `config.json`: manifest SHA-256, augmentation bundle SHA-256, `sbx` version + template image digest, CLI binary versions, Postgres GUC settings, and `pricing.toml` SHA-256.
- `trials.jsonl`: wire-metered `usage_by_model`, `cli_reported_usage`, `stats_provenance`, host monotonic timings (`ttfq_ms`, `ttfs_ms`, `llm_network_ms`, `db_exec_ms`), full DB Gate SQL trajectory, and sealed `submitted_sql`.
- `grades.jsonl`: correctness funnel flags, error taxonomy, synthetic counterexample witness (when refuted), `pages_touched`, `exec_ms`, `plan_warnings`, and `vs_gold` / `vs_best` / `vs_baseline` ratios.
- `report.md` and self-contained `report.html`:
  - **Main Leaderboard** (`<agent>@<augmentation>`): `Verified EX %`, `Strict EX %`, `Coincidental FP %`, `Buffer Eff (0-100)`, `Time Eff (0-100)`, `Most-Efficient %`, `Track 4 Geomean Speedup`, `Median TTFQ (s)`, `Mean Cost ($)`, `Cost / Verified Query ($)`, `Provenance`.
  - **Raw vs. Augmented Delta Table:** Side-by-side gain/cost of skills, plugins, and MCP bundles per agent.
  - **CLI Harness vs. Raw Model (`api-agent` / `oneshot`) Delta Table:** Isolating harness overhead vs. model IQ.

### Self-contained TypeScript + Bun repository layout (`bench/`)

`bench/` is an independent, self-contained repository. Nothing in the benchmark lives outside `bench/`; external source datasets are read via `--corpus-dir <path>` during `prepare`.

- **Runtime & toolchain:** **Bun `v1.4.5`** (pinned in `mise.toml`, lockfile `bun.lock`), strict TypeScript 7 (`strict: true`, native ESM executed directly by Bun), `oxlint` (`--type-aware --type-check`), `knip`, and `scripts/policy.ts` gated by `just check`.
- **Zero-bloat dependency set:** Relying on Bun v1.4.5 built-ins (`Bun.SQL` for PostgreSQL wire queries with exact string decimals/int8 and positional `.values()` rows, `Bun.serve` for the Host Gateway, `Bun.spawn` for `sbx` and stdio MCP processes, `Bun.TOML.parse` for config files, `Bun.CryptoHasher` for SHA-256 digests, `Bun.nanoseconds()` for monotonic timing, `bun:test` for tests, `bun fmt` for formatting, and `bun build --compile` to produce a standalone Linux `sqlbench` gate-client binary for the `sbx` sandbox image) leaves **only one runtime npm package**:
  - `libpg-query` (v18 WASM build of PostgreSQL's official C parser, confined to `src/dialects/postgres/`).
  - `api-agent`'s optional MCP client uses a small native JSON-RPC 2.0 client (`initialize`, `tools/list`, `tools/call`) over `fetch` and `Bun.spawn`, avoiding external SDK bloat.

```text
bench/
├── AGENTS.md                        (mandatory architecture & anti-slop rules)
├── CLAUDE.md                        (imports AGENTS.md)
├── benchmark-scope.md               (this document)
├── benchmark-plan.md                (implementation plan, written next)
├── setup.sh                         (idempotent bootstrap + full just check)
├── justfile                         (fmt, lint, deadcode, policy, shell-lint, test, check)
├── mise.toml                        (pins bun = "1.4.5")
├── package.json
├── bun.lock
├── bunfig.toml
├── tsconfig.json
├── .oxlintrc.json
├── knip.json
├── docker-compose.yml               (pinned postgres:17 benchmark container)
├── agents.toml                      (7 CLI presets + api-agent presets + custom cmd)
├── profiles.toml                    (raw default + configurable skill/plugin/MCP bundles)
├── pricing.toml                     (versioned per-model input/cache/reasoning/output rates)
├── sandbox-kit/                     (sbx template setup + compiled Linux sqlbench gate client)
├── scripts/
│   └── policy.ts                    (mechanical DAG, comment, clock, env, and test-hygiene gate)
├── src/
│   ├── cli.ts                       (prepare | setup-sandboxes | verify-scorer | run | grade | report)
│   ├── config.ts                    (boundary parser for TOML, CLI args, --corpus-dir, and Bun.env)
│   ├── types.ts                     (CanonicalTable, WorkMetrics, TrialRecord, DialectAdapter)
│   ├── dialects/
│   │   ├── registry.ts              (1-line registration point for new SQL dialects)
│   │   └── postgres/                (Bun.SQL driver, libpg-query AST, BUFFERS profiler, synthetic runner)
│   ├── corpus/                      (ingesters & scrubbers for defog, bird-pg, postgres_air, track4)
│   ├── gateway/
│   │   ├── server.ts                (single host HTTP server for /llm, /db, and optional /mcp)
│   │   ├── llm-proxy.ts             (wire token metering, auth swap, model guard, HTTPS MITM CA)
│   │   └── db-gate.ts               (read-only query executor, caps, trajectory log, trial sealer)
│   ├── sandbox/
│   │   ├── sbx.ts               (sbx create/cp/exec/rm + per-sandbox network policy)
│   │   └── augmentation.ts          (maps raw | bundle skills/plugins/MCP into each harness)
│   ├── harnesses/
│   │   ├── cli-presets.ts           (claude-code, codex, gemini-cli, grok-cli, pi, agy, hermes, cmd)
│   │   └── api-agent.ts             (minimal fetch tool loop for Grok, Kimi K3, Gemini, Claude, GPT)
│   ├── grader/
│   │   ├── compare.ts               (engine-agnostic multiset, column-perm, tie-aware comparator)
│   │   ├── anti-cheat.ts            (AST literal provenance + synthetic counterexample fuzzing)
│   │   └── efficiency.ts            (serial profiler + pool_best & Track 4 speedup rollups)
│   └── report/                      (Markdown + single-file HTML leaderboard & delta tables)
└── test/                            (policy gate, FLEX/sqleq/ParSEval scorer verification, gateway tests)
```
