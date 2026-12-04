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

import { HclBody, HclExpr, type HclValue } from "../hcl";

/** What a mapper needs besides the object: its own names, other exported objects, and side outputs. */
export interface MapContext {
  org: string;
  /** The object's address name, also the stem of its data files and variables. */
  name: string;
  /** `openobserve_<type>.<name>.<attr>` when that object is in the export, else undefined. */
  ref: (type: string, id: string | null | undefined, attr: string) => HclExpr | undefined;
  /** Declares a sensitive variable and returns `var.<name>`. */
  secret: (suffix: string, description: string, type?: SecretType) => HclExpr;
  /** Writes a data file next to the configuration and returns the `file(...)` call reading it. */
  file: (dir: string, ext: string, content: string) => HclExpr;
  /** Flags the object for a manual look before the project is committed. */
  review: (reason: string) => void;
}

export type SecretType = "string" | "map(string)";

/** Turns one full API object into the body of its `resource` block. */
export type Mapper = (row: any, ctx: MapContext) => HclBody;

const MICROS_PER_MS = 1000;
const MICROS_PER_SECOND = 1_000_000;
const SECONDS_PER_HOUR = 3600;
const MINUTES_PER_HOUR = 60;

export const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** A finite number, or undefined; numeric strings are read too. */
export const num = (value: unknown): number | undefined => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};

export const bool = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined;

export const strings = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((v) => typeof v === "string" && v !== "") as string[];
  return out.length ? out : undefined;
};

export const stringMap = (value: unknown): Record<string, string> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([, v]) => typeof v === "string");
  return entries.length ? (Object.fromEntries(entries) as Record<string, string>) : undefined;
};

/** A JSON document that may arrive as text; undefined when it is absent or unparsable. */
export const jsonValue = (value: unknown): unknown => {
  if (typeof value !== "string") return value ?? undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

/** A value compared as text, the way the provider sends thresholds; numbers stay unquoted in JSON. */
export const textValue = (value: unknown): string | undefined =>
  value === null || value === undefined ? undefined : String(value);

/** RFC 3339 for a Unix timestamp in microseconds, without a zero fraction. */
export const rfc3339 = (micros: unknown): string | undefined => {
  const us = num(micros);
  if (us === undefined || us <= 0) return undefined;
  return new Date(Math.floor(us / MICROS_PER_MS)).toISOString().replace(".000Z", "Z");
};

/** A Go duration such as `168h` or `12h30m` for microseconds. */
export const goDuration = (micros: unknown): string | undefined => {
  const us = num(micros);
  if (us === undefined || us <= 0) return undefined;
  let seconds = Math.floor(us / MICROS_PER_SECOND);
  const hours = Math.floor(seconds / SECONDS_PER_HOUR);
  seconds -= hours * SECONDS_PER_HOUR;
  const minutes = Math.floor(seconds / MINUTES_PER_HOUR);
  seconds -= minutes * MINUTES_PER_HOUR;
  const out = `${hours ? `${hours}h` : ""}${minutes ? `${minutes}m` : ""}${seconds ? `${seconds}s` : ""}`;
  return out || "0s";
};

/** `HH:MM` for minutes past midnight; 1440 reads `24:00`. */
export const clock = (minutes: unknown): string | undefined => {
  const m = num(minutes);
  if (m === undefined) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(m / MINUTES_PER_HOUR))}:${pad(m % MINUTES_PER_HOUR)}`;
};

/** Each name as a reference to an exported object of `type`, or the plain name when it is not exported. */
export const refsOrNames = (
  ctx: MapContext,
  type: string,
  names: unknown,
  attr = "name",
): HclValue[] | undefined => strings(names)?.map((name) => ctx.ref(type, name, attr) ?? name);

/** `value` as a reference to an exported object of `type`, or the literal id. */
export const refOr = (
  ctx: MapContext,
  type: string,
  id: unknown,
  attr: string,
): HclValue | undefined => {
  const text = str(id);
  return text === undefined ? undefined : (ctx.ref(type, text, attr) ?? text);
};
