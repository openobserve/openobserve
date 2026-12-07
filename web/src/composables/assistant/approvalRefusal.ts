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

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import type { ApprovalResultItem } from "./assistantStore.types";

// The assistant service words a refused call as "Error {status}: {body}".
const HTTP_ERROR = /^\s*Error (\d{3}):\s*([\s\S]*)$/;

// OpenObserve refuses an approved call as "… needs the user's approval (<reason>)", alone or inside a JSON body.
const REFUSAL_REASON = /needs the user's approval \((\w+)\)/;

// One sentence per failed-row code the assistant service sends; OpenObserve's refusal reasons are among them.
export const REFUSAL_TEXT: ReadonlyMap<string, I18nKey> = new Map<string, I18nKey>([
  ["bad_signature", "assistant.approval.refusal.unverified"],
  ["missing", "assistant.approval.refusal.unverified"],
  ["malformed", "assistant.approval.refusal.unverified"],
  ["approval_rejected", "assistant.approval.refusal.unverified"],
  ["expired", "assistant.approval.refusal.expired"],
  ["replayed", "assistant.approval.refusal.replayed"],
  ["not_configured", "assistant.approval.refusal.notConfigured"],
  ["approval_secret_unset", "assistant.approval.refusal.notConfigured"],
  ["grant_not_live", "assistant.approval.refusal.grantRevoked"],
  ["permission_denied", "assistant.approval.refusal.forbidden"],
  ["not_attempted", "assistant.approval.refusal.notAttempted"],
]);

/** The code a wire row names, by OpenObserve's `reason` or the assistant service's `code`; none for any other code. */
export function refusalCodeOf(row: Record<string, unknown>): string | undefined {
  return [row.reason, row.code].find(
    (value): value is string => typeof value === "string" && REFUSAL_TEXT.has(value),
  );
}

/** A refusal's reason in words: an approval refusal or known HTTP status gets fixed copy, else the server's own words, never JSON. */
export function readableReason(text: string, t: TranslateFn): I18nText {
  const refusal = REFUSAL_TEXT.get(REFUSAL_REASON.exec(text)?.[1] ?? "");
  if (refusal) return t(refusal);
  const match = HTTP_ERROR.exec(text);
  if (!match) {
    const words = serverWords(text);
    return words ? raw(words) : t("assistant.approval.refusal.unknown");
  }
  const words = serverWords(match[2]);
  return (
    statusReason(Number(match[1]), t) ??
    (words ? raw(words) : t("assistant.approval.reason.status", { code: raw(match[1]) }))
  );
}

/** A failed item's reason in one sentence: its row code, its HTTP status, else the server's words; never JSON. */
export function approvalFailureText(
  item: Pick<ApprovalResultItem, "code" | "message">,
  t: TranslateFn,
): I18nText {
  const refusal = REFUSAL_TEXT.get(item.code ?? "");
  if (refusal) return t(refusal);
  const status = /^\d{3}$/.test(item.code ?? "") ? Number(item.code) : null;
  const known = status === null ? null : statusReason(status, t);
  if (known) return known;
  return item.message ? readableReason(item.message, t) : t("assistant.approval.refusal.unknown");
}

// The `detail` or `message` of a JSON error body; plain text stays as it is.
function serverWords(body: string): string {
  const trimmed = body.trim();
  if (!/^[[{]/.test(trimmed)) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return wordsOf(parsed);
  } catch {
    return "";
  }
}

function wordsOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  for (const key of ["detail", "message", "error"]) {
    const words = wordsOf(record[key]);
    if (words) return words;
  }
  return "";
}

// Short copy for an HTTP status the reader can act on; `null` for the rest.
function statusReason(code: number, t: TranslateFn): I18nText | null {
  if (code === 403) return t("assistant.approval.reason.forbidden");
  if (code === 404) return t("assistant.approval.reason.notFound");
  if (code === 409) return t("assistant.approval.reason.conflict");
  if (code === 429) return t("assistant.approval.reason.rateLimited");
  return code >= 500 && code < 600 ? t("assistant.approval.reason.server") : null;
}
