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

import { computed, reactive, toRef } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { useLicenseLock } from "@/composables/useFeatureLock";
import type { RcaReadStatus } from "@/composables/useIncidentRca";
import { useRcaSteering } from "@/composables/useRcaSteering";
import type {
  RcaContextUsed,
  RcaRunItem,
  RcaRunState,
  RcaRunStats,
  RcaRunSummary,
  RcaSteering,
  RcaSummary,
  RcaThread,
} from "@/services/incidents";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { isLiveRca } from "@/utils/incidents/rcaCell";
import { rcaEvidenceNumbers } from "@/utils/incidents/rcaSummary";
import { rcaTriggerLabel } from "@/utils/incidents/rcaThread";
import type { RcaFromCase } from "./rcaLight";
import { rcaRunLabel, rcaRunTime } from "./rcaRunLabel";

/** What the thread is derived from: the analysis' props, or the page's own state. */
export interface RcaThreadSource {
  orgId: string;
  incidentId: string;
  /** Run summary of the latest run, or null when none ran. */
  rca: RcaSummary | null;
  /** A run picked from the history, or null to follow the latest. */
  viewedRun: RcaRunItem | null;
  history: RcaRunItem[];
  threadRunId: string | null;
  threadLive: boolean;
  threadRunIsV1: boolean;
  thread: RcaThread | null;
  threadStatus: RcaReadStatus;
  runSummary: RcaRunSummary | null;
  steering: RcaSteering | null;
  steeringStatus: RcaReadStatus;
  triggering: boolean;
  resuming: boolean;
  resumeRunId: string | null;
  fromCase: RcaFromCase | null;
}

/** The part of the thread column a caller asks to bring forward. */
export type RcaThreadTarget = "latest" | "composer" | "thread";

/** Everything the investigation thread shows. `source` must be reactive: props or `reactive()`. */
export function useRcaThreadView(source: Readonly<RcaThreadSource>) {
  const { t } = useI18nTyped();
  const store = useStore();
  const router = useRouter();
  const aiLock = useLicenseLock("ai_assistant");
  const timezone = useViewerTimezone();

  /** A new run can start; the server's flag already includes the AI Assistant license. */
  const canStart = computed(() => store.state.zoConfig?.incidents_rca_enabled === true);
  /** Why no new run can start, unset when one can. */
  const startLockedReason = computed<I18nText | undefined>(() => {
    if (canStart.value) return undefined;
    return aiLock.locked.value
      ? aiLock.lockedReason.value
      : t("alerts.incidents.aiAnalysis.rcaDisabled");
  });

  const live = computed(() => isLiveRca(source.rca));
  const currentRun = computed(() => source.rca?.current_run ?? null);
  /** The latest run, when the thread is its thread. */
  const threadRun = computed(() =>
    currentRun.value?.run_id === source.threadRunId ? currentRun.value : null,
  );
  const threadItem = computed(
    () => source.history.find((run) => run.run_id === source.threadRunId) ?? null,
  );
  const isLatest = computed(
    () => !source.viewedRun && !!source.rca && source.threadRunId === source.rca.run_id,
  );
  // The record whose analysis is shown: the case, for an incident its escalation opened.
  const analysisId = computed(() => source.fromCase?.id || source.incidentId);

  /** The summary of a run with a record (live or stored); null for legacy runs and errors. */
  const recordSummary = computed(() => {
    const summary = source.runSummary;
    return summary && !summary.legacy && summary.run_id === source.threadRunId ? summary : null;
  });
  /** Evidence id → number for the thread's chips; null shows raw ids. */
  const evidenceNumbers = computed(() => rcaEvidenceNumbers(recordSummary.value));

  // The thread describes its own run, which is not always the latest.
  const runState = computed<RcaRunState | null>(() => {
    if (!source.threadRunId) return null;
    if (source.threadRunId === source.rca?.run_id) return source.rca.state;
    return threadItem.value?.state ?? null;
  });
  const canResume = computed(() => canStart.value && !!source.resumeRunId && isLatest.value);
  const triggerLabel = computed<I18nText | null>(() => {
    const run = threadItem.value ?? threadRun.value;
    return run ? rcaTriggerLabel(run.trigger, run.started_by) : null;
  });
  const contextUsed = computed<RcaContextUsed | null>(() => threadRun.value?.context_used ?? null);
  // The run's own stats keep the stats line when the thread has none (legacy, 410, 503).
  const runStats = computed<RcaRunStats | null>(() => threadRun.value?.stats ?? null);

  // The run-scoped routes answer 404 for a v1 run, so a v1 run takes no steering.
  const recordRunId = computed(() => (source.threadRunIsV1 ? null : source.threadRunId));
  const { sending, send: steer } = useRcaSteering(
    toRef(() => source.orgId),
    analysisId,
    recordRunId,
  );
  /** The latest run is shown and live, and the server lets this user steer it. */
  const canSteer = computed(
    () => isLatest.value && live.value && source.steering?.can_steer === true,
  );
  const sendMessage = (text: string) => steer({ text, kind: "message" });

  const openCase = () => {
    if (!source.fromCase?.id) return;
    void router.push({
      name: "securityCases",
      query: { org_identifier: source.orgId, case: source.fromCase.id, tab: "analysis" },
    });
  };

  /** "Run 2 · Oct 9, 08:53 UTC" of the thread's run; empty when no list names it. */
  const runLabel = computed(() => {
    const run = threadItem.value ?? threadRun.value;
    return run ? rcaRunLabel(t, run, rcaRunTime(run.started_at, timezone.value)) : raw("");
  });

  /** Props of `RcaThreadColumn`; the caller adds its variant, dock and time zone. */
  const column = computed(() => ({
    thread: source.thread,
    status: source.threadStatus,
    fromCase: !!source.fromCase,
    runLive: source.threadLive,
    runState: runState.value,
    canResume: canResume.value,
    canReanalyze: canStart.value,
    triggerLabel: triggerLabel.value,
    contextUsed: contextUsed.value,
    runStats: runStats.value,
    noTranscript: source.threadRunIsV1,
    evidenceNumbers: evidenceNumbers.value,
    steering: source.steering,
    steeringStatus: source.steeringStatus,
    canSteer: canSteer.value,
    sending: sending.value,
    send: sendMessage,
    startLockedReason: startLockedReason.value,
    reanalyzing: source.triggering || source.resuming,
  }));

  return reactive({
    column,
    canStart,
    startLockedReason,
    live,
    currentRun,
    analysisId,
    recordSummary,
    evidenceNumbers,
    canResume,
    canSteer,
    sending,
    steer,
    openCase,
    runLabel,
  });
}

export type RcaThreadView = ReturnType<typeof useRcaThreadView>;
