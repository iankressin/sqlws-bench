import { expect, test } from "bun:test";
import { GOLD_CAPS, SUBMISSION_CAPS, SUBMISSION_EXEC_TIMEOUT_MS } from "../src/types/dialect.ts";

const FIVE_MINUTES_MS = 300_000;
const SIXTY_FOUR_MIB = 67_108_864;

test("a gold and a submission share one result cap, and the gold gets ten times as long", () => {
  expect(GOLD_CAPS).toEqual({
    timeoutMs: FIVE_MINUTES_MS,
    maxRows: 100_000,
    maxBytes: SIXTY_FOUR_MIB,
  });
  expect(SUBMISSION_EXEC_TIMEOUT_MS).toBe(FIVE_MINUTES_MS / 10);
  expect(SUBMISSION_CAPS).toEqual({ ...GOLD_CAPS, timeoutMs: SUBMISSION_EXEC_TIMEOUT_MS });
});
