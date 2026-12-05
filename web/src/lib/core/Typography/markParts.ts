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

/** A run of a text, marked when it matches one of the terms. */
export interface MarkPart {
  text: string;
  hit: boolean;
}

/** The text cut into runs, each case-insensitive match of a term marked; the longest term wins where two overlap. */
export function markParts(text: string, terms: readonly string[]): MarkPart[] {
  let parts: MarkPart[] = [{ text, hit: false }];
  const needles = [...new Set(terms.map((term) => term.trim().toLowerCase()).filter(Boolean))];
  for (const needle of needles.sort((a, b) => b.length - a.length))
    parts = parts.flatMap((part) => (part.hit ? [part] : split(part.text, needle)));
  return parts;
}

function split(text: string, needle: string): MarkPart[] {
  const lower = text.toLowerCase();
  const parts: MarkPart[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
    if (at > from) parts.push({ text: text.slice(from, at), hit: false });
    parts.push({ text: text.slice(at, at + needle.length), hit: true });
    from = at + needle.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), hit: false });
  return parts.length ? parts : [{ text, hit: false }];
}
