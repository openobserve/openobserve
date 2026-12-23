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
import type {
  Indicator,
  IndicatorMatch,
  IndicatorType,
  MatchMode,
  SweepType,
} from "@/utils/security/intel";

/** Indicators one list may hold; the validate endpoint echoes the cap it enforces. */
export const MAX_LIST_INDICATORS = 5_000;
/** Queries one sweep may run; the server stops there and reports `capped`. */
export const MAX_SWEEP_QUERIES = 200;

export interface ClassifiedValue {
  indicator: string;
  type: IndicatorType;
  /** An earlier value in the same request is the same indicator. */
  duplicate: boolean;
}

export interface ParsedIndicators {
  valid: { indicator: string; type: IndicatorType }[];
  invalid: { line: number; value: string }[];
  duplicates: number;
}

export interface ValidateRequest {
  text?: string;
  forced_type?: IndicatorType | null;
  values?: string[];
  held?: number;
}

export interface ValidateResponse {
  parsed: ParsedIndicators | null;
  values: (ClassifiedValue | null)[];
  max_indicators: number;
  /** How many more indicators the list may take. */
  room: number;
}

/** What a list write did; `held` counts the list's indicators after it. */
export interface ListWriteResponse {
  added: number;
  removed: number;
  duplicates: number;
  held: number;
  max_indicators: number;
}

const listPath = (org: string, table: string) =>
  `/api/${org}/security/intel/lists/${encodeURIComponent(table)}/indicators`;

export interface SweepStreamTarget {
  name: string;
  /** Columns the stream's source maps to a type. */
  mapped?: Partial<Record<SweepType, string[]>>;
}

export interface SweepCoverage {
  type: SweepType;
  indicators: number;
  columns: { stream: string; column: string }[];
  skipped: { stream: string; column: string }[];
}

export interface SweepResponse {
  matches: (Omit<IndicatorMatch, "indicator"> & {
    indicator: Pick<Indicator, "indicator" | "type" | "table">;
  })[];
  streams: string[];
  unread_streams: string[];
  planned: number;
  capped: boolean;
  failed: number;
  partial_results: number;
  checked: number;
  total: number;
  partial: boolean;
  coverage: SweepCoverage[];
}

export interface SightingsRequest {
  type: SweepType;
  indicator: string;
  interval: string;
  start_time: number;
  end_time: number;
  sightings: { stream: string; column: string; mode: MatchMode }[];
}

export interface SightingsResponse {
  series: {
    stream: string;
    column: string;
    mode: MatchMode;
    hits: { zo_ts: unknown; zo_n: unknown }[];
    failed: boolean;
  }[];
}

/** One threat-intel list as the Security read route lists it; the feed URL is never sent. */
export interface IntelListSummary {
  name: string;
  docs: number;
  created_at: number | null;
  feed: { status: string; error: string | null } | null;
  feed_unknown: boolean;
}

/** One page of a list's stored rows; `total` counts every row matching the filter. */
export interface IndicatorsPage {
  total: number;
  rows: Record<string, unknown>[];
  /** Changes with every write to the list; one read's pages must share it. */
  version: number;
}

const securityIntel = {
  /** Needs Security read only, so a viewer lists the lists without an enrichment-table grant. */
  listLists: (org: string, signal?: AbortSignal) =>
    http().get<{ lists: IntelListSummary[] }>(`/api/${org}/security/intel/lists`, { signal }),
  /** Needs Security read only; `q` keeps rows whose indicator contains it, ignoring case. */
  readIndicators: (
    org: string,
    table: string,
    page: { offset: number; limit: number; q?: string },
    signal?: AbortSignal,
  ) => http().get<IndicatorsPage>(listPath(org, table), { params: page, signal }),
  validate: (org: string, body: ValidateRequest, signal?: AbortSignal) =>
    http().post<ValidateResponse>(`/api/${org}/security/intel/validate`, body, { signal }),
  sweep: (
    org: string,
    indicators: Pick<Indicator, "indicator" | "type" | "severity" | "confidence" | "table">[],
    streams: SweepStreamTarget[],
    window: { start: number; end: number },
    signal?: AbortSignal,
  ) =>
    http().post<SweepResponse>(
      `/api/${org}/security/intel/sweep`,
      {
        indicators: indicators.map((i) => ({
          indicator: i.indicator,
          type: i.type,
          severity: i.severity,
          confidence: i.confidence,
          table: i.table,
        })),
        streams,
        start_time: window.start,
        end_time: window.end,
      },
      { signal },
    ),
  sightings: (org: string, body: SightingsRequest) =>
    http().post<SightingsResponse>(`/api/${org}/security/intel/sightings`, body),
  addIndicators: (org: string, table: string, indicators: Omit<Indicator, "table">[]) =>
    http().post<ListWriteResponse>(listPath(org, table), {
      indicators: indicators.map((i) => ({
        indicator: i.indicator,
        type: i.type,
        severity: i.severity,
        confidence: i.confidence,
        source: i.source,
        description: i.description,
        added_at: i.addedAt,
        expires_at: i.expiresAt,
      })),
    }),
  removeIndicators: (
    org: string,
    table: string,
    indicators: Pick<Indicator, "indicator" | "type">[],
  ) =>
    http().post<ListWriteResponse>(`${listPath(org, table)}/remove`, {
      indicators: indicators.map((i) => ({ indicator: i.indicator, type: i.type })),
    }),
};

/** Classifies cells one by one on the server; null where a cell is not an indicator. */
export async function classifyValues(
  org: string,
  values: string[],
  signal?: AbortSignal,
): Promise<(ClassifiedValue | null)[]> {
  if (!values.length) return [];
  return (await securityIntel.validate(org, { values }, signal)).data.values;
}

export default securityIntel;
