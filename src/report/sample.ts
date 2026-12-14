const PERCENT_SCALE = 100;

export type NonEmpty<Item> = readonly [Item, ...Item[]];

export function nonEmpty<Item>(items: readonly Item[]): NonEmpty<Item> | null {
  const [head, ...rest] = items;
  return head === undefined ? null : [head, ...rest];
}

export function mapNonEmpty<Item, Out>(
  items: NonEmpty<Item>,
  map: (item: Item) => Out,
): NonEmpty<Out> {
  const [head, ...rest] = items;
  return [map(head), ...rest.map(map)];
}

export function groupBy<Item>(
  items: readonly Item[],
  keysOf: (item: Item) => readonly string[],
): Map<string, [Item, ...Item[]]> {
  const groups = new Map<string, [Item, ...Item[]]>();
  for (const item of items) {
    for (const key of keysOf(item)) {
      const group = groups.get(key);
      if (group === undefined) groups.set(key, [item]);
      else group.push(item);
    }
  }
  return groups;
}

export function mean(values: NonEmpty<number>): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function geomean(values: NonEmpty<number>): number {
  return Math.exp(mean(mapNonEmpty(values, Math.log)));
}

// Nearest rank: the smallest observed value with at least `percent` of the sample at or below it.
export function percentile(values: NonEmpty<number>, percent: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percent * sorted.length) / PERCENT_SCALE));
  return sorted[rank - 1] ?? values[0];
}
