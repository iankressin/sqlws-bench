import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { copyPatchedCrate } from "../src/corpus/track4.ts";

const scratch: string[] = [];
const failure = (work: Promise<unknown>): Promise<string> => work.then(String, String);

afterAll(async () => {
  await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("a crate copy leaves out target, .git and workload; each edit must match once", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sqlbench-crate-"));
  scratch.push(dir);
  const crate = path.join(dir, "crate");
  const main = `fn pick<'a, T>(xs: &'a [T]) -> &'a T { &xs[0] }
fn agent() -> &'static str {
    match 0 {
        _ => pick(&["a"]),
    }
}
fn main() { print!("{}", agent()); }
`;
  const files = {
    "Cargo.toml": "",
    "src/main.rs": main,
    "target/x": "",
    ".git/x": "",
    "workload/x": "",
  };
  await Promise.all(
    Object.entries(files).map(([file, text]) => Bun.write(`${crate}/${file}`, text)),
  );
  const edit = { file: "src/main.rs", from: "_ => pick(", to: "_ => *pick(" };
  const copy = path.join(dir, "copy");
  await copyPatchedCrate(crate, copy, [edit]);
  const copied = await Array.fromAsync(new Bun.Glob("**").scan({ cwd: copy, dot: true }));
  expect(copied.sort()).toEqual(["Cargo.toml", "src/main.rs"]);
  const patched = main.replace(edit.from, edit.to);
  expect(await Bun.file(path.join(copy, "src/main.rs")).text()).toBe(patched);
  expect(await Bun.file(path.join(crate, "src/main.rs")).text()).toBe(main);
  for (const [from, times] of [
    ["_ => *pick(", 0],
    ["fn ", 3],
  ] as const) {
    const bad = copyPatchedCrate(crate, path.join(dir, `bad${times}`), [{ ...edit, from }]);
    const message = `main.rs: expected "${from}" once, found it ${times} times`;
    expect(await failure(bad)).toContain(message);
  }
});
