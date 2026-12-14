import type { DbId } from "./ids.ts";
import type { SchemaCatalog } from "../types.ts";

// seedDb names a loaded database on which both queries can also run, as FLEX pairs need.
// proven marks a label that proves equivalence, so refuting such a pair fails verify-scorer.
export interface ScorerCase {
  readonly dataset: string;
  readonly id: string;
  readonly catalog: SchemaCatalog;
  readonly seedDb: DbId | null;
  readonly referenceSql: string;
  readonly candidateSql: string;
  readonly equivalent: boolean;
  readonly proven: boolean;
}
