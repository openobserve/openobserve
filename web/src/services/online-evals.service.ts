// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import http from "@/services/http";
import analytics from "./product_analytics";

export type EvalJobStatus = "draft" | "active" | "paused" | "archived";
export type EvalTargetScope = "span" | "trace" | "session";
export type SamplingMode = "rate" | "all" | "count";
export type ConfigurableSamplingMode = "rate" | "all";
export type SamplingValue = number | { rate?: number; count?: number } | null;
export type ScorerType = "llm_judge" | "remote" | "code";
export type ScoreDataType = "numeric" | "categorical" | "boolean";

export interface Provider {
  id: string;
  orgId?: string;
  org_id?: string;
  name: string;
  providerType?: string;
  provider_type?: string;
  endpoint?: string | null;
  resolvedEndpoint?: string;
  resolved_endpoint?: string;
  defaultModel?: string;
  default_model?: string;
  availableModels?: string[];
  available_models?: string[];
  authConfigMasked?: boolean;
  auth_config_masked?: boolean;
  isDefault?: boolean;
  is_default?: boolean;
  createdAt?: number;
  created_at?: number;
  updatedAt?: number;
  updated_at?: number;
}

export interface ProviderPayload {
  name: string;
  providerType: string;
  endpoint?: string | null;
  defaultModel: string;
  availableModels: string[];
  authConfig: Record<string, any>;
  isDefault: boolean;
}

export interface ScoreConfig {
  id: string;
  entityId?: string;
  entity_id?: string;
  name: string;
  version: number;
  dataType?: ScoreDataType;
  data_type?: ScoreDataType;
  description?: string | null;
  numericRange?: any;
  numeric_range?: any;
  categories?: any;
  healthyThreshold?: any;
  healthy_threshold?: any;
  isActive?: boolean;
  is_active?: boolean;
  createdAt?: number;
  created_at?: number;
  updatedAt?: number;
  updated_at?: number;
}

export interface Scorer {
  id: string;
  entityId?: string;
  entity_id?: string;
  name: string;
  version: number;
  scorerType?: ScorerType;
  scorer_type?: ScorerType;
  description?: string | null;
  producesScoreConfigId?: string | null;
  produces_score_config_id?: string | null;
  producesScoreConfigVersion?: number | null;
  produces_score_config_version?: number | null;
  template: string;
  variables?: string[];
  referenceBased?: boolean;
  reference_based?: boolean;
  outputSchema?: any;
  output_schema?: any;
  params?: Record<string, any>;
  isActive?: boolean;
  is_active?: boolean;
  createdAt?: number;
  created_at?: number;
  updatedAt?: number;
  updated_at?: number;
}

export interface ScorerRef {
  id: string;
  version?: number | null;
}

export type SpanSelectorFieldMode = "default" | "custom";

export interface SpanSelector {
  id: string;
  name: string;
  filterCondition: any;
  fieldMode: SpanSelectorFieldMode;
  fields: string[];
  maximumSpans: number;
}

export type EvalJobScorerRef = ScorerRef | string;

export interface EvalJob {
  id: string;
  orgId?: string;
  org_id?: string;
  name: string;
  description?: string | null;
  stream: string;
  streamType?: string;
  stream_type?: string;
  targetScope?: EvalTargetScope;
  target_scope?: EvalTargetScope;
  filterCondition?: any;
  filter_condition?: any;
  scorers: EvalJobScorerRef[];
  inputMapping?: Record<string, Record<string, string>> | null;
  input_mapping?: Record<string, Record<string, string>> | null;
  spanSelectors?: SpanSelector[];
  span_selectors?: SpanSelector[];
  spanSelectorBindings?: Record<string, string>;
  span_selector_bindings?: Record<string, string>;
  traceConfig?: CompletionWindowConfig | null;
  trace_config?: CompletionWindowConfig | null;
  sessionConfig?: CompletionWindowConfig | null;
  session_config?: CompletionWindowConfig | null;
  samplingMode?: SamplingMode;
  sampling_mode?: SamplingMode;
  samplingValue?: SamplingValue;
  sampling_value?: SamplingValue;
  status: EvalJobStatus;
  version: number;
  pipelineId?: string | null;
  pipeline_id?: string | null;
  createdAt?: number;
  created_at?: number;
  updatedAt?: number;
  updated_at?: number;
  /** Persisted health state; absent until the backend first evaluates the job. */
  health?: EvalJobHealth | null;
  /** Daily judge spend limit; absent on jobs saved before budgets. */
  budget?: EvalJobBudget | null;
}

export type EvalBudgetAction = "pause" | "keep_running";

export interface EvalJobBudget {
  /** Judge spend allowed per UTC day, in USD. */
  dailyUsd: number;
  onReach: EvalBudgetAction;
  /** Server-set while the budget holds the job paused, microseconds since epoch. */
  pausedAt?: number | null;
  /** Server-set with `pausedAt`: the day's judge spend when the budget paused the job, in USD. */
  pausedSpendUsd?: number | null;
  /** Server-set after "Resume until 00:00 UTC": the budget is lifted until then (µs). */
  liftedUntil?: number | null;
}

export interface ExtraMetadataField {
  name: string;
  type: "string" | "number" | "boolean";
  description?: string;
}

export interface LlmJudgeSchemaPreviewPayload {
  producesScoreConfigId?: string;
  producesScoreConfigVersion?: number;
  includeReasoning?: boolean;
  extraMetadataFields: ExtraMetadataField[];
}

export interface LlmJudgeSchemaPreviewResult {
  outputSchema: any;
  output_schema?: any;
}

export interface ScorerTestPayload {
  name: string;
  description?: string | null;
  scorer: {
    type: ScorerType;
    producesScoreConfigId?: string;
    producesScoreConfigVersion?: number;
    template: string;
    outputSchema?: any;
    /** Absent for a Code scorer: its function needs no params. */
    params?: Record<string, any>;
  };
  inputVariables: Record<string, any>;
  /** The saved scorer under edit, so its kept refs need no new use right. */
  entityId?: string;
}

export interface ScorerTestResult {
  success: boolean;
  valueNumeric?: number;
  value_numeric?: number;
  valueCategorical?: string;
  value_categorical?: string;
  valueBoolean?: boolean;
  value_boolean?: boolean;
  reasoning?: string;
  rawResponse?: string;
  raw_response?: string;
  modelUsed?: string;
  model_used?: string;
  latencyMs?: number;
  latency_ms?: number;
  promptTokens?: number;
  prompt_tokens?: number;
  completionTokens?: number;
  completion_tokens?: number;
  totalTokens?: number;
  total_tokens?: number;
  error?: string;
  metadata?: any;
}

export interface EvalJobPayload {
  name: string;
  description?: string | null;
  stream: string;
  streamType: string;
  targetScope: EvalTargetScope;
  filterCondition: any;
  scorers: ScorerRef[];
  inputMapping?: Record<string, Record<string, string>> | null;
  spanSelectors: SpanSelector[];
  spanSelectorBindings: Record<string, string>;
  traceConfig?: CompletionWindowConfig | null;
  sessionConfig?: CompletionWindowConfig | null;
  samplingMode: ConfigurableSamplingMode;
  samplingValue: number | null;
  budget?: Pick<EvalJobBudget, "dailyUsd" | "onReach"> | null;
}

export interface CompletionWindowConfig {
  idleWindowSecs: number;
  maxAgeSecs: number;
  endSignal?: any;
}

export interface ManualEvalJobPayload {
  targetId: string;
  startTime: number;
  endTime: number;
  spanId?: string | null;
  traceId?: string | null;
  sessionId?: string | null;
  variables?: Record<string, any>;
  reason?: string | null;
}

export interface ManualEvalJobResult {
  jobId: string;
  targetScope: EvalTargetScope;
  targetId: string;
  tasksCreated: number;
}

export type EvalJobHealthState =
  | "healthy"
  | "degraded"
  | "waiting_for_credentials"
  | "no_recent_runs"
  | "catching_up"
  | "scheduler_error";

export interface EvalJobLastError {
  /** e.g. provider_auth, rate_limited, timeout, provider_5xx, parse_error,
   *  mapping_error, scorer_missing, execution_error */
  kind: string;
  message: string;
  /** Microseconds since epoch. */
  at: number;
}

/** Persisted health state for one job; never changes the job's status. */
export interface EvalJobHealth {
  state: EvalJobHealthState;
  /** When `state` last changed, microseconds since epoch. */
  since: number;
  /** When the backend last measured this job, microseconds since epoch. */
  evaluatedAt: number;
  recentRuns: number;
  recentErrors: number;
  scores24h: number;
  /** Microseconds since epoch. */
  lastSuccessAt?: number | null;
  lastError?: EvalJobLastError | null;
  /** Trace/session jobs: every target ready by this ingest time is decided, microseconds. */
  cursorAt?: number | null;
  /** Latest ingest range the job skipped instead of scoring, microseconds. */
  skippedFrom?: number | null;
  skippedTo?: number | null;
  /** Why the last scheduler run failed. */
  schedulerError?: string | null;
}

export type QualityStatus = "attention" | "healthy" | "unset" | "no_data";

export interface QualityScopeCounts {
  span: number;
  trace: number;
  session: number;
}

/** One row of the Quality list API. Times are microseconds. */
export interface QualityConfigSummary {
  configId: string;
  name: string;
  dataType: ScoreDataType;
  status: QualityStatus;
  total: number;
  unhealthy: number | null;
  average: number | null;
  lastScoredAt: number | null;
  scopeCounts: QualityScopeCounts;
  topValue: { key: string | boolean; count: number } | null;
}

export interface QualityAgentParams {
  agent_id?: string;
  agent_name?: string;
  agent_env?: string;
  agent_version?: string;
}

export interface QualityListParams extends QualityAgentParams {
  start_time: number;
  end_time: number;
  scope?: EvalTargetScope;
}

export interface QualityScoresParams extends QualityListParams {
  unhealthy_only?: boolean;
  bucket_from?: number;
  bucket_to?: number;
  value?: string;
  from?: number;
  size?: number;
}

/** Numeric buckets key on their index; boolean and categorical buckets key on the value. */
export interface QualityDistributionBucket {
  key: number | string | boolean;
  lower?: number;
  upper?: number;
  count: number;
  unhealthy: number | null;
}

/** Latest scores written in one slice of the time range; times in microseconds. */
export interface QualityTimelineBucket {
  start: number;
  end: number;
  count: number;
  unhealthy: number | null;
  /** Boolean configs only. */
  trueCount: number | null;
  /** Numeric configs only, like `p95`. */
  average: number | null;
  p95: number | null;
}

export interface QualityScore {
  id: string;
  timestamp: number;
  refTimestamp: number;
  sourceType: string;
  targetScope: EvalTargetScope;
  targetId: string | null;
  spanId: string | null;
  traceId: string | null;
  sessionId: string | null;
  sourceStream: string | null;
  sourceStreamType: string | null;
  value: number | string | boolean | null;
  unhealthy: boolean | null;
  reasoning: string | null;
  evaluatorTraceId: string | null;
  taskId: string | null;
  inputPreview: string | null;
  outputPreview: string | null;
  /** The spans the scorer read the input and output from; null when it recorded none. */
  inputSpanId: string | null;
  outputSpanId: string | null;
}

export interface QualityScorePage {
  average: number | null;
  distribution: QualityDistributionBucket[];
  list: QualityScore[];
  total: number;
  from: number;
  size: number;
}

// The API rejects unknown and malformed params, so empty optionals are dropped and times are whole microseconds.
const qualityQuery = (params: QualityListParams | QualityScoresParams) => {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    out[key] = key === "start_time" || key === "end_time" ? Math.floor(value as number) : value;
  }
  return out;
};
const unwrapList = <T>(response: any, key = "list"): T[] => {
  const data = response?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.[key])) return data[key];
  return [];
};

const onlineEvalsService = {
  providers: {
    list: async (orgId: string): Promise<Provider[]> =>
      unwrapList<Provider>(await http().get(`/api/${orgId}/providers`)),
    create: async (orgId: string, payload: ProviderPayload): Promise<Provider> =>
      (await http().post(`/api/${orgId}/providers`, payload)).data,
    update: async (
      orgId: string,
      providerId: string,
      payload: ProviderPayload,
    ): Promise<Provider> =>
      (await http().put(`/api/${orgId}/providers/${providerId}`, payload)).data,
    delete: async (orgId: string, providerId: string): Promise<void> => {
      await http().delete(`/api/${orgId}/providers/${providerId}`);
    },
    testConfig: async (
      orgId: string,
      payload: ProviderPayload,
      providerId?: string,
    ): Promise<string> =>
      (
        await http().post(`/api/${orgId}/providers/test`, {
          ...payload,
          ...(providerId ? { providerId } : {}),
        })
      ).data.message,
  },

  scoreConfigs: {
    list: async (orgId: string): Promise<ScoreConfig[]> =>
      unwrapList<ScoreConfig>(await http().get(`/api/${orgId}/score_configs`)),
    create: async (orgId: string, payload: Record<string, any>): Promise<ScoreConfig> =>
      (await http().post(`/api/${orgId}/score_configs`, payload)).data,
    update: async (
      orgId: string,
      entityId: string,
      payload: Record<string, any>,
    ): Promise<ScoreConfig> =>
      (await http().put(`/api/${orgId}/score_configs/${entityId}`, payload)).data,
    versions: async (orgId: string, entityId: string): Promise<ScoreConfig[]> =>
      unwrapList<ScoreConfig>(
        await http().get(`/api/${orgId}/score_configs/${entityId}/versions`),
        "versions",
      ),
    delete: async (orgId: string, entityId: string): Promise<void> => {
      await http().delete(`/api/${orgId}/score_configs/${entityId}`);
    },
  },

  scorers: {
    list: async (orgId: string): Promise<Scorer[]> =>
      unwrapList<Scorer>(await http().get(`/api/${orgId}/scorers`)),
    create: async (orgId: string, payload: Record<string, any>): Promise<Scorer> =>
      (await http().post(`/api/${orgId}/scorers`, payload)).data,
    update: async (
      orgId: string,
      entityId: string,
      payload: Record<string, any>,
    ): Promise<Scorer> => (await http().put(`/api/${orgId}/scorers/${entityId}`, payload)).data,
    delete: async (orgId: string, entityId: string): Promise<void> => {
      await http().delete(`/api/${orgId}/scorers/${entityId}`);
    },
    versions: async (orgId: string, entityId: string): Promise<Scorer[]> =>
      unwrapList<Scorer>(
        await http().get(`/api/${orgId}/scorers/${entityId}/versions`),
        "versions",
      ),
    test: async (orgId: string, payload: ScorerTestPayload): Promise<ScorerTestResult> =>
      (await http().post(`/api/${orgId}/scorers/test`, payload)).data,
    previewLlmJudgeOutputSchema: async (
      orgId: string,
      payload: LlmJudgeSchemaPreviewPayload,
    ): Promise<LlmJudgeSchemaPreviewResult> =>
      (await http().post(`/api/${orgId}/scorers/llm_judge/output_schema`, payload)).data,
  },

  quality: {
    list: async (
      orgId: string,
      params: QualityListParams,
      signal?: AbortSignal,
    ): Promise<QualityConfigSummary[]> =>
      unwrapList<QualityConfigSummary>(
        await http().get(`/api/${orgId}/score_configs/quality`, {
          params: qualityQuery(params),
          signal,
        }),
      ),
    scores: async (
      orgId: string,
      entityId: string,
      params: QualityScoresParams,
      signal?: AbortSignal,
    ): Promise<QualityScorePage> =>
      (
        await http().get(`/api/${orgId}/score_configs/${encodeURIComponent(entityId)}/quality`, {
          params: qualityQuery(params),
          signal,
        })
      ).data,
    timeline: async (
      orgId: string,
      entityId: string,
      params: QualityListParams,
      signal?: AbortSignal,
    ): Promise<{ timeline: QualityTimelineBucket[] }> =>
      (
        await http().get(
          `/api/${orgId}/score_configs/${encodeURIComponent(entityId)}/quality/timeline`,
          { params: qualityQuery(params), signal },
        )
      ).data,
  },

  jobs: {
    list: async (
      orgId: string,
      status?: EvalJobStatus,
      signal?: AbortSignal,
    ): Promise<EvalJob[]> => {
      const query = status ? `?status=${encodeURIComponent(status)}` : "";
      return unwrapList<EvalJob>(await http().get(`/api/${orgId}/eval_jobs${query}`, { signal }));
    },
    create: async (orgId: string, payload: EvalJobPayload): Promise<EvalJob> => {
      const response = await http().post(`/api/${orgId}/eval_jobs`, payload);
      analytics.track("llm_eval_job_created");
      return response.data;
    },
    update: async (orgId: string, jobId: string, payload: EvalJobPayload): Promise<EvalJob> =>
      (await http().put(`/api/${orgId}/eval_jobs/${jobId}`, payload)).data,
    delete: async (orgId: string, jobId: string): Promise<void> => {
      await http().delete(`/api/${orgId}/eval_jobs/${jobId}`);
    },
    activate: async (orgId: string, jobId: string): Promise<EvalJob> =>
      (await http().post(`/api/${orgId}/eval_jobs/${jobId}/activate`, {})).data,
    pause: async (orgId: string, jobId: string): Promise<EvalJob> =>
      (await http().post(`/api/${orgId}/eval_jobs/${jobId}/pause`, {})).data,
    manualEval: async (
      orgId: string,
      jobId: string,
      payload: ManualEvalJobPayload,
    ): Promise<ManualEvalJobResult> =>
      (await http().post(`/api/${orgId}/eval_jobs/${jobId}/manual_eval`, payload)).data,
  },
};

export default onlineEvalsService;
