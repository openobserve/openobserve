// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { isAxiosError } from "axios";
import { onScopeDispose, shallowRef } from "vue";
import useHttpStreaming from "@/composables/useStreamingSearch";
import search from "@/services/search";
import type { RcaEvidenceTarget } from "@/services/incidents";
import { generateTraceContext } from "@/utils/auth";
import { b64EncodeUnicode } from "@/utils/zincutils";

export type EvidenceWindow = { start_us: number; end_us: number };
type ResultRow = Record<string, unknown>;
type PrometheusSample = [number, string];
export type PrometheusSeries = {
  metric?: Record<string, string>;
  values?: PrometheusSample[];
};
type RerunResult =
  | {
      kind: "sql" | "traces";
      rows: ResultRow[];
      count: number;
      partial: boolean;
      warnings: string[];
    }
  | { kind: "promql"; series: PrometheusSeries[]; count: number };
type RerunError = "denied" | "missingField" | "failed";
type RerunState =
  | { state: "idle" | "loading" }
  | { state: "error"; error: RerunError }
  | { state: "ready"; result: RerunResult; at: number };

interface SearchFrame {
  type?: string;
  content?: {
    status?: number;
    code?: number;
    message?: string;
    error_code?: number;
    streaming_aggs?: boolean;
    results?: {
      hits?: ResultRow[];
      total?: number;
      is_partial?: boolean;
      function_error?: string[];
      new_start_time?: number;
      new_end_time?: number;
    };
  };
}

interface PrometheusResponse {
  status: "success" | "error";
  data?:
    | { resultType: "scalar" | "string"; result: PrometheusSample }
    | {
        resultType?: "vector" | "matrix";
        result: (PrometheusSeries & { value?: PrometheusSample })[];
      };
}

const PREVIEW_ROWS = 200;
const MAX_PLOT_SERIES = 5;
const SEARCH_FIELD_NOT_FOUND = 20004;

export function evidenceResultRows(state: RerunState) {
  if (state.state !== "ready" || state.result.kind === "promql") return [];
  return state.result.rows
    .slice(0, 5)
    .map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          value === null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value),
        ]),
      ),
    );
}

export function runnableEvidence(target: RcaEvidenceTarget | undefined) {
  if (target?.promql) return "promql";
  if (target?.sql && ["logs", "metrics", "traces"].includes(target.signal)) return "sql";
  if (target?.signal === "traces" && target.streams[0]) return "traces";
  return null;
}

export function originalEvidenceWindow(target: RcaEvidenceTarget | undefined) {
  const start = target?.start_us;
  const end = target?.end_us;
  return start !== undefined &&
    end !== undefined &&
    (start < end || (start === end && target?.promql))
    ? { start_us: start, end_us: end }
    : undefined;
}

async function readPrometheus(
  org: string,
  query: string,
  range: EvidenceWindow,
  signal: AbortSignal,
) {
  const start_time = range.start_us / 1_000_000;
  const end_time = range.end_us / 1_000_000;
  const { data }: { data: PrometheusResponse } =
    start_time === end_time
      ? await search.metrics_query({
          org_identifier: org,
          query: encodeURIComponent(query),
          end_time,
          signal,
        })
      : await search.metrics_query_range({
          org_identifier: org,
          query,
          start_time,
          end_time,
          step: String(Math.max(15, Math.ceil((end_time - start_time) / 120))),
          signal,
        });
  const body = data.data;
  if (data.status !== "success" || !body || !Array.isArray(body.result)) return null;
  switch (body.resultType) {
    case "scalar":
    case "string":
      return [{ values: [body.result] }];
    default:
      return body.result.map((line) => ({
        metric: line.metric,
        values: line.values ?? (line.value ? [line.value] : []),
      }));
  }
}

function streamError(frame: SearchFrame): RerunError {
  const { status, code, error_code, message } = frame.content ?? {};
  if (status === 403 || code === 403) return "denied";
  if (
    error_code === SEARCH_FIELD_NOT_FOUND ||
    code === SEARCH_FIELD_NOT_FOUND ||
    /(?:no field named|search field not found)/i.test(message ?? "")
  )
    return "missingField";
  return "failed";
}

export function useEvidenceRerun() {
  const stream = useHttpStreaming();
  const state = shallowRef<RerunState>({ state: "idle" });
  let cancelRequest: (() => void) | undefined;
  let generation = 0;

  function reset() {
    generation++;
    cancelRequest?.();
    cancelRequest = undefined;
    state.value = { state: "idle" };
  }

  async function run(org: string, target: RcaEvidenceTarget, range: EvidenceWindow) {
    reset();
    const kind = runnableEvidence(target);
    if (!kind) return;

    const request = generation;
    const at = Date.now() * 1000;
    state.value = { state: "loading" };

    const settle = (result: RerunState) => {
      if (request !== generation || state.value.state !== "loading") return;
      cancelRequest = undefined;
      state.value = result;
    };
    const fail = (error: RerunError) => settle({ state: "error", error });

    if (kind === "promql" && target.promql) {
      const controller = new AbortController();
      cancelRequest = () => controller.abort();
      try {
        const series = await readPrometheus(org, target.promql, range, controller.signal);
        if (!series) {
          fail("failed");
          return;
        }
        const count = series.reduce((sum, line) => sum + (line.values?.length ?? 0), 0);
        settle({
          state: "ready",
          at,
          result: { kind, series: series.slice(0, MAX_PLOT_SERIES), count },
        });
      } catch (error) {
        fail(isAxiosError(error) && error.response?.status === 403 ? "denied" : "failed");
      }
      return;
    }

    const sql = target.sql ? b64EncodeUnicode(target.sql) : undefined;
    if (kind === "sql" && !sql) {
      fail("failed");
      return;
    }

    const { traceId } = generateTraceContext();
    cancelRequest = () =>
      stream.cancelStreamQueryBasedOnRequestId({ trace_id: traceId, org_id: org });
    let rows: ResultRow[] = [];
    let total = 0;
    let seen = 0;
    let partial = false;
    const warnings = new Set<string>();
    const bounds = {
      start_time: range.start_us,
      end_time: range.end_us,
      from: 0,
      size: PREVIEW_ROWS,
    };

    try {
      await stream.fetchQueryDataWithHttpStream(
        {
          type: kind === "traces" ? "traces" : "search",
          traceId,
          org_id: org,
          pageType: target.signal,
          searchType: "other",
          use_cache: false,
          queryReq:
            kind === "traces"
              ? { ...bounds, stream_name: target.streams[0], filter: target.filter }
              : { encoding: "base64", query: { ...bounds, sql, track_total_hits: true } },
        },
        {
          data: (_request: unknown, frame: SearchFrame) => {
            if (frame.type === "error") {
              fail(streamError(frame));
              return;
            }
            const result = frame.content?.results;
            if (!result) return;
            for (const warning of result.function_error ?? []) warnings.add(warning);
            partial ||=
              result.is_partial === true ||
              (result.new_start_time ?? range.start_us) > range.start_us ||
              (result.new_end_time ?? range.end_us) < range.end_us;

            // Each streaming aggregate snapshot replaces the preceding partition's values.
            if (frame.type === "search_response_metadata" && frame.content?.streaming_aggs) {
              total = 0;
              seen = 0;
              rows = [];
            }
            if (frame.type === "search_response_metadata") total += result.total ?? 0;
            const hits = result.hits ?? [];
            seen += hits.length;
            rows.push(...hits.slice(0, PREVIEW_ROWS - rows.length));
          },
          complete: (_request, _traceId, completion) => {
            if (completion !== "done") {
              fail("failed");
              return;
            }
            settle({
              state: "ready",
              at,
              result: {
                kind: kind === "traces" ? "traces" : "sql",
                rows,
                count: kind === "traces" ? seen : Math.max(total, seen),
                partial: partial || warnings.size > 0,
                warnings: [...warnings],
              },
            });
          },
          error: (_request: unknown, frame: SearchFrame) => fail(streamError(frame)),
        },
      );
    } catch {
      fail("failed");
    }
  }

  onScopeDispose(reset);
  return { state, run, reset };
}
