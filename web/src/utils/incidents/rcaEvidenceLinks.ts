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

// Build evidence links from stored query targets, never server- or model-provided URLs.

import type { RouteLocationRaw } from "vue-router";
import { b64EncodeUnicode } from "@/utils/zincutils";
import type { ContextOrigin, RcaBlindSpotFix, RcaEvidenceTarget } from "@/services/incidents";

/** The signal an evidence link opens: the label of "Open in …". */
export type RcaEvidencePage = "logs" | "metrics" | "traces";

export interface RcaEvidenceLink {
  page: RcaEvidencePage;
  route: RouteLocationRaw;
}

export interface IncidentLinkContext {
  incident: string;
  back?: string;
  original?: Pick<RcaEvidenceTarget, "start_us" | "end_us">;
  runNow?: boolean;
}

export function incidentLinkQuery(context: IncidentLinkContext | undefined) {
  if (!context) return {};
  return {
    incident: context.incident,
    ...(context.back ? { incident_back: context.back } : {}),
    ...(context.original?.start_us !== undefined && context.original.end_us !== undefined
      ? {
          incident_from: String(context.original.start_us),
          incident_to: String(context.original.end_us),
        }
      : {}),
    ...(context.runNow ? { incident_window: "now" } : {}),
  };
}

/** The relative range a link uses when the entry has no time range. */
const NO_RANGE_PERIOD = "1h";

/** Signals whose SQL the logs page can run (as its `stream_type`). */
const isSqlSignal = (signal: RcaEvidenceTarget["signal"]): signal is RcaEvidencePage =>
  signal === "logs" || signal === "metrics" || signal === "traces";

const hasRange = (link: RcaEvidenceTarget): boolean =>
  typeof link.start_us === "number" && typeof link.end_us === "number";

/** The logs handoff type that runs the query on arrival (`plugins/logs/Index.vue`). */
const RCA_LOGS_TYPE = "rca_evidence_query";

/** The logs-page query that runs `sql` on arrival; the `query` value is plain (non URL-safe) base64. */
function sqlQuery(
  signal: RcaEvidencePage,
  sql: string,
  streams: string[] | undefined,
  range: RcaEvidenceTarget | null,
  org: string,
): Record<string, string> {
  return {
    org_identifier: org,
    stream_type: signal,
    refresh: "0",
    sql_mode: "true",
    quick_mode: "false",
    show_histogram: "true",
    type: RCA_LOGS_TYPE,
    ...(streams ? { stream: streams.join(",") } : {}),
    ...(range
      ? { from: String(range.start_us), to: String(range.end_us) }
      : { period: NO_RANGE_PERIOD }),
    query: btoa(unescape(encodeURIComponent(sql))),
    fn_editor: "false",
  };
}

export function rcaEvidenceLink(
  link: RcaEvidenceTarget & { function?: string },
  org: string,
  context?: IncidentLinkContext,
  selection?: Pick<ContextOrigin, "trace_id" | "span_id">,
): RcaEvidenceLink | null {
  const ranged = hasRange(link);
  const incidentQuery = incidentLinkQuery(context);

  // Logs handles SQL for all three signals; preserve the source stream type. The
  // `rca_evidence_query` type makes Logs run the query on arrival; the AI chat's
  // `ai_chat_query` only re-applies it. The label names the signal, not the page.
  if (link.sql && isSqlSignal(link.signal)) {
    return {
      page: link.signal,
      route: {
        path: "/logs",
        query: {
          ...sqlQuery(link.signal, link.sql, link.streams, ranged ? link : null, org),
          ...(link.function
            ? { fn_editor: "true", functionContent: b64EncodeUnicode(link.function) ?? "" }
            : {}),
          ...incidentQuery,
        },
      },
    };
  }

  // PromQL: the `/metrics` guard opens a `query` parameter in Visualize; from/to are ms.
  if (link.promql) {
    return {
      page: "metrics",
      route: {
        name: "metrics",
        query: {
          org_identifier: org,
          query: b64EncodeUnicode(link.promql) ?? "",
          query_type: "promql",
          ...incidentQuery,
          ...(ranged
            ? {
                from: String(Math.floor((link.start_us as number) / 1000)),
                to: String(Math.floor((link.end_us as number) / 1000)),
              }
            : { period: NO_RANGE_PERIOD }),
        },
      },
    };
  }

  // Traces: the handoff `filter` is plain text; `from`/`to` are µs. An unfiltered
  // call (stream + range only) hands off an empty filter: all spans in the range.
  if (link.signal === "traces" && (link.filter !== undefined || link.streams[0])) {
    return {
      page: "traces",
      route: {
        name: "traces",
        query: {
          org_identifier: org,
          ...(link.streams[0] ? { stream: link.streams[0] } : {}),
          filter: link.filter ?? "",
          ...incidentQuery,
          ...(selection?.trace_id ? { trace_id: selection.trace_id } : {}),
          ...(selection?.span_id ? { span_id: selection.span_id } : {}),
          ...(ranged
            ? { from: String(link.start_us), to: String(link.end_us) }
            : { period: NO_RANGE_PERIOD }),
        },
      },
    };
  }

  return null;
}

/** The query text "Copy query" copies, or null when the entry stored none. */
export const rcaEvidenceQuery = (link: RcaEvidenceTarget): string | null =>
  link.sql || link.promql || link.filter || link.command || null;

/** The license feature whose page a blind spot's button opens, or null when that page is free. */
export function rcaBlindSpotFeature(fix: RcaBlindSpotFix): "ai_toolsets" | "pipelines" | null {
  if (fix === "connect_toolset") return "ai_toolsets";
  if (fix === "open_pipeline" || fix === "sampling_rules") return "pipelines";
  return null;
}

/** The page a blind spot's button opens, or null for no button. */
export function rcaBlindSpotRoute(fix: RcaBlindSpotFix, org: string): RouteLocationRaw | null {
  const query = { org_identifier: org };
  switch (fix) {
    case "connect_toolset":
      return { name: "aiToolsets", query };
    case "ingest_data":
      return { name: "ingestion", query };
    case "open_pipeline":
    case "sampling_rules":
      return { name: "pipelines", query };
    // Resume run is an action, not a page: the blind spot's button emits it (J9).
    case "resume_run":
    case "none":
      return null;
  }
}
