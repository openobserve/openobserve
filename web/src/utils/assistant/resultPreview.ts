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

import { REDACTED, isSecretKey, redactPreviewText as redactShapes } from "./prompts/redact";

// The same caps as o2-ai's RESULT_PREVIEW_* and the server projection's PREVIEW_*.
const MAX_ITEMS = 10;
const MAX_COLUMNS = 6;
const MAX_FIELDS = 12;
const MAX_CHARS = 200;
const MAX_IDS = 8;
const MAX_KEY_CHARS = 64;

const LIST_KEYS = ["list", "data", "items", "hits", "dashboards", "incidents", "alerts", "streams"];

const LEAD_KEYS = [
  "name",
  "title",
  "stream_type",
  "type",
  "status",
  "state",
  "severity",
  "enabled",
  "stats.doc_num",
];

const VERSIONS = ["v8", "v7", "v6", "v5"];

// Only a tool that lists or searches shows rows; a read of one object keeps its fields.
const LISTING_TOOL = /^(list|search)|(list|history|traces|values|patterns)$/i;

const ID_KEY = /^(id|name|folder|.+_id|.+Id)$/;

// Beyond the shared secret keys: a webhook, passcode or access key is a credential whatever it holds.
const PREVIEW_SECRET_KEY = /webhook|passcode|access[-_]?key/i;

// A credential under a key: a JSON string, a string inside one, or a list, each to its unescaped end.
const PREVIEW_SECRET_SHAPES: readonly RegExp[] = [
  // A plain cookie header holds every cookie to its line end, not only the first.
  /((?:set-)?cookie\s*:\s*)[^\r\n"'\\[]+/gi,
  new RegExp(
    String.raw`((?:authorization|cookie|private[-_]?key|passcode|access[-_]?key|credential|passw(?:or)?d|pwd|secret|token|api[-_]?key|webhook)[a-z0-9_.-]{0,64}\\?["']?\s*[:=]\s*)` +
      String.raw`(?:\\"(?:[^\\"]|\\[^"\\]|\\\\(?:[^\\]|\\[\s\S]))*(?:\\")?` +
      String.raw`|"(?:[^"\\]|\\[\s\S])*"?|'(?:[^'\\]|\\[\s\S])*'?` +
      String.raw`|\[(?:[^\]"\\]|"(?:[^"\\]|\\[\s\S])*"?` +
      String.raw`|\\"(?:[^\\"]|\\[^"\\]|\\\\(?:[^\\]|\\[\s\S]))*(?:\\")?|\\[^"])*\]?` +
      String.raw`|[^\s&,;"'\\\[]+)`,
    "gi",
  ),
  // A JWT the scan cut before its last segment is still a JWT.
  /()(?<![A-Za-z0-9_-])eyJ[a-z0-9_-]{8,}(?:\.[a-z0-9_-]*){0,2}$/i,
];

// A signed URL's query parameter, whose name and separators may be percent-encoded.
const SIGNED_PARAM =
  /(?:[?&]|%3[fF]|%26)((?:[A-Za-z0-9_.-]|%(?:[014-9A-Fa-f][0-9A-Fa-f]|2[0-57-9A-Fa-f]|3[0-9A-Ca-cEe])){1,128})(?:=|%3[dD])/g;
const SIGNED_VALUE = /(?:[^&#\s"'%]|%(?:[013-9A-Fa-f][0-9A-Fa-f]|2[0-57-9A-Fa-f]))+/y;
const SIGNED_NAME = /sig|credential|token|key|auth|secret|session/;
const PERCENT = /%([0-9A-Fa-f]{2})/g;

// The redactor reads this far past the display cut, so a secret straddling the cut is seen whole.
const SCAN_CHARS = 2 * MAX_CHARS;

// A query's rows keep the trail's longer cells; a preview's cells are cut at MAX_CHARS.
const HIT_CHARS = 500;

// A webhook's secret is its path, so a URL under such a key keeps only its host.
const URL_KEY = /url|uri|endpoint|dsn/i;

const URL_PARTS = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#@\s]*@)?([^/?#\s]*)([\s\S]*)$/i;

// An older agent's SearchSQL body, even one with no hits, is its count and timing, not an object.
const SQL_TOOL = /^(o2_)?SearchSQL$/;
const SQL_BODY_KEYS = ["hits", "total", "took"];

// Shapes a current agent already sends: a query's hits, a preview, or a CLI or VRL result.
const SENT_SHAPES = ["hits", "items", "fields", "stdout", "output", "input", "exit_code"];

type Cell = string | number | boolean | null;
type Body = Record<string, unknown>;

/** A displayable cell before redaction: its full key and its raw value. */
interface RawCell {
  name: string;
  value: unknown;
}

/** An older agent's raw tool body as the preview a current one sends; null when it has nothing to show. */
export function previewResponse(tool: string, body: unknown): Body | null {
  if (!body || typeof body !== "object") return null;
  if (Array.isArray(body) ? !body.length : !Object.keys(body).length) return null;
  const rows = Array.isArray(body) || LISTING_TOOL.test(tool) ? listedRows(body) : null;
  if (rows) return listPreview(body, rows);
  return Array.isArray(body) ? null : objectPreview(body as Body);
}

/** A tool response as the walkthrough reads it: always bounded and redacted, whichever agent sent it. */
export function previewOrRaw(tool: string, raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const sqlBody = SQL_TOOL.test(tool) && SQL_BODY_KEYS.some((key) => key in raw);
  if (Array.isArray(raw) || !(sqlBody || SENT_SHAPES.some((key) => key in raw)))
    return previewResponse(tool, raw) ?? raw;
  const sent = raw as Body;
  const out: Body = { ...sent };
  if (Array.isArray(sent.hits)) out.hits = sent.hits.map(redactedHit);
  if (Array.isArray(sent.items)) Object.assign(out, sentList(sent, sent.items));
  if (Array.isArray(sent.fields)) out.fields = sentFields(sent.fields);
  return out;
}

function listedRows(body: object): unknown[] | null {
  if (Array.isArray(body)) return body;
  const map = body as Body;
  const keyed = LIST_KEYS.find((key) => Array.isArray(map[key]));
  if (keyed) return map[keyed] as unknown[];
  const lists = Object.values(map).filter(
    (value): value is unknown[] =>
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((item) => !!item && typeof item === "object" && !Array.isArray(item)),
  );
  return lists.length === 1 ? lists[0] : null;
}

function listPreview(body: object, rows: unknown[]): Body {
  const flat = rows.slice(0, MAX_ITEMS).map(rowCells);
  const columns = leadFirst(flat.flatMap((row) => [...row.keys()])).slice(0, MAX_COLUMNS);
  const took = Array.isArray(body) ? undefined : (body as Body).took;
  return {
    columns,
    items: keptItems(flat, columns),
    total: totalOf(body, rows.length),
    ...(typeof took === "number" && Number.isFinite(took) && { took }),
  };
}

// A current agent's rows keep the columns it named; an older agent's are chosen here.
function sentList(body: Body, rows: unknown[]): Body {
  const flat = rows.slice(0, MAX_ITEMS).map(rowCells);
  const named = Array.isArray(body.columns)
    ? body.columns.filter((key): key is string => typeof key === "string")
    : null;
  const columns = (named ?? leadFirst(flat.flatMap((row) => [...row.keys()])))
    .map((key) => cut(key, MAX_KEY_CHARS))
    .slice(0, MAX_COLUMNS);
  return { columns, items: keptItems(flat, columns), total: totalOf(body, rows.length) };
}

function sentFields(raw: unknown[]): [string, Cell][] {
  return raw
    .filter(
      (pair): pair is [string, unknown] =>
        Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string",
    )
    .slice(0, MAX_FIELDS)
    .map(([key, value]) => [cut(key, MAX_KEY_CHARS), keptCell(key, value, MAX_CHARS)]);
}

function redactedHit(row: unknown): unknown {
  if (!row || typeof row !== "object" || Array.isArray(row))
    return keptCell("value", row, HIT_CHARS);
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, keptCell(key, value, HIT_CHARS)]),
  );
}

// A nested value is shown as its JSON text, so it is redacted as text under its key.
function keptCell(key: string, value: unknown, max: number): Cell {
  if (previewable(value)) return previewCell(key, value, max);
  return previewCell(key, JSON.stringify(value) ?? null, max);
}

function keptItems(flat: Map<string, RawCell>[], columns: string[]): Record<string, Cell>[] {
  return flat.map((row) =>
    Object.fromEntries(
      columns.flatMap((key) => {
        const cell = row.get(key);
        return cell ? [[key, previewCell(cell.name, cell.value, MAX_CHARS)]] : [];
      }),
    ),
  );
}

function totalOf(body: object, shown: number): number {
  const stated = Array.isArray(body) ? undefined : (body as Body).total;
  return typeof stated === "number" && Number.isInteger(stated) && stated >= shown ? stated : shown;
}

// A row's displayable cells, still unredacted, so only the kept columns pay for redaction.
function rowCells(row: unknown): Map<string, RawCell> {
  if (!row || typeof row !== "object" || Array.isArray(row))
    return previewable(row) ? new Map([["value", { name: "value", value: row }]]) : new Map();
  const out: Record<string, RawCell> = {};
  for (const [key, value] of Object.entries(row)) {
    const nested: [string, unknown][] =
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.entries(value)
        : [["", value]];
    for (const [inner, item] of nested) {
      const name = inner ? `${key}.${inner}` : key;
      if (previewable(item)) out[cut(name, MAX_KEY_CHARS)] = { name, value: item };
    }
  }
  return new Map(Object.entries(out));
}

function objectPreview(body: Body): Body {
  const versioned = VERSIONS.map((key) => body[key]).find(
    (value) => !!value && typeof value === "object" && !Array.isArray(value),
  );
  const inner = (versioned as Body | undefined) ?? body;
  const cells = new Map(Object.entries(inner).filter(([, value]) => previewable(value)));
  const out: Body = {
    fields: leadFirst([...cells.keys()])
      .slice(0, MAX_FIELDS)
      .map((key) => [cut(key, MAX_KEY_CHARS), previewCell(key, cells.get(key), MAX_CHARS)]),
  };
  const lifted = new Set<string>();
  for (const source of [body, inner]) {
    for (const [key, value] of Object.entries(source)) {
      const isId =
        typeof value === "string" || (typeof value === "number" && Number.isInteger(value));
      if (!isId || !ID_KEY.test(key) || isPreviewSecret(key)) continue;
      const name = cut(key, MAX_KEY_CHARS);
      if (!lifted.has(name) && lifted.size >= MAX_IDS) continue;
      lifted.add(name);
      out[name] = previewCell(key, value, MAX_CHARS);
    }
  }
  return out;
}

function leadFirst(keys: string[]): string[] {
  const seen = [...new Set(keys)];
  const lead = LEAD_KEYS.filter((key) => seen.includes(key));
  return [...lead, ...seen.filter((key) => !lead.includes(key))];
}

function previewable(value: unknown): boolean {
  if (Array.isArray(value))
    return value.length > 0 && value.every((item) => typeof item === "string");
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

// The key is checked before the value is cut, so a secret-named field never shows a prefix.
function previewCell(key: string, value: unknown, max: number): Cell {
  const joined = Array.isArray(value) ? value.join(", ") : value;
  const secret = isPreviewSecret(key);
  if (typeof joined === "string") {
    if (joined && secret) return REDACTED;
    return cut(redactPreviewText(key, cut(joined, Math.max(SCAN_CHARS, 2 * max))), max);
  }
  if (typeof joined === "number") return secret ? REDACTED : joined;
  return typeof joined === "boolean" ? joined : null;
}

function isPreviewSecret(key: string): boolean {
  return isSecretKey(key) || PREVIEW_SECRET_KEY.test(key);
}

function redactPreviewText(key: string, text: string): string {
  const url = URL_PARTS.exec(text);
  const kept =
    url && (URL_KEY.test(key) || url[2] || url[4].includes("?"))
      ? `${url[1]}${url[3]}${url[4] === "" || url[4] === "/" ? "" : `/${REDACTED}`}`
      : text;
  return maskSignedParams(
    PREVIEW_SECRET_SHAPES.reduce(
      (out, pattern) => out.replace(pattern, `$1${REDACTED}`),
      redactShapes(kept),
    ),
  );
}

export function maskSignedParams(text: string): string {
  let out = "";
  let at = 0;
  for (const param of text.matchAll(SIGNED_PARAM)) {
    const end = param.index + param[0].length;
    if (param.index < at) continue;
    const name = param[1]
      .replace(PERCENT, (_, hex: string) => String.fromCharCode(parseInt(hex, 16) & 0x7f))
      .toLowerCase();
    SIGNED_VALUE.lastIndex = end;
    const value = SIGNED_VALUE.exec(text);
    if (value && SIGNED_NAME.test(name)) {
      out += `${text.slice(at, end)}${REDACTED}`;
      at = end + value[0].length;
    }
  }
  return out + text.slice(at);
}

function cut(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}
