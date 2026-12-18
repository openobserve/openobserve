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

import type { SecretItem } from "@/services/secrets";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { hostAllowed } from "@/views/Secrets/secretStore";

/** Where a picked ref goes: inside text (a URL or a header value) or a whole stored value. */
export type SecretSlotKind = "url" | "text";

/** Why the key button is unavailable before the popover opens. */
export type RefBlock =
  "urlIncomplete" | "slotRefused" | "insecure" | "skipTlsVerify" | "hostHeader";

/** Why one popover row cannot be picked; `null` means it can. */
export type RowBlock = "noUse" | "hostMismatch" | "privateLocation" | "insecure" | null;

export type UrlPart =
  "password" | "path" | "queryValue" | "scheme" | "username" | "host" | "queryKey" | "fragment";

export interface RefSegment {
  text: string;
  /** The secret name when this segment is a well-formed ref. */
  ref?: string;
}

export interface Destination {
  host: string;
  port: number;
  /** An encrypted transport: https, or a non-URL protocol such as SSH. */
  secure: boolean;
  /** The port the label leaves out; null shows the port always. */
  defaultPort: number | null;
}

export interface Selection {
  start: number;
  end: number;
}

// The server grammar (`secret_refs.rs` STORE_REF); a near miss is the server's to refuse.
const REF = /\{\{secrets\.([A-Za-z_][A-Za-z0-9_]{0,127})\}\}/g;
const LOCATION_PREFIX = "location:";
const DEFAULT_PORT: Record<string, number> = { "https:": 443, "http:": 80 };
const CREDENTIAL_HEADER = /auth|token|key|secret|password|signature|cookie|session/i;
const AUTH_SCHEME = /^(Bearer|Basic|Token|Bot|ApiKey|SSWS)\s+/i;

export const secretRef = (name: string): string => `{{secrets.${name}}}`;

/** The text cut into plain runs and refs, in order, for the inline highlight. [pure] */
export function splitRefs(text: string): RefSegment[] {
  const out: RefSegment[] = [];
  let end = 0;
  for (const m of text.matchAll(REF)) {
    const at = m.index ?? 0;
    if (at > end) out.push({ text: text.slice(end, at) });
    out.push({ text: m[0], ref: m[1] });
    end = at + m[0].length;
  }
  if (end < text.length) out.push({ text: text.slice(end) });
  return out;
}

export const refNames = (text: string): string[] => [...text.matchAll(REF)].map((m) => m[1]);

export const hasRef = (text: string): boolean => refNames(text).length > 0;

const firstOf = (text: string, from: number, stops: string): number => {
  for (let i = from; i < text.length; i++) if (stops.includes(text[i])) return i;
  return text.length;
};

/**
 * The URL part an insertion at `caret` lands in, as the server's `UrlSplit::part_of` reads it;
 * null while the URL has no `scheme://` yet. [pure]
 */
export function urlPartAt(url: string, caret: number): UrlPart | null {
  const schemeEnd = url.indexOf("://");
  if (schemeEnd < 0) return null;
  const start = schemeEnd + 3;
  if (caret < start) return "scheme";
  const authorityEnd = firstOf(url, start, "/?#");
  if (caret <= authorityEnd) {
    const atRel = url.slice(start, authorityEnd).lastIndexOf("@");
    const at = atRel < 0 ? -1 : start + atRel;
    const colonRel = at < 0 ? -1 : url.slice(start, at).indexOf(":");
    const colon = colonRel < 0 ? -1 : start + colonRel;
    if (at >= 0 && colon >= 0 && caret > colon && caret <= at) return "password";
    return at >= 0 && caret <= at ? "username" : "host";
  }
  const pathEnd = firstOf(url, authorityEnd, "?#");
  if (caret <= pathEnd) return "path";
  if (url[pathEnd] === "?") {
    const queryEnd = firstOf(url, pathEnd, "#");
    if (caret <= queryEnd) {
      const pairStart = Math.max(pathEnd, url.lastIndexOf("&", caret - 1));
      return url.slice(pairStart, caret).includes("=") ? "queryValue" : "queryKey";
    }
  }
  return "fragment";
}

const REF_PARTS: ReadonlySet<UrlPart> = new Set(["password", "path", "queryValue"]);

/** Where the URL sends its refs; null while it does not parse as one. [pure] */
export function urlDestination(url: string): Destination | null {
  const text = url.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#]/i.test(text)) return null;
  try {
    const parsed = new URL(text.replace(REF, "x"));
    if (!parsed.hostname) return null;
    const defaultPort = DEFAULT_PORT[parsed.protocol] ?? null;
    const port = parsed.port ? Number(parsed.port) : (defaultPort ?? 0);
    return { host: parsed.hostname, port, secure: parsed.protocol === "https:", defaultPort };
  } catch {
    return null;
  }
}

/** A `host:port` target of a non-URL protocol such as SSH; null while either part is missing. [pure] */
export function hostPortDestination(host: string, port: number): Destination | null {
  const name = host.trim().replace(/^\[(.*)\]$/, "$1");
  if (!name || /[\s/?#@]/.test(name) || !Number.isInteger(port) || port <= 0) return null;
  return { host: name, port, secure: true, defaultPort: null };
}

/** `host`, with `:port` only when it is not the scheme's default. [pure] */
export const destinationLabel = (d: Destination): string =>
  d.port === d.defaultPort ? d.host : `${d.host}:${d.port}`;

export interface RefContext {
  kind: SecretSlotKind;
  /** The URL the value is sent to: the field itself for a URL slot, the form's URL otherwise. */
  url: string;
  /** The caret in a URL slot; ignored for text slots. */
  caret?: number;
  skipTlsVerify?: boolean;
  /** Header names set on the same request. */
  headerNames?: readonly string[];
}

/** Why a ref cannot be inserted here and now, or null; the server check at save stays final. [pure] */
export function refBlock(ctx: RefContext): RefBlock | null {
  if (ctx.skipTlsVerify) return "skipTlsVerify";
  const custom = (ctx.headerNames ?? []).map((h) => h.trim().toLowerCase());
  if (custom.includes("host") || custom.includes(":authority")) return "hostHeader";
  if (ctx.kind !== "url") return null;
  const part = urlPartAt(ctx.url, ctx.caret ?? ctx.url.length);
  if (part === null) return "urlIncomplete";
  if (/^http:\/\//i.test(ctx.url.trim())) return "insecure";
  return REF_PARTS.has(part) ? null : "slotRefused";
}

/** Why `secret` cannot go to `dest` (null: unknown yet, so not checked), or null when it can. [pure] */
export function rowBlock(secret: SecretItem, dest: Destination | null): RowBlock {
  if (secret.can_use === false) return "noUse";
  if (!dest) return null;
  const hosts = secret.allowed_hosts ?? [];
  if (hosts.length > 0 && hosts.every((h) => h.startsWith(LOCATION_PREFIX)))
    return "privateLocation";
  if (!dest.secure) return "insecure";
  return hostAllowed(hosts, dest.host, dest.port) ? null : "hostMismatch";
}

export function refBlockText(t: TranslateFn, block: RefBlock): I18nText {
  switch (block) {
    case "urlIncomplete":
      return t("secrets.ref.block.urlIncomplete");
    case "slotRefused":
      return t("secrets.ref.block.slotRefused");
    case "insecure":
      return t("secrets.ref.block.insecure");
    case "skipTlsVerify":
      return t("secrets.ref.block.skipTlsVerify");
    case "hostHeader":
      return t("secrets.ref.block.hostHeader");
  }
}

export function rowBlockText(
  t: TranslateFn,
  block: Exclude<RowBlock, null>,
  host: string,
): I18nText {
  switch (block) {
    case "noUse":
      return t("secrets.ref.row.noUse");
    case "hostMismatch":
      return t("secrets.ref.row.hostMismatch", { host: raw(host) });
    case "privateLocation":
      return t("secrets.ref.row.privateLocation");
    case "insecure":
      return t("secrets.ref.row.insecure");
  }
}

/** The "Uses X. Sent only to host." line for a value holding refs; undefined without refs or a destination. */
export function sentToText(
  t: TranslateFn,
  value: string,
  dest: Destination | null,
): I18nText | undefined {
  const names = [...new Set(refNames(value))];
  if (!names.length || !dest) return undefined;
  return t("secrets.ref.sentTo", {
    names: raw(names.join(", ")),
    host: raw(destinationLabel(dest)),
  });
}

/** The copy key for a field the server never resolves refs in, for callers holding a plain `t`. */
export const REFUSED_FIELD_KEY = "secrets.ref.error.fieldRefused";

/** Copy for a field the server never resolves refs in. */
export const refusedFieldText = (t: TranslateFn): I18nText => t(REFUSED_FIELD_KEY);

/** The refusal note while a field that refuses refs holds one; undefined otherwise. */
export const refusedFieldHelp = (t: TranslateFn, value: unknown): I18nText | undefined =>
  hasRef(String(value ?? "")) ? refusedFieldText(t) : undefined;

/** Copy for a destination save refused with `secret_error`; null for any other failure. */
export function refErrorText(t: TranslateFn, code: string | undefined): I18nText | null {
  switch (code) {
    case "ref_not_allowed":
      return t("secrets.ref.error.refNotAllowed");
    case "secret_not_found":
      return t("secrets.ref.error.secretNotFound");
    case "use_denied":
      return t("secrets.ref.error.useDenied");
    case "host_not_allowed":
      return t("secrets.ref.error.hostNotAllowed");
    case "insecure_transport":
      return t("secrets.ref.error.insecureTransport");
    case "ref_typo":
      return t("secrets.ref.error.refTypo", { example: raw(secretRef("NAME")) });
    case "store_disabled":
      return t("secrets.ref.error.storeDisabled");
    default:
      return null;
  }
}

/** Whether a saved header plausibly holds a credential, so the Move link is worth showing. [pure] */
export const headerLooksSecret = (name: string, value: string): boolean =>
  !!value.trim() && !hasRef(value) && (CREDENTIAL_HEADER.test(name) || AUTH_SCHEME.test(value));

/** The part of a saved value most likely to be the secret: after an auth scheme, the URL password, or all of it. [pure] */
export function defaultSelection(value: string, kind: SecretSlotKind): Selection {
  if (kind === "text") {
    const scheme = AUTH_SCHEME.exec(value);
    return { start: scheme ? scheme[0].length : 0, end: value.length };
  }
  const schemeEnd = value.indexOf("://");
  if (schemeEnd >= 0) {
    const start = schemeEnd + 3;
    const authorityEnd = firstOf(value, start, "/?#");
    const at = value.slice(start, authorityEnd).lastIndexOf("@");
    const colon = at < 0 ? -1 : value.slice(start, start + at).indexOf(":");
    if (colon >= 0 && at > colon + 1) return { start: start + colon + 1, end: start + at };
  }
  return { start: 0, end: value.length };
}

/** A UTF-16 selection as the 0-based, end-exclusive UTF-8 byte offsets the server reads. [pure] */
export function utf8Selection(value: string, sel: Selection): Selection {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  return { start: bytes(value.slice(0, sel.start)), end: bytes(value.slice(0, sel.end)) };
}

/** `value` with `[start, end)` replaced by `text`, and the caret after the inserted text. [pure] */
export function insertAt(
  value: string,
  sel: Selection,
  text: string,
): { value: string; caret: number } {
  return {
    value: value.slice(0, sel.start) + text + value.slice(sel.end),
    caret: sel.start + text.length,
  };
}
