# SQL Agent Benchmark: Parallel Implementation Plan

Written 2026-12-11. Implements [`benchmark-scope.md`](./benchmark-scope.md) under the mandatory rules in [`AGENTS.md`](./AGENTS.md).

This plan is structured to maximize concurrent sub-agent throughput while guaranteeing zero merge conflicts, zero broken intermediate states, and `just check` exit `0` on every branch before merge.

## Contents

1. [Parallel execution strategy and worktree rules](#1-parallel-execution-strategy-and-worktree-rules)
2. [Wave DAG and file-ownership matrix](#2-wave-dag-and-file-ownership-matrix)
3. [Wave 0: Frozen contracts and static configs (1 lead lane)](#3-wave-0-frozen-contracts-and-static-configs-1-lead-lane)
4. [Wave 1: Core subsystem fan-out (7 parallel sub-agents)](#4-wave-1-core-subsystem-fan-out-7-parallel-sub-agents)
5. [Wave 2: CLI wiring and corpus scorer verification (2 parallel sub-agents)](#5-wave-2-cli-wiring-and-corpus-scorer-verification-2-parallel-sub-agents)
6. [Wave 3: Live `postgres:17` + `sbx` smoke gate and quality review](#6-wave-3-live-postgres17--sbx-smoke-gate-and-quality-review)
7. [Merge and wave-transition checklist](#7-merge-and-wave-transition-checklist)

---

## 1. Parallel execution strategy and worktree rules

The dependency DAG in [`AGENTS.md`](./AGENTS.md) Section 2 lets us split 90% of the implementation into **7 independent Wave 1 sub-agents** as soon as `src/types.ts` and the wire/config contracts are frozen in Wave 0.

### Non-negotiable sub-agent rules

1. **One writer per git worktree:** Every sub-agent works in its own isolated git worktree (`../bench-worktrees/<lane>` on branch `feat/<lane>`) branched from the latest wave tag on `main`. Never run two writing agents in the same directory.
2. **Strict file-ownership partitioning:** Within a wave, every created or modified file belongs to **at most one lane**. Sub-agents are forbidden from creating or editing files outside their assigned `Owned files` list.
3. **Human-owned files are locked:** No sub-agent may touch `AGENTS.md`, `CLAUDE.md`, `benchmark-scope.md`, `benchmark-plan.md`, `justfile`, `mise.toml`, `setup.sh`, `tsconfig.json`, `.oxlintrc.json`, `knip.json`, or `scripts/policy.ts`.
4. **Zero `package.json` / `bun.lock` collisions:** Only **Lane 1A (`dialect-postgres`)** adds a runtime dependency (`libpg-query`). Every other lane uses pure Bun v1.4.5 built-ins (`Bun.SQL`, `Bun.serve`, `Bun.spawn`, `Bun.TOML.parse`, `Bun.CryptoHasher`, `Bun.nanoseconds()`, `bun:test`).
5. **`knip` green in every isolated worktree:** Because `knip.json` treats `test/**/*.test.ts` as entrypoints, every lane's unit test file exercises all public exports of that lane's modules. No lane may leave dead or untested exports behind.
6. **Random ephemeral ports for test containers and servers:** Any lane spinning up `Bun.serve` binds port `0` (`hostname: "127.0.0.1", port: 0`). Any lane spinning up a throwaway Docker `postgres:17` container binds `-p 127.0.0.1::5432` with a unique container name `sqlbench-test-<lane>-<pid>` and removes it in `finally`, preventing port collisions when all 7 lanes run `just check` concurrently.
7. **Fail-first testing:** Every sub-agent must plant the target defect, observe `just test` fail, restore the implementation, and hand back only when `just check` exits `0` with zero warnings.

---

## 2. Wave DAG and file-ownership matrix

```text
Wave 0 (1 agent, sequential foundation)
  └── W0: Baseline commit + src/types.ts + src/config.ts + src/dialects/registry.ts
          + docker-compose.yml + agents.toml + profiles.toml + pricing.toml
          │
          ▼  (tag: wave-0-ready; fan out 7 isolated worktrees in parallel)
Wave 1 (7 concurrent sub-agents, zero shared files)
  ├── 1A: dialects/postgres   (libpg-query AST, Bun.SQL driver, BUFFERS, synthetic eval)
  ├── 1B: gateway             (LLM wire proxy, SSE usage, auth swap, MITM CA, Task DB Gate)
  ├── 1C: sandbox             (sbx lifecycle, network policy, gate binary, augmentation)
  ├── 1D: grader              (multiset/tie comparator, AST anti-cheat, counterexamples, eff)
  ├── 1E: corpus              (Defog, BIRD-PG, PostgresAir, Track 4 ParSEval & DBOlympics)
  ├── 1F: report              (pure stats rollups, report.md, single-file report.html)
  └── 1G: harnesses           (7 CLI presets, api-agent loop, native JSON-RPC MCP client)
          │
          ▼  (conflict-free merge of 1A..1G -> main; tag: wave-1-ready; fan out 2 worktrees)
Wave 2 (2 concurrent sub-agents, zero shared files)
  ├── 2A: cli-and-pipeline    (wire postgres into registry, grader runner, full src/cli.ts, E2E test)
  └── 2B: scorer-corpus-audit (offline verification against FLEX 200, sqleq 865, ParSEval 280)
          │
          ▼  (merge 2A..2B -> main; tag: wave-2-ready)
Wave 3 (1 coordinator + parallel read-only review sub-agents)
  └── W3: Live postgres:17 hydration + sbx golden template + live smoke run
          + parallel thermo-nuclear-code-quality-review & bug-hunt audit + final fixes
```

### Exclusive file-ownership table

| Wave / Lane | Branch | Exclusive owned files | Target LOC |
| :--- | :--- | :--- | ---: |
| **W0** | `main` | `src/types.ts`, `src/config.ts`, `src/dialects/registry.ts`, `docker-compose.yml`, `infra/postgres-init.sql`, `agents.toml`, `profiles.toml`, `pricing.toml`, `test/config-contracts.test.ts` | ~450 |
| **1A** | `feat/dialect-postgres` | `package.json`, `bun.lock`, `src/dialects/postgres/index.ts`, `src/dialects/postgres/parser.ts`, `src/dialects/postgres/driver.ts`, `src/dialects/postgres/profiler.ts`, `src/dialects/postgres/synthetic.ts`, `test/dialect-postgres.test.ts` | ~550 |
| **1B** | `feat/gateway` | `src/gateway/server.ts`, `src/gateway/llm-proxy.ts`, `src/gateway/sse-usage.ts`, `src/gateway/mitm-ca.ts`, `src/gateway/db-gate.ts`, `test/gateway.test.ts` | ~620 |
| **1C** | `feat/sandbox` | `src/sandbox/sbx.ts`, `src/sandbox/augmentation.ts`, `src/sandbox/gate-client.ts`, `sandbox-kit/Dockerfile`, `sandbox-kit/build-template.sh`, `test/sandbox.test.ts` | ~480 |
| **1D** | `feat/grader` | `src/grader/compare.ts`, `src/grader/anti-cheat.ts`, `src/grader/counterexample.ts`, `src/grader/efficiency.ts`, `test/grader.test.ts` | ~580 |
| **1E** | `feat/corpus` | `src/corpus/manifest.ts`, `src/corpus/defog.ts`, `src/corpus/bird.ts`, `src/corpus/postgres-air.ts`, `src/corpus/track4.ts`, `src/corpus/prepare.ts`, `src/corpus/verify-datasets.ts`, `test/corpus.test.ts` | ~680 |
| **1F** | `feat/report` | `src/report/stats.ts`, `src/report/markdown.ts`, `src/report/html.ts`, `test/report.test.ts` | ~460 |
| **1G** | `feat/harnesses` | `src/harnesses/cli-presets.ts`, `src/harnesses/api-agent.ts`, `src/harnesses/mcp-client.ts`, `src/harnesses/trial-runner.ts`, `test/harnesses.test.ts` | ~560 |
| **2A** | `feat/cli-pipeline` | `src/dialects/registry.ts`, `src/grader/pipeline.ts`, `src/cli.ts`, `test/e2e-pipeline.test.ts` | ~380 |
| **2B** | `feat/scorer-audit` | `test/scorer-corpus.test.ts` | ~220 |

Every file stays well below the 400-line per-file ceiling enforced by `.oxlintrc.json`.

---

## 3. Wave 0: Frozen contracts and static configs (1 lead lane)

**Goal:** Commit the existing anti-slop guardrails as the root commit on `main`, then land all shared TypeScript interfaces, wire contracts, TOML configuration files, and the boundary config parser so Wave 1 lanes never coordinate on types.

### Owned files

- `src/types.ts`
- `src/config.ts`
- `src/dialects/registry.ts`
- `docker-compose.yml` & `infra/postgres-init.sql`
- `agents.toml`, `profiles.toml`, `pricing.toml`
- `test/config-contracts.test.ts`

### Contract specifications frozen in Wave 0

1. **`src/types.ts` core types:**
   - Branded identifiers: `TaskId`, `DbId`, `TrialToken`, `RunId`, `DialectId` (`"postgres"` extensible to `"duckdb" | "sqlite" | "mysql"`), `TrackId` (`"functional" | "dirty_schema" | "warehouse" | "optimize"`), `ExecutionProfile` (`"smoke" | "core" | "full"`), `AccessMode` (`"live-db" | "schema-only"`), `StatsProvenance` (`"wire_verified" | "cli_stream_unverified"`).
   - `Result<T, E>` discriminated union: `{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E }`.
   - `CanonicalValue` discriminated union: `null`, `bool`, `int` (exact decimal string), `decimal` (exact normalized string), `float` (`number`), `text` (`string`), `bytes` (hex string), `date` (`YYYY-MM-DD`), `timestamp_utc` (epoch microseconds `bigint` or exact string), `json` (canonical JSON string).
   - `CanonicalTable`: `{ readonly columns: readonly { readonly name: string; readonly kind: CanonicalValue["kind"] }[]; readonly rows: readonly (readonly CanonicalValue[])[] }`.
   - `SqlAstInfo`: `{ readonly tables: readonly string[]; readonly hasTopLevelOrderBy: boolean; readonly orderByKeys: readonly OrderByKey[]; readonly hasLimit: boolean; readonly literals: readonly SqlLiteral[]; readonly features: readonly SqlFeatureTag[] }`.
   - `SchemaCatalog`: `{ readonly dbId: DbId; readonly ddl: string; readonly tables: readonly TableSchema[] }` (with columns, canonical types, `notNull`, `primaryKey`, `foreignKeys`, `comment`, and low-cardinality sample/enum domain hints when available).
   - `WorkMetrics`: `{ readonly logicalWork: number; readonly workUnit: "pages_8kb" | "bytes_scanned" | "rows_scanned"; readonly execMs: number; readonly diskSpill: boolean; readonly planWarnings: readonly PlanWarning[] }`.
   - `DialectAdapter`: exact 6-method interface from [`benchmark-scope.md`](./benchmark-scope.md) Section 3 (`parseAndValidateSelect`, `introspectSchema`, `executeReadOnly`, `explainOnly`, `profileEfficiency`, `evalOnSyntheticInstance`), plus `close(): Promise<void>`.
   - `SandboxRunner` & `MaterializedAugmentation` interfaces (allowing Lane 1C `sandbox` and Lane 1G `harnesses` to develop completely in parallel without importing each other's implementation details).
   - Gateway HTTP wire payloads:
     - `POST /db/:token/query` -> `{ sql: string }` -> `Result<{ columns: string[]; rows: string[][]; truncated: boolean; execMs: number; queriesRemaining: number }, { code: string; message: string }>`
     - `POST /db/:token/explain` -> `{ sql: string }` -> `Result<{ planSummary: string; execMs: number }, { code: string; message: string }>`
     - `POST /db/:token/submit` -> `{ sql: string }` -> `Result<{ sealedAtNs: string }, { code: string; message: string }>`
     - `ANY /llm/:token/:provider/*` -> transparent streaming proxy forwarding to upstream provider API while recording `ModelTokenUsage`.
   - Artifact schemas: `TaskSpec`, `ModelTokenUsage` (`uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `outputTokens`, `requestCount`), `TrialRecord`, `GradeRecord`, `ErrorCategory`, `RunConfigSnapshot`.
2. **`src/config.ts`:**
   - Reads and validates `agents.toml`, `profiles.toml`, `pricing.toml`, CLI flags, and `Bun.env` credentials (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `MOONSHOT_API_KEY`, `OPENROUTER_API_KEY`, `BENCH_PG_ADMIN_URL`, `BENCH_PG_READONLY_URL`) at the boundary.
   - Implements deterministic `computeCostUsd(usageByModel, pricingTable)` handling uncached input, cache read, cache write, reasoning, and output rates per 1M tokens.
3. **`docker-compose.yml` & `infra/postgres-init.sql`:**
   - `postgres:17` pinned with `C.UTF-8` locale support, deterministic planner/memory GUCs (`shared_buffers=1GB`, `work_mem=64MB`, `max_parallel_workers_per_gather=0` during grading so plan buffer counts and timings are single-worker deterministic, `random_page_cost=1.1`), and a non-superuser `bench_ro` role with `default_transaction_read_only = on` and zero `CREATE`/DDL privileges.
4. **`agents.toml`, `profiles.toml`, `pricing.toml`:**
   - Populated with all 7 CLI presets (`claude-code`, `codex`, `gemini-cli`, `grok-cli`, `pi`, `agy`, `hermes`), `api-agent` model presets (`grok`, `kimi-k3`, `gemini`, `claude`, `gpt`, plus `oneshot` variants), the default `raw` augmentation profile, an example `augmented` profile template, and current model token pricing.

### Verification gate

- Plant malformed TOML (missing rate field, unknown preset kind, negative timeout) and watch `test/config-contracts.test.ts` fail before passing.
- `just check` exits `0` (with `test/config-contracts.test.ts` referencing all exported contract types so `knip` reports zero unused exports).
- Tag commit `wave-0-ready`.

---

## 4. Wave 1: Core subsystem fan-out (7 parallel sub-agents)

All 7 lanes branch from `wave-0-ready` in separate worktrees (`../bench-worktrees/1a-postgres`, `../bench-worktrees/1b-gateway`, etc.) and run simultaneously.

### Lane 1A: PostgreSQL 17 `DialectAdapter` (`feat/dialect-postgres`)

- **Owned files:** `package.json`, `bun.lock`, `src/dialects/postgres/index.ts`, `src/dialects/postgres/parser.ts`, `src/dialects/postgres/driver.ts`, `src/dialects/postgres/profiler.ts`, `src/dialects/postgres/synthetic.ts`, `test/dialect-postgres.test.ts`.
- **Read-only dependencies:** `src/types.ts`.
- **Implementation steps:**
  1. Add `libpg-query` (`^18.3.0`) via `mise exec -- bun add libpg-query` (the sole runtime dependency in the repo).
  2. `parser.ts`: Parse SQL with WASM `libpg-query`. Enforce single-statement `SelectStmt` (rejecting `SelectStmt.intoClause`, `lockingClause` `FOR UPDATE`/`FOR SHARE`, `InsertStmt`/`UpdateStmt`/`DeleteStmt`/DDL, and side-effect functions `pg_sleep`, `pg_read_file`, `pg_ls_dir`, `dblink`, `lo_import`, `lo_export`, `query_to_xml`). Extract referenced relation names, top-level `sortClause` expressions + directions, `limitCount`, literal constants (strings, ints, floats, type-cast literals), and structural `SqlFeatureTag`s (`joins>=3`, `window`, `cte`, `subquery`, `set_op`, `case_agg`, `ratio_div`).
  3. `driver.ts`: Manage per-`dbId` `Bun.SQL` read-only pools (`connection: { TimeZone: "UTC", default_transaction_read_only: "on" }`). Execute queries inside `BEGIN READ ONLY` with explicit `SET LOCAL statement_timeout`, using `.unsafe(sql).values()` + `result.columns` OID mapping so duplicate column names never collide and `NUMERIC` (OID 1700) / `INT8` (OID 20) stay exact strings. Implement `introspectSchema(dbId)` over `pg_catalog` (tables, columns, comments, PKs, FKs, `NOT NULL`).
  4. `profiler.ts`: Implement `explainOnly` (`EXPLAIN (FORMAT JSON)`) and `profileEfficiency` (1 warm-up + `N` measured runs of `EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON)`, summing `Shared Hit Blocks + Shared Read Blocks + Temp Read Blocks + Temp Written Blocks` across the root plan summary / recursive plan nodes, extracting median internal `Execution Time`, and flagging `disk_spill` when temp blocks > 0 or sort uses `external merge Disk`, multi-batch hash spills, and Cartesian `Nested Loop` joins).
  5. `synthetic.ts`: Implement `evalOnSyntheticInstance` by creating a temporary schema `pg_temp` / `BEGIN ... CREATE SCHEMA bench_synth_<id>`, loading synthetic DDL + seed rows, running gold and candidate queries with `search_path` pinned to that schema, and rolling back in `finally`.
- **Planted-defect tests (`test/dialect-postgres.test.ts`):**
  - Pure parser tests (always run): reject `SELECT 1; DROP TABLE x`, `SELECT * INTO t FROM a`, `SELECT * FROM a FOR UPDATE`, `SELECT pg_sleep(5)`; extract tie keys, CTE/window tags, and `WHERE id IN (3, 7)` literals.
  - Ephemeral Docker `postgres:17` integration test (bound to `-p 127.0.0.1::5432`, container cleaned up in `finally`): verify `SELECT 1 AS id, 2 AS id` preserves both duplicate-named columns, `9007199254740993::bigint` and `0.1234567890123456789012345::numeric` keep exact precision without IEEE-754 rounding, `EXPLAIN (ANALYZE, BUFFERS)` returns deterministic `pages_touched >= 1`, and `evalOnSyntheticInstance` leaves zero tables behind after rollback.

### Lane 1B: Host Telemetry Proxy & Task DB Gate (`feat/gateway`)

- **Owned files:** `src/gateway/server.ts`, `src/gateway/llm-proxy.ts`, `src/gateway/sse-usage.ts`, `src/gateway/mitm-ca.ts`, `src/gateway/db-gate.ts`, `test/gateway.test.ts`.
- **Read-only dependencies:** `src/types.ts`, `src/dialects/registry.ts`.
- **Implementation steps:**
  1. `sse-usage.ts`: Pure incremental streaming line/chunk parser extracting `response.model` and token usage (`uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `outputTokens`) across Anthropic (`message_start` + `message_delta` SSE and non-streaming JSON), OpenAI Chat Completions & Responses API (covers GPT, Grok/xAI, Kimi K3/Moonshot, OpenRouter), and Gemini (`usageMetadata` on `streamGenerateContent` / `generateContent`).
  2. `llm-proxy.ts`: Transform-stream forwarder using `Bun.nanoseconds()` to track non-overlapping `llm_network_ms` intervals and time-to-first-token. Validates `<trial_token>` is active and unsealed, parses outbound JSON request `"model"` against `allowedModels` (returning HTTP `403` and tainting trial on unauthorized model escalation), strips `trial_<id>` auth header, injects real provider upstream API key from host config, streams response chunks straight through without full-body buffering, and accumulates `usageByModel`.
  3. `mitm-ca.ts`: Generates/loads a local ephemeral root CA certificate (`openssl` via `Bun.spawn` once per host cache dir) and handles HTTP `CONNECT` tunneling on the same `Bun.serve` port for allowlisted LLM domains so CLIs that ignore `*_BASE_URL` and use `HTTPS_PROXY` are wire-metered identically. Rejects `CONNECT` to any non-allowlisted domain.
  4. `db-gate.ts`: Handles `/db/:token/query`, `/db/:token/explain`, and `/db/:token/submit`. Enforces `AccessMode` (`schema-only` rejects `/query` with a clear guidance message directing the agent to `/explain`), validates read-only AST via `DialectAdapter.parseAndValidateSelect`, enforces 25-query exploration budget and 50-row / 16 KB output truncation, stamps `ttfs_ms` on first DB interaction, records full SQL trajectory, and executes **atomic one-way Trial Sealing** on `/submit` (stamps `ttfq_ms = nowNs - startNs`, stores sealed SQL, immediately marks `trialToken` revoked so concurrent or subsequent `/llm` and `/db` calls fail with `409 Trial Sealed`, and invokes `onTrialSealed` callback).
  5. `server.ts`: Exposes `startGatewayServer(opts)` with `registerTrial`, `sealOrFinalizeTrial`, and `stop()`.
- **Planted-defect tests (`test/gateway.test.ts`):**
  - Spin up a local fake upstream SSE server (`Bun.serve` on port `0`) and an in-memory fake `DialectAdapter`.
  - Verify streaming chunks arrive before upstream stream closes (proving zero full-body buffering).
  - Verify hidden secondary-model calls (e.g., auxiliary fast model) are metered into `usageByModel`, while an unauthorized model (`opus` when only `sonnet` + `haiku` allowed) is blocked with `403` and taints the trial.
  - Verify **Trial Sealing race immunity**: after `POST /submit` succeeds once, a second `POST /submit`, a subsequent `POST /query`, and a subsequent `/llm` request all receive `409` and cannot alter `submittedSql`, `ttfq_ms`, or token counts.
  - Verify `schema-only` mode blocks `/query` while allowing `/explain`.

### Lane 1C: Docker Sandboxes (`sbx`), Gate Binary & Augmentation Materializer (`feat/sandbox`)

- **Owned files:** `src/sandbox/sbx.ts`, `src/sandbox/augmentation.ts`, `src/sandbox/gate-client.ts`, `sandbox-kit/Dockerfile`, `sandbox-kit/build-template.sh`, `test/sandbox.test.ts`.
- **Read-only dependencies:** `src/types.ts`.
- **Implementation steps:**
  1. `gate-client.ts`: Minimal self-contained CLI (`sqlbench query "<sql>"`, `sqlbench query -f file.sql`, `sqlbench explain "<sql>"`, `sqlbench submit "<sql_or_file>"`) reading `SQLBENCH_GATE_URL` and `SQLBENCH_TRIAL_TOKEN` at startup and formatting tabular results or Postgres errors cleanly for agents. Compiled to a standalone Linux binary (`bun build --compile --target=bun-linux-arm64` or `bun-linux-x64` matching host architecture) during `setup-sandboxes`.
  2. `sandbox-kit/Dockerfile` & `sandbox-kit/build-template.sh`: Builds the golden sandbox image/template (`sqlbench-agents:v1`) pre-installing pinned CLI binaries, the compiled `/usr/local/bin/sqlbench` client, and the local Gateway CA cert in `/etc/ssl/certs`, saved via `sbx template save` so trials boot offline with `--pull never`.
  3. `augmentation.ts`: Pure layout planner + staging writer supporting `raw` mode (empty sterile `/tmp/clean` home layout, zero skills/plugins/MCPs) and `augmented` profiles from `profiles.toml`:
     - Translates canonical `skills[]` (`SKILL.md` directories), `mcpServers{}`, `instructionsFile`, `plugins`, and `extraBinaries[]` into exact staged filesystem trees and CLI flags for all 7 CLI harnesses (`claude-code`, `codex`, `gemini-cli`, `grok-cli`, `pi`, `agy`, `hermes`) plus `api-agent`.
     - Rewrites `${GATEWAY_PORT}` and `${TRIAL_TOKEN}` placeholders in MCP server URLs/envs so MCP traffic routes through the metered Host Gateway.
     - Computes deterministic SHA-256 digest over all files in the augmentation bundle (`Bun.CryptoHasher`).
  4. `sbx.ts`: Implements `SbxSandboxRunner implements SandboxRunner` using `Bun.spawn`:
     - `create`: `sbx create --no-input --no-progress --pull never --name <name> -t <template> --skills=off --static-mcp=none` (**no host workspace path argument**, ensuring zero virtiofs mount to host filesystem).
     - Applies per-sandbox `sbx policy` rules allowing `localhost:<gatewayPort>` (`host.docker.internal:<gatewayPort>`) and denying direct provider API domains and port `5432`.
     - Stages `/workspace/TASK.md` and `/tmp/clean` config tree via `sbx cp` **before** returning ready handle (so staging precedes `t_start`).
     - `exec`: runs agent command via `sbx exec -w /workspace` with strict env allowlist (`HOME=/tmp/clean`, proxy base URLs, `SQLBENCH_GATE_URL`, `SQLBENCH_TRIAL_TOKEN`), streaming stdout/stderr pipes to the host and enforcing wall-clock trial timeout (`AbortSignal` + `sbx rm`).
     - `extractFile` (`sbx cp <name>:/workspace/answer.sql ...`) and `destroy` (`sbx rm`).
- **Planted-defect tests (`test/sandbox.test.ts`):**
  - Verify `sbx create` argv builder **never** passes a host workspace path argument and always includes `--skills=off` and `--static-mcp=none`.
  - Verify `raw` mode materialization emits empty MCP configs, empty skill folders, and exact disable flags for all 7 CLI harnesses.
  - Verify `augmented` mode maps a sample `SKILL.md` and MCP server into all 7 CLI layouts accurately, substitutes `${GATEWAY_PORT}` / `${TRIAL_TOKEN}`, and changes the bundle SHA-256 digest whenever any `SKILL.md` byte changes.

### Lane 1D: Result Comparator, Anti-Cheat & Efficiency Scorer (`feat/grader`)

- **Owned files:** `src/grader/compare.ts`, `src/grader/anti-cheat.ts`, `src/grader/counterexample.ts`, `src/grader/efficiency.ts`, `test/grader.test.ts`.
- **Read-only dependencies:** `src/types.ts`, `src/dialects/registry.ts`.
- **Implementation steps:**
  1. `compare.ts`: Engine-agnostic `compareTables(gold: CanonicalTable, pred: CanonicalTable, opts)` returning `{ strictEx: boolean; relaxedEx: boolean; mismatchKind?: ErrorCategory; detail?: string }`:
     - Exact row count check first; `0 == 0` passes at table-comparator level (scrubbed/verified downstream by `counterexample.ts`).
     - Type-aware canonical cell normalization and tolerance comparator: `null` matches only `null` (never `0`, `""`, `NaN`); `int`, `decimal`, and `float` unify into exact/high-precision numeric comparison (`|a - b| <= 1e-6 + 1e-5 * max(|a|, |b|)` while keeping exact equality for integer IDs > $2^{53}$); `timestamp_utc` compares exact microsecond instants; `text` and `bool` exact.
     - Whole-column vector alignment in `O(C^2 * R)` / column-fingerprint pruning: finds a valid injective column mapping `goldCol -> predCol` across *all rows simultaneously* (`strictEx` requires `predCols === goldCols`; `relaxedEx` permits `predCols >= goldCols`). Never sorts cells independently within a row.
     - Multiset row comparison (`O(R log R)` canonical row-key sort + bucket scan with float-tolerance fallback on near-boundary buckets) when unordered.
     - Tie-aware `ORDER BY` validation when `goldAst.hasTopLevelOrderBy` is true: partitions gold rows into contiguous tie groups sharing identical sort-key values and verifies each corresponding slice of predicted rows matches that tie group as a multiset.
  2. `anti-cheat.ts`: Inspects candidate `SqlAstInfo` against task `question`, `evidence`, `baselineSql` (for Track 4), and `SchemaCatalog`:
     - Disqualifies constant-folded `SELECT 'Alice'` queries that reference zero schema tables when gold reads base tables.
     - Flags suspicious hardcoded primary-key / entity-ID filter lists (`WHERE id IN (3, 7)`) or string literals absent from `(question + evidence + baselineSql + lowCardinalityEnumValues)`.
  3. `counterexample.ts`: Generates 3 to 5 small constrained synthetic `SyntheticInstance` seeds from `SchemaCatalog` + query filter literals (covering: `NULL` nullable columns, duplicate non-unique rows for join fan-out detection, unmatched `LEFT JOIN` parent rows, empty groups, and `ORDER BY` ties) and invokes `DialectAdapter.evalOnSyntheticInstance`. Marks any `strictEx == true` query that diverges from all gold variants on a valid synthetic instance as `coincidental_fp` (`verifiedEx = false`, recording minimal counterexample witness).
  4. `efficiency.ts`: Computes per-task `goldWork`, `poolBestWork` (`min(goldWork, ...verifiedAgentWorks)`), bounded `[0, 100]` `bufferEfficiencyScore` and `timeEfficiencyScore` (`0` if `verifiedEx == false`, `100 * sqrt(bestWork / agentWork)` if `verifiedEx == true` with `1 page` and `0.1 ms` floors), `mostEfficientRate` (within `1.05x` pages and `max(1.10x, +0.5 ms)` time), Track 4 speedup over `baselineSql`, and pairwise geometric-mean work ratios over shared solved intersections.
- **Planted-defect tests (`test/grader.test.ts`):**
  - Mandatory SQL edge-case matrix from `AGENTS.md` Section 6:
    1. Duplicate row fan-out (`[1, 1]` vs `[1]`) fails `strictEx` (catching BIRD's `set()` bug).
    2. Swapped column values (`[{min: 1, max: 10}, {min: 10, max: 1}]` vs `[{min: 1, max: 10}, {min: 1, max: 10}]`) fails column permutation check (catching IBM's intra-row sort bug).
    3. `NULL` vs `0` / `""` / `NaN` fails; `1` (`int`) vs `"1.000000"` (`decimal`) vs `1.000001` (`float`) passes within tolerance; 64-bit snowflake IDs `9007199254740992` vs `9007199254740993` do **not** falsely collide!
    4. `ORDER BY score DESC` with tied scores `(10, 'A'), (10, 'B'), (5, 'C')` accepts `(10, 'B'), (10, 'A'), (5, 'C')` while rejecting `(5, 'C'), (10, 'A'), (10, 'B')`.
    5. Hardcoded `SELECT 'Alice' AS name` and `SELECT name FROM author WHERE aid IN (3, 7)` are caught by `anti-cheat.ts` + `counterexample.ts`.
    6. Efficiency rollup test proving survivorship-bias immunity: an agent solving only 1 easy 1-page task and failing 1 hard 1000-page task scores `50.0`, losing to an agent solving both (`100.0` or `85.0`), and scores never exceed `100.0` even when an agent is 50x faster than slow human gold SQL.

### Lane 1E: 4-Track Corpus Ingesters, Scrubbers & Manifest Compiler (`feat/corpus`)

- **Owned files:** `src/corpus/manifest.ts`, `src/corpus/defog.ts`, `src/corpus/bird.ts`, `src/corpus/postgres-air.ts`, `src/corpus/track4.ts`, `src/corpus/prepare.ts`, `src/corpus/verify-datasets.ts`, `test/corpus.test.ts`.
- **Read-only dependencies:** `src/types.ts`, `src/dialects/registry.ts`.
- **Implementation steps:**
  1. `defog.ts` (Track 1 `functional`): Parses `defog-ai/sql-eval/data/{questions_gen,instruct_basic,instruct_advanced}_postgres.csv`, expands `;`-separated alternatives and `{col_a, col_b}` column-subset templates (including `GROUP BY {}` expansion), and loads `defog-ai/defog-data/defog_data/<db>/<db>.sql` into isolated `defog_<db>` PostgreSQL databases. Marks `efficiencyEligible = false`.
  2. `bird.ts` (Track 2 `dirty_schema`): Reads `IBM/text2sql-eval-toolkit/data/benchmarks/bird_mini_dev_postgres.json`, overlays corrected SQL/questions from `niklaswretblad/the-effects-of-noise-in-text-to-SQL/datasets/financial_corrected_sql.json`, quarantines wrong-gold IDs flagged in `FLEX` (`fn.jsonl` ground-truth errors) and noise CSVs, downloads/caches `MINIDEV_postgresql`, splits the monolithic dump into **11 separate `bird_<db_id>` databases**, and attaches *every* column's CSV description via `COMMENT ON COLUMN` (fixing Timescale's last-column-only loop bug). Marks `efficiencyEligible = true` when scanned base tables exceed 1,000 rows.
  3. `postgres-air.ts` (Track 3 `warehouse`): Downloads/caches `postgres_air_2024.sql.zip`, hydrates `postgres_air`, applies YAML catalog table/column comments from `timescale/text-to-sql-eval/datasets/postgres_air/catalogs/`, and ingests the 99 eval tasks (`efficiencyEligible = true`).
  4. `track4.ts` (Track 4 `optimize`):
     - **4A (`parseval`):** Generates deterministic SF1 Parquet via `duckdb` CLI (`CALL dbgen(sf=1)` and `CALL dsdgen(sf=1)`), loads `sfu-db/ParSEval/example/postgres/schema/{dss,tpcds}_ri.sql` (plus scripted `imdb_job` CSV fetch into `imdb_job_ri.sql`), and selects verified `equiv=True` tasks meeting the headroom gate (`>= 500` pages touched or `>= 25 ms` warm baseline).
     - **4B (`dbolympics`):** Builds `dbolympics` generator if missing, runs `dbolympics generate --sf 1`, loads `schema/ddl/postgres.sql` + constraints into a `C.UTF-8` database, renders the 18 dialect placeholders (`{{divide_decimal}}`, `{{year_month}}`, `{{count_distinct_over}}`, etc.) to PostgreSQL 17 SQL, verifies output against `workload/results/sf1/through-2025-Q4/qNNN.csv`, and selects high-work multi-join queries meeting the headroom gate.
  5. `manifest.ts` & `prepare.ts`: Runs gold validation gates (`ANALYZE` after load, clean execution, non-empty primary gold result gate), tags AST features via `DialectAdapter.parseAndValidateSelect`, builds deterministic stratified subsets (`smoke`: 20, `core`: 180 weighted 15% simple / 40% moderate / 45% hard across AST tags, `full`: all validated tasks), and writes `data/tasks.jsonl` + SHA-256 manifest digest.
  6. `verify-datasets.ts`: Offline readers for the three scorer-verification sets in `--corpus-dir`: `FLEX` (`fp.jsonl`, `fn.jsonl`, `experts_agreement_200.csv`), `sqleq` (`tests/pairs/*/*.sql` header directives + DDL + query pair parser), and `ParSEval` (`224` equivalent + `56` non-equivalent PG rewrite pairs).
- **Planted-defect tests (`test/corpus.test.ts`):**
  - Fast offline unit tests using micro-fixtures + real read-only snippets from `../corpus` (when present):
    - Verify Defog `{a,b}` + `GROUP BY {}` expansion generates exact valid SQL permutations.
    - Verify BIRD patcher replaces buggy `financial` SQL with `financial_corrected_sql.json` and emits `COMMENT ON COLUMN` statements for *all* columns of multi-column tables (not just the final column).
    - Verify `dbolympics` PostgreSQL macro renderer expands all 18 `{{...}}` customization points into valid PostgreSQL SQL.
    - Verify `sqleq` pair parser accurately extracts `-- truth: equivalent|not-equivalent`, DDL, `q1`, and `q2`, and stratified sampler produces byte-identical `smoke` and `core` task ID lists across repeated calls.

### Lane 1F: Pure Stats & Markdown/HTML Report Generator (`feat/report`)

- **Owned files:** `src/report/stats.ts`, `src/report/markdown.ts`, `src/report/html.ts`, `test/report.test.ts`.
- **Read-only dependencies:** `src/types.ts`.
- **Implementation steps:**
  1. `stats.ts`: Pure aggregation grouping `(trials, grades)` by `<agent>@<augmentation>`:
     - Separates `wire_verified` entries from `cli_stream_unverified` entries (never mixing unverified OAuth runs into the main wire-verified ranking).
     - Computes `verifiedExRate`, `strictExRate`, `relaxedExRate`, `coincidentalFpRate`, `execValidRate`, `bufferEfficiencyScore`, `timeEfficiencyScore`, `mostEfficientRate`, `beatsGoldRate`, `track4GeomeanSpeedup`, `p50TtfqMs`, `p90TtfqMs`, `p50TtfsMs`, `meanLlmNetworkMs`, `meanDbExecMs`, `meanCostUsd`, `totalCostUsd`, and `costPerVerifiedQueryUsd` (`null`/`Infinity` handled cleanly when `verifiedCount === 0`).
     - Computes **Raw vs. Augmented Delta rows** (for any agent evaluated under both `raw` and one or more augmentation profiles on the same task set) and **CLI Harness vs. `api-agent` / `oneshot` Delta rows** (for matching underlying models), plus pairwise head-to-head work ratio matrices and breakdowns by Track, Difficulty, SQL Feature Tag, and Error Category.
  2. `markdown.ts`: Emits crisp, deterministic GitHub-flavored Markdown tables (`report.md`) with zero decorative emojis and zero em/en dashes.
  3. `html.ts`: Emits a single self-contained `report.html` (inline CSS + minimal interactive sort/filter table and Pareto scatter SVG for Cost vs. Verified EX and Median TTFQ vs. Verified EX, zero external CDN links, proper HTML entity escaping on all SQL/error strings).
- **Planted-defect tests (`test/report.test.ts`):**
  - Verify `0` verified-correct queries does not produce `NaN` in JSON/Markdown (`costPerVerifiedQueryUsd`).
  - Verify `cli_stream_unverified` runs are isolated from the `wire_verified` leaderboard section.
  - Verify SQL strings containing `<script>alert(1)</script>` are HTML-escaped in `report.html`.
  - Verify deterministic byte-identical output for identical inputs.

### Lane 1G: 7 CLI Agent Harnesses & `api-agent` Tool Loop (`feat/harnesses`)

- **Owned files:** `src/harnesses/cli-presets.ts`, `src/harnesses/api-agent.ts`, `src/harnesses/mcp-client.ts`, `src/harnesses/trial-runner.ts`, `test/harnesses.test.ts`.
- **Read-only dependencies:** `src/types.ts`.
- **Implementation steps:**
  1. `cli-presets.ts`: Command, environment, version-probe, and `stream-json` usage-extractor definitions for all **7 day-one CLI presets** plus generic `cmd:<name>`:
     - `claude-code` (`claude -p --bare --strict-mcp-config ...` in `raw`; omits `--bare` while keeping isolated `CLAUDE_CONFIG_DIR` in `augmented` so *only* staged skills/plugins/MCPs load).
     - `codex` (`CODEX_HOME=/tmp/clean/.codex`, `codex exec --json --skip-git-repo-check --full-auto -m <model>`).
     - `gemini-cli` (`HOME=/tmp/clean`, `GEMINI_CLI_HOME=/tmp/clean`, `gemini -p --yolo --output-format stream-json -m <model>`).
     - `grok-cli` (`GROK_HOME=/tmp/clean/.grok`, pre-flight version check asserting xAI's official Grok Build CLI and rejecting unaffiliated `grok-dev`, `grok -p <prompt> --no-memory --no-auto-update --always-approve --output-format streaming-json -m <model>`).
     - `pi` (`PI_CODING_AGENT_DIR=/tmp/clean/.pi`, `pi -p --mode json --no-session --no-extensions --no-skills --no-mcp --no-prompt-templates --no-context-files --model <model>`; adds explicit `--skill` / `-e` / MCP config only for declared `augmented` items).
     - `agy` (`HOME=/tmp/clean`, `agy -p --output-format stream-json --disable-slash-commands --dangerously-skip-permissions --settings ... --model <model>`).
     - `hermes` (`HOME=/tmp/clean`, `HERMES_HOME=/tmp/clean/.hermes`, `hermes -z <prompt> --ignore-user-config --ignore-rules --yolo -m <model>`).
     - Generic `cmd` preset driven from `agents.toml` templates.
  2. `mcp-client.ts`: ~70-line native JSON-RPC 2.0 MCP client supporting Streamable HTTP (`fetch`) and stdio (`Bun.spawn`) transports (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`) with explicit per-call timeouts, used by `api-agent` when an `augmented` profile declares `mcp_servers`.
  3. `api-agent.ts`: Standardized TypeScript SQL agent tool loop (~140 lines over `fetch` pointed at the Host Gateway `/llm/:token/:provider` URL) supporting OpenAI-compatible Chat/Responses (`grok`, `kimi-k3`, `gpt`, OpenRouter), Anthropic Messages (`claude`), and Gemini (`gemini`):
     - `raw` mode tools: `run_sql` (calls `/db/:token/query` in `live-db`, or `/db/:token/explain` in `schema-only`) and `submit_sql` (calls `/db/:token/submit`).
     - `augmented` mode additions: `list_skills` + `read_skill` over staged `SKILL.md` bundles and bridged MCP tools from `mcp-client.ts`.
     - `oneshot` mode (`maxTurns = 1`): injects `SchemaCatalog.ddl` directly into the prompt and exposes only `submit_sql`.
  4. `trial-runner.ts`:Bounded-concurrency trial executor (explicit async semaphore `maxConcurrency`, never unbounded `Promise.all`):
     - Prepares `TASK.md` prompt uniformly for every agent (NL question + evidence for Tracks 1 to 3; slow baseline SQL + equivalence optimization contract for Track 4; DDL included automatically in `schema-only` mode).
     - Stages sandbox & augmentation **before** recording `t_start = Bun.nanoseconds()`.
     - Runs harness, extracts `/workspace/answer.sql` fallback if the CLI exited without calling `sqlbench submit`, finalizes Gateway ledger, always destroys sandbox in `finally`, and appends `TrialRecord` atomically to `trials.jsonl` (supporting crash-safe `--resume` by skipping already-completed `(agent, augmentation, taskId)` tuples).
- **Planted-defect tests (`test/harnesses.test.ts`):**
  - Test `api-agent` tool loop end-to-end against a local `Bun.serve` fake Gateway (`/llm` returning a `run_sql` tool call on turn 1 and `submit_sql` on turn 2 + `/db` handling query & submit), verifying exact turn count, `oneshot` single-turn enforcement, and `augmented` skill + HTTP MCP tool bridging.
  - Test all 7 CLI preset command/env builders in both `raw` and `augmented` modes, verifying zero real API keys appear in sandbox env vars (only `trial_<id>` sentinel tokens and `host.docker.internal` URLs) and `grok-cli` rejects `grok-dev` version banners.

---

## 5. Wave 2: CLI wiring and corpus scorer verification (2 parallel sub-agents)

Once Wave 1 branches `1A` through `1G` are merged onto `main` (`just check` green, tagged `wave-1-ready`), two non-overlapping Wave 2 lanes run in parallel.

### Lane 2A: End-to-End CLI & Serial Grading Pipeline (`feat/cli-pipeline`)

- **Owned files:** `src/dialects/registry.ts`, `src/grader/pipeline.ts`, `src/cli.ts`, `test/e2e-pipeline.test.ts`.
- **Implementation steps:**
  1. `src/dialects/registry.ts`: Register `createPostgresDialect` under `"postgres"`.
  2. `src/grader/pipeline.ts`:
     - `gradeRun(runDir, config)`: Reads `trials.jsonl` + `tasks.jsonl`, validates manifest SHA-256, executes correctness + anti-cheat + synthetic counterexample checks + **strictly serial (`concurrency = 1`)** `profileEfficiency` across all trials, computes `pool_best` across all verified submissions in the run (or across multiple compared run dirs), and writes `grades.jsonl`.
     - `verifyScorerAgainstCorpus(corpusDir, dialect)`: Batch runner executing our comparator + counterexample engine over `FLEX`, `sqleq`, and `ParSEval` pairs loaded via `src/corpus/verify-datasets.ts` and reporting exact precision/recall/unsound-refutation counts.
  3. `src/cli.ts`: Full typed subcommand dispatch writing to injected output stream:
     - `sqlbench prepare [--corpus-dir ../corpus] [--tracks 1,2,3,4]`
     - `sqlbench setup-sandboxes [--agents claude-code,codex,...]`
     - `sqlbench verify-scorer [--corpus-dir ../corpus]`
     - `sqlbench run --agents <list> [--profile smoke|core|full] [--augmentation raw|<name>] [--mode live-db|schema-only] [--concurrency 4] [--resume <run-dir>]`
     - `sqlbench grade --run <run-dir> [--compare-runs <dir2,...>]`
     - `sqlbench report --run <run-dir>`
- **Planted-defect tests (`test/e2e-pipeline.test.ts`):**
  - Full in-process E2E integration test using an ephemeral Docker `postgres:17` container (`-p 127.0.0.1::5432`), real `GatewayServer`, a lightweight local mock `SandboxRunner` + real `api-agent` against a local mock LLM server:
    - Agent A submits an index-friendly query; Agent B submits a slower full-scan equivalent query; Agent C submits a hardcoded `SELECT 'Alice'` cheat; Agent D submits a join fan-out duplicate bug.
    - Asserts `trials.jsonl` has `stats_provenance === "wire_verified"`, Agent A wins `pool_best` (`bufferEfficiencyScore === 100`), Agent B gets `0 < bufferEfficiencyScore <= 100`, Agent C is disqualified by `anti-cheat`, Agent D fails multiset `strictEx`, and `report.md` + `report.html` render cleanly.

### Lane 2B: Offline Scorer Verification against `corpus/` (`feat/scorer-audit`)

- **Owned files:** `test/scorer-corpus.test.ts`.
- **Implementation steps:**
  1. Runs `PostgresDialect` (against an ephemeral Docker `postgres:17` container on a random host port) + `compareTables` + `counterexample.ts` over real datasets in `../corpus` (auto-skipping gracefully only when `../corpus` is absent in external CI, while executing in full locally):
     - **`datadog-labs/sqleq/tests/pairs/`:** Asserts **zero unsound refutations** on proven-equivalent PostgreSQL pairs (never claiming two equivalent queries differ) and verifies counterexample recall threshold on non-equivalent pairs.
     - **`HeegyuKim/FLEX/results/agreement/{fp,fn}.jsonl`:** Verifies comparator + counterexample alignment against the 3-expert consensus in `experts_agreement_200.csv`.
     - **`sfu-db/ParSEval/example/postgres/GPT-5.4 (1).csv`:** Verifies schema loading (`*_ri.sql`) and counterexample detection on non-equivalent rewrites.

---

## 6. Wave 3: Live `postgres:17` + `sbx` smoke gate and quality review

After merging `2A` and `2B` onto `main` (`wave-2-ready`), a single coordinator runs the live host verification while read-only review sub-agents audit the codebase in parallel:

1. **Live infrastructure & `sbx` smoke verification (single coordinator on idle host):**
   - Start `docker compose up -d` (`postgres:17`), run `sqlbench prepare` (verifying Track 1 Defog on-disk load + Track 2/3/4 loaders and `tasks.jsonl` digest generation), and run `sqlbench verify-scorer`.
   - Run `sqlbench setup-sandboxes` to cross-compile the Linux `sqlbench` gate binary (`bun build --compile`) and snapshot the local `sbx` template.
   - Run a live `smoke` trial inside a real `sbx` microVM (`--augmentation raw` and an `--augmentation` test skill bundle) and verify:
     - Inside `sbx`, `/Users/...` and `corpus/` do not exist.
     - Direct outbound connections from inside `sbx` to `api.anthropic.com` / `api.openai.com` / host port `5432` are rejected by `sbx policy`.
     - `host.docker.internal:<PORT>` captures wire tokens (`wire_verified`), seals on `sqlbench submit`, grades serially with `EXPLAIN (ANALYZE, BUFFERS)`, and generates `report.md` and `report.html`.
2. **Parallel read-only code-quality & security audit (3 concurrent read-only sub-agents):**
   - **Reviewer A (`thermo-nuclear-code-quality-review`):** Audits all `src/` modules for code-judo simplifications, thin wrappers, optionality/type-boundary leaks, and duplicate helpers.
   - **Reviewer B (`bug-hunt` & SQL edge cases):** Audits `dialects/postgres/`, `grader/`, and `corpus/` for numeric precision, timezone/collation drift, tie-group edge cases, resource leaks, and timeout cleanup.
   - **Reviewer C (Security & anti-cheat audit):** Attempts to break sandbox isolation, trial sealing races, MITM/proxy model guards, and AST literal hardcoding checks.
3. **Final polish & `just check` gate:** Apply any simplifications/fixes from the 3 review sub-agents and confirm `just check` exits `0` with zero warnings.

---

## 7. Merge and wave-transition checklist

At every wave boundary (`W0 -> W1`, `W1 -> W2`, `W2 -> W3`), the coordinator executes this exact sequence:

1. Verify every lane branch passes `just check` in its own worktree (`fmt-check`, `lint`, `deadcode`, `policy`, `shell-lint`, `test`).
2. Verify `git diff --name-only main...feat/<lane>` touches **only** files assigned to `<lane>` in Section 2's ownership table and touches zero human-owned files.
3. Merge lane branches onto `main` (`git merge --no-ff` or clean fast-forward per task commit), remove completed worktrees (`git worktree remove`), and run `just check` on the integrated `main` tree before tagging `wave-<N>-ready` and launching the next wave.
