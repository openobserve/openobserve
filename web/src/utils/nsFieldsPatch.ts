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

// Matches 19+ digit integers in start_time/end_time fields — nanosecond epoch
// values that exceed JS Number precision (safe up to ~15-16 digits).
// (?<!\\) skips escaped-quote sequences (\"start_time\") inside JSON string values.
const NS_FIELDS_RE = /(?<!\\)"(start_time|end_time)"\s*:\s*(\d{19,})/g;

// Injects string shadow fields (_start_time_ns / _end_time_ns) into raw JSON
// before JSON.parse so the exact nanosecond values are preserved as strings.
// streamWorker.js keeps an inline copy of this logic since it cannot import TS.
export function patchNsFieldsInJson(text: string): string {
  NS_FIELDS_RE.lastIndex = 0;
  return text.replace(NS_FIELDS_RE, '"$1":$2,"_$1_ns":"$2"');
}

// 16 digits is the shortest integer that can exceed Number.MAX_SAFE_INTEGER (9007199254740991).
// Fixed length on purpose: a repeat that spans a string overflows the regex stack at a few MiB.
const UNSAFE_INT_START_RE = /[:\s-]\d{16}/g;
const WHITESPACE_RE = /\s/;

const MAX_SAFE_INTEGER_DIGITS = "9007199254740991"; // Number.MAX_SAFE_INTEGER

function exceedsMaxSafeInteger(digits: string): boolean {
  const unsigned = digits[0] === "-" ? digits.slice(1) : digits;
  return unsigned.length !== MAX_SAFE_INTEGER_DIGITS.length
    ? unsigned.length > MAX_SAFE_INTEGER_DIGITS.length
    : unsigned > MAX_SAFE_INTEGER_DIGITS;
}

function isEscaped(text: string, index: number): boolean {
  let start = index;
  while (text[start - 1] === "\\") start--;
  return (index - start) % 2 === 1;
}

function skipWhitespace(text: string, index: number, step: 1 | -1): number {
  for (; ; index += step) {
    const code = text.charCodeAt(index);
    if (code === 32 || (code >= 9 && code <= 13)) continue;
    if (!(code >= 160 && WHITESPACE_RE.test(text[index]))) return index;
  }
}

// Returns the index of the quote that closes the field name before `valueStart`, or -1.
function fieldNameEnd(text: string, valueStart: number): number {
  const colon = skipWhitespace(text, valueStart - 1, -1);
  if (text[colon] !== ":") return -1;
  const quote = skipWhitespace(text, colon - 1, -1);
  return text[quote] === '"' && !isEscaped(text, quote) ? quote : -1;
}

// Quotes integer fields beyond ±(2^53-1) so JSON.parse can't round them (#14376); start_time and
// end_time stay numeric, see patchNsFieldsInJson. streamWorker.js keeps an inline copy.
export function patchUnsafeIntegersInJson(text: string): string {
  let patched = "";
  let copied = 0;
  let nameStart = -1;
  let inString = false;
  let nextQuote = text.indexOf('"');
  UNSAFE_INT_START_RE.lastIndex = 0;
  while (UNSAFE_INT_START_RE.test(text)) {
    let end = UNSAFE_INT_START_RE.lastIndex;
    let start = end - 16;
    while (text[end] >= "0" && text[end] <= "9") end++;
    UNSAFE_INT_START_RE.lastIndex = end;
    if (text[start - 1] === "-") start--;

    const digits = text.slice(start, end);
    if (!exceedsMaxSafeInteger(digits)) continue;
    if (!/[,}\]]/.test(text.charAt(skipWhitespace(text, end, 1)))) continue;
    const nameEnd = fieldNameEnd(text, start);
    if (nameEnd < 0) continue;
    // Pair quotes up to here: `":123...,` can also be the start of a string value.
    for (; nextQuote !== -1 && nextQuote <= nameEnd; nextQuote = text.indexOf('"', nextQuote + 1)) {
      if (isEscaped(text, nextQuote)) continue;
      if (!inString) nameStart = nextQuote;
      inString = !inString;
    }
    if (inString) continue;
    const name = text.slice(nameStart + 1, nameEnd);
    if (name === "start_time" || name === "end_time") continue;

    patched += `${text.slice(copied, nameEnd + 1)}:"${digits}"`;
    copied = end;
  }
  return copied ? patched + text.slice(copied) : text;
}

// Runs both patches: ns shadow fields first, then generic unsafe-integer
// quoting for every other field. Order matters — the ns patch only ever adds
// quoted shadow fields, so it never creates new unsafe bare integers for the
// second pass to trip over.
export function patchLargeNumbersInJson(text: string): string {
  return patchUnsafeIntegersInJson(patchNsFieldsInJson(text));
}
