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

import { vi } from "vitest";

type Fields = Record<string, string[]>;
type StreamType = "metrics" | "logs" | "traces";

export interface OrgStream {
  fields: string[];
  /** What the list shows; left out, the list and the schema call agree. */
  listed?: string[];
  empty?: boolean;
  /** Status the stream's own schema call answers with instead of its fields. */
  schemaStatus?: number;
}

/** A server with one org's streams, records and counts, which logs every request a page sends it. */
export const fakeOrgServer = () => {
  const state = {
    streams: { metrics: {}, logs: {}, traces: {} } as Record<StreamType, Record<string, OrgStream>>,
    kv: {} as Record<string, string>,
    summary: { dashboards: 0, alerts: 0 },
    fail: null as null | { url: RegExp; status: number },
    urls: [] as string[],
    /** The text of every rewritten query a preview asked the server to plan; request times would hide a repeat. */
    rewrites: [] as string[],
  };
  const failure = (status: number) =>
    Object.assign(new Error(`http ${status}`), { response: { status }, config: { method: "get" } });
  const toSchema = (fields: string[]) => fields.map((name) => ({ name, type: "Utf8" }));

  const listStreams = (query: URLSearchParams) => {
    const keyword = (query.get("keyword") ?? "").toLowerCase();
    const withFields = query.get("fetchSchema") === "true";
    const time = Date.now() * 1000;
    const rows = Object.entries(state.streams[query.get("type") as StreamType] ?? {});
    return {
      list: rows
        .filter(([name]) => name.toLowerCase().includes(keyword))
        .map(([name, row]) => ({
          name,
          stream_type: query.get("type"),
          schema: withFields ? toSchema(row.listed ?? row.fields) : [],
          stats: row.empty
            ? { doc_num: 0, doc_time_max: 0, created_at: time }
            : { doc_num: 5, doc_time_max: time, created_at: time },
        })),
    };
  };

  const answer = (url: string, params: Record<string, string> = {}) => {
    const { pathname, searchParams } = new URL(url, "http://x");
    const schema = pathname.match(/\/streams\/(.+)\/schema$/);
    if (schema) {
      const row = state.streams[searchParams.get("type") as StreamType]?.[schema[1]];
      if (!row || row.schemaStatus) throw failure(row?.schemaStatus ?? 404);
      return { schema: toSchema(row.fields) };
    }
    if (pathname.endsWith("/streams")) return listStreams(searchParams);
    if (pathname.endsWith("/kv")) {
      return Object.keys(state.kv).filter((key) => key.startsWith(params.prefix));
    }
    if (pathname.includes("/kv/")) {
      const value = state.kv[decodeURIComponent(pathname.split("/kv/")[1])];
      if (value === undefined) throw failure(404);
      return value;
    }
    if (pathname.endsWith("/summary")) {
      const none = { num_realtime: 0, num_scheduled: 0 };
      return {
        total_dashboards: state.summary.dashboards,
        total_functions: 0,
        alerts: { ...none, num_scheduled: state.summary.alerts },
        pipelines: none,
      };
    }
    return { list: [], dashboards: [], views: [] };
  };

  const request = async (url: string, config?: { params?: Record<string, string> }) => {
    state.urls.push(url);
    if (state.fail?.url.test(url)) throw failure(state.fail.status);
    return { data: answer(url, config?.params) };
  };

  /** Requests so far by what they read; `names` lists streams, `fields` lists them with their fields. */
  const calls = () => {
    const count = (match: (url: string) => boolean) => state.urls.filter(match).length;
    const isList = (url: string) => /\/streams\?/.test(url);
    return {
      names: count((url) => isList(url) && !url.includes("fetchSchema=true")),
      fields: count((url) => isList(url) && url.includes("fetchSchema=true")),
      schemas: count((url) => url.includes("/schema")),
      kvLists: count((url) => url.endsWith("/kv")),
      kvValues: count((url) => url.includes("/kv/")),
      summaries: count((url) => url.endsWith("/summary")),
      rewrites: state.rewrites.length,
    };
  };

  return {
    state,
    calls,
    client: {
      get: vi.fn(request),
      post: vi.fn(async (url: string, body?: any) => {
        if (/result_schema|parse_tree/.test(url))
          state.rewrites.push(body?.query?.sql ?? body?.query);
        return { data: {} };
      }),
      put: vi.fn(async () => ({ data: {} })),
      delete: vi.fn(async () => ({ data: {} })),
    },
  };
};

export type FakeOrgServer = ReturnType<typeof fakeOrgServer>;

const COLUMNS = ["_timestamp", "value", "k8s_cluster", "k8s_namespace_name", "host_name"];

const family = (prefix: string, names: string[], extra: number): Fields =>
  Object.fromEntries(
    [...names, ...Array.from({ length: extra }, (_v, index) => `extra_${index}`)].map((name) => [
      `${prefix}_${name}`,
      COLUMNS,
    ]),
  );

const toStreams = (fields: Fields): Record<string, OrgStream> =>
  Object.fromEntries(Object.entries(fields).map(([name, columns]) => [name, { fields: columns }]));

/** An org sending Kubernetes, host and PostgreSQL metrics, a few log streams and traces. */
export const busyOrgStreams = (): Record<StreamType, Record<string, OrgStream>> => ({
  metrics: toStreams({
    // Their cluster field has another name, so each dashboard query on them is rewritten and checked.
    kube_node_info: ["_timestamp", "value", "cluster", "node"],
    kube_pod_info: ["_timestamp", "value", "cluster", "namespace", "pod"],
    ...family("kube", ["pod_status_phase", "node_status_condition"], 60),
    ...family("k8s", ["pod_cpu_usage", "pod_memory_working_set", "node_cpu_usage"], 40),
    ...family("system", ["cpu_time", "memory_usage", "filesystem_usage"], 20),
    ...family("postgresql", ["backends", "commits", "db_size"], 10),
  }),
  logs: toStreams({
    k8s_events: ["_timestamp", "kind", "reason", "message", "k8s_namespace_name"],
    ...family("app", ["web", "api"], 8),
  }),
  traces: toStreams({
    default: ["_timestamp", "service_name", "duration", "gen_ai_operation_name"],
  }),
});

const ALERT_STREAMS: Record<string, { type: StreamType; streams: string[]; field: string }> = {
  kubernetes: {
    type: "metrics",
    streams: ["kube_pod_status_phase", "k8s_pod_cpu_usage"],
    field: "k8s_namespace_name",
  },
  hosts: {
    type: "metrics",
    streams: ["system_cpu_time", "system_memory_usage"],
    field: "host_name",
  },
  postgresql: {
    type: "metrics",
    streams: ["postgresql_backends", "postgresql_commits"],
    field: "host_name",
  },
  traces: { type: "traces", streams: ["default"], field: "service_name" },
  genai: { type: "traces", streams: ["default"], field: "gen_ai_operation_name" },
};

/** The field an alert groups by: none for a pack's first, one its stream has for the second, an absent one for the third. */
const groupOf = (index: number, field: string) => ["", ` by (${field})`, " by (absent)"][index % 3];

/** A Library whose alerts read the streams `busyOrgStreams` holds, one alert reading one of its pack's streams. */
export const fakeAlertLibrary = (packs: () => Array<{ id: string; alerts: string[] }>) => {
  const entries = () =>
    packs().flatMap(({ id, alerts }) =>
      alerts.map((alert, index) => {
        const { type, streams, field } = ALERT_STREAMS[id] ?? {
          type: "logs",
          streams: ["absent"],
          field: "",
        };
        return {
          id: alert,
          pack: id,
          title: alert,
          severity: "warning",
          alert_type: "scheduled",
          stream_type: type,
          required_streams: [streams[index % streams.length]],
          group: groupOf(index, field),
        };
      }),
    );
  return {
    loadManifest: async () => ({ alerts: entries() }),
    loadAlertFile: async (entry: { required_streams: string[]; group: string }) => ({
      query_condition: {
        type: "promql",
        promql: `sum${entry.group} (${entry.required_streams[0]})`,
      },
    }),
    manifest: { value: null },
  };
};
