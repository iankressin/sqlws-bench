# AGENTS.md

This repository (`bench/`) is a self-contained SQL Agent Benchmark written in TypeScript on **Bun `v1.4.5`**. It evaluates AI coding agents and model harnesses inside isolated Docker Sandboxes (`sbx`) across latency, wire-verified cost, result correctness, semantic correctness, and query efficiency.

Dataset preparation reads external benchmark corpora from an explicit `--corpus-dir <path>` boundary parameter (defaulting to `../corpus` when present) and treats that directory as read-only upstream input.

Read this entire file before writing or editing code. Every rule here is mandatory.

---

## 1. Commands

Run all commands from the `bench/` repository root.

- Bootstrap tools and verify guardrails: `./setup.sh`
- Run every mandatory check (format, type-aware lint, TypeScript 7 typecheck, dead-code scan, architectural policy, shellcheck, unit tests): `just check`
- Format TypeScript sources: `just fmt`
- Run one check target: `just fmt-check`, `just lint`, `just deadcode`, `just policy`, `just shell-lint`, `just test`
- Run a single test file: `mise exec -- bun test test/<file>.test.ts`

If `bun --version` is missing or not `1.4.5`, run commands through `mise exec --` or `just`.

---

## 2. Architecture & Layer Ownership (`src/`)

`src/` is a strict one-way dependency DAG enforced mechanically on every `just policy` run. Never bypass a layer boundary.

| Module | Responsibility | Allowed Internal Imports | Forbidden Imports |
| :--- | :--- | :--- | :--- |
| `types.ts` | Branded IDs, discriminated unions, `CanonicalTable`, `SqlAstInfo`, `SchemaCatalog`, `WorkMetrics`, `DialectAdapter`, `AgentHarness`, `TrialRecord` | None | All other `src/*` modules, `libpg-query`, `@modelcontextprotocol/sdk`, `Bun.SQL` |
| `config.ts` | Boundary parsing and validation of `agents.toml`, `profiles.toml`, `pricing.toml`, CLI args, and `Bun.env` | `types.ts` | `dialects/*`, `gateway/*`, `sandbox/*`, `harnesses/*`, `grader/*`, `corpus/*`, `report/*` |
| `dialects/<name>/` | Engine-specific SQL parser, read-only query driver, `EXPLAIN` efficiency profiler, synthetic instance runner | `types.ts` | Any sibling `dialects/<other>/`, `gateway/*`, `sandbox/*`, `harnesses/*`, `grader/*`, `corpus/*`, `report/*` |
| `dialects/registry.ts` | Maps `DialectId` to `DialectAdapter` | `types.ts`, `dialects/*` | `gateway/*`, `sandbox/*`, `harnesses/*`, `grader/*`, `corpus/*`, `report/*` |
| `corpus/` | Dataset hydration, gold scrubbing, manifest compilation | `types.ts`, `dialects/registry.ts` | `dialects/<name>/*`, `gateway/*`, `sandbox/*`, `harnesses/*`, `report/*`, `libpg-query` |
| `gateway/` | Host `Bun.serve` HTTP gateway: LLM wire metering proxy, auth swap, model guard, Task DB Gate, one-way trial sealing | `types.ts`, `dialects/registry.ts` | `dialects/<name>/*`, `sandbox/*`, `harnesses/*`, `grader/*`, `corpus/*`, `report/*`, `libpg-query` |
| `sandbox/` | `sbx` microVM lifecycle, network policy, `raw` vs `augmented` bundle materialization | `types.ts` | `dialects/*`, `gateway/*`, `harnesses/*`, `grader/*`, `corpus/*`, `report/*`, `Bun.SQL`, `libpg-query` |
| `harnesses/` | 7 CLI agent presets (`claude-code`, `codex`, `gemini-cli`, `grok-cli`, `pi`, `agy`, `hermes`), generic `cmd`, and `api-agent` loop | `types.ts`, `sandbox/*` | `dialects/*`, `gateway/*`, `grader/*`, `corpus/*`, `report/*`, `Bun.SQL`, `libpg-query` |
| `grader/` | Engine-agnostic multiset/tie-aware comparator, AST anti-hardcoding audit, synthetic counterexample checks, efficiency rollups | `types.ts`, `dialects/registry.ts` | `dialects/<name>/*`, `gateway/*`, `sandbox/*`, `harnesses/*`, `corpus/*`, `report/*`, `libpg-query` |
| `report/` | Pure transformations from `(config, trials, grades)` to Markdown and HTML reports | `types.ts` | All I/O layers (`dialects/*`, `gateway/*`, `sandbox/*`, `harnesses/*`, `grader/*`, `corpus/*`), `Bun.SQL`, `Bun.spawn` |
| `cli.ts` | Thin CLI dispatcher wiring `config.ts` to commands and an injected output stream | Any `src/*` module except `dialects/<name>/*` directly | `libpg-query` |

### Human-Owned Files (Hard Stop)

Do **not** modify any of the following without presenting a written plan and receiving explicit human approval:

- `AGENTS.md`, `CLAUDE.md`, `benchmark-scope.md`, `benchmark-plan.md`
- `justfile`, `mise.toml`, `setup.sh`
- `tsconfig.json`, `.oxlintrc.json`, `knip.json`, `scripts/policy.ts`
- External corpus directories passed via `--corpus-dir` (immutable upstream input data)

---

## 3. Mandatory Workflow

1. **Plan first:** Before writing code, state the exact files to touch, the invariant being introduced or changed, and how it will fail-then-pass under test.
2. **Search for code-judo simplifications:** Before adding branches, options, or helper layers, look for a cleaner data model that deletes the special case entirely. Prefer fewer concepts, fewer files, and fewer lines of code.
3. **Keep diffs surgical:** Touch only what the current task requires. Do not reformat, rename, or refactor unrelated files.
4. **Never weaken guardrails:** Do not relax `tsconfig.json`, `.oxlintrc.json`, `knip.json`, `scripts/policy.ts`, timeouts, or test assertions to make a check pass. Fix the code.
5. **No unapproved dependencies:** Every runtime and dev dependency must earn its keep against Bun v1.4.5 built-ins (`Bun.SQL`, `Bun.serve`, `Bun.spawn`, `Bun.TOML.parse`, `Bun.CryptoHasher`, `Bun.nanoseconds()`, `bun:test`, `bun fmt`). Do not add packages to `package.json` without approval, and add approved packages only in the commit that imports them so `knip` stays green.

---

## 4. Readability & TypeScript Standards

Write direct, boring, auditable TypeScript.

- **Domain types over primitives:** Use branded types and discriminated unions (`TaskId`, `TrialToken`, `DialectId`, `CanonicalValue`, `StatsProvenance`) rather than raw `string` maps or boolean mode tuples.
- **Exhaustive branching:** Every `switch` over a union must be exhaustive (`typescript/switch-exhaustiveness-check` is an error). Never hide unhandled variants behind a catch-all `default:` arm.
- **Zero type escape hatches:** `any`, `as unknown as`, unsafe narrowing assertions (`typescript/no-unsafe-type-assertion`), non-null assertions (`x!`), `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, and `oxlint-disable` are banned and rejected by `just check`.
- **Validate at the boundary, trust inside:** Parse environment variables (`Bun.env`), CLI flags, TOML files, and external JSON payloads once in `config.ts` or wire decoders, failing with an error that names the file, key, and offending value. `process.env` and `Bun.env` are banned outside `src/cli.ts` and `src/config.ts`.
- **Flat, bounded files and functions:** Keep files <= 400 non-blank/non-comment lines, functions <= 80 lines, block nesting depth <= 3, cyclomatic complexity <= 12, and parameter lists <= 4 (use a typed options object instead of positional flags). Prefer early returns over nested `if`/`else` chains.
- **No wrapper or barrel slop:** Do not create `index.ts` barrel re-export files (allowed only at `src/dialects/<dialect>/index.ts`), single-use pass-through helpers, OOP class hierarchies where plain functions + typed records suffice, or speculative abstractions with one caller.
- **Bound all work with unit-named constants:** Every timeout, row cap, byte limit, batch size, and concurrency limit must be an explicit named constant carrying its unit (`EXPLORATORY_QUERY_TIMEOUT_MS`, `MAX_GATE_RESPONSE_BYTES`, `WARMUP_EXPLAIN_RUNS`). Pass critical timeouts explicitly at call sites rather than relying on library defaults.
- **Testable output:** Library modules must never call `console.log` or `console.error` (`no-console` is enforced outside `src/cli.ts` and `scripts/`). Pass an explicit writer or return structured values.
- **Explicit error handling:** Never write empty or silent fallback `catch` blocks (`catch { return null }`). Return typed result unions (`{ ok: true; value: T } | { ok: false; error: E }`) for expected domain failures (SQL syntax errors, timeouts, policy rejections) and throw rich `Error`s with `cause` only for unexpected programmer or infrastructure faults.

---

## 5. Performance Standards

- **Stream hot paths without buffering:** In `gateway/llm-proxy.ts`, stream SSE and chunked HTTP bodies directly through `TransformStream` while incrementally parsing `usage` frames. Never buffer a full LLM completion in memory before forwarding bytes to the agent.
- **Preserve wire precision without object bloat:** In `dialects/postgres/`, query via `Bun.SQL` `.unsafe(sql).values()` + `result.columns` so rows arrive as flat positional arrays (handling duplicate column names cleanly and avoiding per-row object allocation) while `NUMERIC` and `INT8` stay exact strings.
- **Sub-quadratic algorithms on result sets:** Multiset comparison, tie-group partitioning, and column permutation matching in `grader/compare.ts` must hash and sort canonical row keys in `O(N log N)` or `O(N)`. Never write `O(N^2)` row-by-row linear scans that stall on 50,000-row outputs.
- **Monotonic clocks only:** All benchmark durations (`ttfq_ms`, `ttfs_ms`, `llm_network_ms`, `db_exec_ms`) must come from `Bun.nanoseconds()` on the host. `Date.now()` and `performance.now()` are banned in `gateway/` and `harnesses/` (`Date` is allowed only for human wall-clock ISO timestamps in run metadata).
- **Concurrency isolation:** Bound parallel `sbx` sandboxes during `run` with an explicit semaphore. Run `grade` efficiency profiling strictly serially (`concurrency = 1`) against an idle database container after 1 warm-up execution so CPU and buffer measurements never contend.

---

## 6. Testability & Verification Standards

- **Pure core, thin injected ports:** Keep `grader/compare.ts`, `grader/anti-cheat.ts`, `grader/efficiency.ts`, `report/`, `sandbox/augmentation.ts` path planning, and SSE usage parsers pure (data in, data out). Inject narrow interfaces (`Clock`, `DialectAdapter`, `SandboxRunner`, `FetchFn`) into `gateway/` and `harnesses/`.
- **No module or spy monkey-patching:** `mock.module`, `spyOn`, and global prototype mutation are banned by `just policy`. Use plain in-memory fake implementations of narrow interfaces for unit tests, and run real integration tests against Docker `postgres:17` and real corpus datasets (`FLEX`, `sqleq`, `ParSEval`).
- **Watch every test fail first:** Before trusting a new test, plant the exact bug it guards against (for example: duplicate rows in bag comparison, swapped columns, forged model ID, `NULL` in `NOT IN`, or post-submit token reuse), watch `just test` fail, then restore the fix.
- **Trim redundant tests:** Consolidate variations of the same invariant into one table-driven loop or `test.each` table. Every `test(...)` block must execute real assertions (`expect(...)`); zero-assertion smoke tests, `.only`, `.skip`, and `.todo` are rejected by `just policy`.
- **Mandatory SQL edge-case matrix:** Any change to `DialectAdapter`, `compare.ts`, or `anti-cheat.ts` must test `NULL` three-valued logic, empty result sets (`0` rows), duplicate rows (multiset multiplicity), duplicate column names, `NUMERIC` vs `FLOAT8` tolerance, and `ORDER BY` tie groups.

---

## 7. Comment & Prose Policy (Strict Anti-Slop)

Code must explain itself through accurate names, small functions, and explicit types.

### Allowed Comments (1 to 2 lines maximum)

A comment is permitted **only** when it records a non-obvious fact invisible in the TypeScript types:
- SQL semantics (`// SQL SUM over zero rows returns NULL, whereas COUNT returns 0.`)
- Wire-protocol or CLI quirks (`// sbx maps host.docker.internal to localhost before evaluating network policy rules.`)
- Security and anti-cheating invariants (`// Revoke trialToken before replying so concurrent in-flight requests cannot race the seal.`)
- Measured performance trade-offs (`// Positional .values() avoids colliding on duplicate SQL column aliases and cuts row allocation.`)

### Banned Comments (Mechanically Rejected by `just policy`)

- JSDoc signature echoes (`/** ... @param ... @returns ... */` repeating parameter names or types).
- Decorative separators and banners (`// ====`, `// ----`, `/* **** */`, ALL-CAPS section headers).
- Step-by-step workflow narration (`// Step 1:`, `// First, validate...`, `// Finally, return...`) and end markers (`// end if`).
- Decorative emojis anywhere in code or comments.
- Vague placeholders (`TODO`, `FIXME`, `HACK`, `XXX`) and commented-out code.
- Multi-paragraph essay comments (> 2 consecutive `//` lines). Cut every legitimate note to one or two direct sentences.

### Prose & Documentation

Write docs, error messages, and commit messages in plain, direct English using active voice. Never use em dashes or en dashes as clause connectors, decorative emojis in headings, or empty AI filler words.

---

## 8. Definition of Done

A task is complete only when:

1. `just check` exits `0` (`fmt-check`, `lint`, `deadcode`, `policy`, `shell-lint`, `test`) with zero errors and zero warnings.
2. No human-owned file was modified without prior approval.
3. Every changed behavior has a lean, non-redundant test that was observed failing against the planted defect first.
4. Your summary lists the files changed, the invariant verified, and the exact `just check` outcome.
