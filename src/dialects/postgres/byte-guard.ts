import { SQL } from "bun";
import { parse } from "libpg-query";

const INVALID_TEXT_REPRESENTATION = "22P02";
// A record field is at most twice its wire text plus two quotes and a comma, and a record adds two
// parentheses. So record text past twice the room proves the wire text passed the room as well.
const RECORD_BYTES_PER_ROW = 2;
const RECORD_BYTES_PER_COLUMN = 3;
// PostgreSQL's limit on the columns of a row stands in until the first FETCH shows the real count.
export const MAX_ROW_COLUMNS = 1664;

// The names carry a random marker, so the query being read can neither find nor forge them.
export interface ByteGuard {
  readonly marker: string;
  readonly usedSetting: string;
  readonly capSetting: string;
}

export function newByteGuard(): ByteGuard {
  const marker = crypto.randomUUID().replaceAll("-", "");
  return { marker, usedSetting: `bench.used_${marker}`, capSetting: `bench.cap_${marker}` };
}

// The cap that fails a FETCH of batchRows rows only once their wire text passes roomBytes.
export function fetchCapBytes(roomBytes: number, batchRows: number, columns: number): number {
  const overhead = RECORD_BYTES_PER_ROW + RECORD_BYTES_PER_COLUMN * columns;
  return 2 * roomBytes + batchRows * overhead;
}

// Each row adds its record text to a setting the host zeroes before every FETCH, and the row that
// takes the sum past the FETCH's cap fails the FETCH.
export async function guardedCursorSql(cursor: string, sql: string, guard: ByteGuard) {
  const statement = (await parse(sql)).stmts?.[0];
  const text = Buffer.from(sql);
  const start = statement?.stmt_location ?? 0;
  const end = statement?.stmt_len ? start + statement.stmt_len : text.length;
  const [row, used, cap] = [`bench_row_${guard.marker}`, guard.usedSetting, guard.capSetting];
  const width = `octet_length(ROW(${row}.*)::text)`;
  const sum = `set_config('${used}', (current_setting('${used}')::bigint + ${width})::text, true)`;
  // The cast reads a setting, so constant folding cannot fire it at plan time. A letter leads, so
  // it fails on syntax even when the marker starts with ten digits.
  const fail = `('bench_rows ${guard.marker} passed ' || current_setting('${cap}'))::int IS NULL`;
  // The statement may end in a line comment, so the closing parenthesis starts a new line.
  const statementRows = `SELECT * FROM (\n${text.subarray(start, end).toString()}\n) ${row}`;
  // OFFSET 0 keeps the planner from merging the statement with the guard, which would then count
  // rows the statement drops. It sits a level out because the statement may end in its own LIMIT.
  return `DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT ${row}.* FROM (${statementRows} OFFSET 0) ${row}
WHERE CASE WHEN ${sum}::bigint <= current_setting('${cap}')::bigint THEN true ELSE ${fail} END`;
}

export function passedCap(error: unknown, guard: ByteGuard): boolean {
  return (
    error instanceof SQL.PostgresError &&
    error.errno === INVALID_TEXT_REPRESENTATION &&
    error.message.includes(guard.marker)
  );
}
