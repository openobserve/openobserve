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

import { ref } from "vue";
import type { I18nText, TranslateFn } from "@/types/i18n";
import type {
  SupportAudit,
  SupportAuditRow,
  SupportRequest,
  SupportRequestState,
} from "@/services/support_sessions";

/** What `/config` carries during a root session; `expires_at` in microseconds. */
export interface SupportSessionBanner {
  actor: string;
  reason: string;
  expires_at: number;
}

export type ClosedOutcome = "ended" | "expired_pending" | "expired_approved";

export interface ClosedRequest {
  id: string;
  email: string;
  org: string;
  reason: string;
  outcome: ClosedOutcome;
  /** Who ended it, for an approver's end. */
  endedBy?: string;
  /** Microseconds. */
  closedAt: number;
  /** Sign-out records no end, so `closedAt` is then the session's last audited request. */
  lastActive?: boolean;
}

export type RefusalLook = "notice" | "toast";

export interface Refusal {
  code: string;
  message: string;
  look: RefusalLook;
}

// The rows this viewer acts on lead: Approve for an approver, Start for a requester.
const APPROVER_RANK: Record<SupportRequestState, number> = { pending: 0, approved: 1, active: 2 };
const REQUESTER_RANK: Record<SupportRequestState, number> = { approved: 0, pending: 1, active: 2 };
// Refusals of the page itself; an action's refusal is a toast whatever its code.
const NOTICE_CODES = new Set(["SA-01", "SA-06", "SA-07", "SA-10"]);
const ORG_KEY = "o2.supportSession.org";
export const DAY_US = 24 * 3600 * 1_000_000;

/** Set once a 401 or the countdown ends the root session; the ended dialog reads it. */
export const supportSessionEnded = ref(false);

export const sessionBanner = (zoConfig: any): SupportSessionBanner | null =>
  zoConfig?.support_session ?? null;

/** True, and the ended dialog opens, when a 401 lands inside a root session. */
export function endedByUnauthorized(zoConfig: any): boolean {
  if (!sessionBanner(zoConfig)) return false;
  supportSessionEnded.value = true;
  return true;
}

/** Open requests by state, each state soonest to expire first. */
export function orderOpen(
  requests: readonly SupportRequest[],
  approver: boolean,
): SupportRequest[] {
  const rank = approver ? APPROVER_RANK : REQUESTER_RANK;
  return [...requests].sort((a, b) => rank[a.state] - rank[b.state] || a.expires_at - b.expires_at);
}

/** The server's refusal, with the backticks it puts around `_meta` dropped. */
export function refusalOf(err: any): Refusal | null {
  const data = err?.response?.data;
  if (typeof data?.code !== "string" || typeof data?.message !== "string") return null;
  return {
    code: data.code,
    message: data.message.replace(/`/g, ""),
    look: NOTICE_CODES.has(data.code) ? "notice" : "toast",
  };
}

const bodyOf = (row: SupportAuditRow): Record<string, any> => {
  try {
    return JSON.parse(row.http_body ?? "{}") ?? {};
  } catch {
    return {};
  }
};

const stepOf = (row: SupportAuditRow): "create" | "approve" | "start" | "end" | null => {
  const path = row.http_path ?? "";
  if (row.http_method === "DELETE") return "end";
  if (path.endsWith("/approve")) return "approve";
  if (path.endsWith("/start")) return "start";
  return path.endsWith("/support_sessions") ? "create" : null;
};

/**
 * Requests that left the open list in the last 24 hours, newest first, from the rows the
 * support-session handlers audit. Without `everyone`, only `me`'s own requests.
 */
export function closedRequests(
  audit: SupportAudit,
  openIds: ReadonlySet<string>,
  me: string,
  everyone: boolean,
  nowUs: number,
): ClosedRequest[] {
  const steps = new Map<string, Partial<Record<string, SupportAuditRow>>>();
  for (const row of audit.rows) {
    const step = stepOf(row);
    if (row.object_type !== "support_session" || !row.object_id || !step) continue;
    const seen = steps.get(row.object_id) ?? {};
    seen[step] ??= row;
    steps.set(row.object_id, seen);
  }
  const closed: ClosedRequest[] = [];
  for (const [id, seen] of steps) {
    if (openIds.has(id) || !seen.create) continue;
    const email = seen.create.user_email ?? "";
    if (!everyone && email.toLowerCase() !== me.toLowerCase()) continue;
    const created = bodyOf(seen.create);
    const base = {
      id,
      email,
      org: String(created.org ?? ""),
      reason: String(created.reason ?? ""),
    };
    const request = closedOutcome(seen, created, audit.lastActive, nowUs);
    if (!request) continue;
    const { closesBy, ...outcome } = request;
    if ((closesBy ?? outcome.closedAt) < nowUs - DAY_US) continue;
    closed.push({ ...base, ...outcome });
  }
  return closed.sort((a, b) => b.closedAt - a.closedAt);
}

function closedOutcome(
  seen: Partial<Record<string, SupportAuditRow>>,
  created: Record<string, any>,
  lastActive: Readonly<Record<string, number>>,
  nowUs: number,
):
  | (Pick<ClosedRequest, "outcome" | "endedBy" | "closedAt" | "lastActive"> & { closesBy?: number })
  | null {
  if (seen.end) {
    return { outcome: "ended", endedBy: seen.end.user_email, closedAt: seen.end._timestamp };
  }
  if (seen.start) {
    const last = lastActive[seen.start.agent_session_id ?? ""] ?? 0;
    // Its close falls between the last activity and the expiry, so the expiry decides the 24 h cut.
    const expiry = Number(bodyOf(seen.start).expires_at) || undefined;
    const closedAt = Math.max(seen.start._timestamp, last);
    return {
      outcome: "ended",
      closedAt,
      lastActive: true,
      closesBy: expiry && Math.max(expiry, closedAt),
    };
  }
  // A waiting or approved request that is gone before its expiry is a list read older than this one.
  const lapse = Number(seen.approve ? bodyOf(seen.approve).expires_at : created.expires_at) || 0;
  if (!lapse || lapse > nowUs) return null;
  return { outcome: seen.approve ? "expired_approved" : "expired_pending", closedAt: lapse };
}

/** Whole hours and minutes, or minutes and seconds under `secondsBelowMs`. */
export function timeParts(ms: number, secondsBelowMs = 0) {
  const total = Math.max(0, ms);
  if (total < secondsBelowMs) {
    const secs = Math.ceil(total / 1000);
    return { h: 0, m: Math.floor(secs / 60), s: secs % 60, seconds: true };
  }
  const mins = Math.ceil(total / 60_000);
  return { h: Math.floor(mins / 60), m: mins % 60, s: 0, seconds: false };
}

/** "1 h 05 m", "52 m", or "4:59" under `secondsBelowMs`. */
export function durationText(t: TranslateFn, ms: number, secondsBelowMs = 0): I18nText {
  const { h, m, s, seconds } = timeParts(ms, secondsBelowMs);
  if (seconds) {
    return t("supportSessions.duration.minutesSeconds", { m, s: String(s).padStart(2, "0") });
  }
  if (h > 0) {
    return t("supportSessions.duration.hoursMinutes", { h, m: String(m).padStart(2, "0") });
  }
  return t("supportSessions.duration.minutes", { m });
}

/** Milliseconds until the next change of the text `timeParts` gives. */
export function msToNextBoundary(ms: number, secondsBelowMs = 0): number {
  if (ms <= 0) return 0;
  const step = ms <= secondsBelowMs ? 1000 : 60_000;
  return ms % step || step;
}

/** A clock time to the minute; the date only when it is another day. */
export function clockTime(us: number, nowMs: number, locale: string): string {
  const at = new Date(us / 1000);
  const sameDay = at.toDateString() === new Date(nowMs).toDateString();
  return new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
  }).format(at);
}

/** The organization a started session named, kept for the strip; the banner field has none. */
export function rememberSessionOrg(org: string, name: string, expiresAt: number): void {
  try {
    localStorage.setItem(ORG_KEY, JSON.stringify({ org, name, expiresAt }));
  } catch {
    // Storage may be full or blocked; the strip then shows no organization.
  }
}

export function sessionOrgName(expiresAt: number): string {
  try {
    const kept = JSON.parse(localStorage.getItem(ORG_KEY) ?? "null");
    return kept?.expiresAt === expiresAt ? String(kept.name || kept.org || "") : "";
  } catch {
    return "";
  }
}
