// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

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
  /** A query that equals one of these ranks the row with every other row of the topic. */
  topics?: string[];
}

// Path and word separators: a typed path and a label's own arrow or dash then compare alike.
const SEPARATORS = /[\s/\\_\-:>\u203a\u2013\u2014]+/gu;

export const foldText = (text: string): string =>
  text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(SEPARATORS, " ").trim();

const isWordChar = (char: string | undefined) => !!char && /[\p{L}\p{N}]/u.test(char);

function startsWord(text: string, query: string): boolean {
  for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + 1))
    if (!isWordChar(text[at - 1])) return true;
  return false;
}

/** Whether the query is, as a whole, one of the row's topics. */
export function matchesTopic(
  item: Rankable,
  query: string,
  fold: (_text: string) => string,
): boolean {
  const folded = fold(query.trim());
  return !!folded && (item.topics ?? []).some((topic) => fold(topic) === folded);
}

/**
 * 0 exact label, 1 section, topic or rail child name, 2 prefix or a rail child's word start,
 * 3 word start, 4 label substring, 5 keyword or id word start; -1 for no match.
 */
function tier(item: Rankable, query: string, fold: (_text: string) => string): number {
  const label = fold(item.name);
  const leaf = fold(item.leaf ?? item.name);
  if (label === query) return 0;
  if ((item.sections ?? []).some((section) => fold(section) === query)) return 1;
  if (matchesTopic(item, query, fold)) return 1;
  if (leaf === query) return item.table ? 2 : 1;
  if (label.startsWith(query) || leaf.startsWith(query)) return 2;
  // A rail child named after the word, such as "All Alerts", ranks with the table rows that start with it.
  if (!item.table && item.leaf && startsWord(leaf, query)) return 2;
  if (startsWord(label, query)) return 3;
  const words = query.split(/\s+/).filter(Boolean);
  if (label.includes(query) || words.every((word) => label.includes(word))) return 4;
  const rest = fold(`${label} ${(item.keywords ?? []).join(" ")} ${item.id}`);
  return words.every((word) => startsWord(rest, word)) ? 5 : -1;
}

const TYPO_TIER = 6;
const MIN_TYPO_LENGTH = 4;
// A longer product name is no typo of a shorter word: codex is not code.
const MIN_INDEL_LENGTH = 5;

/** Damerau-Levenshtein distance of at most one edit: a swap, insertion, deletion or substitution. */
function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  if (a.length !== b.length && Math.min(a.length, b.length) < MIN_INDEL_LENGTH) return false;
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at++;
  if (at === a.length && at === b.length) return true;
  const rest = (x: string, skip: number) => x.slice(at + skip);
  if (a.length === b.length)
    return (
      rest(a, 1) === rest(b, 1) ||
      (a[at] === b[at + 1] && a[at + 1] === b[at] && rest(a, 2) === rest(b, 2))
    );
  return a.length > b.length ? rest(a, 1) === rest(b, 0) : rest(a, 0) === rest(b, 1);
}

const wordsOf = (text: string) => text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** A label word within one edit of the typed word, counting the word's singular as the word. */
function nearWord(typed: string, labelWords: string[]): boolean {
  return labelWords.some(
    (word) =>
      word.length >= MIN_TYPO_LENGTH &&
      (withinOneEdit(typed, word) || withinOneEdit(typed, word.replace(/s$/, ""))),
  );
}

/** Whether every typed word is in the label or one edit from a label word, with at least one such typo. */
function typoMatch(item: Rankable, query: string, fold: (_text: string) => string): boolean {
  const label = fold(`${item.name} ${item.leaf ?? ""}`);
  const labelWords = wordsOf(label);
  const typed = wordsOf(query);
  const near = typed.filter((word) => word.length >= MIN_TYPO_LENGTH && !label.includes(word));
  return (
    near.length > 0 &&
    near.every((word) => nearWord(word, labelWords)) &&
    typed.every((word) => label.includes(word) || near.includes(word))
  );
}

/** The matches of `query`, best tier first and in the given order within a tier. */
export function rankMatches<T extends Rankable>(
  items: T[],
  query: string,
  fold: (_text: string) => string,
): T[] {
  const folded = fold(query.trim());
  // A query of only separators names nothing, where an empty one lists everything.
  if (!folded) return query.trim() ? [] : items;
  const ranked = items
    .map((item, index) => ({ item, index, rank: tier(item, folded, fold) }))
    .filter(({ rank }) => rank >= 0);
  // A typo is a last resort: it is tried only when nothing matched as typed.
  const matched = ranked.length
    ? ranked
    : items
        .map((item, index) => ({ item, index, rank: TYPO_TIER }))
        .filter(({ item }) => typoMatch(item, folded, fold));
  return matched.sort((a, b) => a.rank - b.rank || a.index - b.index).map(({ item }) => item);
}

const VERB = /^(?:add|create|new|connect|set up|setup|make)\s+(?=\S)/;

/** The query without a leading verb of intent, so `connect claude` is looked up as `claude`. */
export function intentTerm(
  query: string,
  fold: (_text: string) => string,
): { term: string; verb: boolean } {
  const folded = fold(query.trim()).replace(/\s+/g, " ");
  const noun = folded.replace(VERB, "");
  return noun !== folded && noun ? { term: noun, verb: true } : { term: folded, verb: false };
}

const QUESTION_WORDS = new Set(["how", "why", "what", "whats", "where", "when", "can", "does"]);
// These also open page names, so a lone one stays a search; `who` and `do` ask only with a `?`
// ("who is on call" and "do not disturb" are pages).
const ASKING_WORDS = new Set([
  ...["is", "are", "was", "were", "which", "whom", "whose", "should", "did"],
  ...["will", "would", "could", "may", "might", "has", "have"],
]);
const REQUEST_WORDS = new Set([
  ...["show", "tell", "explain", "list", "find", "give", "help"],
  ...["summarize", "summarise", "describe", "compare"],
]);
const MIN_REQUEST_WORDS = 3;

/** A query that reads as a question or request to the assistant, not as a search for a page. */
export function isQuestion(query: string): boolean {
  const text = query.trim();
  if (/[?\uFF1F\u061F]$/.test(text)) return /[\p{L}\p{N}]/u.test(text);
  const words = text.toLowerCase().split(/\s+/);
  const first = (words[0] ?? "").replace(/['\u2019]s$/, "");
  if (QUESTION_WORDS.has(first)) return true;
  if (ASKING_WORDS.has(first)) return words.length >= 2;
  return REQUEST_WORDS.has(first) && words.length >= MIN_REQUEST_WORDS;
}

/** How many ranked rows to show: the cap, or every row that is the typed section or parent itself. */
export function rowLimit<T extends Rankable>(
  ranked: T[],
  query: string,
  fold: (_text: string) => string,
  cap: number,
): number {
  const folded = fold(query.trim());
  if (!folded) return BROWSE_ROW_CAP;
  const whole = ranked.filter((item) => {
    const rank = tier(item, folded, fold);
    return rank >= 0 && rank <= 1;
  }).length;
  return Math.max(cap, whole);
}
