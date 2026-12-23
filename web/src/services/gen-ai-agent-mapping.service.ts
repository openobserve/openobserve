// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { gt } from "@/types/i18n";

import http from "./http";
import analytics from "./product_analytics";
import type { HarnessPatternRule, HarnessStripped } from "@/plugins/traces/harnessText";
import { RETENTION_MS } from "@/plugins/traces/versionCompare/constants";
import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { quantizeRange, queryClient } from "@/composables/query/queryClient";
import { genAiAgentKeys } from "./gen-ai-agent-mapping.querykeys";

/** One arm (A or B) of a version-compare request — mirrors the backend
 * `CompareArm` struct (`src/core/src/traces/agent_signals/api.rs`). Times are
 * epoch microseconds. */
export interface CompareArmRequest {
  agent_name: string;
  env?: string | null;
  version?: string | null;
  start_time: number;
  end_time: number;
}

/** Mirrors the backend `MetricDelta` struct
 * (`o2_enterprise/.../agent_signals/compare.rs`) exactly — field names are
 * NOT camelCased on the wire. */
export interface MetricDelta {
  a: number;
  b: number;
  delta: number;
  lo: number;
  hi: number;
  straddles_zero: boolean;
  insufficient: boolean;
}

/** One failure class that appears in only one arm (introduced/fixed). Mirrors
 * the backend `SoleError` struct — field names are NOT camelCased on the
 * wire. */
export interface SoleError {
  fail_class: string;
  count: number;
}

/** A failure class present in both arms, with per-arm counts + the delta
 * (count_a - count_b... mirrors backend `SharedError` struct exactly). */
export interface SharedError {
  fail_class: string;
  count_a: number;
  count_b: number;
  delta: number;
}

/** Tri-state error diff between arm A and arm B. Mirrors the backend
 * `ErrorDiff` struct (`o2_enterprise/.../agent_signals/compare.rs`) exactly —
 * field names are NOT camelCased on the wire. `insufficient` is true when
 * neither arm had failure data to compare. */
export interface ErrorDiff {
  introduced: SoleError[];
  fixed: SoleError[];
  shared: SharedError[];
  insufficient: boolean;
}

export interface CompareAgentVersionsResponse {
  p50: MetricDelta;
  p95: MetricDelta;
  p99: MetricDelta;
  cost: MetricDelta;
  error_diff: ErrorDiff;
}

/**
 * POST /api/{org}/traces/agent_signals/compare — sketch-merge version
 * comparison. Returns pre-aggregated latency (p50/p95/p99) + cost deltas
 * with CIs; does NOT return error-rate (that stays on the KPI path — see
 * `useVersionCompare.run`).
 */
export const compareAgentVersions = (
  org_identifier: string,
  a: CompareArmRequest,
  b: CompareArmRequest,
) => {
  return http().post<CompareAgentVersionsResponse>(
    `/api/${org_identifier}/traces/agent_signals/compare`,
    { a, b },
  );
};

export const GEN_AI_AGENT_MAPPING_DEFAULTS_URL =
  "https://raw.githubusercontent.com/openobserve/sdr_patterns/main/gen_ai_agent_mappings.json";

export interface GenAiAgentMappingConfig {
  agent_name_fields: string[];
  agent_id_fields: string[];
  env_fields: string[];
  version_fields: string[];
  /** Per-agent harness text hidden when sessions are read. */
  harness_patterns: HarnessPatternRule[];
  session_title: "off" | "first_request";
  /** Cost attribution fallbacks copied to user.id / feature.name / tenant.id at ingest. */
  attribution_fields: AttributionFields;
}

export interface AttributionFields {
  user: string[];
  feature: string[];
  tenant: string[];
}

export interface GenAiAgentListItem {
  name: string;
  id?: string | null;
  source_stream: string;
  source_stream_type: string;
  env?: string | null;
  version?: string | null;
  first_seen?: number | null;
  last_seen?: number | null;
  /** The source stream stores `gen_ai_root_agent_name`, so the agent's filter can roll up its subagents. */
  tracks_subagents?: boolean;
  /** The stream has `gen_ai_agent_name`; absent on older servers, which always had it. */
  has_owner_column?: boolean;
  /** The stream has `gen_ai_agent_env`; absent on older servers, which always had it. */
  has_env_column?: boolean;
}

export interface GenAiAgentListResponse {
  agents: GenAiAgentListItem[];
}

export interface ClearGenAiAgentRegistryResponse {
  source_stream?: string | null;
  source_stream_type?: string | null;
  deleted_count: number;
  cleared_buffer_count: number;
}

/** Texts per strip request: the backend's `MAX_HARNESS_STRIP_TEXTS`. */
export const HARNESS_STRIP_BATCH = 500;

const emptyConfig = (): GenAiAgentMappingConfig => ({
  agent_name_fields: [],
  agent_id_fields: [],
  env_fields: [],
  version_fields: [],
  harness_patterns: [],
  session_title: "off",
  attribution_fields: { user: [], feature: [], tenant: [] },
});

const stringList = (value: any): string[] =>
  Array.isArray(value) ? value.filter((field: any) => typeof field === "string") : [];

const normalizeConfig = (value: any): GenAiAgentMappingConfig => ({
  agent_name_fields: Array.isArray(value?.agent_name_fields)
    ? value.agent_name_fields.filter((field: any) => typeof field === "string")
    : [],
  agent_id_fields: Array.isArray(value?.agent_id_fields)
    ? value.agent_id_fields.filter((field: any) => typeof field === "string")
    : [],
  env_fields: Array.isArray(value?.env_fields)
    ? value.env_fields.filter((field: any) => typeof field === "string")
    : [],
  version_fields: Array.isArray(value?.version_fields)
    ? value.version_fields.filter((field: any) => typeof field === "string")
    : [],
  harness_patterns: Array.isArray(value?.harness_patterns)
    ? value.harness_patterns
        .filter((r: any) => typeof r?.agent === "string" && Array.isArray(r?.patterns))
        .map((r: any) => ({
          agent: r.agent,
          patterns: r.patterns.filter((p: any) => typeof p === "string"),
        }))
    : [],
  session_title: value?.session_title === "first_request" ? "first_request" : "off",
  attribution_fields: {
    user: stringList(value?.attribution_fields?.user),
    feature: stringList(value?.attribution_fields?.feature),
    tenant: stringList(value?.attribution_fields?.tenant),
  },
});

export async function fetchDefaultGenAiAgentMapping(): Promise<GenAiAgentMappingConfig> {
  const response = await fetch(GEN_AI_AGENT_MAPPING_DEFAULTS_URL, {
    credentials: "omit",
  });
  if (!response.ok) {
    throw new Error(gt("genAiAgentMapping.defaultsFetchFailed", { status: response.status }));
  }

  return normalizeConfig(await response.json());
}

const genAiAgentMappingService = {
  emptyConfig,
  listAgents: async (
    orgIdentifier: string,
    startTime: number,
    endTime: number,
  ): Promise<GenAiAgentListResponse> => {
    const response = await http().get(`/api/${orgIdentifier}/gen_ai/agents`, {
      params: {
        start_time: startTime,
        end_time: endTime,
      },
    });
    const agents = Array.isArray(response.data?.agents) ? response.data.agents : [];
    return {
      agents: agents
        .filter(
          (agent: any) =>
            typeof agent?.name === "string" &&
            agent.name.length > 0 &&
            typeof agent.source_stream === "string" &&
            typeof agent.source_stream_type === "string",
        )
        .map((agent: any) => ({
          name: agent.name,
          id: typeof agent.id === "string" ? agent.id : null,
          source_stream: agent.source_stream,
          source_stream_type: agent.source_stream_type,
          env: typeof agent.env === "string" ? agent.env : null,
          version: typeof agent.version === "string" ? agent.version : null,
          first_seen: typeof agent.first_seen === "number" ? agent.first_seen : null,
          last_seen: typeof agent.last_seen === "number" ? agent.last_seen : null,
          tracks_subagents: agent.tracks_subagents === true,
          has_owner_column: agent.has_owner_column !== false,
          has_env_column: agent.has_env_column !== false,
        })),
    };
  },
  get: async (orgIdentifier: string) => {
    const response = await http().get(`/api/${orgIdentifier}/settings/gen_ai/agent_mapping`);
    return normalizeConfig(response.data);
  },
  save: async (orgIdentifier: string, config: GenAiAgentMappingConfig) => {
    const response = await http().put(
      `/api/${orgIdentifier}/settings/gen_ai/agent_mapping`,
      normalizeConfig(config),
    );
    analytics.track("gen_ai_agent_mapping_saved");
    return normalizeConfig(response.data);
  },
  /** Uses the server's patterns engine so results match the Sessions list. */
  stripHarness: async (
    orgIdentifier: string,
    patterns: string[],
    texts: string[],
  ): Promise<HarnessStripped[]> => {
    const batches: string[][] = [];
    for (let i = 0; i < texts.length; i += HARNESS_STRIP_BATCH)
      batches.push(texts.slice(i, i + HARNESS_STRIP_BATCH));
    const responses = await Promise.all(
      batches.map((batch) =>
        http().post<{ results: HarnessStripped[] }>(
          `/api/${orgIdentifier}/settings/gen_ai/harness_strip`,
          { patterns, texts: batch },
        ),
      ),
    );
    return responses.flatMap((r) => r.data.results);
  },
  // Reaches back to the page start so every version the Version dropdown lists is offered as a compare slot.
  // `afresh` waits out a running request (fetchQuery joins one even when invalidated), then asks unless aborted.
  listVersionsForCompare: async (
    orgIdentifier: string,
    agentName: string,
    env: string | null,
    nowMicros: number,
    pageStartMicros?: number,
    afresh = false,
    signal?: AbortSignal,
  ): Promise<GenAiAgentListItem[]> => {
    const start = Math.min(nowMicros - RETENTION_MS * 1000, pageStartMicros ?? Infinity);
    const { start: qStart, end: qEnd } = quantizeRange(start, nowMicros, MEDIUM_STALE_TIME);
    const options = {
      queryKey: genAiAgentKeys.agents(orgIdentifier, qStart, qEnd),
      queryFn: () => genAiAgentMappingService.listAgents(orgIdentifier, start, nowMicros),
      staleTime: MEDIUM_STALE_TIME,
    };
    if (afresh) {
      const scope = { queryKey: options.queryKey, exact: true };
      if (queryClient.isFetching(scope)) await queryClient.fetchQuery(options).catch(() => null);
      signal?.throwIfAborted();
      await queryClient.invalidateQueries({ ...scope, refetchType: "none" });
    }
    const response = await queryClient.fetchQuery(options);
    return response.agents.filter(
      (agent) =>
        agent.name === agentName &&
        (env === null || agent.env === env) &&
        agent.version !== null &&
        agent.version !== undefined,
    );
  },
  clearRegistry: async (orgIdentifier: string): Promise<ClearGenAiAgentRegistryResponse> => {
    const response = await http().delete(`/api/${orgIdentifier}/settings/gen_ai/agent_registry`);
    return {
      source_stream:
        typeof response.data?.source_stream === "string" ? response.data.source_stream : null,
      source_stream_type:
        typeof response.data?.source_stream_type === "string"
          ? response.data.source_stream_type
          : null,
      deleted_count: Number(response.data?.deleted_count) || 0,
      cleared_buffer_count: Number(response.data?.cleared_buffer_count) || 0,
    };
  },
};

export default genAiAgentMappingService;
