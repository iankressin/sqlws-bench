import { afterAll, expect, test } from "bun:test";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseSqlwsLog } from "../src/harnesses/sqlws-use.ts";

const WRAPPER = path.resolve(import.meta.dir, "../augmentations/sqlws/sqlws");
// Stands in for the real binary: its second argument says how to end.
const FAKE = `#!/bin/sh
case $2 in
  pass) echo "PASS  at_most_once(orders)" ;;
  fail) echo "FAIL  at_most_once(orders)"; exit 1 ;;
  refuse) echo "unsupported SQL construct: ORDER BY" >&2; exit 2 ;;
  unloadable) echo "GLIBC_2.39 not found" >&2; exit 1 ;;
  hang) exit 124 ;;
  *) echo "Usage: sqlws" ;;
esac
`;

const root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-sqlws-"));
const bin = path.join(root, "bin");
await mkdir(bin);
await copyFile(WRAPPER, path.join(bin, "sqlws"));
await writeFile(path.join(bin, "sqlws-linux"), FAKE);
for (const name of ["sqlws", "sqlws-linux"]) await chmod(path.join(bin, name), 0o755);
afterAll(() => rm(root, { recursive: true, force: true }));

const NO_CALLS = parseSqlwsLog("");
const ONE_CHECK = { ...NO_CALLS, checks: 1 };

test.each([
  ["check pass", 0, "PASS", { ...ONE_CHECK, proven: 1 }],
  ["check fail", 1, "FAIL", { ...ONE_CHECK, violated: 1 }],
  ["check refuse", 2, "unsupported", { ...ONE_CHECK, rejected: 1 }],
  ["check unloadable", 1, "GLIBC", { ...ONE_CHECK, failed: 1 }],
  ["check hang", 124, "60 s", { ...ONE_CHECK, timedOut: 1 }],
  ["check --help", 0, "Usage", { ...NO_CALLS, other: 1 }],
  ["check pass -h", 0, "PASS", { ...NO_CALLS, other: 1 }],
  ["--version", 0, "Usage", { ...NO_CALLS, other: 1 }],
])("sqlws %s keeps its exit code and output and is counted", async (line, code, said, want) => {
  const log = path.join(root, "sqlws.log");
  await rm(log, { force: true });
  const ran = Bun.spawnSync([path.join(bin, "sqlws"), ...line.split(" ")], { stderr: "pipe" });
  expect(ran.exitCode).toBe(code);
  expect(`${ran.stdout.toString()}${ran.stderr.toString()}`).toContain(said);
  expect(parseSqlwsLog(await Bun.file(log).text())).toEqual(want);
});

test("a check with no exit line is unfinished, and text the wrapper never writes counts nothing", () => {
  const log = "start\nexit 0 12\nstart\nexit 0 0\nexit zero 1\nverdict\n";
  expect(parseSqlwsLog(log)).toEqual({
    ...NO_CALLS,
    checks: 2,
    proven: 1,
    failed: 1,
  });
  expect(parseSqlwsLog("start\nstart\nexit 1 8\n")).toEqual({
    ...NO_CALLS,
    checks: 2,
    violated: 1,
    unfinished: 1,
  });
});
