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

export type DataHealthCheckId =
  "unpriced_models" | "missing_agent_identity" | "zero_duration_spans" | "missing_session_id";

export type DataHealthStatus = "pass" | "warning" | "error";

/** Mirrors the backend `ModelUsage` (`gen_ai_health.rs`). */
export interface DataHealthModelUsage {
  /** Null for spans that carry no model name. */
  model: string | null;
  spans: number;
  tokens: number;
}

/** Mirrors the backend `HealthCheck`; field names are snake_case on the wire. */
export interface DataHealthCheck {
  id: DataHealthCheckId;
  status: DataHealthStatus;
  affected: number;
  total: number;
  /** Unpriced check only: the 20 models with the most unpriced tokens. */
  models?: DataHealthModelUsage[];
  /** Unpriced check only: every distinct model behind the unpriced spans, uncapped. */
  model_count?: number;
  /** Unpriced check only: tokens on every unpriced span, uncapped. */
  unpriced_tokens?: number;
  /** Unpriced check only: `models` leaves some of the `model_count` models out. */
  models_truncated?: boolean;
  /** Sample trace ids; present only when requested with `include_samples`. */
  samples?: string[];
}

export interface DataHealthResponse {
  /** When the checks ran, epoch microseconds (the server caches ~1 min). */
  checked_at: number;
  checks: DataHealthCheck[];
}

export interface DataHealthParams {
  stream_name: string;
  start_time: number;
  end_time: number;
  /** Agent name; the server matches on `agent_id` instead when one is given. */
  agent?: string | null;
  agent_id?: string | null;
  env?: string | null;
  version?: string | null;
  refresh?: boolean;
  /** Also return sample trace ids per failing check (each costs a window-wide query). */
  include_samples?: boolean;
}

/** GET /api/{org}/gen_ai/data_health — AI data health checks for one stream and window. */
export const getDataHealth = (orgId: string, params: DataHealthParams, signal?: AbortSignal) => {
  const query: Record<string, string | number | boolean> = {
    stream_name: params.stream_name,
    start_time: params.start_time,
    end_time: params.end_time,
  };
  if (params.agent) query.agent = params.agent;
  if (params.agent_id) query.agent_id = params.agent_id;
  if (params.env) query.env = params.env;
  if (params.version) query.version = params.version;
  if (params.refresh) query.refresh = true;
  if (params.include_samples) query.include_samples = true;
  return http().get<DataHealthResponse>(`/api/${encodeURIComponent(orgId)}/gen_ai/data_health`, {
    params: query,
    ...(signal ? { signal } : {}),
  });
};
