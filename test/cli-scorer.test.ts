import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hostPorts, runCli } from "../src/cli.ts";
import type { CliPorts } from "../src/cli/context.ts";
import { createPostgresAdmin } from "../src/dialects/postgres/index.ts";
import { isDbId } from "../src/types/ids.ts";

const CONTAINER = `sqlbench-test-2a-${process.pid}-scorer`;
const INIT_SCRIPT = path.resolve(import.meta.dir, "../infra/postgres-init.sql");
const ADMIN_PASSWORD = "admin_test_password";
const RO_PASSWORD = "ro_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const SETUP_TIMEOUT_MS = 120_000;
const SCORER_TEST_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 60_000;
const NS_PER_MS = 1_000_000;
const DOCKER_RUN = [
  ...`docker run -d --pull never --name ${CONTAINER} -p 127.0.0.1::5432 -e`.split(" "),
  "POSTGRES_INITDB_ARGS=--locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C.UTF-8",
  `--volume=${INIT_SCRIPT}:/docker-entrypoint-initdb.d/00-sqlbench-roles.sql:ro`,
  ...`-e POSTGRES_USER=bench_admin -e POSTGRES_PASSWORD=${ADMIN_PASSWORD}`.split(" "),
  ...`-e BENCH_PG_RO_PASSWORD=${RO_PASSWORD} postgres:17 -c shared_buffers=32MB`.split(" "),
  ..."-c max_connections=20 -c autovacuum=off".split(" "),
];

const SQLEQ = "datadog-labs/sqleq/tests/pairs/basic";
const FLEX = "HeegyuKim/FLEX/results/agreement";
const PARSEVAL = "sfu-db/ParSEval/example/postgres";
const SHOP_SQL = `CREATE TABLE customer (cid integer PRIMARY KEY, name text NOT NULL);
INSERT INTO customer VALUES (1, 'Alice');
`;
const T_SETUP = 'create table "t" ("id" INTEGER, "x" TEXT);';
const DISTINCT_PAIR = `${T_SETUP}\nSELECT "x" FROM "t";\nSELECT DISTINCT "x" FROM "t";\n`;
const flexRow = (index: number, predSql: string, ex: number): string =>
  `${JSON.stringify({
    index,
    schema: "Database: shop\nCREATE TABLE customer",
    question: "Who is the customer?",
    hint: "",
    gt_sql: "SELECT `name` FROM customer",
    pred_sql: predSql,
    ex,
  })}\n`;
const PARSEVAL_HEADER =
  "db_id,val_id,original_sql,plan_info,retry_count,equiv,pg16_rewritten_runtime,rewrite_success,rewritten_sql,pg16_original_runtime,speedup";
const parsevalRow = (db: string, id: number, equiv: string, rewritten: string): string =>
  `${db},${id},SELECT n_name FROM nation WHERE n_nationkey = 1,,0,${equiv},1,True,${rewritten},2,2.0`;

// The second FLEX row is an EX mismatch the experts accept, which a gold-anchored scorer refutes.
// The sqleq setup of broken_setup holds a statement that fails, and dml is not a SELECT pair.
const CORPUS: Readonly<Record<string, string>> = {
  [`${FLEX}/experts_agreement_200.csv`]: "Index,FN_consensus,FP_consensus\n0,1,0\n",
  [`${FLEX}/fn.jsonl`]: flexRow(1, "SELECT 'Alice'", 1),
  [`${FLEX}/fp.jsonl`]: flexRow(2, "SELECT name, cid FROM customer", 0),
  [`${SQLEQ}/flipped.sql`]: `-- truth: equivalent\n${T_SETUP}\nSELECT "x" FROM "t" WHERE "id" > 1;\nSELECT "x" FROM "t" WHERE 1 < "id";\n`,
  [`${SQLEQ}/distinct.sql`]: `-- truth: not-equivalent\n${DISTINCT_PAIR}`,
  [`${SQLEQ}/broken_setup.sql`]: `-- truth: equivalent\ncreate table "u" ("id" INTEGER);\ncreate tabel oops;\nSELECT "id" FROM "u";\nSELECT "id" FROM "u" WHERE TRUE;\n`,
  [`${SQLEQ}/dml.sql`]: `-- truth: equivalent\n${T_SETUP}\ninsert into "t" values (1, 'a');\ninsert into "t" values (1, 'a');\n`,
  [`${PARSEVAL}/schema/dss.sql`]:
    "CREATE TABLE nation (n_nationkey integer NOT NULL, n_name text);\n",
  [`${PARSEVAL}/schema/dss_ri.sql`]: "ALTER TABLE nation ADD PRIMARY KEY (n_nationkey);\n",
  [`${PARSEVAL}/GPT-5.4 (1).csv`]: [
    PARSEVAL_HEADER,
    parsevalRow("tpch", 1, "True", "SELECT n_name FROM nation WHERE 1 = n_nationkey"),
    parsevalRow("tpch", 2, "False", "SELECT n_name FROM nation WHERE n_nationkey > 1"),
    parsevalRow("mystery", 3, "True", "SELECT n_name FROM nation"),
    // Labelled equivalent, although rows the schema allows tell the two queries apart.
    parsevalRow("tpch", 4, "True", "SELECT n_name FROM nation WHERE n_nationkey > 1"),
    "",
  ].join("\n"),
};

function sh(argv: readonly string[]): string {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...argv], { stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${exitCode}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

setDefaultTimeout(SCORER_TEST_TIMEOUT_MS);

describe("verify-scorer against postgres:17", () => {
  let root = "";
  let ports: CliPorts = hostPorts();

  const verify = async (extra: Readonly<Record<string, string>>) => {
    const corpusDir = await mkdtemp(path.join(root, "corpus-"));
    for (const [file, content] of Object.entries({ ...CORPUS, ...extra })) {
      await Bun.write(path.join(corpusDir, file), content);
    }
    const lines: string[] = [];
    const argv = ["verify-scorer", "--corpus-dir", corpusDir];
    return { code: await runCli(argv, (line) => lines.push(line), ports), lines };
  };

  beforeAll(async () => {
    sh(DOCKER_RUN);
    const hostPort = sh(["docker", "port", CONTAINER, "5432"]).split("\n")[0] ?? "";
    const adminUrl = `postgres://bench_admin:${ADMIN_PASSWORD}@${hostPort}/postgres`;
    const readOnlyUrl = `postgres://bench_ro:${RO_PASSWORD}@${hostPort}/postgres`;
    // The entrypoint runs the init script on a server without TCP, so TCP means the roles exist.
    const deadline = Bun.nanoseconds() + CONTAINER_READY_TIMEOUT_MS * NS_PER_MS;
    while (Bun.spawnSync(["docker", "exec", CONTAINER, "pg_isready", "-h", "localhost"]).exitCode) {
      if (Bun.nanoseconds() > deadline) throw new Error(`${CONTAINER} never accepted TCP`);
      await Bun.sleep(READY_POLL_INTERVAL_MS);
    }
    root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-2a-scorer-"));
    const script = path.join(root, "shop.sql");
    await writeFile(script, SHOP_SQL);
    const birdDb = "bird_shop";
    if (!isDbId(birdDb)) throw new Error(`invalid db id ${birdDb}`);
    const admin = createPostgresAdmin({ adminUrl, readOnlyUrl });
    const built = await admin.buildDatabase(birdDb, [script], BUILD_TIMEOUT_MS);
    if (!built.ok) throw new Error(`buildDatabase failed: ${built.error.message}`);
    const env = { BENCH_PG_ADMIN_URL: adminUrl, BENCH_PG_READONLY_URL: readOnlyUrl };
    ports = { ...hostPorts(), env, rootDir: root };
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    sh(["docker", "rm", "-f", "-v", CONTAINER]);
    if (root !== "") await rm(root, { recursive: true, force: true });
  });

  test("tallies each dataset, and a FLEX or ParSEval disagreement does not fail the check", async () => {
    const { code, lines } = await verify({});
    expect(lines).toEqual([
      "note: parseval: no schema file is known for mystery; its pairs are left out",
      'flex: {"unsoundRefutations":1,"keptEquivalent":0,"refutedDifferent":1,"keptDifferent":0,"skipped":0,"precision":0.5,"recall":1}',
      "flex: refuted equivalent pair bird:2",
      'sqleq: {"unsoundRefutations":0,"keptEquivalent":2,"refutedDifferent":1,"keptDifferent":0,"skipped":1,"precision":1,"recall":1}',
      'parseval: {"unsoundRefutations":1,"keptEquivalent":1,"refutedDifferent":1,"keptDifferent":0,"skipped":0,"precision":0.5,"recall":1}',
      "parseval: refuted equivalent pair tpch:4",
    ]);
    expect(code).toBe(0);
  });

  test("an unsound refutation of a proven pair fails the check and names the pair", async () => {
    const mislabelled = { [`${SQLEQ}/mislabelled.sql`]: `-- truth: equivalent\n${DISTINCT_PAIR}` };
    const { code, lines } = await verify(mislabelled);
    expect(lines).toContain("sqleq: refuted equivalent pair basic/mislabelled.sql");
    expect(code).toBe(1);
  });
});
