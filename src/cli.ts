const USAGE = "Usage: sqlbench <prepare|setup-sandboxes|verify-scorer|run|grade|report>";

export function runCli(argv: readonly string[], write: (line: string) => void): number {
  const cmd = argv[0];
  if (cmd === undefined || cmd === "--help" || cmd === "-h") {
    write(USAGE);
    return 0;
  }
  write(`Unknown command: ${cmd}\n${USAGE}`);
  return 1;
}

if (import.meta.main) {
  process.exitCode = runCli(Bun.argv.slice(2), (line) => {
    void Bun.write(Bun.stdout, `${line}\n`);
  });
}
