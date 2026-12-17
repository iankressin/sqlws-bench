# sqlbench

`sqlbench` is an end-to-end SQL agent benchmark written in TypeScript on Bun (`v1.4.5`). It evaluates AI coding agents and model harnesses on read-only PostgreSQL 17 query authoring and optimization inside isolated Docker Sandboxes (`sbx`) microVMs.

Single-shot text-to-SQL benchmarks typically grade one model completion with set equality (`set(pred) == set(gold)`). That setup misses how coding agents explore schemas interactively, trusts self-reported CLI telemetry, overlooks false positives on small seed tables, and measures query runtime under noisy concurrent load. `sqlbench` replaces that loop with host-authoritative wire metering, four-layer read-only database isolation, multiset and tie-aware comparison, AST anti-cheating audits, synthetic counterexample checks, and serial `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)` profiling.

## What It Measures

Every benchmark run answers five questions for each `(agent, augmentation)` cohort:

| Dimension | Primary Metrics | How It Is Collected |
| :--- | :--- | :--- |
| **Latency** | `ttfq_ms` (p50, p90), `ttfs_ms` (p50), `llm_network_ms`, `db_exec_ms`, turn count | Monotonic host clock (`Bun.nanoseconds()`). Sandbox creation and workspace staging finish before `t_start`, so host setup is never charged to the agent. `llm_network_ms` computes the non-overlapping union of in-flight LLM request intervals. |
| **Cost & Provenance** | USD per query, USD per verified query, 6 disjoint token buckets per model | Host LLM proxy tees every response stream and meters `input`, `cache_read`, `cache_write`, `cache_write_1h`, `reasoning`, and `output` tokens per model, priced from `pricing.toml`. Unpriced models withhold cohort cost rather than counting `$0`. |
| **Result Correctness** | `submitted`, `exec_valid`, `strict_ex`, `relaxed_ex` (diagnostic) | Type-aware multiset comparator over canonical cell values (duplicate-sensitive, permutation-aware, `ORDER BY` tie-group aware, multi-gold aware). |
| **Semantic Correctness** | `verified_ex` (headline leaderboard rank), `coincidental_fp` rate | `strict_ex` followed by an AST anti-cheating audit and bounded synthetic counterexample generation in an isolated schema replica (`bench_synth_<dbId>`). |
| **Query Efficiency** | `logicalWork` (8 KB buffer pages), median `exec_ms`, `bufferScore`, `timeScore`, `most_efficient_rate`, `beats_gold_rate`, Track 4 speedup, pairwise work ratios | Serial (`concurrency = 1`) profiling on an idle PostgreSQL 17 instance: 1 warm-up run + 5 measured runs of `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)`, only for `verified_ex` submissions on efficiency-eligible tasks. |

### Correctness & Efficiency Funnel

Each trial advances through a strict grading funnel. A submission earns `verified_ex` only if it parses, executes within caps, matches a reference query under `strict_ex`, passes the AST audit, and survives synthetic counterexample testing.

```mermaid
flowchart TD
    Start["Trial Record (trials.jsonl)"] --> TaintCheck{"Gateway taint<br/>recorded?"}
    TaintCheck -- "Yes (blocked_egress /<br/>unauthorized_model)" --> Tainted["Graded for diagnostics,<br/>charged as failure in reports,<br/>excluded from efficiency pools"]
    TaintCheck -- "No" --> Sub{"Submission present<br/>and parses as<br/>single SELECT?"}
    Sub -- "Missing / invalid" --> StageNone["stage: none<br/>(no_submission | parse_rejected)"]
    Sub -- "Valid AST" --> Exec{"Executes on<br/>PostgreSQL 17<br/>within 30s / 100k rows / 64 MiB?"}
    Exec -- "Error / cap / timeout" --> StageSub["stage: submitted<br/>(exec_error | timeout)"]
    Exec -- "CanonicalTable" --> Cmp{"Multiset, column, tie,<br/>and value match<br/>against best gold?"}
    Cmp -- "Mismatch" --> StageExec["stage: exec_valid<br/>(row_count | duplicate_rows | column |<br/>order | value mismatch; records relaxedEx)"]
    Cmp -- "Strict match" --> Audit{"AST anti-cheat audit<br/>(env reads, base tables,<br/>unchanged baseline, literals)"}
    Audit -- "Violation" --> StageStrictA["stage: strict_ex<br/>(environment_read | no_base_table |<br/>baseline_unchanged | hardcoded_literal)"]
    Audit -- "Clean" --> Synth{"Synthetic counterexample<br/>probes in rolled-back<br/>bench_synth_{dbId}"}
    Synth -- "Counterexample found" --> StageStrictFP["stage: strict_ex<br/>(coincidental_fp + witness)"]
    Synth -- "No checkable instance" --> StageStrictUnk["stage: strict_ex<br/>(unchecked)"]
    Synth -- "Survived >= 1 probe" --> Verified["stage: verified_ex"]
    Verified --> EffCheck{"Task efficiency-eligible<br/>(Tracks 2 to 4)?"}
    EffCheck -- "No" --> EffInel["efficiency: ineligible"]
    EffCheck -- "Yes" --> Profile["Serial EXPLAIN (ANALYZE, BUFFERS, WAL)<br/>1 warm-up + 5 measured runs<br/>Score vs pool_best and gold"]
```

### Comparison & Efficiency Scoring Rules

- **Cell equivalence:** `NULL` never equals `0`, `""`, or `NaN`. Timestamps normalize to UTC epoch microseconds using a `BigInt` civil-date conversion that handles BC dates and years outside JavaScript `Date` bounds. Floating-point values match within `rtol = 1e-5` and `atol = 1e-6`. Exact decimals compare across scales using PostgreSQL's 16-significant-digit division rule. JSON numbers canonicalize from source text, intervals justify to one spelling, and `bpchar` trailing spaces trim.
- **Row and column matching:** Rows compare as a multiset so duplicate multiplicity counts. Exact row keys cancel first before sorted remainder matching, avoiding quadratic scans. Columns match positionally or through one consistent permutation across all rows, pruned over matching column bags within a row-comparison budget (`max(250_000, 15 * rows)`). `ORDER BY` ties may appear in any order within each tie group; sort keys absent from the projection lock row order. `relaxed_ex` permits extra predicted columns for diagnostic analysis only.
- **Efficiency scoring:** `logicalWork` sums the root plan node's `shared hit + shared read + temp read + temp written` 8 KB pages (median across 5 runs). Plan warnings flag `external_sort`, `multi_batch_hash`, `cartesian_nested_loop`, and disk spills. Against `pool_best` (the best of reference gold, untainted verified submissions in the run, and `--compare-runs` peers):
  - `bufferScore = 100 * sqrt(poolBestLogicalWork / ownLogicalWork)` (1-page floor; failed or unverified eligible trials score `0`).
  - `timeScore = 100 * sqrt(poolBestExecMs / ownExecMs)` (0.1 ms floor; failed or unverified eligible trials score `0`).
  - `mostEfficient` requires logical work within `1.05x` of `pool_best` and execution time within `max(1.10x, +0.5 ms)` of `pool_best`.
  - Track 4 computes geometric-mean speedup against the unoptimized baseline (failed trials count as `1.0x`), plus a head-to-head pairwise work-ratio grid across entries.
- **Provenance separation:** Runs where every LLM call passed through the host proxy receive `wire_verified` and appear on the main leaderboard. Runs launched with `--allow-unproxied-oauth` are tagged `cli_stream_unverified` and segregated into an unverified table.

## How It Works

The benchmark runs as a six-stage CLI pipeline backed by immutable run artifacts.

1. **`prepare`**: Reads upstream benchmark datasets from `--corpus-dir` (treated as read-only input) and SHA-256-pinned downloads, builds each PostgreSQL database through a per-database non-superuser role, validates every gold query, quarantines broken tasks, and writes a sorted, deterministically profiled manifest to `data/tasks.jsonl` with a SHA-256 digest.
2. **`setup-sandboxes`**: Generates or loads the host MITM gateway CA, cross-compiles `src/cli.ts` into a standalone Linux `sqlbench` gate binary for the Docker host architecture, and builds the offline `sqlbench-agents:v1` sandbox template containing all 7 agent CLIs and the trusted gateway CA certificate.
3. **`verify-scorer`**: Tests the grader itself against labeled equivalence and non-equivalence corpora (`FLEX`, `sqleq`, `ParSEval`). Exits with status `1` if any proven equivalent pair in `sqleq` is refuted.
4. **`run`**: Starts the Host Gateway, snapshots harness versions, `sbx` template metadata, PostgreSQL settings, pricing digest, and manifest digest into `runs/<run-id>/config.json`, copies `tasks.jsonl`, and executes `(task, agent)` trials up to `--concurrency`. Each trial appends one `TrialRecord` to `trials.jsonl` and tears down its sandbox. Passing `--resume <run-dir>` validates an identical config snapshot and skips completed `(agent, augmentation, taskId)` keys.
5. **`grade`**: Runs strictly serially (`concurrency = 1`) against PostgreSQL 17. Evaluates correctness, synthetic counterexamples, and `EXPLAIN` efficiency profiles, appending per-task results to `grades.jsonl` (resumable per task). Passing `--compare-runs` pools verified work across multiple runs that share the same manifest digest.
6. **`report`**: Joins `trials.jsonl` and `grades.jsonl` one-to-one, applies taint charging, computes leaderboards, raw-vs-augmented deltas, CLI-vs-API deltas, breakdowns by track/difficulty/SQL feature tag/error category, and head-to-head work ratios, then writes `report.md` and `report.html`.

### Trial Execution & Sealing Sequence

Inside a sandbox, the agent sees `TASK.md`, optional augmentation files, and the compiled `sqlbench` CLI (`sqlbench query`, `sqlbench explain`, `sqlbench submit`). Every database call and every LLM API call routes through the Host Gateway.

```mermaid
sequenceDiagram
    autonumber
    participant Runner as Host Trial Runner
    participant SBX as sbx MicroVM (Agent CLI)
    participant GW as Host Gateway (TCP/TLS + Proxy + Gate)
    participant LLM as Upstream LLM API
    participant PG as PostgreSQL 17 (bench_ro)

    Runner->>SBX: Create fresh microVM (--pull=never, deny-all network)
    Runner->>SBX: Allow only localhost:{gateway_port} + proveIsolation()
    Runner->>SBX: Stage TASK.md, augmentation bundle, sentinel trial_{hex} keys
    Runner->>GW: registerTrial(token, dbId, allowedModels, budget) [starts clock]
    Runner->>SBX: Execute agent CLI

    loop Iterative exploration and authoring
        SBX->>GW: HTTPS CONNECT or HTTP LLM call with trial_{hex} sentinel
        GW->>GW: Strip hosted tools, check allowedModels and remote URLs, swap real key
        GW->>LLM: Forward request (redirect: manual, stripped account headers)
        LLM-->>GW: Stream SSE or JSON response
        GW-->>SBX: Tee raw bytes via TransformStream (no full-body buffering)
        GW->>GW: Incrementally parse 6 token buckets and clip network intervals

        SBX->>GW: sqlbench query/explain (POST /db/{token}/query or /explain)
        GW->>GW: Reserve budget slot, parse and validate read-only SELECT AST
        GW->>PG: BEGIN READ ONLY + server byte guard + adaptive FETCH (30s / 50 rows / 16 KiB)
        PG-->>GW: Raw text rows + column metadata
        GW-->>SBX: Tabular result + queriesRemaining
    end

    SBX->>GW: sqlbench submit (POST /db/{token}/submit)
    GW->>GW: Parse single SELECT, synchronously revoke token, record sealed SQL
    GW-->>SBX: 200 OK (sealedAtNs)
    GW-->>Runner: onSealed() aborts harness process

    Note over SBX,GW: Concurrent or post-seal DB/LLM calls return 409 trial_sealed.<br/>Usage and intervals clip at sealedAtNs.

    Runner->>SBX: Extract /workspace/answer.sql (fallback) and optional sqlws log
    Runner->>GW: finalizeTrial(token, exit) returns TrialLedger
    Runner->>SBX: Destroy microVM
```

## Architecture

### System & Network Isolation Topology

Sandboxes have no host bind mounts and run under a `deny-all` network policy with explicit blocks on every LLM provider domain plus `localhost` and `host.docker.internal` on PostgreSQL ports `5432` and `54317`. Only `localhost:<gateway_port>` is permitted.

```mermaid
flowchart TB
    subgraph VM["Docker Sandbox MicroVM (sbx, sqlbench-agents:v1)"]
        Agent["Agent CLI<br/>(claude, codex, gemini, grok, pi, agy, hermes, cmd)"]
        GateBin["Compiled sqlbench Gate Binary<br/>(no DB driver, no libpg-query WASM)"]
        Work["/workspace (TASK.md, answer.sql, schema.toml)<br/>/tmp/clean (isolated HOME, extra binaries, skills)"]
        Agent --> GateBin
        Agent --> Work
    end

    subgraph Host["Host Process (Bun v1.4.5)"]
        subgraph Gateway["Host Gateway (127.0.0.1:{ephemeral_port})"]
            Front["Node net TCP Front<br/>(sniffs HTTP vs HTTPS CONNECT)"]
            Reject["403 Forbidden + taint<br/>(blocked_egress)"]
            TLS["Loopback TLS Server<br/>(ephemeral leaf cert signed by cached MITM CA)"]
            Plain["Loopback Plain HTTP Server"]
            LlmProxy["LLM Metering Proxy<br/>(auth swap, model pin, hosted-tool strip,<br/>remote-URL guard, SSE TransformStream tee)"]
            DbGate["Task DB Gate<br/>(budget, AST guard, one-way seal)"]

            Front -- "CONNECT allowlisted provider" --> TLS --> LlmProxy
            Front -- "CONNECT other host" --> Reject
            Front -- "Plain HTTP" --> Plain
            Plain -- "/llm/{token}/{provider}/*" --> LlmProxy
            Plain -- "/db/{token}/query|explain|submit" --> DbGate
        end

        ApiAgent["Built-in api-agent Loop<br/>(in-process host harness)"]
        Dialect["DialectAdapter (src/dialects/postgres)<br/>Bun.SQL + libpg-query WASM"]
        Grader["Serial Grader and Reporter<br/>(compare, AST audit, counterexample, EXPLAIN)"]

        ApiAgent --> Plain
        DbGate --> Dialect
        Grader --> Dialect
    end

    subgraph External["External and Local Services"]
        Providers["Upstream LLM Providers<br/>(Anthropic, OpenAI, xAI, Gemini, Moonshot, OpenRouter)"]
        PG["PostgreSQL 17 (127.0.0.1:54317)<br/>Task DBs (bench_ro) + bench_synth_{dbId} replicas"]
    end

    Agent -- "HTTPS_PROXY and provider base URLs<br/>(sentinel trial_{hex} token)" --> Front
    GateBin -- "HTTP POST /db/{token}/*" --> Front
    LlmProxy -- "Real API key / OAuth token<br/>(manual redirects)" --> Providers
    Dialect -- "Read-only session pools /<br/>rolled-back synth txns" --> PG
```

### Source Layer Dependency DAG

`src/` enforces a strict one-way import DAG checked mechanically on every `just policy` run (`scripts/policy.ts`). Zero PostgreSQL specifics (`Bun.SQL`, `libpg-query`, `EXPLAIN (BUFFERS)` JSON keys, or system catalog SQL) may cross outside `src/dialects/postgres/`. Arrows below point from importer to dependency:

```mermaid
flowchart TB
    CLI["src/cli.ts<br/>Thin CLI dispatcher"]

    Config["src/config.ts and config/host-env.ts<br/>TOML, CLI arg, and env validation"]
    Corpus["src/corpus/<br/>Track 1-4 ingestion, dump gate,<br/>manifest compiler, scorer-case loader"]
    GW["src/gateway/<br/>TCP/TLS front, MITM CA, LLM proxy,<br/>SSE usage parser, Task DB Gate"]
    Grader["src/grader/<br/>Multiset comparator, AST audit,<br/>counterexamples, EXPLAIN rollups"]
    Harness["src/harnesses/<br/>7 CLI presets, custom cmd, api-agent loop,<br/>trial runner, CLI stream readers"]
    SBX["src/sandbox/<br/>sbx lifecycle, augmentation materializer,<br/>in-sandbox gate client"]
    Report["src/report/<br/>Pure stats, taint accounting,<br/>Markdown and HTML tables"]
    Reg["src/dialects/registry.ts<br/>Maps DialectId to DialectAdapter"]
    PG["src/dialects/postgres/<br/>Bun.SQL driver, byte guard, libpg-query parser,<br/>EXPLAIN profiler, synthetic replica runner"]
    Types["src/types/<br/>Branded IDs, CanonicalTable, SqlAstInfo,<br/>SchemaCatalog, WorkMetrics, DialectAdapter, TrialRecord"]

    CLI --> Config
    CLI --> Corpus
    CLI --> GW
    CLI --> Grader
    CLI --> Harness
    CLI --> SBX
    CLI --> Report
    CLI -.->|"lazy import (omitted in gate binary)"| Reg

    Harness --> SBX
    Reg --> PG

    Config --> Types
    Corpus --> Types
    GW --> Types
    Grader --> Types
    Harness --> Types
    SBX --> Types
    Report --> Types
    Reg --> Types
    PG --> Types
```

Two architectural details follow directly from this layout:

1. **Multi-dialect boundary:** Core modules operate only on engine-agnostic types (`CanonicalTable`, `SqlAstInfo`, `SchemaCatalog`, `WorkMetrics`, `SyntheticInstance`). Adding another engine such as DuckDB or SQLite requires implementing `DialectAdapter` in a new `src/dialects/<name>/` folder and registering it in `src/dialects/registry.ts`.
2. **Thin compiled gate binary:** Because `src/cli.ts` lazy-imports `src/dialects/registry.ts` only for host commands and `src/sandbox/gate-client.ts` depends solely on `src/types/`, compiling `src/cli.ts` with `bun build --compile` produces a self-contained in-sandbox `sqlbench` client without shipping database drivers or parser WASM into the container.

### Repository Layout

```text
src/
  types/             Contracts, branded IDs, canonical values, JSON/JSONL artifact codecs
  config.ts          Strict TOML and CLI flag parsing (rejects unknown keys)
  config/            Host env parsing and credential policy
  dialects/          DialectRegistry and PostgreSQL 17 implementation (driver, parser, profiler, synthetic)
  corpus/            Track 1-4 loaders, streaming SQL dump gate, scorer dataset readers
  gateway/           TCP/TLS front, MITM CA, LLM wire proxy, hosted-tool & remote-content guards, DB gate
  sandbox/           sbx microVM runner, augmentation bundle materializer, gate client
  harnesses/         7 CLI presets, generic cmd preset, host api-agent loop, trial orchestrator
  grader/            Multiset/tie comparator, AST anti-cheat audit, synthetic counterexamples, efficiency
  report/            Pure report statistics, taint accounting, Markdown and HTML renderers
  cli.ts             Host CLI dispatcher and in-sandbox gate entry point
sandbox-kit/         Golden sandbox Dockerfile, template builder, Linux arm64 pins
augmentations/       Shipped augmentation assets (sqlws checker wrapper and instructions)
infra/               PostgreSQL 17 role initialization and template1 lockdown SQL
scripts/             Architectural policy linter (policy.ts) and sqlws coverage probe
test/                Unit, policy, scorer-corpus, and Docker postgres:17 integration tests
```

## Tracks, Profiles, Harnesses & Augmentations

### Benchmark Tracks

`prepare` assembles four tracks from external read-only corpora (`--corpus-dir`, defaulting to `../corpus`):

| Track | ID | Upstream Sources | Focus | Efficiency Eligible | Core / Smoke Quota |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Track 1 | `functional` | Defog `sql-eval` | PostgreSQL edge cases, multi-gold alternatives, `{a, b}` column subset expansion | Never | 30 / 5 |
| Track 2 | `dirty_schema` | BIRD Mini-Dev PostgreSQL (`IBM/text2sql-eval-toolkit`) | Messy schemas and domain formulas, scrubbed with noise-study fixes and FLEX quarantines | Gold reading tables > 1,000 rows | 70 / 5 |
| Track 3 | `warehouse` | `postgres_air` (`timescale/text-to-sql-eval`) | Multi-million-row airline queries sensitive to indexing and sargability | Always | 50 / 5 |
| Track 4 | `optimize` | `ParSEval` (TPC-H, TPC-DS, IMDB JOB) and `dbolympics` SF1 | Query rewrites gated for optimization headroom (baseline >= 500 buffer pages or >= 25 ms) | Always | 30 / 5 |

- **Profiles:** `smoke` picks 20 tasks (5 per track from `core`). `core` picks 180 non-empty-gold tasks stratified 15% simple / 40% moderate / 45% hard, dealt round-robin across SQL feature tags in `sha256(id)` order. `full` includes every prepared task that passes validation.
- **Database Access Modes:** `live-db` allows exploratory `query`, `explain`, and `submit` through the Task DB Gate. `schema-only` embeds DDL in `TASK.md`, permits `explain` without `ANALYZE`, and rejects `query` with `403 mode_forbidden`.

### Agent Harnesses & Providers

`agents.toml` ships three harness kinds across six providers (`anthropic`, `openai`, `xai`, `gemini`, `moonshot`, `openrouter`):

- **7 built-in CLI harnesses (`kind = "cli"`):** `claude-code`, `codex`, `gemini-cli`, `grok-cli`, `pi`, `agy`, and `hermes`, all invoked non-interactively inside `sbx` microVMs with pinned versions checked before each run.
- **Built-in TypeScript API tool loop (`kind = "api-agent"`):** Runs on the host against the gateway across four wire codecs (`anthropic-messages`, `openai-chat`, `openai-responses`, `gemini`) with `run_sql`, `submit_sql`, and skill tools. Setting `max_turns = 1` creates a `oneshot` baseline with `submit_sql` only and embedded DDL.
- **Custom CLI template (`kind = "cmd"`):** Declarative preset for running any other binary inside the sandbox via `args_template` placeholders (`{prompt}`, `{model}`, `{llm_base_url}`).

### Raw vs. Augmented Profiles

`profiles.toml` controls what gets staged into each trial's isolated `HOME=/tmp/clean` and `/workspace`:

- **`raw`:** Baseline control. The config parser rejects every key other than `description`. Sandboxes start with `--skills=off --static-mcp=none` and clean per-harness flags (`--bare` for Claude Code, `--no-session --no-extensions --no-skills` for Pi, `--no-memory` for Grok CLI, `--ignore-user-config --ignore-rules` for Hermes, and so on).
- **Augmented profiles:** Can stage skills, an instructions file, harness-specific plugins, extra executables (placed in `/tmp/clean/bin`, prepended to `PATH`), stdio MCP servers (with `${GATEWAY_PORT}` and `${TRIAL_TOKEN}` substitution), and per-database `schema.toml` files via `sqlws_schemas`. The materializer refuses symlinks and out-of-root paths and computes a host-independent SHA-256 bundle digest recorded in `config.json`.
- **Shipped profiles:** `raw`, `sqlws` (stages the `sqlws` checker wrapper/binary, per-database `/workspace/schema.toml`, and usage instructions), and `schema-toml` (control profile staging the exact same `schema.toml` without the checker).

## Notable Engineering & Anti-Cheating Details

- **Sentinel credential swap and egress verification:** Sandboxes never hold real provider API keys. Every provider key variable receives the trial's 128-bit `trial_<hex>` token. The Host Gateway swaps in the real credential on the host, strips account-scoping headers (`openai-organization`, `openai-project`, `anthropic-workspace-id`, `x-goog-user-project`, `cookie`) and `?key=` query strings, disables automatic redirects (`redirect: "manual"`), and forwards only allowlisted response headers. Before every trial starts, `proveIsolation` runs `sbx policy check network` to confirm that the gateway is allowed while provider domains, `example.com`, `api.groq.com`, and database ports `5432`/`54317` are denied.
- **Host-side LLM policy enforcement:** The LLM proxy pins models to the preset's `allowed_models` list (after stripping dated snapshot suffixes), checks path/body/response consistency, and forwards a re-serialized JSON object so duplicate JSON keys cannot smuggle a second model. It strips provider-hosted tools (web search, code execution, remote `mcp_servers`, containers, OpenRouter plugins), rejects requests containing URLs that a provider would fetch server-side (`blocked_egress`), blocks asynchronous/deferred completion fields (`background`, `deferred`) and OpenRouter fallback routing, and keeps `service_tier`/`speed`/`inference_geo` on standard values.
- **Streaming SSE metering without full-body buffering:** Responses pass through a `TransformStream` tee so bytes stream immediately to the agent while a parallel parser extracts token usage across Anthropic, OpenAI/xAI/Moonshot/OpenRouter, and Gemini formats (handling split `message_start`/`message_delta` events and detecting whether reasoning tokens sit inside or outside completion tokens from `total_tokens`). For OpenAI-compatible streaming requests missing `stream_options.include_usage`, the proxy injects it upstream and strips the synthetic usage-only chunk before forwarding to the client.
- **One-way atomic trial sealing and taint accounting:** Submitting a query validates a single `SELECT` and executes synchronous token revocation before any `await`, guaranteeing that concurrent `submit` calls yield exactly one winner. Subsequent DB and LLM calls return `409 trial_sealed`, and in-flight results or usage after the seal timestamp are dropped. Rule violations (`blocked_egress`, `unauthorized_model`) taint the trial; reports still grade tainted trials for inspection, but charge every tainted trial as a failure across all rates and exclude it from efficiency pools.
- **Four-layer read-only database containment:** Every exploratory query passes through: (1) an unprivileged `bench_ro` role holding only `USAGE` and `SELECT` with `pg_stat_get_activity` and `pg_stat_get_backend_*` revoked, (2) session `default_transaction_read_only = on`, (3) an explicit `BEGIN READ ONLY` transaction, and (4) pre-execution `libpg-query` AST validation allowing only a single `SELECT` and rejecting `SELECT INTO`, `FOR UPDATE`, `pg_sleep`, file/large-object functions, `dblink`, `set_config`, advisory locks, XML exports, `ts_stat`/`ts_rewrite`, and backend/statistics functions.
- **Server-side PostgreSQL byte guard and adaptive cursor `FETCH`:** Exploratory queries cap at 30 seconds, 50 rows, and 16 KiB (grading caps at 30 seconds for submissions / 5 minutes for gold, 100,000 rows, and 64 MiB). To keep wide single rows from overflowing host memory before truncation, `src/dialects/postgres/byte-guard.ts` wraps the query in a cursor whose `WHERE` clause accumulates `octet_length(ROW(r.*)::text)` into a custom PostgreSQL GUC named with a per-query random marker and throws a tagged cast error the instant the byte limit is crossed (`OFFSET 0` prevents planner folding). The driver starts with an 8-row `FETCH`, sizes subsequent batches from the widest row observed so far, updates `statement_timeout` per batch to the remaining budget, and reads wire text via `.raw()` so exact `NUMERIC`/`INT8` digits, duplicate column names, and microseconds survive intact.
- **Deterministic PostgreSQL 17 execution:** `docker-compose.yml` configures PostgreSQL 17 with `max_parallel_workers_per_gather=0`, `jit=off`, `autovacuum=off`, `track_activities=off`, `C.UTF-8`, and `UTC`. Database builds finish with `VACUUM (ANALYZE, FREEZE)` so planner statistics and buffer page counts remain repeatable across runs and concurrent trials cannot inspect one another's SQL.
- **Synthetic counterexample engine:** For every `strict_ex` submission that clears the AST audit, the grader builds seeded small tables (1 to 6 rows across 5 scenarios covering nulls, distinctness, and FK parent spread, seeded from query literals and column samples) inside a schemas/types/functions replica `bench_synth_<dbId>`. Each probe runs inside one `READ WRITE` transaction that always rolls back: it pins planner parameters, creates tables with `CHECK`/`UNIQUE` rules, drops rule-violating and orphaned FK rows, switches to `SET TRANSACTION READ ONLY`, and executes gold and candidate queries inside separate savepoints (10 s timeout). Refutations are re-checked under reversed and rotated row orders so order-dependent gold ties do not cause false refutations.
- **Scorer self-verification:** `verify-scorer` tests the comparator and counterexample engine on three external labeled datasets: `FLEX` (200 pairs), `sqleq` (865 pairs, 290 proven equivalent), and `ParSEval` (280 pairs: 224 equivalent, 56 broken). Any refuted proven-equivalent pair fails the check.
- **Hardened corpus ingestion:** Upstream downloads verify pinned SHA-256 digests on fetch and cache read. SQL dumps stream through `splitPgDump`/`gateScript`, which rejects `psql` meta-commands, lexer hazards, NUL bytes, and non-`FROM stdin` `COPY`, wraps approved scripts in `\restrict <key> ... \unrestrict <key>`, and runs each database's scripts as a dedicated non-superuser owner role (`bench_owner_<dbId>`).
- **Minimal runtime dependencies and mechanical guardrails:** `libpg-query` is the sole runtime dependency; everything else runs on Bun `v1.4.5` built-ins (`Bun.SQL`, `Bun.serve`, `Bun.spawn`, `Bun.TOML.parse`, `Bun.CryptoHasher`, `Bun.nanoseconds()`). `just check` enforces formatting, type-aware `oxlint` with TypeScript 7 typechecking, `knip` dead-code checks, `scripts/policy.ts` (layer DAG, boundary env/clock rules, banned comment patterns, no spy/module monkey-patching), `shellcheck`, and the full `bun test` suite.

## Quick Start

### 1. Prerequisites and bootstrap

Install `mise`, `just`, `shellcheck`, `docker` (Docker Desktop >= 29), `sbx` (Docker Sandboxes CLI >= 0.56), `psql`, `duckdb`, and `cargo`, then run:

```bash
./setup.sh
```

`setup.sh` verifies host tools, installs Bun `1.4.5` from `mise.toml`, installs dependencies, and runs `just check`.

### 2. Start PostgreSQL 17 and configure credentials

Start the benchmark PostgreSQL 17 container on `127.0.0.1:54317`:

```bash
export BENCH_PG_ADMIN_PASSWORD="choose-admin-password"
export BENCH_PG_RO_PASSWORD="choose-ro-password"
docker compose up -d
```

Export both database URLs and the API keys for the providers you plan to benchmark:

```bash
export BENCH_PG_ADMIN_URL="postgres://bench_admin:${BENCH_PG_ADMIN_PASSWORD}@127.0.0.1:54317/postgres"
export BENCH_PG_READONLY_URL="postgres://bench_ro:${BENCH_PG_RO_PASSWORD}@127.0.0.1:54317/postgres"

# Export keys for the providers used by your selected presets:
export ANTHROPIC_API_KEY="..."   # or CLAUDE_CODE_OAUTH_TOKEN (claude-code only, mutually exclusive)
export OPENAI_API_KEY="..."
export GEMINI_API_KEY="..."
export XAI_API_KEY="..."
export MOONSHOT_API_KEY="..."
export OPENROUTER_API_KEY="..."
```

Ensure `sbx` default egress is locked down before running sandboxed trials:

```bash
sbx policy init deny-all
```

### 3. Prepare tasks, build the sandbox template, and verify the scorer

```bash
# Build benchmark databases and write data/tasks.jsonl
mise exec -- bun src/cli.ts prepare --corpus-dir ../corpus --tracks 1,2,3,4

# Build the MITM CA, compile the Linux gate binary, and save sqlbench-agents:v1
# (Requires GROK_URL, GROK_SHA256, AGY_URL, AGY_SHA256, and HERMES_REF; see sandbox-kit/pins-linux-arm64.env)
set -a && source sandbox-kit/pins-linux-arm64.env && set +a
mise exec -- bun src/cli.ts setup-sandboxes

# Verify scorer soundness against FLEX, sqleq, and ParSEval
mise exec -- bun src/cli.ts verify-scorer --corpus-dir ../corpus
```

### 4. Run, grade, and report

```bash
# Run a smoke benchmark under the raw baseline profile
mise exec -- bun src/cli.ts run \
  --agents claude-code,codex,claude-oneshot \
  --profile smoke \
  --augmentation raw \
  --mode live-db \
  --concurrency 4

# Grade serially against an idle PostgreSQL 17 instance
mise exec -- bun src/cli.ts grade --run runs/<run-dir>

# Render report.md and report.html (optionally comparing multiple runs)
mise exec -- bun src/cli.ts report --run runs/<run-dir>
```

Useful optional flags:

- `run --tracks 1,2,3,4` restricts execution to specific tracks.
- `run --resume runs/<run-dir>` resumes an interrupted run if the config snapshot matches.
- `run --allow-unproxied-oauth` records trials whose CLI bypasses the wire proxy as `cli_stream_unverified`.
- `grade --compare-runs runs/<a>,runs/<b>` and `report --compare-runs runs/<a>,runs/<b>` compare cohorts and share `pool_best` efficiency baselines across runs with the same task manifest.

### Configuration & Development Checks

- `agents.toml`: Default `trial_timeout_ms` (`900_000`), `query_budget` (`25`), built-in `cli` and `api-agent` presets, `allowed_models`, and custom `cmd` templates.
- `profiles.toml`: `raw`, `sqlws`, `schema-toml`, and custom augmentation bundle declarations.
- `pricing.toml`: Per-1M-token USD rates across all six metered token buckets for every allowed model.
- `just check`: Runs `fmt-check`, `lint`, `deadcode`, `policy`, `shell-lint`, and `test`. Run individual targets with `just <target>`.

## Further Documentation

- [`benchmark-scope.md`](benchmark-scope.md): Full problem statement, metric definitions, isolation design, and grading methodology.
- [`benchmark-plan.md`](benchmark-plan.md): Implementation architecture, wave breakdown, and verification plan.
- [`AGENTS.md`](AGENTS.md): Repository rules, layer boundaries, coding standards, and verification policy.
