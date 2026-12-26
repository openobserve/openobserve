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

import http from "@/services/http";
import analytics from "./product_analytics";

export interface ExperimentScorerRef {
  id: string;
  version?: number | null;
}

export interface PinnedExperimentScorer {
  id: string;
  version: number;
}

export interface ExperimentPromptMessage {
  role: string;
  content: string;
}

export type ExperimentTask =
  | {
      type: "inline_prompt";
      messages: ExperimentPromptMessage[];
      providerId: string;
      model?: string | null;
      params?: Record<string, unknown> | null;
    }
  | {
      type: "prompt_ref";
      /** Stable logical Prompt entity ID, never the physical version row ID. */
      id: string;
      version: number;
      providerId: string;
      paramsOverrides?: {
        model?: string | null;
        params?: Record<string, unknown> | null;
        tools?: unknown;
        responseFormat?: unknown;
      } | null;
    }
  | {
      type: "remote";
      /** A published Remote Task pinned as `name` plus its version. Never latest. */
      taskRef: string;
      overrides?: { maxConcurrency?: number; timeoutMs?: number } | null;
    }
  | { type: "sdk"; taskFingerprint: string; config?: Record<string, unknown> };

export interface ExperimentDatasetFilter {
  logicalIds?: string[];
  sources?: Array<"trace" | "annotation" | "manual">;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface ExperimentCreatePayload {
  name: string;
  description?: string | null;
  datasetId: string;
  datasetVersion: number;
  datasetFilter?: ExperimentDatasetFilter | null;
  task: ExperimentTask;
  scorers: ExperimentScorerRef[];
  trialCount: number;
  metadata?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  /** Required once the preview's cost estimate is over the warning threshold. */
  confirmCostEstimate?: boolean;
}

/**
 * Every pin a clone may change, in the same shape the create payload uses.
 *
 * A clone inherits its source's definition, so every field is optional: an
 * omitted one keeps what the source pinned. `description`, `datasetFilter` and
 * `metadata` are nullable on an Experiment, so sending an explicit `null`
 * clears them rather than inheriting.
 */
export interface ExperimentClonePayload {
  name?: string;
  description?: string | null;
  datasetId?: string;
  datasetVersion?: number;
  datasetFilter?: ExperimentDatasetFilter | null;
  task?: ExperimentTask;
  scorers?: ExperimentScorerRef[];
  trialCount?: number;
  metadata?: Record<string, unknown> | null;
  idempotencyKey?: string;
  confirmCostEstimate?: boolean;
}

export interface ExperimentSlot {
  rowId: string;
  logicalId: string;
  trialIndex: number;
  input: unknown;
  expectedOutput: unknown | null;
}

export interface ExperimentPreview {
  datasetId: string;
  datasetVersion: number;
  rowCount: number;
  trialCount: number;
  slotCount: number;
  pinnedScorers: PinnedExperimentScorer[];
  applicability?: ExperimentApplicability;
  costEstimate?: ExperimentCostEstimate | null;
  sampleSlots: ExperimentSlot[];
}

/** An order-of-magnitude estimate of what the platform pays to run the experiment. */
export interface ExperimentCostEstimate {
  /** null when nothing could be priced. */
  estimatedCost: number | null;
  /** false for Remote/SDK tasks: the total is scoring cost only. */
  taskCostEstimated: boolean;
  /** Some dimension had no price, or the task side was left out (Remote/SDK). */
  incomplete: boolean;
  /** Some model in the run has no price, so the total is a lower bound. */
  hasUnpricedModel: boolean;
  /** USD amount above which a create needs confirmation; 0 switches it off. */
  warningThreshold: number;
  /** The estimate is above the threshold, so the create must send `confirmCostEstimate`. */
  confirmationRequired: boolean;
}

export interface ExperimentScorerApplicability {
  scorerId: string;
  scorerVersion: number;
  eligibleRowCount: number;
  noReferenceRowCount: number;
  eligibleSlotCount: number;
  noReferenceSlotCount: number;
}

export interface ExperimentApplicability {
  fullySkippedRowCount: number;
  partiallySkippedRowCount: number;
  fullySkippedSlotCount: number;
  partiallySkippedSlotCount: number;
  eligibleTaskSlotCount: number;
  eligibleScoringDimensionCount: number;
  scorerApplicability: ExperimentScorerApplicability[];
}

export type ExperimentExecutionStatus =
  "pending" | "running" | "completed" | "failed" | "cancelled";

export type ExperimentStatus =
  ExperimentExecutionStatus | "scoring" | "execution_failed" | "scoring_failed";

export interface LlmExperiment extends ExperimentCreatePayload {
  id: string;
  orgId: string;
  /** Resolved server-side from the pinned dataset; null when it was deleted. */
  datasetName: string | null;
  /** What the pinned `datasetVersion` shows as — the dataset's write version.
   *  Display this; `datasetVersion` is the pin key. */
  datasetWriteVersion: number;
  scorers: PinnedExperimentScorer[];
  /** Consolidated execution + scoring lifecycle when summary data is available. */
  status: ExperimentStatus;
  /** Stored execution lifecycle used by execution-only actions such as cancel/retry. */
  executionStatus: ExperimentExecutionStatus;
  executionStatusReason: string | null;
  deadlineAt: number;
  completedAt: number | null;
  lifecycleVersion: number;
  retryCount: number;
  /** At most one Experiment per Dataset carries this. */
  isBaseline: boolean;
  createdBy: string;
  createdAt: number;
  /** Stable managed Prompt evidence. Present only for PromptRef runs. */
  promptId?: string | null;
  promptName?: string | null;
  promptVersion?: number | null;
  /** Present for both PromptRef and content-matched InlinePrompt runs. */
  promptContentHash?: string | null;
  /**
   * Present only when fetched with `includeSummary` (list) or via `get()`
   * (always summarized). Lets the browse table read cost/progress/scores
   * straight off the row instead of a per-experiment detail fetch.
   */
  scoringStatus?: string | null;
  executionProgress?: ExperimentProgress | null;
  scoringProgress?: ExperimentProgress | null;
  taskOutcomes?: ExperimentTaskOutcomes | null;
  scoreOutcomes?: ExperimentScoreOutcomes | null;
  scoreSummaries?: ExperimentScoreSummary[];
  /** Dimensions the customer's own code reported, one per Score Config and client key. */
  clientScoreSummaries?: ExperimentClientScoreSummary[];
  aggregateSummary?: ExperimentAggregateSummary | null;
}

export interface ExperimentDetail {
  experiment: LlmExperiment;
  preview: ExperimentPreview;
  results: ExperimentResults;
}

export interface ExperimentExecution {
  experimentId: string;
  itemLogicalId: string;
  rowId: string;
  trialIndex: number;
  status: "queued" | "pending" | "ok" | "error" | "skipped";
  skipReason?: "no_reference" | "no_trace" | null;
  output: unknown | null;
  errorMessage: string | null;
  latencyMs: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number | null;
  traceId: string | null;
  taskFingerprint: string | null;
  timestamp: number;
}

export interface ExperimentRowDetail {
  experimentId: string;
  snapshot: { datasetId: string; datasetVersion: number; datasetWriteVersion: number };
  navigation: {
    rowIndex: number;
    totalRows: number;
    previousRowId: string | null;
    nextRowId: string | null;
  };
  rowId: string;
  logicalId: string;
  input: unknown;
  expectedOutput: unknown | null;
  trials: ExperimentResultSlot[];
  scoreSummaries: ExperimentScoreSummary[];
  /** Per-case aggregates of the Scores the customer's own code reported. */
  clientScoreSummaries?: ExperimentClientScoreSummary[];
}

export type ExperimentResultRowSort = "dataset" | "dispersion_desc";

export interface ExperimentResultRow {
  rowIndex: number;
  rowId: string;
  logicalId: string;
  input: unknown;
  expectedOutput: unknown | null;
  trialCount: number;
  status: ExperimentSlotStatus;
  taskOutcomes?: ExperimentTaskOutcomes;
  scoreOutcomes?: ExperimentScoreOutcomes;
  output: unknown | null;
  scoreSummaries: ExperimentScoreSummary[];
  p50LatencyMs: number | null;
  /** First line of the most common error across the row's failed trials. */
  errorMessage: string | null;
  dispersion: ExperimentRowDispersion | null;
}

export interface ExperimentResultRowPage {
  rows: ExperimentResultRow[];
  pagination: {
    page: number;
    pageSize: number;
    totalRows: number;
    hasMore: boolean;
  };
}

export interface ExperimentResultRowPageOptions {
  page?: number;
  pageSize?: number;
  sort?: ExperimentResultRowSort;
  highDispersionOnly?: boolean;
}

export interface ExperimentRowDispersion {
  rowId: string;
  logicalId: string;
  /** Highest normalized spread across this row's trials; null when not computed. */
  maxNormalized: number | null;
  high: boolean;
  outlierTrialIndex: number | null;
}

export interface ExperimentDispersionSummary {
  highDispersionRowCount: number;
  threshold: number;
}

export interface ExperimentResults {
  executions: ExperimentExecution[];
  scores: Record<string, unknown>[];
  slots?: ExperimentResultSlot[];
  pagination?: ExperimentResultPagination;
  taskProgress?: ExperimentProgress;
  scoringProgress?: ExperimentProgress;
  taskOutcomes?: ExperimentTaskOutcomes;
  scoreOutcomes?: ExperimentScoreOutcomes;
  skipSummary?: ExperimentSkipSummary;
  scoreSummaries?: ExperimentScoreSummary[];
  /** Run-level aggregates of the Scores the customer's own code reported. */
  clientScoreSummaries?: ExperimentClientScoreSummary[];
  aggregateSummary?: ExperimentAggregateSummary;
  rowDispersions?: ExperimentRowDispersion[];
  dispersionSummary?: ExperimentDispersionSummary;
}

export interface ExperimentResultScore {
  scorerId: string;
  scorerVersion: number;
  status: "pending" | "in_progress" | "success" | "skipped" | "error";
  score: Record<string, unknown> | null;
}

export type ExperimentSlotStatus =
  "pending" | "running" | "scoring" | "completed" | "skipped" | "task_failed" | "score_failed";

export interface ExperimentResultSlot extends ExperimentSlot {
  /** Single lifecycle rollup of task and score evidence — the list-surface field. */
  status: ExperimentSlotStatus;
  taskStatus: "pending" | "queued" | "in_progress" | "ok" | "skipped" | "error";
  execution: ExperimentExecution | null;
  scores: ExperimentResultScore[];
  /** Score records the customer's own code reported for this Slot. They are
   *  not tied to a pinned Scorer, so they never appear in `scores`. */
  clientScores?: Record<string, unknown>[];
}

export interface ExperimentResultPagination {
  page: number;
  pageSize: number;
  totalSlots: number;
  hasMore: boolean;
}

export interface ExperimentAggregateSummary {
  p50LatencyMs: number | null;
  totalCost: number;
  taskCost?: number | null;
  scoringCost?: number | null;
  costIncomplete?: boolean;
  incomplete: boolean;
  incompleteTaskSlots: number;
  incompleteScoreDimensions: number;
  errorTaskSlots: number;
  /** Errored slots grouped by kind (or first message line when kindless), largest first (top 3). */
  failureCauses: ExperimentFailureCause[];
  /** Distinct causes across every errored slot, including those beyond the top 3. */
  failureCauseCount: number;
}

export interface ExperimentFailureCause {
  /** Shared taxonomy (`provider_auth`, `timeout`, …); null when the producer did not classify the failure. */
  kind: string | null;
  /** First line of the error message. */
  message: string;
  slotCount: number;
}

export interface ExperimentProgress {
  completed: number;
  total: number;
  skipped: number;
}

export interface ExperimentTaskOutcomes {
  total: number;
  succeeded: number;
  failed: number;
  pending: number;
  skipped: number;
}

export interface ExperimentScoreOutcomes {
  completed: number;
  total: number;
  scored: number;
  failed: number;
  pending: number;
  skipped: number;
  unscored: number;
}

export interface ExperimentSkipSummary {
  fullySkippedSlots: number;
  partiallySkippedSlots: number;
  skippedDimensions: number;
  noReferenceDimensions: number;
  noTraceDimensions: number;
}

export interface ExperimentScoreSummary {
  scorerId: string;
  scorerVersion: number;
  name: string;
  scoreConfigId: string | null;
  scoreConfigName: string | null;
  scoreConfigVersion: number | null;
  sampleCount: number;
  errorCount: number;
  pendingCount: number;
  noReferenceCount: number;
  noTraceCount: number;
  skippedCount: number;
  value: Record<string, unknown> | null;
}

/** Aggregate of one client-reported dimension (a client scorer key under one
 *  Score Config). Not comparable with a platform Scorer's summary. */
export interface ExperimentClientScoreSummary {
  scoreConfigId: string;
  scoreConfigName: string;
  clientScorerKey: string;
  sampleCount: number;
  value: Record<string, unknown> | null;
}

export type ExperimentComparisonBucket =
  "regressed" | "improved" | "unchanged" | "inconclusive" | "new" | "missing";

export type ExperimentComparisonAssignment =
  | "regressed"
  | "improved"
  | "unchanged"
  | "descriptive"
  | "baseline_only"
  | "candidate_only"
  | "unavailable";

export type ExperimentComparisonScoreDataType = "numeric" | "categorical" | "boolean";

export interface ExperimentComparisonDimension {
  id: string;
  name: string;
  kind: "score" | "cost" | "latency";
  /** Score value type; null for the cost and latency dimensions. */
  dataType: ExperimentComparisonScoreDataType | null;
  scoreConfigId: string | null;
  scoreConfigName: string | null;
  scoreConfigVersion: string | null;
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  /** Change in the better direction; positive always means improved. */
  orientedDelta: number | null;
  /** Whether the dimension is selected and can vote on the outcome. */
  gating: boolean;
  /** Whether the dimension has a comparison policy and can be selected. */
  canAffectOutcome: boolean;
  /** Whether orientedDelta is a fraction of the configured range, not raw units. */
  normalized: boolean;
  baselineSampleCount: number;
  candidateSampleCount: number;
  /** The side's own category or boolean value, when it has one unambiguous value. */
  baselineLabel: string | null;
  candidateLabel: string | null;
  /** Normalized trial spread per side; only where a side ran more than one trial. */
  baselineDispersion: number | null;
  candidateDispersion: number | null;
  /** The delta is smaller than the trial noise on both sides. */
  withinNoise: boolean;
  assignment: ExperimentComparisonAssignment;
}

export interface ExperimentComparisonSummaryDimension extends ExperimentComparisonDimension {
  comparableRowCount: number;
  baselineOnlyRowCount: number;
  candidateOnlyRowCount: number;
}

export interface ExperimentComparisonRow {
  logicalId: string;
  input: unknown;
  baselineRowId: string | null;
  candidateRowId: string | null;
  bucket: ExperimentComparisonBucket;
  dimensions: ExperimentComparisonDimension[];
}

export interface ExperimentComparison {
  baselineId: string;
  candidateId: string;
  datasetId: string;
  threshold: number;
  outcomeDimensions: string[];
  assignmentRule: string;
  counts: {
    baselineRows: number;
    candidateRows: number;
    commonRows: number;
    regressed: number;
    improved: number;
    unchanged: number;
    inconclusive: number;
    new: number;
    missing: number;
  };
  dimensions: ExperimentComparisonSummaryDimension[];
  rows: ExperimentComparisonRow[];
}

export interface ExperimentResultQuery {
  sampleSize?: number;
  resultPage?: number;
  resultPageSize?: number;
}

const TASK_RESULT_STATUSES = [
  "pending",
  "queued",
  "in_progress",
  "ok",
  "skipped",
  "error",
] as const;
const SCORE_RESULT_STATUSES = ["pending", "in_progress", "success", "skipped", "error"] as const;
const SLOT_STATUSES = [
  "pending",
  "running",
  "scoring",
  "completed",
  "skipped",
  "task_failed",
  "score_failed",
] as const;

// Mirrors the server rollup so a response predating the field still gets one.
function deriveSlotStatus(
  taskStatus: ExperimentResultSlot["taskStatus"],
  scores: ExperimentResultScore[],
): ExperimentSlotStatus {
  if (taskStatus === "pending" || taskStatus === "queued") return "pending";
  if (taskStatus === "in_progress") return "running";
  if (taskStatus === "error") return "task_failed";
  if (taskStatus === "skipped") return "skipped";
  if (scores.some((s) => s.status === "pending" || s.status === "in_progress")) return "scoring";
  if (scores.some((s) => s.status === "error")) return "score_failed";
  return "completed";
}

function normalizeTaskResultStatus(input: unknown): ExperimentResultSlot["taskStatus"] {
  return TASK_RESULT_STATUSES.includes(input as (typeof TASK_RESULT_STATUSES)[number])
    ? (input as ExperimentResultSlot["taskStatus"])
    : "error";
}

function normalizeScoreResultStatus(input: unknown): ExperimentResultScore["status"] {
  return SCORE_RESULT_STATUSES.includes(input as (typeof SCORE_RESULT_STATUSES)[number])
    ? (input as ExperimentResultScore["status"])
    : "error";
}

export interface CreateExperimentResult extends ExperimentDetail {
  created: boolean;
}

const base = (orgId: string) => `/api/${orgId}/experiments`;

function value<T>(input: any, camel: string, snake: string, fallback: T): T {
  return (input?.[camel] ?? input?.[snake] ?? fallback) as T;
}

function normalizeCostEstimate(input: any): ExperimentCostEstimate | null {
  if (!input) return null;
  const cost = value<number | null>(input, "estimatedCost", "estimated_cost", null);
  const taskCostEstimated = Boolean(
    value(input, "taskCostEstimated", "task_cost_estimated", false),
  );
  // One entry per priced call site; a null cost means that model has no price.
  const dimensions = value<any[] | null>(input, "dimensions", "dimensions", null);
  return {
    estimatedCost: cost === null ? null : Number(cost),
    taskCostEstimated,
    incomplete: Boolean(input.incomplete),
    hasUnpricedModel: Array.isArray(dimensions)
      ? dimensions.some((d) => value(d, "estimatedCost", "estimated_cost", null) === null)
      : Boolean(input.incomplete) && taskCostEstimated,
    warningThreshold: Number(value(input, "warningThreshold", "warning_threshold", 0)),
    confirmationRequired: Boolean(
      value(input, "confirmationRequired", "confirmation_required", false),
    ),
  };
}

function normalizePreview(input: any): ExperimentPreview {
  const applicability = value<any>(input, "applicability", "applicability", {});
  return {
    datasetId: value(input, "datasetId", "dataset_id", ""),
    datasetVersion: Number(value(input, "datasetVersion", "dataset_version", 0)),
    rowCount: Number(value(input, "rowCount", "row_count", 0)),
    trialCount: Number(value(input, "trialCount", "trial_count", 0)),
    slotCount: Number(value(input, "slotCount", "slot_count", 0)),
    pinnedScorers: value<any[]>(input, "pinnedScorers", "pinned_scorers", []).map((scorer) => ({
      id: scorer.id,
      version: Number(scorer.version),
    })),
    applicability: {
      fullySkippedRowCount: Number(
        value(applicability, "fullySkippedRowCount", "fully_skipped_row_count", 0),
      ),
      partiallySkippedRowCount: Number(
        value(applicability, "partiallySkippedRowCount", "partially_skipped_row_count", 0),
      ),
      fullySkippedSlotCount: Number(
        value(applicability, "fullySkippedSlotCount", "fully_skipped_slot_count", 0),
      ),
      partiallySkippedSlotCount: Number(
        value(applicability, "partiallySkippedSlotCount", "partially_skipped_slot_count", 0),
      ),
      eligibleTaskSlotCount: Number(
        value(applicability, "eligibleTaskSlotCount", "eligible_task_slot_count", 0),
      ),
      eligibleScoringDimensionCount: Number(
        value(
          applicability,
          "eligibleScoringDimensionCount",
          "eligible_scoring_dimension_count",
          0,
        ),
      ),
      scorerApplicability: value<any[]>(
        applicability,
        "scorerApplicability",
        "scorer_applicability",
        [],
      ).map((scorer) => ({
        scorerId: value(scorer, "scorerId", "scorer_id", ""),
        scorerVersion: Number(value(scorer, "scorerVersion", "scorer_version", 0)),
        eligibleRowCount: Number(value(scorer, "eligibleRowCount", "eligible_row_count", 0)),
        noReferenceRowCount: Number(
          value(scorer, "noReferenceRowCount", "no_reference_row_count", 0),
        ),
        eligibleSlotCount: Number(value(scorer, "eligibleSlotCount", "eligible_slot_count", 0)),
        noReferenceSlotCount: Number(
          value(scorer, "noReferenceSlotCount", "no_reference_slot_count", 0),
        ),
      })),
    },
    costEstimate: normalizeCostEstimate(value(input, "costEstimate", "cost_estimate", null)),
    sampleSlots: value<any[]>(input, "sampleSlots", "sample_slots", []).map((slot) => ({
      rowId: value(slot, "rowId", "row_id", ""),
      logicalId: value(slot, "logicalId", "logical_id", ""),
      trialIndex: Number(value(slot, "trialIndex", "trial_index", 0)),
      input: slot.input,
      expectedOutput: value(slot, "expectedOutput", "expected_output", null),
    })),
  };
}

function normalizeExperiment(input: any): LlmExperiment {
  const executionStatus = value<ExperimentExecutionStatus>(
    input,
    "executionStatus",
    "execution_status",
    input.status,
  );
  return {
    id: input.id,
    orgId: value(input, "orgId", "org_id", ""),
    name: input.name,
    description: input.description ?? null,
    datasetId: value(input, "datasetId", "dataset_id", ""),
    datasetName: value(input, "datasetName", "dataset_name", null),
    datasetVersion: Number(value(input, "datasetVersion", "dataset_version", 0)),
    datasetWriteVersion: Number(value(input, "datasetWriteVersion", "dataset_write_version", 0)),
    datasetFilter: value(input, "datasetFilter", "dataset_filter", null),
    task: input.task,
    scorers: (input.scorers ?? []).map((scorer: any) => ({
      id: scorer.id,
      version: Number(scorer.version),
    })),
    trialCount: Number(value(input, "trialCount", "trial_count", 0)),
    metadata: input.metadata ?? null,
    idempotencyKey: value(input, "idempotencyKey", "idempotency_key", null),
    // Summary responses expose the full execution + scoring lifecycle as
    // `status`. Mutation responses do not carry a summary, so fall back to the
    // stored execution status there.
    status: value<ExperimentStatus>(input, "status", "status", executionStatus),
    executionStatus,
    executionStatusReason: value(
      input,
      "executionStatusReason",
      "execution_status_reason",
      value(input, "statusReason", "status_reason", null),
    ),
    deadlineAt: Number(value(input, "deadlineAt", "deadline_at", 0)),
    completedAt: value(
      input,
      "executionCompletedAt",
      "execution_completed_at",
      value(input, "completedAt", "completed_at", null),
    ),
    lifecycleVersion: Number(value(input, "lifecycleVersion", "lifecycle_version", 0)),
    retryCount: Number(value(input, "retryCount", "retry_count", 0)),
    isBaseline: value<boolean>(input, "isBaseline", "is_baseline", false) === true,
    createdBy: value(input, "createdBy", "created_by", ""),
    createdAt: Number(value(input, "createdAt", "created_at", 0)),
    promptId: value(input, "promptId", "prompt_id", null),
    promptName: value(input, "promptName", "prompt_name", null),
    promptVersion: numberOrNull(value(input, "promptVersion", "prompt_version", null)),
    promptContentHash: value(input, "promptContentHash", "prompt_content_hash", null),
    scoringStatus: value(input, "scoringStatus", "scoring_status", undefined),
    executionProgress: hasSummaryField(input, "executionProgress", "execution_progress")
      ? normalizeProgress(value<any>(input, "executionProgress", "execution_progress", {}))
      : undefined,
    scoringProgress: hasSummaryField(input, "scoringProgress", "scoring_progress")
      ? normalizeProgress(value<any>(input, "scoringProgress", "scoring_progress", {}))
      : undefined,
    taskOutcomes: hasSummaryField(input, "taskOutcomes", "task_outcomes")
      ? normalizeTaskOutcomes(value<any>(input, "taskOutcomes", "task_outcomes", {}))
      : undefined,
    scoreOutcomes: hasSummaryField(input, "scoreOutcomes", "score_outcomes")
      ? normalizeScoreOutcomes(value<any>(input, "scoreOutcomes", "score_outcomes", {}))
      : undefined,
    scoreSummaries: hasSummaryField(input, "scoreSummaries", "score_summaries")
      ? value<any[]>(input, "scoreSummaries", "score_summaries", []).map(normalizeScoreSummary)
      : undefined,
    clientScoreSummaries: hasSummaryField(input, "clientScoreSummaries", "client_score_summaries")
      ? value<unknown[]>(input, "clientScoreSummaries", "client_score_summaries", []).map(
          normalizeClientScoreSummary,
        )
      : undefined,
    aggregateSummary: hasSummaryField(input, "aggregateSummary", "aggregate_summary")
      ? normalizeAggregateSummary(value<any>(input, "aggregateSummary", "aggregate_summary", {}))
      : undefined,
  };
}

function hasSummaryField(input: any, camel: string, snake: string): boolean {
  return input?.[camel] !== undefined || input?.[snake] !== undefined;
}

function numberOrNull(input: unknown): number | null {
  return input === null || input === undefined || input === "" ? null : Number(input);
}

function normalizeTaskOutcomes(input: any): ExperimentTaskOutcomes {
  return {
    total: Number(input?.total ?? 0),
    succeeded: Number(input?.succeeded ?? 0),
    failed: Number(input?.failed ?? 0),
    pending: Number(input?.pending ?? 0),
    skipped: Number(input?.skipped ?? 0),
  };
}

function normalizeScoreOutcomes(input: any): ExperimentScoreOutcomes {
  return {
    completed: Number(input?.completed ?? 0),
    total: Number(input?.total ?? 0),
    scored: Number(input?.scored ?? 0),
    failed: Number(input?.failed ?? 0),
    pending: Number(input?.pending ?? 0),
    skipped: Number(input?.skipped ?? 0),
    unscored: Number(input?.unscored ?? 0),
  };
}

function normalizeAggregateSummary(aggregateSummary: any): ExperimentAggregateSummary {
  return {
    p50LatencyMs: value(aggregateSummary, "p50LatencyMs", "p50_latency_ms", null),
    totalCost: Number(value(aggregateSummary, "totalCost", "total_cost", 0)),
    taskCost: numberOrNull(value(aggregateSummary, "taskCost", "task_cost", null)),
    scoringCost: numberOrNull(value(aggregateSummary, "scoringCost", "scoring_cost", null)),
    costIncomplete: Boolean(value(aggregateSummary, "costIncomplete", "cost_incomplete", false)),
    incomplete: Boolean(aggregateSummary?.incomplete ?? false),
    incompleteTaskSlots: Number(
      value(aggregateSummary, "incompleteTaskSlots", "incomplete_task_slots", 0),
    ),
    incompleteScoreDimensions: Number(
      value(aggregateSummary, "incompleteScoreDimensions", "incomplete_score_dimensions", 0),
    ),
    errorTaskSlots: Number(value(aggregateSummary, "errorTaskSlots", "error_task_slots", 0)),
    failureCauses: (
      value<any[]>(aggregateSummary, "failureCauses", "failure_causes", []) ?? []
    ).map((cause) => ({
      kind: value<string | null>(cause, "kind", "kind", null),
      message: String(value(cause, "message", "message", "")),
      slotCount: Number(value(cause, "slotCount", "slot_count", 0)),
    })),
    failureCauseCount: Number(
      value(aggregateSummary, "failureCauseCount", "failure_cause_count", 0),
    ),
  };
}

// The server moved these four fields out of the results object and onto the
// (now always-summarized) experiment, so `experimentSummary` — when passed —
// takes priority; `input` stays as a fallback for a response predating the move.
function normalizeResults(input: any, experimentSummary: any = {}): ExperimentResults {
  const taskProgress = value<any>(
    experimentSummary,
    "executionProgress",
    "execution_progress",
    value<any>(input, "taskProgress", "task_progress", {}),
  );
  const scoringProgress = value<any>(
    experimentSummary,
    "scoringProgress",
    "scoring_progress",
    value<any>(input, "scoringProgress", "scoring_progress", {}),
  );
  const taskOutcomes = value<any>(
    experimentSummary,
    "taskOutcomes",
    "task_outcomes",
    value<any>(input, "taskOutcomes", "task_outcomes", undefined),
  );
  const scoreOutcomes = value<any>(
    experimentSummary,
    "scoreOutcomes",
    "score_outcomes",
    value<any>(input, "scoreOutcomes", "score_outcomes", undefined),
  );
  const skipSummary = value<any>(input, "skipSummary", "skip_summary", {});
  const pagination = value<any>(input, "pagination", "pagination", {});
  const aggregateSummary = value<any>(
    experimentSummary,
    "aggregateSummary",
    "aggregate_summary",
    value<any>(input, "aggregateSummary", "aggregate_summary", {}),
  );
  const dispersionSummary = value<any>(input, "dispersionSummary", "dispersion_summary", {});
  return {
    rowDispersions: value<any[]>(input, "rowDispersions", "row_dispersions", []).map(
      normalizeRowDispersion,
    ),
    dispersionSummary: {
      highDispersionRowCount: Number(
        value(dispersionSummary, "highDispersionRowCount", "high_dispersion_row_count", 0),
      ),
      threshold: Number(value(dispersionSummary, "threshold", "threshold", 0)),
    },
    executions: (input?.executions ?? []).map(normalizeExecution),
    scores: Array.isArray(input?.scores) ? input.scores : [],
    slots: value<any[]>(input, "slots", "slots", []).map(normalizeResultSlot),
    pagination: {
      page: Number(pagination.page ?? 1),
      pageSize: Number(value(pagination, "pageSize", "page_size", 50)),
      totalSlots: Number(value(pagination, "totalSlots", "total_slots", 0)),
      hasMore: Boolean(value(pagination, "hasMore", "has_more", false)),
    },
    taskProgress: normalizeProgress(taskProgress),
    scoringProgress: normalizeProgress(scoringProgress),
    taskOutcomes: taskOutcomes === undefined ? undefined : normalizeTaskOutcomes(taskOutcomes),
    scoreOutcomes: scoreOutcomes === undefined ? undefined : normalizeScoreOutcomes(scoreOutcomes),
    skipSummary: {
      fullySkippedSlots: Number(value(skipSummary, "fullySkippedSlots", "fully_skipped_slots", 0)),
      partiallySkippedSlots: Number(
        value(skipSummary, "partiallySkippedSlots", "partially_skipped_slots", 0),
      ),
      skippedDimensions: Number(value(skipSummary, "skippedDimensions", "skipped_dimensions", 0)),
      noReferenceDimensions: Number(
        value(skipSummary, "noReferenceDimensions", "no_reference_dimensions", 0),
      ),
      noTraceDimensions: Number(value(skipSummary, "noTraceDimensions", "no_trace_dimensions", 0)),
    },
    scoreSummaries: value<any[]>(
      experimentSummary,
      "scoreSummaries",
      "score_summaries",
      value<any[]>(input, "scoreSummaries", "score_summaries", []),
    ).map(normalizeScoreSummary),
    clientScoreSummaries: value<unknown[]>(
      experimentSummary,
      "clientScoreSummaries",
      "client_score_summaries",
      value<unknown[]>(input, "clientScoreSummaries", "client_score_summaries", []),
    ).map(normalizeClientScoreSummary),
    aggregateSummary: normalizeAggregateSummary(aggregateSummary),
  };
}

function normalizeExecution(record: any): ExperimentExecution {
  return {
    experimentId: value(record, "experimentId", "experiment_id", ""),
    itemLogicalId: value(record, "itemLogicalId", "item_logical_id", ""),
    rowId: value(record, "rowId", "row_id", ""),
    trialIndex: Number(value(record, "trialIndex", "trial_index", 0)),
    status: record.status,
    skipReason: value(record, "skipReason", "skip_reason", null),
    output: record.output ?? null,
    errorMessage: value(record, "errorMessage", "error_message", null),
    latencyMs: value(record, "latencyMs", "latency_ms", null),
    tokensIn: value(record, "tokensIn", "tokens_in", null),
    tokensOut: value(record, "tokensOut", "tokens_out", null),
    cost: record.cost ?? null,
    traceId: value(record, "traceId", "trace_id", null),
    taskFingerprint: value(record, "taskFingerprint", "task_fingerprint", null),
    timestamp: Number(record._timestamp ?? record.timestamp ?? 0),
  };
}

function normalizeResultSlot(slot: any): ExperimentResultSlot {
  const taskStatus = normalizeTaskResultStatus(value(slot, "taskStatus", "task_status", "pending"));
  const scores: ExperimentResultScore[] = (slot.scores ?? []).map((score: any) => ({
    scorerId: value(score, "scorerId", "scorer_id", ""),
    scorerVersion: Number(value(score, "scorerVersion", "scorer_version", 0)),
    status: normalizeScoreResultStatus(score.status ?? "pending"),
    score: score.score ?? null,
  }));
  const status = SLOT_STATUSES.includes(slot.status)
    ? (slot.status as ExperimentSlotStatus)
    : deriveSlotStatus(taskStatus, scores);
  return {
    rowId: value(slot, "rowId", "row_id", ""),
    logicalId: value(slot, "logicalId", "logical_id", ""),
    trialIndex: Number(value(slot, "trialIndex", "trial_index", 0)),
    input: slot.input,
    expectedOutput: value(slot, "expectedOutput", "expected_output", null),
    status,
    taskStatus,
    execution: slot.execution ? normalizeExecution(slot.execution) : null,
    scores,
    clientScores: value<Record<string, unknown>[]>(slot, "clientScores", "client_scores", []),
  };
}

function normalizeScoreSummary(summary: any): ExperimentScoreSummary {
  return {
    scorerId: value(summary, "scorerId", "scorer_id", ""),
    scorerVersion: Number(value(summary, "scorerVersion", "scorer_version", 0)),
    name: String(summary?.name ?? ""),
    scoreConfigId: value(summary, "scoreConfigId", "score_config_id", null),
    scoreConfigName: value(summary, "scoreConfigName", "score_config_name", null),
    scoreConfigVersion: numberOrNull(
      value(summary, "scoreConfigVersion", "score_config_version", null),
    ),
    sampleCount: Number(value(summary, "sampleCount", "sample_count", 0)),
    errorCount: Number(value(summary, "errorCount", "error_count", 0)),
    pendingCount: Number(value(summary, "pendingCount", "pending_count", 0)),
    noReferenceCount: Number(value(summary, "noReferenceCount", "no_reference_count", 0)),
    noTraceCount: Number(value(summary, "noTraceCount", "no_trace_count", 0)),
    skippedCount: Number(value(summary, "skippedCount", "skipped_count", 0)),
    value: summary.value ?? null,
  };
}

function normalizeClientScoreSummary(summary: unknown): ExperimentClientScoreSummary {
  return {
    scoreConfigId: String(value(summary, "scoreConfigId", "score_config_id", "")),
    scoreConfigName: String(value(summary, "scoreConfigName", "score_config_name", "")),
    clientScorerKey: String(value(summary, "clientScorerKey", "client_scorer_key", "")),
    sampleCount: Number(value(summary, "sampleCount", "sample_count", 0)),
    value: value<Record<string, unknown> | null>(summary, "value", "value", null),
  };
}

function normalizeRowDispersion(row: any): ExperimentRowDispersion {
  return {
    rowId: String(value(row, "rowId", "row_id", "")),
    logicalId: String(value(row, "logicalId", "logical_id", "")),
    maxNormalized: numberOrNull(value(row, "maxNormalized", "max_normalized", null)),
    high: Boolean(row?.high),
    outlierTrialIndex: numberOrNull(value(row, "outlierTrialIndex", "outlier_trial_index", null)),
  };
}

export function normalizeExperimentResultRowPage(input: any): ExperimentResultRowPage {
  const pagination = input?.pagination ?? {};
  return {
    rows: (input?.rows ?? []).map((row: any) => ({
      rowIndex: Number(value(row, "rowIndex", "row_index", 0)),
      rowId: String(value(row, "rowId", "row_id", "")),
      logicalId: String(value(row, "logicalId", "logical_id", "")),
      input: row?.input,
      expectedOutput: value(row, "expectedOutput", "expected_output", null),
      trialCount: Number(value(row, "trialCount", "trial_count", 0)),
      status: row?.status as ExperimentSlotStatus,
      taskOutcomes: hasSummaryField(row, "taskOutcomes", "task_outcomes")
        ? normalizeTaskOutcomes(value<any>(row, "taskOutcomes", "task_outcomes", {}))
        : undefined,
      scoreOutcomes: hasSummaryField(row, "scoreOutcomes", "score_outcomes")
        ? normalizeScoreOutcomes(value<any>(row, "scoreOutcomes", "score_outcomes", {}))
        : undefined,
      output: row?.output ?? null,
      scoreSummaries: value<any[]>(row, "scoreSummaries", "score_summaries", []).map(
        normalizeScoreSummary,
      ),
      p50LatencyMs: numberOrNull(value(row, "p50LatencyMs", "p50_latency_ms", null)),
      errorMessage: value<string | null>(row, "errorMessage", "error_message", null),
      dispersion: row?.dispersion ? normalizeRowDispersion(row.dispersion) : null,
    })),
    pagination: {
      page: Number(pagination.page ?? 1),
      pageSize: Number(value(pagination, "pageSize", "page_size", 50)),
      totalRows: Number(value(pagination, "totalRows", "total_rows", 0)),
      hasMore: Boolean(value(pagination, "hasMore", "has_more", false)),
    },
  };
}

export function normalizeExperimentRowDetail(input: any): ExperimentRowDetail {
  const snapshot = input?.snapshot ?? {};
  const navigation = input?.navigation ?? {};
  return {
    experimentId: value(input, "experimentId", "experiment_id", ""),
    snapshot: {
      datasetId: value(snapshot, "datasetId", "dataset_id", ""),
      datasetVersion: Number(value(snapshot, "datasetVersion", "dataset_version", 0)),
      datasetWriteVersion: Number(
        value(snapshot, "datasetWriteVersion", "dataset_write_version", 0),
      ),
    },
    navigation: {
      rowIndex: Number(value(navigation, "rowIndex", "row_index", 0)),
      totalRows: Number(value(navigation, "totalRows", "total_rows", 0)),
      previousRowId: value(navigation, "previousRowId", "previous_row_id", null),
      nextRowId: value(navigation, "nextRowId", "next_row_id", null),
    },
    rowId: value(input, "rowId", "row_id", ""),
    logicalId: value(input, "logicalId", "logical_id", ""),
    input: input?.input,
    expectedOutput: value(input, "expectedOutput", "expected_output", null),
    trials: value<any[]>(input, "trials", "trials", []).map(normalizeResultSlot),
    scoreSummaries: value<any[]>(input, "scoreSummaries", "score_summaries", []).map(
      normalizeScoreSummary,
    ),
    clientScoreSummaries: value<unknown[]>(
      input,
      "clientScoreSummaries",
      "client_score_summaries",
      [],
    ).map(normalizeClientScoreSummary),
  };
}

function normalizeComparisonDimension(input: any): ExperimentComparisonDimension {
  const scoreConfigId = value<unknown>(input, "scoreConfigId", "score_config_id", null);
  const scoreConfigName = value<unknown>(input, "scoreConfigName", "score_config_name", null);
  const scoreConfigVersion = value<unknown>(
    input,
    "scoreConfigVersion",
    "score_config_version",
    null,
  );
  return {
    // The backend computes a stable per-dimension `id` (score dimensions:
    // `score:<encoded identity>`; cost/latency: fixed literals) and that is
    // the exact value the `outcomeDimensions` filter expects back — sending
    // `name` instead is rejected server-side. Falling back to `name` only
    // covers a backend that omits `id`; it isn't the primary source.
    id: String(input?.id || input?.name || ""),
    name: String(input?.name ?? ""),
    kind: input?.kind,
    dataType: value(input, "dataType", "data_type", null),
    scoreConfigId: scoreConfigId === null ? null : String(scoreConfigId),
    scoreConfigName: scoreConfigName === null ? null : String(scoreConfigName),
    scoreConfigVersion: scoreConfigVersion === null ? null : String(scoreConfigVersion),
    baseline: value(input, "baseline", "baseline", null),
    candidate: value(input, "candidate", "candidate", null),
    delta: value(input, "delta", "delta", null),
    orientedDelta: value(input, "orientedDelta", "oriented_delta", null),
    gating: Boolean(value(input, "gating", "gating", false)),
    canAffectOutcome: Boolean(
      value(input, "canAffectOutcome", "can_affect_outcome", input?.gating ?? false),
    ),
    normalized: Boolean(value(input, "normalized", "normalized", false)),
    baselineSampleCount: Number(value(input, "baselineSampleCount", "baseline_sample_count", 0)),
    candidateSampleCount: Number(value(input, "candidateSampleCount", "candidate_sample_count", 0)),
    baselineLabel: value(input, "baselineLabel", "baseline_label", null),
    candidateLabel: value(input, "candidateLabel", "candidate_label", null),
    baselineDispersion: value(input, "baselineDispersion", "baseline_dispersion", null),
    candidateDispersion: value(input, "candidateDispersion", "candidate_dispersion", null),
    withinNoise: Boolean(value(input, "withinNoise", "within_noise", false)),
    assignment: input?.assignment,
  };
}

export function normalizeExperimentComparison(input: any): ExperimentComparison {
  const counts = input?.counts ?? {};
  return {
    baselineId: value(input, "baselineId", "baseline_id", ""),
    candidateId: value(input, "candidateId", "candidate_id", ""),
    datasetId: value(input, "datasetId", "dataset_id", ""),
    threshold: Number(input?.threshold ?? 0),
    outcomeDimensions: value(input, "outcomeDimensions", "outcome_dimensions", []),
    assignmentRule: value(input, "assignmentRule", "assignment_rule", ""),
    counts: {
      baselineRows: Number(value(counts, "baselineRows", "baseline_rows", 0)),
      candidateRows: Number(value(counts, "candidateRows", "candidate_rows", 0)),
      commonRows: Number(value(counts, "commonRows", "common_rows", 0)),
      regressed: Number(counts.regressed ?? 0),
      improved: Number(counts.improved ?? 0),
      unchanged: Number(counts.unchanged ?? 0),
      inconclusive: Number(counts.inconclusive ?? 0),
      new: Number(counts.new ?? 0),
      missing: Number(counts.missing ?? 0),
    },
    dimensions: value<any[]>(input, "dimensions", "dimensions", []).map((dimension) => ({
      ...normalizeComparisonDimension(dimension),
      comparableRowCount: Number(value(dimension, "comparableRowCount", "comparable_row_count", 0)),
      baselineOnlyRowCount: Number(
        value(dimension, "baselineOnlyRowCount", "baseline_only_row_count", 0),
      ),
      candidateOnlyRowCount: Number(
        value(dimension, "candidateOnlyRowCount", "candidate_only_row_count", 0),
      ),
    })),
    rows: value<any[]>(input, "rows", "rows", []).map((row) => ({
      logicalId: value(row, "logicalId", "logical_id", ""),
      input: value(row, "input", "input", null),
      baselineRowId: value(row, "baselineRowId", "baseline_row_id", null),
      candidateRowId: value(row, "candidateRowId", "candidate_row_id", null),
      bucket: row.bucket,
      dimensions: (row.dimensions ?? []).map(normalizeComparisonDimension),
    })),
  };
}

function normalizeProgress(input: any): ExperimentProgress {
  return {
    completed: Number(input?.completed ?? 0),
    total: Number(input?.total ?? 0),
    skipped: Number(input?.skipped ?? 0),
  };
}

const llmExperimentsService = {
  /**
   * `includeSummary` folds each row's status/progress/scores/cost into the
   * same call — the alternative is a detail fetch per experiment, which is
   * an N+1 fan-out for a page that just needs a few summary numbers per row.
   */
  async list(
    orgId: string,
    options: {
      includeSummary?: boolean;
      datasetId?: string;
      promptId?: string;
      promptVersion?: number;
      contentHash?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<LlmExperiment[]> {
    const params = {
      ...(options.includeSummary ? { includeSummary: true } : {}),
      ...(options.datasetId ? { datasetId: options.datasetId } : {}),
      ...(options.promptId ? { promptId: options.promptId } : {}),
      ...(options.promptVersion == null ? {} : { promptVersion: options.promptVersion }),
      ...(options.contentHash ? { contentHash: options.contentHash } : {}),
    };
    const response = await http().get(base(orgId), {
      params: Object.keys(params).length ? params : undefined,
      signal: options.signal,
    });
    const rows = Array.isArray(response.data) ? response.data : (response.data?.list ?? []);
    return rows.map(normalizeExperiment);
  },

  async preview(
    orgId: string,
    payload: ExperimentCreatePayload,
    sampleSize = 5,
  ): Promise<ExperimentPreview> {
    const response = await http().post(`${base(orgId)}/preview`, payload, {
      params: { sampleSize },
    });
    return normalizePreview(response.data);
  },

  async create(orgId: string, payload: ExperimentCreatePayload): Promise<CreateExperimentResult> {
    const response = await http().post(base(orgId), payload);
    // An idempotent replay returns the existing experiment with created=false.
    if (response.data?.created === true) analytics.track("llm_experiment_created");
    return {
      experiment: normalizeExperiment(response.data?.experiment),
      preview: normalizePreview(response.data?.preview),
      results: normalizeResults({}),
      created: response.data?.created === true,
    };
  },

  async get(
    orgId: string,
    experimentId: string,
    options: number | ExperimentResultQuery = 5,
    signal?: AbortSignal,
  ): Promise<ExperimentDetail> {
    const params =
      typeof options === "number"
        ? { sampleSize: options }
        : {
            sampleSize: options.sampleSize ?? 5,
            resultPage: options.resultPage ?? 1,
            resultPageSize: options.resultPageSize ?? 50,
          };
    const response = await http().get(`${base(orgId)}/${experimentId}`, {
      params,
      signal,
    });
    return {
      experiment: normalizeExperiment(response.data?.experiment),
      preview: normalizePreview(response.data?.preview),
      results: normalizeResults(response.data?.results, response.data?.experiment),
    };
  },

  async compare(
    orgId: string,
    baselineId: string,
    candidateId: string,
    // Omitted rather than defaulted: the server owns the neutral threshold, and
    // a client-side default silently overrides it (a 0 here makes every
    // movement a regression).
    threshold?: number,
    outcomeDimensions?: string[],
  ): Promise<ExperimentComparison> {
    const response = await http().get(`${base(orgId)}/compare`, {
      params: {
        baselineId,
        candidateId,
        ...(outcomeDimensions === undefined
          ? {}
          : { outcomeDimensions: outcomeDimensions.join(",") }),
        ...(threshold === undefined ? {} : { threshold }),
      },
    });
    return normalizeExperimentComparison(response.data);
  },

  async cancel(orgId: string, experimentId: string): Promise<LlmExperiment> {
    const response = await http().post(`${base(orgId)}/${experimentId}/cancel`);
    return normalizeExperiment(response.data);
  },

  async getRow(
    orgId: string,
    experimentId: string,
    rowId: string,
    signal?: AbortSignal,
  ): Promise<ExperimentRowDetail> {
    const response = await http().get(
      `${base(orgId)}/${experimentId}/rows/${encodeURIComponent(rowId)}`,
      { signal },
    );
    return normalizeExperimentRowDetail(response.data);
  },

  async listRows(
    orgId: string,
    experimentId: string,
    options: ExperimentResultRowPageOptions = {},
    signal?: AbortSignal,
  ): Promise<ExperimentResultRowPage> {
    const response = await http().get(`${base(orgId)}/${experimentId}/rows`, {
      params: options,
      signal,
    });
    return normalizeExperimentResultRowPage(response.data);
  },

  async retry(orgId: string, experimentId: string): Promise<LlmExperiment> {
    const response = await http().post(`${base(orgId)}/${experimentId}/retry`);
    return normalizeExperiment(response.data);
  },

  async retrySlot(
    orgId: string,
    experimentId: string,
    rowId: string,
    trialIndex: number,
    idempotencyKey: string,
  ): Promise<ExperimentExecution> {
    const response = await http().post(
      `${base(orgId)}/${experimentId}/rows/${encodeURIComponent(rowId)}/trials/${trialIndex}/retry`,
      { idempotencyKey },
    );
    return normalizeExecution(response.data);
  },

  async clone(
    orgId: string,
    experimentId: string,
    overrides: ExperimentClonePayload = {},
  ): Promise<LlmExperiment> {
    const response = await http().post(`${base(orgId)}/${experimentId}/clone`, overrides);
    return normalizeExperiment(response.data);
  },

  /** Makes this Experiment the Baseline for its Dataset (at most one at a time). */
  async setBaseline(
    orgId: string,
    experimentId: string,
  ): Promise<{ experiment: LlmExperiment; previousBaselineId: string | null }> {
    const response = await http().put(`${base(orgId)}/${experimentId}/baseline`);
    return {
      experiment: normalizeExperiment(response.data?.experiment),
      previousBaselineId: value(response.data, "previousBaselineId", "previous_baseline_id", null),
    };
  },

  async clearBaseline(orgId: string, experimentId: string): Promise<LlmExperiment> {
    const response = await http().delete(`${base(orgId)}/${experimentId}/baseline`);
    return normalizeExperiment(response.data);
  },
};

export default llmExperimentsService;
