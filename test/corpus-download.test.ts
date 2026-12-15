import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchPinned, type IngestContext, sha256Hex } from "../src/corpus/manifest.ts";

const dir = await mkdtemp(path.join(tmpdir(), "sqlbench-download-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

test("a download with the wrong bytes is not kept, so the next run downloads again", async () => {
  const [wrong, right] = ["<html>try again later</html>", "the real file"];
  const bodies = [wrong, right];
  const context: IngestContext = {
    corpusDir: dir,
    cacheDir: dir,
    download: async (_url, dest) => {
      await Bun.write(dest, bodies.shift() ?? "a download too many");
    },
    run: () => Promise.reject(new Error("unexpected process")),
  };
  const pin = { url: "https://example.invalid/file", sha256: sha256Hex(right) };
  const dest = path.join(dir, "file.bin");
  const attempt = (): Promise<string> => fetchPinned(context, pin, dest).then(String, String);

  expect(await attempt()).toEndWith(
    `SHA-256 mismatch for ${pin.url}: expected ${pin.sha256}, actual ${sha256Hex(wrong)}`,
  );
  expect(existsSync(dest)).toBe(false);
  expect(await attempt()).toBe(dest);
  expect(await Bun.file(dest).text()).toBe(right);
  expect(await attempt()).toBe(dest);
  expect(bodies).toEqual([]);

  await Bun.write(dest, wrong);
  expect(await attempt()).toStartWith(`Error: ${dest}: SHA-256 mismatch`);
});
