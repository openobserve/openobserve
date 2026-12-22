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

import type { LocationQuery, RouteLocationRaw } from "vue-router";
import type { AdvisorStreamType, FindingKind } from "@/services/telemetry_advisor";
import { useListViewState } from "@/composables/useListViewState";
import { b64EncodeUnicode } from "@/utils/zincutils";

export type AdvisorTab =
  "overview" | "logs" | "metrics" | "traces" | "sensitive" | "applied" | "ignored";
export type StreamSubTab =
  "usage" | "fields" | "labels" | "values" | "patterns" | "index" | "sensitive" | "services";

const TABS: AdvisorTab[] = [
  "overview",
  "logs",
  "metrics",
  "traces",
  "sensitive",
  "applied",
  "ignored",
];
export const STREAM_TYPES: AdvisorStreamType[] = ["logs", "metrics", "traces"];

/** An unused log stream hides the tabs with nothing to advise; Fields stays when its field count is a finding. */
export function subTabsOf(
  type: AdvisorStreamType,
  unused: boolean,
  tooManyFields = false,
): StreamSubTab[] {
  if (type === "metrics") return ["usage", "labels"];
  if (type === "traces") return ["usage", "services"];
  if (!unused) return ["usage", "fields", "values", "patterns", "index", "sensitive"];
  return tooManyFields ? ["usage", "fields", "sensitive"] : ["usage", "sensitive"];
}

export const resolveTab = (query: LocationQuery): AdvisorTab =>
  TABS.includes(query.tab as AdvisorTab) ? (query.tab as AdvisorTab) : "overview";

/** The list tab at `back`, the previous in-app address; `fallback` when that was not an Advisor list. */
export function listTabBefore(back: unknown, fallback: AdvisorTab): AdvisorTab {
  if (typeof back !== "string") return fallback;
  const [path, search] = back.split("?");
  const query = new URLSearchParams(search);
  return path.endsWith("/advisor") && !query.has("stream")
    ? resolveTab({ tab: query.get("tab") })
    : fallback;
}

export const isStreamType = (tab: string): tab is AdvisorStreamType =>
  STREAM_TYPES.includes(tab as AdvisorStreamType);

/** The sub-tab a judgment is about, so a link lands where the evidence is. */
export function subTabFor(kind: FindingKind, type: AdvisorStreamType): StreamSubTab {
  switch (kind) {
    case "unused_field":
      return "fields";
    case "field_count":
      return type === "metrics" ? "labels" : "fields";
    case "index_add":
    case "index_remove":
    case "index_add_full_text":
    case "query_use_str_match":
    case "query_use_match_all":
      return "index";
    case "sensitive_field":
      return "sensitive";
    default:
      return "usage";
  }
}

/** A stream's open judgments by kind, most first, each with the sub-tab that lists it. */
export function openBreakdown(
  byKind: Partial<Record<FindingKind, number>>,
  type: AdvisorStreamType,
): { kind: FindingKind; count: number; sub: StreamSubTab }[] {
  return (Object.entries(byKind) as [FindingKind, number][])
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => ({ kind, count, sub: subTabFor(kind, type) }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

export function advisorLocation(
  org: string,
  query: { tab?: AdvisorTab; stream?: string; sub?: StreamSubTab } = {},
): RouteLocationRaw {
  const clean = Object.fromEntries(Object.entries(query).filter(([, v]) => !!v));
  return { name: "telemetryAdvisor", query: { org_identifier: org, ...clean } };
}

export const pipelineEditorLocation = (org: string, id: string): RouteLocationRaw => ({
  name: "pipelineEditor",
  query: { id, org_identifier: org },
});

export const fleetConfigLocation = (org: string, id: string): RouteLocationRaw => ({
  name: "fleetConfigEditor",
  params: { id },
  query: { org_identifier: org },
});

export const streamLocation = (
  org: string,
  type: AdvisorStreamType,
  stream: string,
  sub?: StreamSubTab,
) => advisorLocation(org, { tab: type, stream, sub });

/** Opens the streams page filtered to one stream with its settings drawer, as `?dialog=` does. */
export function streamSettingsLocation(
  org: string,
  type: AdvisorStreamType,
  stream: string,
  tab?: "configuration",
): RouteLocationRaw {
  const view = useListViewState("logStreams", {
    filterQuery: "",
    streamType: "logs",
    pageSize: 20,
    currentPage: 1,
    sortBy: "name",
    sortOrder: "asc" as "asc" | "desc",
  });
  view.streamType = type;
  view.filterQuery = stream;
  view.currentPage = 1;
  return {
    name: "logstreams",
    query: { org_identifier: org, dialog: stream, ...(tab && { dialog_tab: tab }) },
  };
}

const DAY_MS = 86_400_000;

/** The Logs page on one stream over the last `days` days, with `where` as its filter. */
export function logsLocation(org: string, stream: string, where = "", days = 1): RouteLocationRaw {
  const to = Date.now() * 1000;
  return {
    name: "logs",
    query: {
      stream_type: "logs",
      stream,
      from: String(to - days * DAY_MS * 1000),
      to: String(to),
      sql_mode: "false",
      query: b64EncodeUnicode(where) ?? "",
      quick_mode: "false",
      show_histogram: "true",
      org_identifier: org,
    },
  };
}

/** A filter on one field for the Logs page; the regex is the pattern that matched it. */
export const patternWhere = (field: string, regex: string) =>
  `re_match("${field.replace(/"/g, '""')}", '${regex.replace(/'/g, "''")}')`;

export const valueWhere = (field: string, value: string | null) => {
  const column = `"${field.replace(/"/g, '""')}"`;
  return value === null ? `${column} IS NULL` : `${column} = '${value.replace(/'/g, "''")}'`;
};
