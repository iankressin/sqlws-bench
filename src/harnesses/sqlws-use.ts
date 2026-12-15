import path from "node:path";
import type { AugmentationProfile } from "../types/harness.ts";
import type { SandboxHandle, SandboxRunner } from "../types/sandbox.ts";
import type { SqlwsUse } from "../types/trial.ts";

// augmentations/sqlws/sqlws writes this file beside the folder it is staged in.
const SQLWS_LOG = "/tmp/clean/sqlws.log";
const WRAPPER_NAME = "sqlws";
const EXIT_LINE = /^exit (\d+) (\d+)$/;

type CheckEnd = "proven" | "violated" | "rejected" | "timedOut" | "failed";

// A binary that cannot load also exits 1, so a verdict counts only when sqlws printed a report.
function checkEnd(exitCode: number, printedChars: number): CheckEnd {
  if (exitCode === 2) return "rejected";
  // timeout exits 124, or 137 when it had to kill the solver.
  if (exitCode === 124 || exitCode === 137) return "timedOut";
  if (exitCode > 1 || printedChars === 0) return "failed";
  return exitCode === 0 ? "proven" : "violated";
}

export function parseSqlwsLog(log: string): SqlwsUse {
  const ends = { proven: 0, violated: 0, rejected: 0, timedOut: 0, failed: 0 };
  let [checks, other, ended] = [0, 0, 0];
  for (const line of log.split("\n")) {
    const exit = EXIT_LINE.exec(line);
    if (line === "start") checks += 1;
    if (line === "other") other += 1;
    if (exit === null) continue;
    ended += 1;
    ends[checkEnd(Number(exit[1]), Number(exit[2]))] += 1;
  }
  return { checks, ...ends, unfinished: checks - ended, other };
}

// Null means the profile stages no sqlws, which differs from a trial that had it and never ran it.
export async function readSqlwsUse(
  runner: SandboxRunner,
  sandbox: SandboxHandle | null,
  profile: AugmentationProfile,
): Promise<SqlwsUse | null> {
  const staged = profile.extraBinaries.some((file) => path.basename(file) === WRAPPER_NAME);
  if (sandbox === null || !staged) return null;
  return parseSqlwsLog((await runner.extractFile(sandbox, SQLWS_LOG)) ?? "");
}
