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

import http from "./http";
import { shareInFlight } from "@/utils/forbiddenReads";
import { featureState } from "@/utils/featureGate";
import type { ServiceDisplayFields } from "@/types/serviceRef";

/**
 * Service Streams API Client
 *
 * Provides access to service discovery data for telemetry correlation
 */

export interface ServiceStreams {
  logs: string[];
  traces: string[];
  metrics: string[];
  profiles: string[];
}

export interface ServiceMetadata extends ServiceDisplayFields {
  service_name: string;
  dimensions: Record<string, string>;
  disambiguation?: Record<string, string>;
  streams: ServiceStreams;
  first_seen: number;
  last_seen: number;
  metadata?: Record<string, string>;
}

export interface FieldAlias {
  id: string;
  display: string;
  fields: string[];
  group?: string;
  is_workload_type?: boolean;
  is_stable?: boolean;
}

/** A semantic group as chip readers see it; `chipFields` are the answer's raw chip fields it owns. */
export interface ChipGroup extends FieldAlias {
  chipFields?: string[];
}

export interface StreamInfo {
  stream_name: string;
  stream_type: string;
  filters?: Record<string, string>; // omitted by backend when empty (skip_serializing_if)
  /** Lowercased spellings a filter field matches case-insensitively (the service key's spellings). */
  filter_spellings?: Record<string, string[]>;
  /** Other fields of a filter's group this stream holds, keyed by the filter field; each matches the same value. */
  filter_aliases?: Record<string, string[]>;
  /** Identity dimensions the backend could not resolve on this stream's schema (query is wider than chips imply). */
  dropped_dimensions?: string[];
  /** Set only when the request asked `check_data`; absent means unknown, not empty. */
  has_data?: boolean;
  /** The incident's alerts that watch this stream; only an incident's answer sets it. */
  alerts?: AlertRef[];
  /** Set by the incident page, never the server: the WHERE the stream's alerts count rows by. */
  alert_condition?: string;
}

/** An incident alert as the correlate answer describes it. */
export interface AlertRef {
  id: string;
  name: string;
  /** `promql`, `sql` or `custom`. */
  query_type: string;
  /** The PromQL or SQL the alert runs; absent once the alert is deleted. */
  query?: string;
  threshold?: number;
  operator?: string;
  period_secs?: number;
  /** Last edit, in microseconds. */
  updated_at?: number;
}

export interface RelatedStreams {
  logs: StreamInfo[];
  traces: StreamInfo[];
  metrics: StreamInfo[];
  profiles: StreamInfo[];
}

export interface CorrelationRequest {
  source_stream: string;
  source_type: string;
  available_dimensions: Record<string, string>;
  /** Pick the record's own service from all its dimensions instead of the first match. */
  resolve_from_source?: boolean;
  /** Every semantic dimension of the record, untracked ones included; resolves its own service. */
  source_dimensions?: Record<string, string>;
  /** The drawer's window in microseconds; the record's spans are read over the last hour without it. */
  start_time?: number;
  end_time?: number;
  /** Ask for `has_data` per stream over start_time..end_time; older servers ignore it. */
  check_data?: boolean;
  /** With `check_data`, only these metric streams are checked; every one when absent. */
  check_streams?: string[];
  /** The incident whose alerts' streams the answer lists first. */
  incident_id?: string;
}

export interface CorrelationResponse extends ServiceDisplayFields {
  service_name: string;
  matched_dimensions: Record<string, string>;
  additional_dimensions: Record<string, string>;
  related_streams: RelatedStreams;
  /** The identity set selected by best-coverage resolution, if available. */
  matched_set_id?: string;
  /** Echo of the request's source stream (F27). */
  source_stream?: string;
  /** Echo of the request's source stream type (F27). */
  source_type?: string;
  /** The places, by semantic id, the streams cover when the record fits several of them. */
  ambiguous_locations?: Record<string, string>[];
  /** Log streams at the place left out because they belong to another named service. */
  skipped_streams?: { stream_name: string; service_name: string }[];
  /** True when the server cut `skipped_streams` at its per-type cap. */
  skipped_streams_truncated?: boolean;
}

/** Chip dimensions from the per-stream filters of a _correlate answer: one raw field per semantic group, in declaration order. */
export function buildChipDimensionsFromFilters(
  correlationResponse: CorrelationResponse,
  semanticGroups: FieldAlias[] = [],
): Record<string, string> {
  return chipFields(correlationResponse, semanticGroups).dimensions;
}

/** Each chip field's semantic group: a field several groups list belongs to the one `matched_dimensions` gives its value. */
export function chipDimensionGroups(
  correlationResponse: CorrelationResponse,
  semanticGroups: FieldAlias[] = [],
): Record<string, string> {
  return chipFields(correlationResponse, semanticGroups).groups;
}

/** `groups` with each chip field listed only under the group it belongs to, for the readers that label and check chips. */
export function groupsForChips(
  groups: FieldAlias[],
  chipGroups: Record<string, string> = {},
): ChipGroup[] {
  const owned = Object.entries(chipGroups);
  return groups.map((group) => ({
    ...group,
    fields: group.fields.filter((field) => (chipGroups[field] ?? group.id) === group.id),
    chipFields: owned.filter(([, owner]) => owner === group.id).map(([field]) => field),
  }));
}

function chipFields(
  correlationResponse: CorrelationResponse,
  semanticGroups: FieldAlias[],
): { dimensions: Record<string, string>; groups: Record<string, string> } {
  const allStreams = [
    ...correlationResponse.related_streams.logs,
    ...correlationResponse.related_streams.traces,
    ...correlationResponse.related_streams.metrics,
    ...correlationResponse.related_streams.profiles,
  ]
    // An alert stream's filters are its alert's own scope, not what the record correlated by.
    .filter((s) => !s.alerts?.length)
    .filter((s) => s.filters && Object.keys(s.filters).length > 0);

  if (allStreams.length === 0) {
    return { dimensions: { ...correlationResponse.matched_dimensions }, groups: {} };
  }

  // Collect all unique (field, value) pairs across all streams.
  const valueMap = new Map<string, string>();
  for (const stream of allStreams) {
    for (const [key, value] of Object.entries(stream.filters!)) {
      if (!value || value === "_o2_all_" || key.startsWith("_")) continue;
      if (!valueMap.has(key)) valueMap.set(key, value);
    }
  }

  const matched = correlationResponse.matched_dimensions ?? {};
  const fieldToGroupId = new Map<string, string>();
  for (const [field, value] of valueMap) {
    const listing = semanticGroups.filter((group) => group.fields.includes(field));
    const owner = listing.find((group) => matched[group.id] === value) ?? listing[0];
    if (owner) fieldToGroupId.set(field, owner.id);
  }

  // The backend picks a group's filter field in declaration order too (F30).
  const groupWinner = new Map<string, string>();
  for (const group of semanticGroups) {
    const winner = group.fields.find((field) => fieldToGroupId.get(field) === group.id);
    if (winner) groupWinner.set(group.id, winner);
  }

  const dimensions: Record<string, string> = {};
  const groups: Record<string, string> = {};
  for (const [key, value] of valueMap) {
    const groupId = fieldToGroupId.get(key);
    if (groupId && groupWinner.get(groupId) !== key) continue;
    dimensions[key] = value;
    if (groupId) groups[key] = groupId;
  }
  return { dimensions, groups };
}

export type CardinalityClass = "VeryLow" | "Low" | "Medium" | "High" | "VeryHigh";

export interface DimensionAnalytics {
  dimension_name: string;
  cardinality: number;
  cardinality_class: CardinalityClass;
  service_count: number;
  first_seen: number;
  last_updated: number;
  /** sample_values[stream_type][stream_name] = unique values */
  sample_values: Record<string, Record<string, string[]>>;
  /** value_children[this_dim_value][other_dim_name] = co-occurring values */
  value_children: Record<string, Record<string, string[]>>;
  /** value_counts[this_dim_value] = number of services with this specific value */
  value_counts?: Record<string, number>;
}

export interface FoundGroup {
  group_id: string;
  display: string;
  stream_types: string[];
  aliases: Record<string, string>;
  recommended: boolean;
  unique_values?: number;
  cardinality_class?: CardinalityClass;
}

export interface ServiceFieldSource {
  field_name: string;
  stream_types: string[];
  hit_count: number;
}

export interface DimensionAnalyticsSummary {
  org_id: string;
  total_dimensions: number;
  by_cardinality: Record<string, string[]>;
  recommended_priority_dimensions: string[];
  dimensions: DimensionAnalytics[];
  available_groups: FoundGroup[];
  service_field_sources: ServiceFieldSource[];
  generated_at: number;
  /** Trace display name per `service` dimension value; enterprise builds only. */
  value_display?: Record<string, string>;
}

/**
 * Get semantic field groups for field name translation
 * Uses the existing alerts/deduplication/semantic-groups API
 */
export const getSemanticGroups = (
  org_identifier: string,
  options?: { silentForbidden?: boolean },
): Promise<{ data: FieldAlias[] }> => {
  const key = `${org_identifier}/alerts/deduplication/semantic-groups`;
  return shareInFlight(`${key}|${options?.silentForbidden ? "silent" : ""}`, async () => {
    // Imported lazily: chart specs mock vuex and load this module, and a static import would build the store there.
    const { default: store } = await import("../stores");
    // The backend licenses this read under alerts, yet free pages call it, so a locked alerts license reads no groups.
    if (featureState(store.state.zoConfig?.features, "alerts") === "locked") return { data: [] };
    return http().get(`/api/${org_identifier}/alerts/deduplication/semantic-groups`, {
      ...options,
      rememberForbidden: key,
    });
  });
};

export const updateSemanticGroups = (
  org_identifier: string,
  groups: FieldAlias[],
): Promise<any> => {
  return http().put(`/api/${org_identifier}/alerts/deduplication/semantic-groups`, groups);
};

/**
 * Correlate telemetry streams
 *
 * Finds related logs, traces, and metrics for a given source stream by:
 * 1. Using minimal/stable dimensions to find the service
 * 2. Returning all related streams with their dimension requirements
 * 3. Categorizing dimensions into matched (used for correlation) vs additional (available for filtering)
 *
 * @param org_identifier Organization ID
 * @param request Correlation request with source stream info and available dimensions
 * @returns Correlation response with service info and related streams
 */
export const correlate = (
  org_identifier: string,
  request: CorrelationRequest,
  signal?: AbortSignal,
): Promise<{ data: CorrelationResponse }> => {
  return http().post(`/api/${org_identifier}/service_streams/_correlate`, request, { signal });
};

/**
 * Get dimension analytics with cardinality classification
 *
 * Returns comprehensive analytics about dimensions including:
 * - Cardinality class (VeryLow/Low/Medium/High/VeryHigh)
 * - Recommended priority dimensions for correlation
 * - Sample values for each dimension
 *
 * @param org_identifier Organization ID
 * @returns Dimension analytics summary
 */
export const getDimensionAnalytics = (
  org_identifier: string,
): Promise<{ data: DimensionAnalyticsSummary }> => {
  return http().get(`/api/${org_identifier}/service_streams/_analytics`);
};

/**
 * Get flat list of services
 *
 * @param orgIdentifier Organization ID
 * @returns Flat list of services
 */
export const getServicesList = (orgIdentifier: string): Promise<{ data: any }> => {
  return http().get(`/api/${orgIdentifier}/service_streams`);
};

export interface IdentitySet {
  /** Semantic category slug: "k8s", "aws", "gcp", "azure", or a custom slug. */
  id: string;
  /** Human-readable display name, e.g. "Kubernetes". */
  label: string;
  /** Semantic group IDs used for disambiguation (1–5). */
  distinguish_by: string[];
}

export interface ServiceIdentityConfig {
  sets: IdentitySet[];
  tracked_alias_ids: string[];
  /**
   * When true, correlation matches streams to services without requiring the
   * `service` dimension. Streams sharing infrastructure attributes (e.g.
   * k8s-namespace) correlate together even if some lack `service.name`.
   */
  service_optional?: boolean;
}

/**
 * Save service identity configuration
 *
 * @param orgIdentifier Organization ID
 * @param config Identity config payload
 * @returns Save response
 */
export const saveIdentityConfig = (
  orgIdentifier: string,
  config: ServiceIdentityConfig,
): Promise<{ data: any }> => {
  return http().put(`/api/${orgIdentifier}/service_streams/config/identity`, config);
};

/**
 * Get service identity configuration
 *
 * @param orgIdentifier Organization ID
 * @returns Identity config
 */
export const getIdentityConfig = (
  orgIdentifier: string,
  options?: { silentForbidden?: boolean },
): Promise<{ data: ServiceIdentityConfig }> => {
  return http().get(`/api/${orgIdentifier}/service_streams/config/identity`, options);
};

/**
 * Reset (delete) all discovered services for an organization
 *
 * @param org_identifier Organization ID
 * @returns Reset result with deleted_count, message, and note
 */
export const resetServices = (
  org_identifier: string,
): Promise<{ data: { deleted_count: number; message: string; note: string } }> => {
  return http().delete(`/api/${org_identifier}/service_streams/_reset`);
};

export default {
  getSemanticGroups,
  updateSemanticGroups,
  correlate,
  getDimensionAnalytics,
  getServicesList,
  saveIdentityConfig,
  getIdentityConfig,
  resetServices,
};
