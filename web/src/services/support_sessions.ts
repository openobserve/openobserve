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

import http from "./http";
import useHttpStreaming from "@/composables/useStreamingSearch";
import { generateTraceContext } from "@/utils/auth";

// The server refuses every support-session call without it (its CSRF check).
const CSRF = { "X-O2-CSRF": "1" };
const ROUTE = "/api/_meta/support_sessions";
// The page renders every refusal itself, so the shared 403 toast stays quiet.
const OWN_REFUSALS = { silentForbidden: true };
// A trail longer than the cap fails the read, so Closed never shows part of the history.
const AUDIT_PAGE = 1000;
const AUDIT_MAX_PAGES = 20;
// The audit layer's id for a root session: 16 hex characters, safe to put in SQL.
const ROOT_SESSION_ID = /^[0-9a-f]{16}$/;

export type SupportRequestState = "pending" | "approved" | "active";

export interface SupportRequest {
  id: string;
  email: string;
  org: string;
  reason: string;
  state: SupportRequestState;
  hours?: number | null;
  /** Microseconds. */
  expires_at: number;
}

export interface SupportRequestList {
  requests: SupportRequest[];
  can_approve: boolean;
  can_end: boolean;
}

/** One support-session audit row, as the closed table reads it. */
export interface SupportAuditRow {
  _timestamp: number;
  user_email?: string;
  http_method?: string;
  http_path?: string;
  http_body?: string;
  object_type?: string;
  object_id?: string;
  agent_session_id?: string;
}

export interface SupportAudit {
  rows: SupportAuditRow[];
  /** Microseconds of the last audited request of each started root session, by `agent_session_id`. */
  lastActive: Record<string, number>;
}

export const AUDIT_STREAM = "audit";
// Every row the support-session routes write; the page keeps the handlers' own rows.
export const SUPPORT_AUDIT_SQL = `SELECT * FROM "${AUDIT_STREAM}" WHERE http_path LIKE '${ROUTE}%' ORDER BY _timestamp DESC`;

const streamError = (res: any) =>
  Object.assign(new Error(res?.content?.message || res?.content?.error || "search failed"), {
    status: res?.content?.status ?? res?.content?.code ?? null,
  });

function streamHits<T>(org: string, query: Record<string, unknown>): Promise<T[]> {
  const { fetchQueryDataWithHttpStream } = useHttpStreaming();
  const { traceId } = generateTraceContext();
  return new Promise((resolve, reject) => {
    const hits: T[] = [];
    fetchQueryDataWithHttpStream(
      {
        queryReq: { query },
        type: "search",
        traceId,
        org_id: org,
        pageType: "logs",
        searchType: "ui",
      },
      {
        data: (_req: unknown, res: any) => {
          if (res?.type === "search_response_hits")
            hits.push(...(res.content?.results?.hits ?? []));
        },
        error: (_req: unknown, err: any) => reject(streamError(err)),
        // A body cut before the server's end marker is a failed read, not a short history.
        complete: (_req: unknown, end?: { partial?: boolean }) =>
          end?.partial ? reject(streamError({ content: { message: "partial" } })) : resolve(hits),
      },
    );
  });
}

// Keyset pages: each page ends where the last one's oldest row sits (end_time is exclusive, so
// that timestamp is read again and deduped), so a row landing mid-read never shifts a page.
async function auditTrail(org: string, startUs: number, endUs: number): Promise<SupportAudit> {
  const window = { start_time: startUs, end_time: endUs };
  const rows: SupportAuditRow[] = [];
  const seen = new Set<string>();
  let end = endUs;
  for (let page = 0; page < AUDIT_MAX_PAGES; page++) {
    const hits = await streamHits<SupportAuditRow>(org, {
      sql: SUPPORT_AUDIT_SQL,
      start_time: startUs,
      end_time: end,
      from: 0,
      size: AUDIT_PAGE,
    });
    for (const hit of hits) {
      const key = JSON.stringify(hit);
      if (!seen.has(key)) rows.push(hit);
      seen.add(key);
    }
    if (hits.length < AUDIT_PAGE) return { rows, lastActive: await lastActive(org, rows, window) };
    const oldest = hits[hits.length - 1]._timestamp;
    // A full page of one timestamp can't move the cursor; fail rather than skip its other rows.
    if (oldest === hits[0]._timestamp) break;
    end = oldest + 1;
  }
  throw streamError({
    content: { message: "the support-session audit trail is over the read cap" },
  });
}

// Sign-out writes no end row, so a started session's last audited request is its last known moment.
async function lastActive(
  org: string,
  rows: readonly SupportAuditRow[],
  window: { start_time: number; end_time: number },
): Promise<Record<string, number>> {
  const handled = rows.filter((row) => row.object_type === "support_session");
  const ended = new Set(
    handled.filter((row) => row.http_method === "DELETE").map((row) => row.object_id),
  );
  const started = handled.filter(
    (row) => row.http_path?.endsWith("/start") && !ended.has(row.object_id),
  );
  const ids = [...new Set(started.map((row) => row.agent_session_id ?? ""))].filter((id) =>
    ROOT_SESSION_ID.test(id),
  );
  if (!ids.length) return {};
  const sql = `SELECT agent_session_id, max(_timestamp) AS last_at FROM "${AUDIT_STREAM}" WHERE agent_session_id IN (${ids.map((id) => `'${id}'`).join(", ")}) GROUP BY agent_session_id`;
  const hits = await streamHits<{ agent_session_id: string; last_at: number }>(org, {
    sql,
    ...window,
    from: 0,
    size: ids.length,
  });
  // A partitioned answer may repeat a session; the latest time wins either way.
  const last: Record<string, number> = {};
  for (const hit of hits) {
    last[hit.agent_session_id] = Math.max(last[hit.agent_session_id] ?? 0, Number(hit.last_at));
  }
  return last;
}

const supportSessions = {
  list: () => http({ headers: CSRF }).get<SupportRequestList>(ROUTE, OWN_REFUSALS),
  create: (org: string, reason: string) =>
    http({ headers: CSRF }).post<{ id: string }>(ROUTE, { org, reason }, OWN_REFUSALS),
  approve: (id: string, hours: number) =>
    http({ headers: CSRF }).post(
      `${ROUTE}/${encodeURIComponent(id)}/approve`,
      { hours },
      OWN_REFUSALS,
    ),
  start: (id: string) =>
    http({ headers: CSRF }).post<{ org: string }>(
      `${ROUTE}/${encodeURIComponent(id)}/start`,
      undefined,
      OWN_REFUSALS,
    ),
  end: (id: string) =>
    http({ headers: CSRF }).delete(`${ROUTE}/${encodeURIComponent(id)}`, OWN_REFUSALS),
  /** Every support-session audit row written between the two times, in microseconds. */
  auditTrail,
};

export default supportSessions;
