/** Rows shown for a typed query; the empty query keeps the first few in rail order. */
export const MATCHED_ROW_CAP = 8;
export const BROWSE_ROW_CAP = 5;

export interface Rankable {
  id: string;
  name: string;
  /** The child part of `name`, so a typed child name outranks one that only the parent shares. */
  leaf?: string;
  /** Titles of the sections this row belongs to; a typed section name opens its first rail row. */
  sections?: string[];
  /** A row from the palette-only table, which never outranks the rail row of its section. */
  table?: boolean;
  keywords?: string[];
}

const isWordChar = (char: string | undefined) => !!char && /[\p{L}\p{N}]/u.test(char);

function startsWord(text: string, query: string): boolean {
  for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + 1))
    if (!isWordChar(text[at - 1])) return true;
  return false;
}

/** 0 exact label, 1 section or rail child name, 2 prefix, 3 word start, 4 substring of the label, 5 keywords or id; -1 for no match. */
function tier(item: Rankable, query: string, fold: (_text: string) => string): number {
  const label = fold(item.name);
  const leaf = fold(item.leaf ?? item.name);
  if (label === query) return 0;
  if ((item.sections ?? []).some((section) => fold(section) === query)) return 1;
  if (leaf === query) return item.table ? 2 : 1;
  if (label.startsWith(query) || leaf.startsWith(query)) return 2;
  if (startsWord(label, query)) return 3;
  const words = query.split(/\s+/).filter(Boolean);
  if (label.includes(query) || words.every((word) => label.includes(word))) return 4;
  const rest = fold(`${label} ${(item.keywords ?? []).join(" ")} ${item.id}`);
  return words.every((word) => rest.includes(word)) ? 5 : -1;
}

/** The matches of `query`, best tier first and in the given order within a tier. */
export function rankMatches<T extends Rankable>(
  items: T[],
  query: string,
  fold: (_text: string) => string,
): T[] {
  const folded = fold(query.trim());
  if (!folded) return items;
  return items
    .map((item, index) => ({ item, index, rank: tier(item, folded, fold) }))
    .filter(({ rank }) => rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ item }) => item);
}
