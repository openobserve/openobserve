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
import { foldSecretName } from "@/views/Secrets/secretStore";

/** Where a picked ref goes: inside text (a URL or a header value) or a whole stored value. */
export type SecretSlotKind = "url" | "text";

/** Why the key button is unavailable before the popover opens. */
export type RefBlock =
  "urlIncomplete" | "slotRefused" | "insecure" | "skipTlsVerify" | "hostHeader";

/** Why one popover row cannot be picked; `null` means it can. */
export type RowBlock = "noUse" | "insecure" | null;

export type UrlPart =
  "password" | "path" | "queryValue" | "scheme" | "username" | "host" | "queryKey" | "fragment";

export interface RefSegment {
  text: string;
  /** The secret name when this segment is a well-formed ref. */
  ref?: string;
}

export interface Destination {
  host: string;
  /** An encrypted transport: https. */
  secure: boolean;
}

export interface Selection {
  start: number;
  end: number;
}

// The Slack settings API sends only this text, with the code after it, for a refused ref.
const REFUSED_PREFIX = "Secret ref refused: ";
// The server grammar (`secret_refs.rs` STORE_REF); a near miss is the server's to refuse.
const REF = /\{\{secrets\.([A-Za-z_][A-Za-z0-9_]{0,127})\}\}/g;
// Rust's `trim` whitespace (Unicode White_Space): unlike JS `\s`, it has U+0085 and not U+FEFF.
const WS =
  "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]";
const GAP = new RegExp(`^${WS}*$`);
const LEAD_GAP = new RegExp(`^${WS}*([A-Za-z]+${WS}+)?$`);

// A ref or a near miss of one, as the server's `mentions_secrets` reads it.
const REF_LIKE = /\{\{\s*secrets?\s*\./i;

/** The ref text for a secret; names match without case, so the ref is written upper-cased. */
export const secretRef = (name: string): string => `{{secrets.${foldSecretName(name)}}}`;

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

/** Whether `text` holds a ref or a misspelt one, for a field whose text the server never sees. [pure] */
export const mentionsSecrets = (text: string): boolean => REF_LIKE.test(text);

/** Whether `text` is exactly one ref and nothing else but outer whitespace. [pure] */
export const isSingleRef = (text: string): boolean => {
  const parts = splitRefs(text.trim());
  return parts.length === 1 && !!parts[0].ref;
};

/**
 * Whether `text` is only refs, whitespace and at most a leading scheme word set off by
 * whitespace (`Bearer {{secrets.X}}`, not `LITERAL{{secrets.X}}`). [pure]
 */
export function holdsOnlyRefs(text: string): boolean {
  const parts = splitRefs(text);
  if (!parts.some((p) => p.ref)) return false;
  return parts.every((p, i) => {
    if (p.ref) return true;
    return i === 0 ? LEAD_GAP.test(p.text) : GAP.test(p.text);
  });
}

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
    return { host: parsed.hostname, secure: parsed.protocol === "https:" };
  } catch {
    return null;
  }
}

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
  return dest && !dest.secure ? "insecure" : null;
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

export function rowBlockText(t: TranslateFn, block: Exclude<RowBlock, null>): I18nText {
  return block === "noUse" ? t("secrets.ref.row.noUse") : t("secrets.ref.row.insecure");
}

/** The "Uses X." line, once every ref names a secret in `known`. `known` lists only the secrets
 *  the caller may read, so a name missing from it gets no line, not "not found". */
export function usesText(
  t: TranslateFn,
  value: string,
  known: ReadonlySet<string> | null,
): I18nText | undefined {
  const names = [...new Set(refNames(value).map(foldSecretName))];
  if (!names.length || !known || names.some((n) => !known.has(n))) return undefined;
  return t("secrets.ref.uses", { names: raw(names.join(", ")) });
}

/** The help under a URL holding refs; no destination follows redirects, so the user learns why one fails. */
export function urlRefHelp(
  t: TranslateFn,
  value: string,
  known: ReadonlySet<string> | null,
): I18nText | undefined {
  if (!hasRef(value)) return undefined;
  const names = [...new Set(refNames(value).map(foldSecretName))];
  return known && names.every((n) => known.has(n))
    ? t("secrets.ref.usesNoRedirect", { names: raw(names.join(", ")) })
    : t("secrets.ref.noRedirect");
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
    case "insecure_transport":
      return t("secrets.ref.error.insecureTransport");
    case "ref_typo":
      return t("secrets.ref.error.refTypo", { example: raw(secretRef("NAME")) });
    case "store_disabled":
      return t("secrets.ref.error.storeDisabled");
    case "ref_follows_redirects":
      return t("secrets.ref.error.followsRedirects");
    case "secret_name_ambiguous":
      return t("secrets.ref.error.nameAmbiguous");
    case "authz_unavailable":
      return t("secrets.ref.error.authzUnavailable");
    case "fetch_failed:unavailable":
    case "fetch_failed:throttled":
      return t("secrets.ref.error.fetchUnavailable");
    case "fetch_failed:denied":
    case "fetch_failed:missing":
    case "fetch_failed:invalid":
      return t("secrets.ref.error.fetchFailed");
    default:
      return null;
  }
}

/** Copy for a Slack settings save refused as "Secret ref refused: <code>"; null for any other message. */
export function refusedMessageText(
  t: TranslateFn,
  message: string | null | undefined,
): I18nText | null {
  if (!message?.startsWith(REFUSED_PREFIX)) return null;
  const code = message.slice(REFUSED_PREFIX.length).trim();
  // Slack refuses a ref in any field but the client secret, so the destination URL copy does not fit.
  return code === "ref_not_allowed"
    ? t("secrets.ref.error.slackRefNotAllowed")
    : refErrorText(t, code);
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
