// Copyright 2026 OpenObserve Inc.

import { mutationOptions, queryOptions } from "@tanstack/vue-query";
import { LIVE_STALE_TIME, NORMAL_STALE_TIME } from "@/composables/query/cachePolicy";
import { orgKey } from "@/composables/query/keys";
import { streamSearch, type SearchStream } from "@/composables/assistant/actions/streamSearch";
import { generateTraceContext } from "@/utils/auth";
import incidents, { type Incident } from "./incidents";
import { incidentKeys } from "./incidents.querykeys";
import settings from "./settings";

export const CHANGE_EVENTS_STREAM = "_o2_change_events";

export interface IncidentSettingsValues {
  review_policy: {
    required_severities: Incident["severity"][];
    due_business_days: number;
    customer_statement: boolean;
    leadership_recipients?: string[];
  };
  approvers: string[];
  recipients: string[];
  update_interval_min: number;
  recovery_defaults: {
    pass_window_multiplier: number;
    soak_min_secs: number;
    per_scope: boolean;
  };
  auto_resolve_at_held: boolean;
}

type SettingsResponse = {
  [Key in keyof IncidentSettingsValues]?: { setting_value: IncidentSettingsValues[Key] };
};

const queryKey = (org: string) => orgKey(org, "incident-settings");

export const incidentSettingsQuery = (org: string) =>
  queryOptions({
    queryKey: queryKey(org),
    queryFn: async (): Promise<SettingsResponse> =>
      (await settings.listSettings(org, undefined, "incidents")).data,
    staleTime: NORMAL_STALE_TIME,
  });

export const saveIncidentSettingMutation = (org: string) =>
  mutationOptions({
    mutationFn: async ({
      key,
      value,
    }: {
      key: keyof IncidentSettingsValues;
      value: IncidentSettingsValues[keyof IncidentSettingsValues];
    }) => settings.setOrgSetting(org, key, value, "incidents"),
    onSuccess: (_, { key, value }, _result, { client }) => {
      client.setQueryData<SettingsResponse>(queryKey(org), (old) => ({
        ...old,
        [key]: { setting_value: value },
      }));
    },
    meta: { silentError: true },
  });

export interface ChangeEventHit {
  _timestamp: number;
  service: string;
  kind: "deploy" | "config" | "flag" | "infra" | "schema" | "other";
  summary: string;
}

function isChangeEvent(row: unknown): row is ChangeEventHit {
  if (typeof row !== "object" || !row) return false;
  if (!("_timestamp" in row) || !("service" in row) || !("kind" in row) || !("summary" in row))
    return false;
  return (
    typeof row._timestamp === "number" &&
    typeof row.service === "string" &&
    typeof row.summary === "string" &&
    ["deploy", "config", "flag", "infra", "schema", "other"].some((kind) => kind === row.kind)
  );
}

export const changeEventsQuery = (org: string, stream: SearchStream, count = false) =>
  queryOptions({
    queryKey: orgKey(org, "incident-settings", "changes", count ? "count" : "latest"),
    queryFn: async ({ signal }) => {
      const endTime = Date.now() * 1_000;
      const { traceId } = generateTraceContext();
      const data = await streamSearch(
        stream,
        {
          org,
          sql: count
            ? `SELECT COUNT(*) AS event_count FROM "${CHANGE_EVENTS_STREAM}"`
            : `SELECT _timestamp, service, kind, summary FROM "${CHANGE_EVENTS_STREAM}" ORDER BY _timestamp DESC`,
          startTime: endTime - 30 * 86_400_000_000,
          endTime,
          size: count ? 1 : 5,
          streamType: "logs",
          signal,
        },
        traceId,
      );
      const hits: unknown[] = Array.isArray(data.hits) ? data.hits : [];
      const first = hits[0];
      const total =
        typeof first === "object" &&
        first &&
        "event_count" in first &&
        typeof first.event_count === "number"
          ? first.event_count
          : undefined;
      return { events: hits.filter(isChangeEvent), total };
    },
    staleTime: LIVE_STALE_TIME,
    retry: false,
  });

export interface IncidentServiceCoverage {
  id: string;
  service: string;
  teamId?: string;
  dimensions: Record<string, string>;
  incidents: number;
  unowned: number;
  latestAt: number;
}

export const incidentOwnershipCoverageQuery = (org: string) =>
  queryOptions({
    queryKey: [...incidentKeys.all(org), "ownership-coverage"],
    queryFn: async ({ signal }) => {
      const endTime = Date.now() * 1_000;
      const startTime = endTime - 90 * 86_400_000_000;
      const byService = new Map<string, IncidentServiceCoverage>();
      let cursor: string | undefined;
      do {
        const { data } = await incidents.listPage(
          org,
          {
            startTime,
            endTime,
            cursor,
            limit: 200,
            archived: "include",
          },
          signal,
        );
        for (const row of data.incidents) {
          if (row.created_at < startTime || row.phase === "merged_away") continue;
          const service = row.group_values?.service;
          if (!service) continue;
          const old = byService.get(service);
          const recent = !old || row.created_at > old.latestAt;
          byService.set(service, {
            id: service,
            service: recent ? (row.group_values_display?.service ?? service) : old.service,
            teamId: recent ? (row.owner_team_id ?? undefined) : old.teamId,
            dimensions: recent ? (row.group_values ?? {}) : old.dimensions,
            incidents: (old?.incidents ?? 0) + 1,
            unowned: (old?.unowned ?? 0) + (row.owner_team_id ? 0 : 1),
            latestAt: recent ? row.created_at : old.latestAt,
          });
        }
        const next = data.next_cursor ?? undefined;
        if (next && next === cursor) throw new Error("Incident list repeated its cursor");
        cursor = next;
      } while (cursor);
      return [...byService.values()];
    },
    staleTime: NORMAL_STALE_TIME,
  });
