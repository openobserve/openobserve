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

import type { I18nKey } from "@/types/i18n";
import { featureState, licenseDeniedFeatures, menuState } from "@/utils/featureGate";
import type { FeatureState, FeatureStates } from "@/utils/featureGate";
import { alertDependenciesQuery, alertDetailQuery } from "@/services/alerts.queries";
import { alertCalibrationConfigQuery } from "@/services/alert_calibration.queries";
import { alertSourcesQuery } from "@/services/alert_sources.queries";
import { anomalyConfigsQuery } from "@/services/anomaly_detection.queries";
import { destinationsQuery } from "@/services/alert_destination.queries";
import { templatesQuery } from "@/services/alert_templates.queries";
import { permittedFoldersQuery, foldersQuery } from "@/services/common.queries";
import { dashboardDetailQuery, dashboardsByFolderQuery } from "@/services/dashboards.queries";
import { downtimesListQuery } from "@/services/downtimes.queries";
import { functionsQuery } from "@/services/jstransform.queries";
import { groupDetailQuery, groupsQuery, roleDetailQuery, rolesQuery } from "@/services/iam.queries";
import { oncallTeamsQuery, teamContextQuery } from "@/services/oncall.queries";
import { orgSettingsQuery } from "@/services/organizations.queries";
import { pipelinesQuery } from "@/services/pipelines.queries";
import { regexPatternsQuery } from "@/services/regex_pattern.queries";
import { reportByIdQuery, reportsQuery } from "@/services/reports.queries";
import { savedViewDetailQuery, savedViewsQuery } from "@/services/saved_views.queries";
import { slosQuery } from "@/services/slos.queries";
import { statusPageDetailQuery, statusPagesQuery } from "@/services/status_pages.queries";
import { streamPageQuery } from "@/services/stream.queries";
import { syntheticDetailQuery, syntheticsMonitorsQuery } from "@/services/synthetics.queries";
import { mapOrgSettings, mapGroup, mapRole, mapStream } from "./mappers/access";
import {
  mapAlert,
  mapAlertCalibrationConfig,
  mapAlertDestination,
  mapAlertTemplate,
  mapAnomalyAlert,
  mapCompositeAlert,
  mapDowntime,
} from "./mappers/alerting";
import { mapDashboard, mapFolder, mapReport, mapSavedView } from "./mappers/dashboards";
import { mapSlo, mapStatusPage, mapSynthetic } from "./mappers/monitoring";
import {
  mapIncidentIntegration,
  mapOncallEscalationPolicy,
  mapOncallSchedule,
  mapOncallTeam,
} from "./mappers/oncall";
import {
  mapFunction,
  mapPipeline,
  mapPipelineDestination,
  mapRegexPattern,
} from "./mappers/pipelines";
import type { Mapper } from "./mappers/shared";

/** Why a type cannot be exported: an RBAC 403, a license that lacks it, or a build/config without it. */
export type UnavailableReason = "noAccess" | "notLicensed" | "notAvailable";

/** The page's groups of resource types, in display order. */
export type ResourceArea = "alerting" | "dashboards" | "pipelines" | "oncall" | "access" | "data";

/** One exportable object; `id` is unique within its type, `kind` is its folder type or stream type. */
export interface ExportItem {
  id: string;
  name: string;
  folder?: string;
  kind?: string;
  /** The list row the item came from, which is the full object for types without `detail`. */
  row?: unknown;
}

/** Runs a declared query through the shared client, so a cached list is reused. */
export type FetchQuery = <T>(options: {
  queryKey: readonly unknown[];
  queryFn?: unknown;
}) => Promise<T>;

export interface LoadContext {
  org: string;
  signal: AbortSignal;
  zoConfig: Record<string, any> | undefined;
  fetchQuery: FetchQuery;
  /** Rows read so far, for types that read more than one page. */
  onProgress?: (rows: number) => void;
}

export interface ResourceTypeDef {
  /** Provider resource suffix: `openobserve_<type>`. */
  type: string;
  area: ResourceArea;
  labelKey: I18nKey;
  /** The root-module file the type's resource blocks go to. */
  tfFile: string;
  gate?: (zoConfig: Record<string, any> | undefined) => FeatureState;
  /** A cheap object count for a type whose full list pages; without it the page reads `list`. */
  count?: (ctx: LoadContext) => Promise<number>;
  list: (ctx: LoadContext) => Promise<any[]>;
  /** The row's id and display name; null skips a row the provider cannot import. */
  toItem: (row: any, org: string) => ExportItem | null;
  importId: (org: string, item: ExportItem) => string;
  /** Reads the full object when the list row lacks fields the mapper needs. */
  detail?: (ctx: LoadContext, item: ExportItem) => Promise<unknown>;
  map: Mapper;
}

/** A loaded type: `items` is null while only its count is known. */
export type TypeLoadResult =
  | { status: "ready"; count: number; items: ExportItem[] | null }
  | { status: "unavailable"; reason: UnavailableReason };

/** Thrown by a loader whose query already absorbed the refusal into its answer. */
export class UnavailableError extends Error {
  constructor(readonly reason: UnavailableReason) {
    super(reason);
  }
}

const DEFAULT_FOLDER = "default";
const DEFAULT_INTEGRATION = "default";
const STREAM_TYPES = ["logs", "metrics", "traces"] as const;
const STREAM_PAGE = 500;
const TEAM_CONTEXT_CHUNK = 50;
const FOLDER_TYPES = ["dashboards", "alerts"] as const;
const QUERY_ALERT_TYPES = new Set(["scheduled", "realtime", "slo"]);
const DESTINATION_TYPES = new Set(["http", "email", "sns"]);

const features = (zo: Record<string, any> | undefined): FeatureStates | undefined => zo?.features;
const alertsGate = (zo: Record<string, any> | undefined) => featureState(features(zo), "alerts");
const anomalyGate = (zo: Record<string, any> | undefined) =>
  menuState(features(zo), "anomaly_detection", zo?.anomaly_detection_enabled === true);
const syntheticsGate = (zo: Record<string, any> | undefined) =>
  menuState(features(zo), "synthetics", zo?.synthetics_enabled !== false);
const oncallGate = (zo: Record<string, any> | undefined) =>
  menuState(features(zo), "oncall", zo?.oncall_enabled !== false);
// A server with RBAC off has no roles or groups to list.
const rbacGate = (zo: Record<string, any> | undefined): FeatureState =>
  zo?.rbac_enabled === false ? "hidden" : "enabled";
// SLOs are licensed under anomaly detection on the backend.
const sloGate = (zo: Record<string, any> | undefined) =>
  featureState(features(zo), "anomaly_detection");

const byOrg = (org: string, item: ExportItem) => `${org}/${item.id}`;
const orgOnly = (org: string) => org;
const named = (id: unknown, name: unknown): ExportItem | null =>
  id === undefined || id === null || id === ""
    ? null
    : { id: String(id), name: String(name ?? "") };
const singleton = (_row: unknown, org: string): ExportItem => ({ id: org, name: "this" });

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException("Export load cancelled", "AbortError");
}

async function listAlerts(ctx: LoadContext): Promise<any[]> {
  return ctx.fetchQuery<any[]>(alertDependenciesQuery(ctx.org));
}

async function alertDetail(ctx: LoadContext, item: ExportItem): Promise<unknown> {
  const folder = item.folder === DEFAULT_FOLDER ? undefined : item.folder;
  const alert = await ctx.fetchQuery<object>(alertDetailQuery(ctx.org, item.id, folder));
  return { ...alert, folder_id: item.folder };
}

async function listOncallTeams(ctx: LoadContext): Promise<any[]> {
  return ctx.fetchQuery<any[]>(oncallTeamsQuery(ctx.org));
}

/** Teams joined with their schedule and policy, read in chunks so the id list stays short. */
async function listTeamContexts(ctx: LoadContext): Promise<any[]> {
  const teams = await listOncallTeams(ctx);
  const names = new Map(teams.map((team) => [String(team.id), team.name]));
  const contexts: any[] = [];
  for (let i = 0; i < teams.length; i += TEAM_CONTEXT_CHUNK) {
    throwIfAborted(ctx.signal);
    const ids = teams.slice(i, i + TEAM_CONTEXT_CHUNK).map((team) => String(team.id));
    const chunk = await ctx.fetchQuery<any[]>(teamContextQuery(ctx.org, ids, false));
    contexts.push(...chunk.map((c) => ({ ...c, team_name: names.get(String(c.team_id)) })));
    ctx.onProgress?.(contexts.length);
  }
  return contexts;
}

async function listFolders(ctx: LoadContext): Promise<any[]> {
  const rows: any[] = [];
  for (const folderType of FOLDER_TYPES) {
    throwIfAborted(ctx.signal);
    const folders = await ctx.fetchQuery<any[]>(permittedFoldersQuery(ctx.org, folderType));
    rows.push(...folders.map((folder) => ({ ...folder, folder_type: folderType })));
  }
  return rows;
}

/** One read per dashboards folder; a folder the role cannot read is skipped unless all are refused. */
async function listDashboards(ctx: LoadContext): Promise<any[]> {
  const folders = await ctx.fetchQuery<any[]>(foldersQuery(ctx.org, "dashboards"));
  const rows: any[] = [];
  let refusal: unknown = null;
  let read = 0;
  for (const folder of folders) {
    throwIfAborted(ctx.signal);
    try {
      rows.push(
        ...(await ctx.fetchQuery<any[]>(dashboardsByFolderQuery(ctx.org, folder.folderId))),
      );
      read++;
    } catch (error) {
      if (unavailableReason(error) !== "noAccess") throw error;
      refusal = error;
    }
    ctx.onProgress?.(rows.length);
  }
  if (read === 0 && refusal) throw refusal;
  return rows;
}

async function listStreams(ctx: LoadContext): Promise<any[]> {
  const rows: any[] = [];
  for (const streamType of STREAM_TYPES) {
    for (let offset = 0; ; offset += STREAM_PAGE) {
      throwIfAborted(ctx.signal);
      const page = await ctx.fetchQuery<{ list: any[]; total: number }>(
        streamPageQuery(ctx.org, streamType, { offset, limit: STREAM_PAGE }),
      );
      rows.push(...page.list.map((row) => ({ ...row, stream_type: streamType })));
      ctx.onProgress?.(rows.length);
      // A missing total reads 0, so only a short page ends the type then.
      const pastTotal = page.total > 0 && offset + STREAM_PAGE >= page.total;
      if (page.list.length < STREAM_PAGE || pastTotal) break;
    }
  }
  return rows;
}

/** The stream count from the first page of each stream type, whose answer the full listing reuses. */
async function countStreams(ctx: LoadContext): Promise<number> {
  let total = 0;
  for (const streamType of STREAM_TYPES) {
    throwIfAborted(ctx.signal);
    const page = await ctx.fetchQuery<{ list: any[]; total: number }>(
      streamPageQuery(ctx.org, streamType, { offset: 0, limit: STREAM_PAGE }),
    );
    total += Math.max(page.total || 0, page.list.length);
  }
  return total;
}

/** Every exportable type, in the order the page lists them and the project writes them. */
export const RESOURCE_TYPES: readonly ResourceTypeDef[] = [
  {
    type: "alert",
    area: "alerting",
    labelKey: "terraformExport.types.alert",
    tfFile: "alerts.tf",
    gate: alertsGate,
    list: async (ctx) =>
      (await listAlerts(ctx)).filter((row) => QUERY_ALERT_TYPES.has(row.alert_type)),
    toItem: (row) => {
      const item = named(row.alert_id ?? row.id, row.name);
      return item && { ...item, folder: String(row.folder_id || DEFAULT_FOLDER) };
    },
    importId: (org, item) =>
      !item.folder || item.folder === DEFAULT_FOLDER
        ? `${org}/${item.id}`
        : `${org}/${item.folder}/${item.id}`,
    detail: alertDetail,
    map: mapAlert,
  },
  {
    type: "composite_alert",
    area: "alerting",
    labelKey: "terraformExport.types.compositeAlert",
    tfFile: "alerts.tf",
    gate: alertsGate,
    list: async (ctx) => (await listAlerts(ctx)).filter((row) => row.alert_type === "composite"),
    toItem: (row) => {
      const item = named(row.alert_id ?? row.id, row.name);
      return item && { ...item, folder: String(row.folder_id || DEFAULT_FOLDER) };
    },
    importId: byOrg,
    detail: alertDetail,
    map: mapCompositeAlert,
  },
  {
    type: "anomaly_alert",
    area: "alerting",
    labelKey: "terraformExport.types.anomalyAlert",
    tfFile: "alerts.tf",
    gate: anomalyGate,
    list: (ctx) => ctx.fetchQuery<any[]>(anomalyConfigsQuery(ctx.org)),
    toItem: (row) => named(row.anomaly_id ?? row.id, row.name),
    importId: byOrg,
    map: mapAnomalyAlert,
  },
  {
    type: "alert_destination",
    area: "alerting",
    labelKey: "terraformExport.types.alertDestination",
    tfFile: "destinations.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(destinationsQuery(ctx.org, "alert")),
    // The provider models webhook, email and SNS destinations; app destinations have no resource.
    toItem: (row) => (DESTINATION_TYPES.has(row.type ?? "http") ? named(row.name, row.name) : null),
    importId: byOrg,
    map: mapAlertDestination,
  },
  {
    type: "alert_template",
    area: "alerting",
    labelKey: "terraformExport.types.alertTemplate",
    tfFile: "templates.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(templatesQuery(ctx.org)),
    // Prebuilt templates ship with the server, so they are not the org's to manage.
    toItem: (row) => (row.isPrebuilt ? null : named(row.name, row.name)),
    importId: byOrg,
    map: mapAlertTemplate,
  },
  {
    type: "alert_calibration_config",
    area: "alerting",
    labelKey: "terraformExport.types.alertCalibrationConfig",
    tfFile: "organization.tf",
    // Null until the org's first save, and an org without a config has nothing to import.
    list: async (ctx) => {
      const config = await ctx.fetchQuery<unknown>(alertCalibrationConfigQuery(ctx.org));
      return config === null ? [] : [config];
    },
    toItem: singleton,
    importId: orgOnly,
    map: mapAlertCalibrationConfig,
  },
  {
    type: "slo",
    area: "alerting",
    labelKey: "terraformExport.types.slo",
    tfFile: "slos.tf",
    gate: sloGate,
    list: (ctx) => ctx.fetchQuery<any[]>(slosQuery(ctx.org)),
    toItem: (row) => named(row.id, row.name),
    importId: byOrg,
    map: mapSlo,
  },
  {
    type: "synthetic",
    area: "alerting",
    labelKey: "terraformExport.types.synthetic",
    tfFile: "synthetics.tf",
    gate: syntheticsGate,
    list: (ctx) => ctx.fetchQuery<any[]>(syntheticsMonitorsQuery(ctx.org)),
    toItem: (row) => {
      const item = named(row.id, row.name);
      return item && { ...item, folder: String(row.folder_id || DEFAULT_FOLDER) };
    },
    importId: byOrg,
    detail: (ctx, item) => ctx.fetchQuery(syntheticDetailQuery(ctx.org, item.id, item.folder)),
    map: mapSynthetic,
  },
  {
    type: "status_page",
    area: "alerting",
    labelKey: "terraformExport.types.statusPage",
    tfFile: "synthetics.tf",
    gate: syntheticsGate,
    list: (ctx) => ctx.fetchQuery<any[]>(statusPagesQuery(ctx.org)),
    toItem: (row) => named(row.id, row.name),
    importId: byOrg,
    detail: (ctx, item) => ctx.fetchQuery(statusPageDetailQuery(ctx.org, item.id)),
    map: mapStatusPage,
  },
  {
    type: "downtime",
    area: "alerting",
    labelKey: "terraformExport.types.downtime",
    tfFile: "downtimes.tf",
    // The API caps an org at 500 downtimes, which is the one page this query reads.
    list: async (ctx) =>
      (await ctx.fetchQuery<{ items: any[] }>(downtimesListQuery(ctx.org))).items,
    toItem: (row) => named(row.id, row.name),
    importId: byOrg,
    map: mapDowntime,
  },
  {
    type: "folder",
    area: "dashboards",
    labelKey: "terraformExport.types.folder",
    tfFile: "folders.tf",
    list: listFolders,
    // The built-in default folder always exists, so it is not managed.
    toItem: (row) =>
      row.folderId === DEFAULT_FOLDER
        ? null
        : {
            id: `${row.folder_type}/${row.folderId}`,
            name: `${row.name ?? row.folderId} ${row.folder_type}`,
            folder: String(row.folderId),
            kind: row.folder_type,
          },
    importId: (org, item) => `${org}/${item.kind}/${item.folder}`,
    map: mapFolder,
  },
  {
    type: "dashboard",
    area: "dashboards",
    labelKey: "terraformExport.types.dashboard",
    tfFile: "dashboards.tf",
    list: listDashboards,
    toItem: (row) => {
      const item = named(row.dashboard_id, row.title);
      return item && { ...item, folder: String(row.folder_id || DEFAULT_FOLDER) };
    },
    importId: byOrg,
    detail: async (ctx, item) => ({
      ...(await ctx.fetchQuery<object>(
        dashboardDetailQuery(ctx.org, item.id, item.folder ?? DEFAULT_FOLDER),
      )),
      folder_id: item.folder,
    }),
    map: mapDashboard,
  },
  {
    type: "report",
    area: "dashboards",
    labelKey: "terraformExport.types.report",
    tfFile: "reports.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(reportsQuery(ctx.org, {})),
    toItem: (row) => {
      const item = named(row.report_id, row.name);
      return item && { ...item, folder: String(row.folder_id || DEFAULT_FOLDER) };
    },
    importId: byOrg,
    detail: async (ctx, item) => ({
      ...(await ctx.fetchQuery<object>(reportByIdQuery(ctx.org, item.id))),
      folder_id: item.folder,
    }),
    map: mapReport,
  },
  {
    type: "saved_view",
    area: "dashboards",
    labelKey: "terraformExport.types.savedView",
    tfFile: "saved_views.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(savedViewsQuery(ctx.org)),
    toItem: (row) => named(row.view_id, row.view_name),
    importId: byOrg,
    detail: async (ctx, item) => ({
      ...(item.row as object),
      ...(await ctx.fetchQuery<object>(savedViewDetailQuery(ctx.org, item.id))),
    }),
    map: mapSavedView,
  },
  {
    type: "function",
    area: "pipelines",
    labelKey: "terraformExport.types.function",
    tfFile: "functions.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(functionsQuery(ctx.org)),
    toItem: (row) => named(row.name, row.name),
    importId: byOrg,
    map: mapFunction,
  },
  {
    type: "pipeline",
    area: "pipelines",
    labelKey: "terraformExport.types.pipeline",
    tfFile: "pipelines.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(pipelinesQuery(ctx.org)),
    // The provider manages realtime pipelines only.
    toItem: (row) =>
      (row.source?.source_type ?? "realtime") === "realtime"
        ? named(row.pipeline_id, row.name)
        : null,
    importId: byOrg,
    map: mapPipeline,
  },
  {
    type: "pipeline_destination",
    area: "pipelines",
    labelKey: "terraformExport.types.pipelineDestination",
    tfFile: "pipelines.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(destinationsQuery(ctx.org, "pipeline")),
    toItem: (row) => named(row.name, row.name),
    importId: byOrg,
    map: mapPipelineDestination,
  },
  {
    type: "regex_pattern",
    area: "pipelines",
    labelKey: "terraformExport.types.regexPattern",
    tfFile: "regex_patterns.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(regexPatternsQuery(ctx.org)),
    toItem: (row) => named(row.id, row.name),
    importId: byOrg,
    map: mapRegexPattern,
  },
  {
    type: "oncall_team",
    area: "oncall",
    labelKey: "terraformExport.types.oncallTeam",
    tfFile: "oncall.tf",
    gate: oncallGate,
    list: listOncallTeams,
    toItem: (row) => named(row.id, row.name),
    importId: byOrg,
    map: mapOncallTeam,
  },
  {
    type: "oncall_schedule",
    area: "oncall",
    labelKey: "terraformExport.types.oncallSchedule",
    tfFile: "oncall.tf",
    gate: oncallGate,
    list: async (ctx) => (await listTeamContexts(ctx)).filter((c) => c.schedule),
    toItem: (row) => named(row.team_id, row.team_name),
    importId: byOrg,
    map: mapOncallSchedule,
  },
  {
    type: "oncall_escalation_policy",
    area: "oncall",
    labelKey: "terraformExport.types.oncallEscalationPolicy",
    tfFile: "oncall.tf",
    gate: oncallGate,
    list: async (ctx) => (await listTeamContexts(ctx)).filter((c) => c.policy),
    toItem: (row) => named(row.team_id, row.team_name),
    importId: byOrg,
    map: mapOncallEscalationPolicy,
  },
  {
    type: "incident_integration",
    area: "oncall",
    labelKey: "terraformExport.types.incidentIntegration",
    tfFile: "oncall.tf",
    list: (ctx) => ctx.fetchQuery<any[]>(alertSourcesQuery(ctx.org)),
    // The built-in default integration cannot be imported.
    toItem: (row) => (row.name === DEFAULT_INTEGRATION ? null : named(row.id, row.name)),
    importId: byOrg,
    map: mapIncidentIntegration,
  },
  {
    type: "role",
    area: "access",
    labelKey: "terraformExport.types.role",
    tfFile: "access.tf",
    gate: rbacGate,
    list: async (ctx) => (await ctx.fetchQuery<any[]>(rolesQuery(ctx.org))) ?? [],
    toItem: (row) => named(row, row),
    importId: byOrg,
    detail: (ctx, item) => ctx.fetchQuery(roleDetailQuery(ctx.org, item.id)),
    map: mapRole,
  },
  {
    type: "group",
    area: "access",
    labelKey: "terraformExport.types.group",
    tfFile: "access.tf",
    gate: rbacGate,
    list: async (ctx) => (await ctx.fetchQuery<any[]>(groupsQuery(ctx.org))) ?? [],
    toItem: (row) => named(row, row),
    importId: byOrg,
    detail: (ctx, item) => ctx.fetchQuery(groupDetailQuery(ctx.org, item.id)),
    map: mapGroup,
  },
  {
    type: "org_settings",
    area: "data",
    labelKey: "terraformExport.types.orgSettings",
    tfFile: "organization.tf",
    // The query answers null for a 403 or 404 instead of failing.
    list: async (ctx) => {
      const settings = await ctx.fetchQuery<unknown>(orgSettingsQuery(ctx.org));
      if (settings === null) throw new UnavailableError("noAccess");
      return [settings];
    },
    toItem: singleton,
    importId: orgOnly,
    map: mapOrgSettings,
  },
  {
    type: "stream",
    area: "data",
    labelKey: "terraformExport.types.stream",
    tfFile: "streams.tf",
    count: countStreams,
    list: listStreams,
    toItem: (row) => ({
      id: `${row.stream_type}/${row.name}`,
      name: String(row.name),
      kind: row.stream_type,
    }),
    importId: (org, item) => `${org}/${item.kind}/${item.name}`,
    map: mapStream,
  },
];

/** The reason a failed read means "not available here", or null for a failure worth showing. */
export function unavailableReason(error: unknown): UnavailableReason | null {
  if (error instanceof UnavailableError) return error.reason;
  if (licenseDeniedFeatures(error)) return "notLicensed";
  const status = (error as { response?: { status?: number } } | undefined)?.response?.status;
  if (status === 403) return "noAccess";
  if (status === 404 || status === 501) return "notAvailable";
  return null;
}

/** The row's items, each carrying its row; rows the provider cannot import are dropped. */
export function toItems(def: ResourceTypeDef, rows: readonly any[], org: string): ExportItem[] {
  return rows.flatMap((row): ExportItem[] => {
    const item = def.toItem(row, org);
    return item ? [{ ...item, row }] : [];
  });
}

/** Reads one type's count, or its items when that is as cheap; a refused type resolves as unavailable. */
export async function loadResourceType(
  def: ResourceTypeDef,
  ctx: LoadContext,
): Promise<TypeLoadResult> {
  const gate = def.gate?.(ctx.zoConfig) ?? "enabled";
  if (gate === "hidden") return { status: "unavailable", reason: "notAvailable" };
  if (gate === "locked") return { status: "unavailable", reason: "notLicensed" };
  throwIfAborted(ctx.signal);
  try {
    if (def.count) return { status: "ready", count: await def.count(ctx), items: null };
    const items = toItems(def, (await def.list(ctx)) ?? [], ctx.org);
    return { status: "ready", count: items.length, items };
  } catch (error) {
    const reason = unavailableReason(error);
    if (reason) return { status: "unavailable", reason };
    throw error;
  }
}
