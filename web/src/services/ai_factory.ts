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

// ─── Response contract ───────────────────────────────────────────────────────
// Mirrors the AI Factory HTTP contract. Timestamps are microseconds. Any value
// the server cannot measure is `null`, never 0, and `missing` says why.

export type GpuState = "fault" | "throttled" | "idle" | "productive";

/** Fixed order of severity, worst first. */
export const GPU_STATES: readonly GpuState[] = ["fault", "throttled", "idle", "productive"];

/** GPU-hours, or GPU counts on the `_gpus` fields. All four keys are always present. */
export type ByState = Record<GpuState, number>;

export interface Freshness {
  /** End of the last completed rollup minute the response used, microseconds. */
  data_to: number | null;
  lag_seconds: number | null;
}

/** Fields on every read except settings. */
export interface AiFactoryEnvelope {
  freshness: Freshness;
  /** Why a value is null: `site_meter`, `cooling_meters`, `rate_cards`, `slas`, `energy_price`, … */
  missing: string[];
  /** `"raw"` on host and GPU detail, which read raw series. */
  source?: "raw";
  clamped_to?: { start: number; end: number };
}

export interface AiFactoryParams {
  /** Microseconds. */
  start: number;
  end: number;
  tenant?: string;
}

export interface Money {
  amount: number;
  currency: string;
}

export interface SlaExposure extends Money {
  projection: "linear";
}

export interface OverviewKpis {
  training_tokens_per_mwh: number | null;
  generated_tokens_per_mwh: number | null;
  stranded_mw: number | null;
  recoverable_mw: number | null;
  idle_gpu_pct: number | null;
  throttled_gpu_pct: number | null;
  pue: number | null;
  gpu_count: number | null;
  rack_count: number | null;
  sla_exposure: SlaExposure | null;
  energy_cost_per_1m_tokens: {
    training: number | null;
    generated: number | null;
    currency: string;
  } | null;
}

export interface TrendPoint {
  ts: number;
  training_tokens_per_mwh: number | null;
  generated_tokens_per_mwh: number | null;
}

export interface OverviewRack {
  rack: string;
  worst_state: GpuState;
  gpu_count: number;
  by_state_gpus: ByState;
}

export interface IncidentRow {
  id: string;
  title: string;
  severity: string;
  status: string;
  racks: string[];
  gpus_affected: number | null;
  started_at: number;
}

export interface OverviewResponse extends AiFactoryEnvelope {
  kpis: OverviewKpis;
  attribution: AttributionBody;
  trend: TrendPoint[];
  racks: OverviewRack[];
  incidents: IncidentRow[];
}

export type AttributionKey =
  | "cooling"
  | "other_facility"
  | "non_gpu_it"
  | "gpu_productive"
  | "gpu_throttled"
  | "gpu_idle"
  | "gpu_fault";

export interface AttributionBucket {
  key: AttributionKey;
  mwh: number | null;
  measured: boolean;
}

/** The bar and its checks; the Overview carries it, the attribution route adds the envelope. */
export interface AttributionBody {
  buckets: AttributionBucket[];
  site_mwh: number | null;
  it_mwh: number | null;
  gpu_mwh: number | null;
  racks_metered: number;
  racks_total: number;
  checks: {
    gpu_le_it: { pass_pct: number | null; failing_racks?: string[] };
    it_le_site: { pass_pct: number | null };
    meter_coverage_pct: number | null;
  };
}

export interface AttributionResponse extends AiFactoryEnvelope, AttributionBody {
  stranded_mw: number | null;
  recoverable_mw: number | null;
}

/** Relative UI paths to the entity's logs, metrics and incidents. */
export interface EntityLinks {
  logs?: string;
  metrics?: string;
  traces?: string;
  incidents?: string;
}

export interface RackRow {
  rack: string;
  worst_state: GpuState;
  gpu_count: number;
  host_count: number | null;
  by_state: ByState;
  by_state_gpus: ByState;
  gpu_energy_mwh: number | null;
  it_power_kw: number | null;
  stranded_kw: number | null;
  temp_max_c: number | null;
  xid_count: number | null;
  workloads: string[];
  tenants: string[];
}

export interface RacksResponse extends AiFactoryEnvelope {
  racks: RackRow[];
}

export interface RackHost {
  hostname: string;
  gpu_count: number;
  worst_state: GpuState;
  sm_active_avg: number | null;
  tensor_active_avg: number | null;
  temp_max_c: number | null;
  gpu_power_kw: number | null;
}

export interface RackTimePoint {
  ts: number;
  by_state_gpus: ByState;
  gpu_power_kw: number | null;
  it_power_kw: number | null;
}

export interface RackCooling {
  cdu: string;
  supply_temp_c: number | null;
  return_temp_c: number | null;
  flow_lpm: number | null;
}

export interface RackDetailResponse extends AiFactoryEnvelope {
  rack: RackRow;
  hosts: RackHost[];
  timeseries: RackTimePoint[];
  cooling: RackCooling | null;
  fabric_leaf: string | null;
  links: EntityLinks;
}

export interface GpuRow {
  uuid: string;
  gpu_index: number;
  modelname: string;
  state: GpuState;
  sm_active: number | null;
  tensor_active: number | null;
  temp_c: number | null;
  power_w: number | null;
  xid_last: number | null;
  throttle_reasons: string[];
  workload: string | null;
}

export interface HostTimePoint {
  ts: number;
  sm_active_avg: number | null;
  power_kw: number | null;
  temp_max_c: number | null;
}

export interface HostDetailResponse extends AiFactoryEnvelope {
  hostname: string;
  rack: string | null;
  gpus: GpuRow[];
  timeseries: HostTimePoint[];
  links: EntityLinks;
}

export interface GpuTimePoint {
  ts: number;
  sm_active: number | null;
  tensor_active: number | null;
  temp_c: number | null;
  power_w: number | null;
  state: GpuState;
}

export interface GpuDetailResponse extends AiFactoryEnvelope {
  gpu: GpuRow & { hostname: string; rack: string | null };
  timeseries: GpuTimePoint[];
  links: EntityLinks;
}

export type WorkloadKind = "training" | "inference";

export type DiagnosisCode =
  | "throttled"
  | "comm_bound"
  | "data_bound"
  | "memory_bound"
  | "idle_reservation"
  | "idle"
  | "kv_cache_pressure"
  | "queueing";

export interface Diagnosis {
  code: DiagnosisCode;
  severity: "warn" | "critical";
  /** Human-readable, with the numbers. */
  evidence: string;
}

export interface WorkloadRow {
  id: string;
  kind: WorkloadKind;
  cluster: string | null;
  hpc_job: string | null;
  start_time: number | null;
  tenant: string | null;
  account: string | null;
  partition: string | null;
  user: string | null;
  gpu_count: number | null;
  gpu_hours: number | null;
  energy_mwh: number | null;
  /** Training tokens or generated tokens, by kind. */
  tokens: number | null;
  tokens_per_mwh: number | null;
  models?: { model_name: string; generated_tokens: number | null }[];
  by_state: ByState;
  diagnoses: Diagnosis[];
}

export interface WorkloadsResponse extends AiFactoryEnvelope {
  workloads: WorkloadRow[];
}

export interface WorkloadTimePoint {
  ts: number;
  tokens_per_s: number | null;
  gpu_power_kw: number | null;
  sm_active_avg: number | null;
  tensor_active_avg: number | null;
  by_state_gpus: ByState;
}

export interface WorkloadDetailResponse extends AiFactoryEnvelope {
  workload: WorkloadRow;
  timeseries: WorkloadTimePoint[];
  gpu_time: { by_state: ByState; step_phases: Record<string, number> | null };
  racks: string[];
  hosts: string[];
}

export interface SlaStatus {
  kind: SlaKind;
  target: number;
  attained: number | null;
  attainment_pct: number | null;
  period: SlaPeriod;
  /** The period began before the first rolled-up minute, so attainment covers part of it. */
  partial_period?: boolean;
  exposure: SlaExposure | null;
}

export interface TenantRow {
  id: string;
  display_name: string;
  gpu_count: number | null;
  gpu_hours: number | null;
  utilisation_pct: number | null;
  energy_mwh: number | null;
  training_tokens: number | null;
  generated_tokens: number | null;
  energy_cost_per_1m_tokens: {
    training: number | null;
    generated: number | null;
    currency: string;
  } | null;
  revenue: Money | null;
  sla: SlaStatus | null;
  open_incidents: number;
}

export interface TenantsResponse extends AiFactoryEnvelope {
  tenants: TenantRow[];
}

export interface TenantTimePoint {
  ts: number;
  gpu_hours: number | null;
  tokens_per_s: number | null;
}

export interface TenantDetailResponse extends AiFactoryEnvelope {
  tenant: TenantRow;
  workloads: WorkloadRow[];
  incidents: IncidentRow[];
  timeseries: TenantTimePoint[];
}

export type ImpactNote =
  | "multi_rack_first_row_only"
  | "comparison_not_loss"
  | "energy_upper_bound"
  | "hosts_truncated"
  | "window_truncated";

export interface ImpactWorkload {
  id: string;
  kind: WorkloadKind;
  cluster?: string | null;
  hpc_job?: string | null;
  tenant: string | null;
  baseline_tokens_per_s: number | null;
  during_tokens_per_s: number | null;
  deficit_pct: number | null;
}

export interface IncidentImpactResponse {
  incident_id: string;
  window: { start: number; end: number };
  /** The part of `window` every source was read over; narrower when `window_truncated` is noted. */
  covered: { start: number; end: number };
  freshness: Freshness;
  racks: string[];
  hosts: string[];
  gpus_affected: number | null;
  workloads: ImpactWorkload[];
  tenants: { id: string; display_name: string; sla_exposure: SlaExposure | null }[];
  throttled_fault_energy_mwh: number | null;
  /** Unknown codes are kept: the UI renders the ones it has a sentence for. */
  notes: string[];
  /** `host_reads` when a raw read of the incident's hosts failed. */
  missing: string[];
}

export type SlaKind = "training_tokens_per_s" | "generated_tokens_per_s";
export type SlaPeriod = "day" | "week" | "month";
export type TenantRuleKind = "slurm_account" | "slurm_partition" | "k8s_namespace" | "host_set";
export type Reservation = "reserved" | "on_demand" | "spot";

export interface TenantRule {
  kind: TenantRuleKind;
  values: string[];
}

export interface SettingsTenant {
  id: string;
  display_name: string;
  /** Picks the rate-card row for revenue. Server default `reserved`. */
  reservation?: Reservation;
  rules: TenantRule[];
}

export interface RateCard {
  gpu_model: string;
  reservation: Reservation;
  price_per_gpu_hour: number | null;
}

export interface SettingsSla {
  tenant_id: string;
  kind: SlaKind;
  target: number | null;
  period: SlaPeriod;
  credit_pct_per_point: number | null;
  max_credit_pct: number | null;
}

export interface AiFactorySettings {
  site: {
    name: string;
    site_meter_id: string;
    cooling_meter_ids: string[];
    energy_price_per_kwh: number | null;
    currency: string;
  };
  tenants: SettingsTenant[];
  thresholds: Record<string, number>;
  rate_cards: RateCard[];
  slas: SettingsSla[];
}

/** GET only: the key → description map for `thresholds`. */
export interface AiFactorySettingsResponse extends AiFactorySettings {
  threshold_help?: Record<string, string>;
}

/** The dashboards that ship inside the app; the server serves nothing else. */
export type AiFactoryDashboardName = "facility" | "gpu-fleet" | "compute-fabric" | "compute-trays";

/** A dashboard definition in the dashboards schema, rendered read-only and never saved. */
export type AiFactoryDashboard = Record<string, unknown>;

type QueryParams = Record<string, string | number>;

const toParams = (params: AiFactoryParams, extra: QueryParams = {}): QueryParams => {
  const out: QueryParams = { start: params.start, end: params.end, ...extra };
  if (params.tenant) out.tenant = params.tenant;
  return out;
};

const base = (orgId: string) => `/api/${orgId}/ai_factory`;
const seg = encodeURIComponent;

const aiFactoryService = {
  getOverview: (orgId: string, params: AiFactoryParams) =>
    http().get<OverviewResponse>(`${base(orgId)}/overview`, { params: toParams(params) }),

  getAttribution: (orgId: string, params: AiFactoryParams) =>
    http().get<AttributionResponse>(`${base(orgId)}/attribution`, { params: toParams(params) }),

  getRacks: (orgId: string, params: AiFactoryParams) =>
    http().get<RacksResponse>(`${base(orgId)}/racks`, { params: toParams(params) }),

  getRack: (orgId: string, rack: string, params: AiFactoryParams) =>
    http().get<RackDetailResponse>(`${base(orgId)}/racks/${seg(rack)}`, {
      params: toParams(params),
    }),

  getHost: (orgId: string, hostname: string, params: AiFactoryParams) =>
    http().get<HostDetailResponse>(`${base(orgId)}/hosts/${seg(hostname)}`, {
      params: toParams(params),
    }),

  getGpu: (orgId: string, uuid: string, params: AiFactoryParams) =>
    http().get<GpuDetailResponse>(`${base(orgId)}/gpus/${seg(uuid)}`, {
      params: toParams(params),
    }),

  getWorkloads: (orgId: string, params: AiFactoryParams, kind?: WorkloadKind) =>
    http().get<WorkloadsResponse>(`${base(orgId)}/workloads`, {
      params: toParams(params, kind ? { kind } : {}),
    }),

  getWorkload: (orgId: string, id: string, params: AiFactoryParams) =>
    http().get<WorkloadDetailResponse>(`${base(orgId)}/workloads/${seg(id)}`, {
      params: toParams(params),
    }),

  getTenants: (orgId: string, params: AiFactoryParams) =>
    http().get<TenantsResponse>(`${base(orgId)}/tenants`, { params: toParams(params) }),

  getTenant: (orgId: string, id: string, params: AiFactoryParams) =>
    http().get<TenantDetailResponse>(`${base(orgId)}/tenants/${seg(id)}`, {
      params: toParams(params),
    }),

  getIncidentImpact: (orgId: string, incidentId: string) =>
    http().get<IncidentImpactResponse>(`${base(orgId)}/incidents/${seg(incidentId)}/impact`),

  getDashboard: (orgId: string, name: AiFactoryDashboardName) =>
    http().get<AiFactoryDashboard>(`${base(orgId)}/dashboards/${seg(name)}`),

  getSettings: (orgId: string) => http().get<AiFactorySettingsResponse>(`${base(orgId)}/settings`),

  putSettings: (orgId: string, settings: AiFactorySettings) =>
    http().put<AiFactorySettings>(`${base(orgId)}/settings`, settings),
};

export default aiFactoryService;
