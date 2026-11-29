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

import { REDACTED, isSecretKey, redactText } from "./prompts/redact";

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

// Beyond the shared secret keys: a webhook or passcode field is a credential whatever it holds.
const PREVIEW_SECRET_KEY = /webhook|passcode/i;

// A webhook's secret is its path, so a URL under such a key keeps only its host.
const URL_KEY = /url|uri|endpoint|dsn/i;

const URL_PARTS = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#@\s]*@)?([^/?#\s]*)([\s\S]*)$/i;

const SKIP = Symbol("skip");

// Shapes a current agent already sends: a query's hits, a preview, or a CLI or VRL result.
const SENT_SHAPES = ["hits", "items", "fields", "stdout", "output", "input", "exit_code"];

type Cell = string | number | boolean | null;
type Body = Record<string, unknown>;

/** An older agent's raw tool body as the preview a current one sends; null when it has nothing to show. */
export function previewResponse(tool: string, body: unknown): Body | null {
  if (!body || typeof body !== "object") return null;
  if (Array.isArray(body) ? !body.length : !Object.keys(body).length) return null;
  const rows = Array.isArray(body) || LISTING_TOOL.test(tool) ? listedRows(body) : null;
  if (rows) return listPreview(body, rows);
  return Array.isArray(body) ? null : objectPreview(body as Body);
}

/** A tool response as the walkthrough reads it, building the preview an older agent did not send. */
export function previewOrRaw(tool: string, raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  if (!Array.isArray(raw) && SENT_SHAPES.some((key) => key in raw)) return raw;
  return previewResponse(tool, raw) ?? raw;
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
  const flat = rows.slice(0, MAX_ITEMS).map(previewRow);
  const columns = leadFirst(flat.flatMap((row) => Object.keys(row))).slice(0, MAX_COLUMNS);
  const stated = Array.isArray(body) ? undefined : (body as Body).total;
  const total =
    typeof stated === "number" && Number.isInteger(stated) && stated >= rows.length
      ? stated
      : rows.length;
  const items = flat.map((row) =>
    Object.fromEntries(columns.filter((key) => key in row).map((key) => [key, row[key]])),
  );
  return { columns, items, total };
}

function previewRow(row: unknown): Record<string, Cell> {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    const value = previewCell("value", row);
    return value === SKIP ? {} : { value };
  }
  const out: Record<string, Cell> = {};
  for (const [key, value] of Object.entries(row)) {
    const nested: [string, unknown][] =
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.entries(value)
        : [["", value]];
    for (const [inner, item] of nested) {
      const name = inner ? `${key}.${inner}` : key;
      const cell = previewCell(name, item);
      if (cell !== SKIP) out[cut(name, MAX_KEY_CHARS)] = cell;
    }
  }
  return out;
}

function objectPreview(body: Body): Body {
  const versioned = VERSIONS.map((key) => body[key]).find(
    (value) => !!value && typeof value === "object" && !Array.isArray(value),
  );
  const inner = (versioned as Body | undefined) ?? body;
  const cells = new Map(
    Object.entries(inner).map(([key, value]) => [key, previewCell(key, value)]),
  );
  const kept = leadFirst([...cells.keys()]).filter((key) => cells.get(key) !== SKIP);
  const out: Body = {
    fields: kept.slice(0, MAX_FIELDS).map((key) => [cut(key, MAX_KEY_CHARS), cells.get(key)]),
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
      out[name] = previewCell(key, value);
    }
  }
  return out;
}

function leadFirst(keys: string[]): string[] {
  const seen = [...new Set(keys)];
  const lead = LEAD_KEYS.filter((key) => seen.includes(key));
  return [...lead, ...seen.filter((key) => !lead.includes(key))];
}

// A scalar is redacted before it is cut, so a secret straddling the cut never leaks its first half.
function previewCell(key: string, value: unknown): Cell | typeof SKIP {
  const joined =
    Array.isArray(value) && value.length && value.every((item) => typeof item === "string")
      ? value.join(", ")
      : value;
  if (typeof joined === "string") return cut(redactPreviewText(key, joined), MAX_CHARS);
  if (joined === null || typeof joined === "boolean" || typeof joined === "number") return joined;
  return SKIP;
}

function isPreviewSecret(key: string): boolean {
  return isSecretKey(key) || PREVIEW_SECRET_KEY.test(key);
}

function redactPreviewText(key: string, text: string): string {
  if (text && isPreviewSecret(key)) return REDACTED;
  const url = URL_PARTS.exec(text);
  if (url && (URL_KEY.test(key) || url[2] || url[4].includes("?"))) {
    const path = url[4] === "" || url[4] === "/" ? "" : `/${REDACTED}`;
    return redactText(`${url[1]}${url[3]}${path}`);
  }
  return redactText(text);
}

function cut(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}
