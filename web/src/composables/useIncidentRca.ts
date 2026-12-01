// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from "vue";
import { isAxiosError } from "axios";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/vue-query";
import incidentsService, {
  type IncidentWithAlerts,
  type RcaContextUsed,
  type RcaLiveError,
  type RcaLiveEvent,
  type RcaRun,
  type RcaRunError,
  type RcaRunItem,
  type RcaRunState,
  type RcaRunSummary,
  type RcaSteering,
  type RcaSummary,
  type RcaThread,
} from "@/services/incidents";
import { incidentKeys } from "@/services/incidents.querykeys";
import {
  useRcaTrigger,
  type RcaResumeResult,
  type RcaTriggerResult,
} from "@/composables/useRcaTrigger";
import { toast } from "@/lib/feedback/Toast/useToast";
import { isLiveRca } from "@/utils/incidents/rcaCell";
import {
  rcaPageRecommendation,
  rcaVerdictDetails,
  type RcaVerdictView,
} from "@/utils/incidents/rcaSummary";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

/** How a part of the shown run reads: its data, or why there is none. */
export type RcaReadStatus =
  | "idle"
  | "loading"
  | "ready"
  | "expired"
  | "incomplete"
  | "unavailable"
  | "unsupported"
  | "missing";

/** The waits before each reconnect of a dropped live stream; the last repeats. */
const RCA_LIVE_RECONNECT_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

const isLiveState = (state: RcaRunState) => state === "running" || state === "waiting_input";

/** Options of a trigger request, as the UI sends them. */
export type RcaTriggerRequest = { buildOnPrevious?: boolean; guidance?: string };

/** A trigger or resume the server refused before a run started; no event records it. */
export interface RcaRefusal {
  reason: I18nText;
  /** The page that unblocks it, or null when retrying later is the remedy. */
  remedy: "plans" | "contact" | null;
  /** What Retry sends again: the refused trigger's options, or null for a refused resume. */
  retry: { buildOnPrevious: boolean; guidance?: string } | null;
}

/** The server message of a rejected request, if it sent one. */
const serverMessage = (error: unknown): string | null => {
  const body: unknown = isAxiosError(error) ? error.response?.data : null;
  return body &&
    typeof body === "object" &&
    "message" in body &&
    typeof body.message === "string" &&
    body.message
    ? body.message
    : null;
};

/** The machine-readable `code` of a rejected request, if it sent one. */
const serverCode = (error: unknown): string | null => {
  const body: unknown = isAxiosError(error) ? error.response?.data : null;
  return body && typeof body === "object" && "code" in body && typeof body.code === "string"
    ? body.code
    : null;
};

function toRunItem(run: RcaRun, runNumber?: number): RcaRunItem {
  return {
    ...run,
    run_number: run.run_number ?? runNumber,
    error_reason: run.error?.reason ?? null,
    has_record: run.result != null,
  };
}

/** Run state, report text and, over one live stream, the shown run's parts. */
export function useIncidentRca(
  orgRef: Ref<string>,
  incidentRef: Ref<IncidentWithAlerts | null>,
  analysisOpen: Ref<boolean>,
  investigation?: { enabled: Ref<boolean>; runId: Ref<string | null> },
) {
  const { t } = useI18nTyped();
  const { requestRca, requestResume } = useRcaTrigger();
  const queryClient = useQueryClient();

  // Invalidate list summaries whenever a run changes.
  const invalidateList = (org: string) =>
    void queryClient.invalidateQueries({ queryKey: incidentKeys.all(org) });

  // Aborts a pending consent prompt once the owner unmounts.
  const lifecycle = new AbortController();

  const summary = computed<RcaSummary | null>(() => incidentRef.value?.rca ?? null);
  const state = computed<RcaRunState | null>(() => summary.value?.state ?? null);
  const live = computed(() => isLiveRca(summary.value));
  const stale = computed(() => live.value && summary.value?.stale === true);
  const currentRun = computed(() => summary.value?.current_run ?? null);
  const reportRun = computed<RcaRunItem | null>(() => summary.value?.report_run ?? null);
  const runList =
    investigation &&
    useInfiniteQuery(() => {
      const org = orgRef.value;
      const id = incidentRef.value?.id ?? "";
      return {
        queryKey: [...incidentKeys.detail(org, id), "rca-runs"],
        enabled: !!id && investigation.enabled.value,
        initialPageParam: "",
        queryFn: async ({ pageParam, signal }) =>
          (await incidentsService.listRcaRuns(org, id, { before: pageParam || undefined }, signal))
            .data,
        getNextPageParam: (page) => (page.has_more ? page.runs.at(-1)?.run_id : undefined),
        retry: false,
      };
    });
  const runPages = computed(() => runList?.data.value?.pages ?? []);
  const skippedPages = computed(() => runPages.value.flatMap((page) => page.skipped_pages ?? []));
  const runListLoading = computed(() => runList?.isLoading.value ?? false);
  const runListError = computed(
    () => !!runList?.isError.value && !runList.isFetchNextPageError.value,
  );
  const loadingOlderRuns = computed(() => runList?.isFetchingNextPage.value ?? false);
  const olderRunsError = computed(() => runList?.isFetchNextPageError.value ?? false);
  const hasOlderRuns = computed(() => runList?.hasNextPage.value ?? false);
  const loadOlderRuns = () => {
    if (runList?.hasNextPage.value && !runList.isFetchingNextPage.value) {
      void runList.fetchNextPage({ cancelRefetch: false });
    }
  };
  const retryRunList = () => runList?.refetch();

  const listedRuns = computed(() => {
    const byId = new Map(
      runPages.value.flatMap((page) => page.runs.map((run) => [run.run_id, run] as const)),
    );
    for (const run of summary.value?.history ?? []) {
      byId.set(run.run_id, {
        ...run,
        run_number: run.run_number ?? byId.get(run.run_id)?.run_number,
      });
    }
    const current = currentRun.value;
    const report = reportRun.value;
    if (investigation && current && !byId.has(current.run_id)) {
      byId.set(current.run_id, toRunItem(current));
    }
    if (investigation && report && !byId.has(report.run_id)) byId.set(report.run_id, report);
    return byId;
  });
  const requestedRun =
    investigation &&
    useQuery(() => {
      const org = orgRef.value;
      const id = incidentRef.value?.id ?? "";
      const run = investigation.runId.value ?? "";
      return {
        queryKey: [...incidentKeys.detail(org, id), "rca-run", run],
        enabled: !!(id && run && !listedRuns.value.has(run) && run !== summary.value?.run_id),
        queryFn: async ({ signal }) =>
          (await incidentsService.getRcaRun(org, id, run, signal)).data,
        retry: false,
      };
    });
  const history = computed<RcaRunItem[]>(() => {
    const rows = [...listedRuns.value.values()];
    const extra = requestedRun?.data.value;
    if (extra && !listedRuns.value.has(extra.run_id)) {
      rows.push(
        toRunItem(
          extra,
          skippedPages.value.find((page) => page.covering_run_id === extra.run_id)
            ?.covering_run_number,
        ),
      );
    }
    return rows.sort((a, b) => b.started_at - a.started_at);
  });
  const requestedRunError = computed(() => requestedRun?.isError.value ?? false);
  watch([() => summary.value?.run_id, state], () => {
    if (investigation?.enabled.value && runList?.isFetched.value) void retryRunList();
  });

  /** The failure of the latest run, or null when the latest run did not fail. */
  const currentError = computed<RcaRunError | null>(() => {
    if (state.value !== "failed") return null;
    const error = currentRun.value?.error;
    if (error) return error;
    return {
      code: "",
      reason: summary.value?.summary.detail ?? "",
      details: null,
      trigger_type: null,
    };
  });

  const resumeRunId = computed(() => summary.value?.resume_run_id ?? null);

  // Null follows the latest report; a history selection stays pinned.
  const viewedRunId = ref<string | null>(null);
  const viewedRun = computed<RcaRunItem | null>(() => {
    const id = viewedRunId.value;
    if (!id) return null;
    return history.value.find((run) => run.run_id === id) ?? null;
  });
  if (investigation) {
    watch(
      [investigation.runId, history],
      ([id]) => {
        const wanted =
          id ?? (investigation.enabled.value && !summary.value ? history.value[0]?.run_id : null);
        viewRun(wanted ?? null);
      },
      { immediate: true, flush: "post" },
    );
  }
  const displayedRunId = computed<string | null>(() => {
    if (viewedRun.value) return viewedRun.value.run_id;
    if (investigation?.enabled.value && !live.value) return summary.value?.run_id ?? null;
    return reportRun.value?.run_id ?? null;
  });

  // The Thread follows the latest run (live or not) unless a run was picked.
  const threadRunId = computed<string | null>(
    () => viewedRun.value?.run_id ?? summary.value?.run_id ?? null,
  );
  const contexts = shallowRef<Record<string, RcaContextUsed | null>>({});
  const threadRunContext = computed(() => {
    const id = threadRunId.value;
    if (!id) return null;
    if (currentRun.value?.run_id === id && currentRun.value.context_used) {
      return currentRun.value.context_used;
    }
    const fetched = requestedRun?.data.value;
    return contexts.value[id] ?? (fetched?.run_id === id ? fetched.context_used : null);
  });
  const threadLive = computed(
    () => live.value && threadRunId.value !== null && threadRunId.value === summary.value?.run_id,
  );

  /** A v1 run is a pre-upgrade report: markdown only, with no thread, record, steering or feedback. */
  const threadRunIsV1 = computed(() => {
    const id = threadRunId.value;
    const run =
      history.value.find((item) => item.run_id === id) ??
      (id && id === summary.value?.run_id ? summary.value : null);
    return run?.report_format === "v1";
  });

  // The run the stream reads while the Analysis tab is open; the run-scoped parts
  // answer 404 for a v1 run, so it has none.
  const liveRunId = computed(() =>
    analysisOpen.value && !threadRunIsV1.value ? threadRunId.value : null,
  );

  const thread = shallowRef<RcaThread | null>(null);
  const threadStatus = ref<RcaReadStatus>("idle");
  const runSummary = shallowRef<RcaRunSummary | null>(null);
  const runSummaryStatus = ref<RcaReadStatus>("idle");
  const steering = shallowRef<RcaSteering | null>(null);
  const steeringStatus = ref<RcaReadStatus>("idle");

  // Report text per run id. A completed run's report never changes.
  const reports = ref<Record<string, string>>({});
  // Impacted services, proposed actions and paging advice of each loaded run's stored verdict.
  const verdicts = shallowRef<Record<string, RcaVerdictView | null>>({});
  // Runs whose report read failed; Retry clears the run before reading it again.
  const failedRunIds = ref<string[]>([]);
  const reportFailed = computed(
    () => !!displayedRunId.value && failedRunIds.value.includes(displayedRunId.value),
  );
  // Loading until the displayed run's report arrives, so nothing reads as "no report" before it.
  const reportLoading = computed(() => {
    const id = displayedRunId.value;
    return !!id && !(id in reports.value) && !reportFailed.value;
  });
  const reportText = computed(() => {
    const id = displayedRunId.value;
    return id ? (reports.value[id] ?? "") : "";
  });
  const reportVerdict = computed(() => {
    const id = displayedRunId.value;
    return id ? (verdicts.value[id] ?? null) : null;
  });

  const triggering = ref(false);
  const resuming = ref(false);
  const cancelling = ref(false);
  const refusal = shallowRef<RcaRefusal | null>(null);

  const isCurrentIncident = (org: string, incidentId: string) =>
    !lifecycle.signal.aborted && orgRef.value === org && incidentRef.value?.id === incidentId;

  const loadReport = async (runId: string) => {
    const incident = incidentRef.value;
    if (!incident || runId in reports.value) return;
    const org = orgRef.value;
    failedRunIds.value = failedRunIds.value.filter((id) => id !== runId);
    try {
      const response = await incidentsService.getRcaRun(org, incident.id, runId);
      if (!isCurrentIncident(org, incident.id)) return;
      failedRunIds.value = failedRunIds.value.filter((id) => id !== runId);
      reports.value = { ...reports.value, [runId]: response.data.report ?? "" };
      contexts.value = { ...contexts.value, [runId]: response.data.context_used ?? null };
      const details = rcaVerdictDetails(response.data.result);
      const verdict = details
        ? { ...details, pageRecommendation: rcaPageRecommendation(response.data.result) }
        : null;
      verdicts.value = { ...verdicts.value, [runId]: verdict };
    } catch (error) {
      console.error("Failed to load RCA report:", error);
      if (isCurrentIncident(org, incident.id)) failedRunIds.value = [...failedRunIds.value, runId];
    }
  };

  /** Reads the displayed run's report again after a failed read. */
  const retryReport = () => {
    const runId = displayedRunId.value;
    if (!runId) return;
    failedRunIds.value = failedRunIds.value.filter((id) => id !== runId);
    void loadReport(runId);
  };

  watch(
    displayedRunId,
    (runId) => {
      if (runId) void loadReport(runId);
    },
    { immediate: true },
  );

  // A different incident starts from a clean slate.
  watch([orgRef, () => incidentRef.value?.id], ([org, id], [previousOrg, previousId]) => {
    if (org === previousOrg && id === previousId) return;
    viewedRunId.value = null;
    reports.value = {};
    contexts.value = {};
    verdicts.value = {};
    failedRunIds.value = [];
    triggering.value = false;
    cancelling.value = false;
    resuming.value = false;
    refusal.value = null;
  });

  // A new run supersedes a refusal.
  watch(
    () => summary.value?.run_id,
    (runId, previousRunId) => {
      if (runId && runId !== previousRunId) refusal.value = null;
    },
  );

  // Ignore older detail reads that finish after a newer one.
  let reloadGeneration = 0;

  /** Re-read the incident detail and take its `rca`. */
  const reload = async () => {
    const incident = incidentRef.value;
    if (!incident) return;
    const org = orgRef.value;
    const generation = ++reloadGeneration;
    try {
      const response = await incidentsService.get(org, incident.id);
      if (generation !== reloadGeneration) return;
      if (!isCurrentIncident(org, incident.id) || !incidentRef.value) return;
      incidentRef.value.rca = response.data.rca ?? null;
    } catch (error) {
      // A failed read says nothing about the run; keep the last known state.
      console.error("Failed to refresh RCA state:", error);
    }
  };

  /** A transcript error reaches the thread and, unless it holds a finished run's record, the summary. */
  const applyTranscriptError = ({ status, error_code }: RcaLiveError) => {
    if (status === 410 || status === 404) {
      thread.value = null;
      threadStatus.value =
        status === 404
          ? "missing"
          : error_code === "transcript_incomplete"
            ? "incomplete"
            : "expired";
      if (!runSummary.value || isLiveState(runSummary.value.state)) {
        runSummary.value = null;
        runSummaryStatus.value = status === 404 ? "missing" : "expired";
      }
      return;
    }
    // A live snapshot of a run that ended is out of date: drop it so the thread offers Retry.
    if (thread.value?.active && !threadLive.value) thread.value = null;
    if (!thread.value) threadStatus.value = "unavailable";
    const summaryData = runSummary.value;
    // Same for a live summary.
    if (summaryData && isLiveState(summaryData.state) && !threadLive.value) runSummary.value = null;
    if (!runSummary.value) runSummaryStatus.value = "unavailable";
  };

  const applyLiveEvent = (event: RcaLiveEvent) => {
    switch (event.event) {
      case "rca":
        // The stream is newer than any detail read still in flight.
        reloadGeneration += 1;
        if (incidentRef.value) incidentRef.value.rca = event.data;
        break;
      case "thread":
        thread.value = event.data;
        threadStatus.value = "ready";
        break;
      case "summary":
        runSummary.value = event.data;
        runSummaryStatus.value = "ready";
        break;
      case "steering":
        steering.value = event.data;
        steeringStatus.value = "ready";
        break;
      case "error":
        // 404 and 410 are answers about the run; anything else is a server fault worth a trace.
        if (event.data.status !== 404 && event.data.status !== 410) {
          console.error("RCA live stream could not read a part:", event.data);
        }
        if (event.data.part === "transcript") applyTranscriptError(event.data);
        else if (event.data.part === "steering") steeringStatus.value = "unavailable";
        break;
      case "end":
        break;
    }
  };

  /** Hold a stream while the latest run is live or the Analysis tab is open. */
  const liveWanted = computed(() => live.value || analysisOpen.value);

  let connection: AbortController | null = null;
  let reconnectTimer: number | undefined;
  let reconnects = 0;

  const closeLive = () => {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    connection?.abort();
    connection = null;
  };

  const setPartStatus = (status: RcaReadStatus) => {
    threadStatus.value = status;
    runSummaryStatus.value = status;
    steeringStatus.value = status;
  };

  const openLive = () => {
    closeLive();
    const incidentId = incidentRef.value?.id;
    if (!incidentId || !liveWanted.value) return;
    const controller = new AbortController();
    connection = controller;
    // Reconnect after a drop, a network error or a 5xx; the wait grows until an event arrives.
    const reconnect = () => {
      if (connection !== controller) return;
      const wait = RCA_LIVE_RECONNECT_MS[Math.min(reconnects, RCA_LIVE_RECONNECT_MS.length - 1)];
      reconnects += 1;
      reconnectTimer = window.setTimeout(openLive, wait);
    };
    incidentsService
      .openRcaLiveStream(orgRef.value, incidentId, liveRunId.value, {
        signal: controller.signal,
        onEvent: (event) => {
          if (connection !== controller) return;
          reconnects = 0;
          applyLiveEvent(event);
        },
      })
      .then(({ ended }) => {
        if (ended) {
          if (connection === controller) connection = null;
        } else reconnect();
      })
      .catch((error: unknown) => {
        if (connection !== controller) return;
        const status =
          error instanceof Error && "status" in error && typeof error.status === "number"
            ? error.status
            : 0;
        if (status === 403 || status === 404) {
          connection = null;
          thread.value = null;
          runSummary.value = null;
          steering.value = null;
          setPartStatus(status === 403 ? "unsupported" : "missing");
          return;
        }
        console.error("RCA live stream failed:", error);
        reconnect();
      });
  };

  // A new incident, run or tab state starts the parts over on a new stream.
  watch(
    [orgRef, () => incidentRef.value?.id, liveRunId, liveWanted] as const,
    () => {
      thread.value = null;
      runSummary.value = null;
      steering.value = null;
      setPartStatus(liveRunId.value && liveWanted.value ? "loading" : "idle");
      reconnects = 0;
      openLive();
    },
    { immediate: true },
  );

  /** Reconnect at once. */
  const retryLive = () => {
    for (const status of [threadStatus, runSummaryStatus, steeringStatus]) {
      if (status.value === "unavailable") status.value = "loading";
    }
    reconnects = 0;
    openLive();
  };

  watch([live, () => incidentRef.value?.id] as const, ([isLive, id], previous) => {
    // The run of this incident just ended: its list row changed too.
    if (!isLive && previous?.[0] && previous[1] === id) invalidateList(orgRef.value);
  });

  /** Pin a run with a stored record and its thread; null or the latest run follows the latest. */
  function viewRun(runId: string | null) {
    if (!runId || runId === summary.value?.run_id) {
      viewedRunId.value = null;
      return;
    }
    const run = history.value.find((item) => item.run_id === runId);
    if (investigation?.enabled.value) {
      viewedRunId.value = run ? runId : null;
    } else if (run && (run.state === "completed" || run.has_record)) {
      viewedRunId.value = runId;
    }
  }

  /** Turn a refused request into the panel's blocked state; false when it was not refused. */
  const applyRefusal = (
    result: RcaTriggerResult | RcaResumeResult,
    retry: RcaRefusal["retry"],
  ): boolean => {
    if (result.status === "exhausted") {
      refusal.value = { reason: result.notice, remedy: result.remedy, retry };
      return true;
    }
    if (result.status === "declined") {
      // Plans is where paid usage is turned on.
      refusal.value = { reason: t("paidUsage.declinedNotice"), remedy: "plans", retry };
      return true;
    }
    return false;
  };

  /** Start a run. A 202 means the run exists; the spinner holds until the re-read shows it, so no second start slips in. */
  const trigger = async (options: RcaTriggerRequest = {}) => {
    const incident = incidentRef.value;
    if (!incident || triggering.value || resuming.value) return;
    const org = orgRef.value;
    const incidentId = incident.id;
    const guidance = options.guidance?.trim();
    const buildOnPrevious = options.buildOnPrevious === true;

    triggering.value = true;
    if (!investigation) viewedRunId.value = null;
    refusal.value = null;
    try {
      const result = await requestRca(
        org,
        incidentId,
        { build_on_previous: buildOnPrevious, ...(guidance ? { guidance } : {}) },
        {
          signal: lifecycle.signal,
          isStillActive: () => isCurrentIncident(org, incidentId),
        },
      );
      if (!isCurrentIncident(org, incidentId)) return;
      if (applyRefusal(result, { buildOnPrevious, ...(guidance ? { guidance } : {}) })) return;
      if (result.status === "unavailable") {
        toast({ variant: "error", message: result.message });
        return;
      }
      if (result.status === "started") {
        invalidateList(org);
        await reload();
        return isCurrentIncident(org, incidentId) ? result.runId : undefined;
      }
    } catch (error) {
      // A launch failure ends the run as failed on the server; an error here means no run started.
      console.error("Failed to start RCA:", error);
      if (!isCurrentIncident(org, incidentId)) return;
      const message = serverMessage(error);
      toast({
        variant: "error",
        message: message ? raw(message) : t("alerts.incidents.rcaFailedGeneric"),
      });
    } finally {
      if (incidentRef.value?.id === incidentId) triggering.value = false;
    }
    return undefined;
  };

  /** Cancel the live (or stale) run, then re-read the detail. */
  const cancel = async (expectedRun?: string) => {
    const incident = incidentRef.value;
    if (!incident || cancelling.value) return;
    if (expectedRun && (summary.value?.run_id !== expectedRun || !live.value)) return;
    const org = orgRef.value;
    const incidentId = incident.id;

    const runId = expectedRun ?? summary.value?.run_id ?? incident.rca?.run_id;
    if (!runId) return;

    cancelling.value = true;
    try {
      await incidentsService.cancelRca(org, incidentId, runId);
      invalidateList(org);
      if (isCurrentIncident(org, incidentId)) {
        toast({ variant: "info", message: t("alerts.incidents.rcaCancelled") });
      }
    } catch (error) {
      if (isCurrentIncident(org, incidentId) && serverCode(error) === "rca_run_changed") {
        toast({ variant: "info", message: t("alerts.incidents.investigate.cancelRunChanged") });
        return;
      }
      console.error("Failed to cancel RCA:", error);
      if (isCurrentIncident(org, incidentId)) {
        const message = serverMessage(error);
        toast({
          variant: "error",
          message: message ? raw(message) : t("alerts.incidents.rcaCancelFailed"),
        });
      }
    } finally {
      // Either way the run may have moved on; re-read it.
      await reload();
      if (incidentRef.value?.id === incidentId) cancelling.value = false;
    }
  };

  /** Resume the latest failed or cancelled run (J9): a new run that reuses its finished steps. */
  const resume = async (runId: string) => {
    const incident = incidentRef.value;
    if (!incident || resuming.value || triggering.value) return;
    const org = orgRef.value;
    const incidentId = incident.id;

    resuming.value = true;
    if (!investigation) viewedRunId.value = null;
    refusal.value = null;
    try {
      const result = await requestResume(org, incidentId, runId, {
        signal: lifecycle.signal,
        isStillActive: () => isCurrentIncident(org, incidentId),
      });
      if (!isCurrentIncident(org, incidentId)) return;
      if (applyRefusal(result, null)) return;
      if (result.status === "unavailable") {
        toast({ variant: "error", message: result.message });
        return;
      }
      if (result.status === "started") {
        const { reused_steps: steps, from_step: fromStep } = result.data;
        toast({
          variant: "success",
          message: t(
            "alerts.incidents.rcaResume.started",
            { step: fromStep.title, count: steps },
            steps,
          ),
        });
        invalidateList(org);
        // The spinner holds until the re-read shows the new run, so Resume cannot be sent twice.
        await reload();
        return isCurrentIncident(org, incidentId) ? result.runId : undefined;
      }
    } catch (error) {
      // As for a trigger: an error here means no run started.
      console.error("Failed to resume RCA:", error);
      if (!isCurrentIncident(org, incidentId)) return;
      const message = serverMessage(error);
      toast({
        variant: "error",
        message: message ? raw(message) : t("alerts.incidents.rcaResume.failed"),
      });
    } finally {
      if (incidentRef.value?.id === incidentId) resuming.value = false;
    }
    return undefined;
  };

  onScopeDispose(() => {
    closeLive();
    lifecycle.abort();
  });

  return {
    summary,
    state,
    live,
    stale,
    currentRun,
    currentError,
    reportRun,
    history,
    skippedPages,
    runListLoading,
    runListError,
    retryRunList,
    loadingOlderRuns,
    olderRunsError,
    hasOlderRuns,
    loadOlderRuns,
    requestedRunError,
    viewedRun,
    displayedRunId,
    threadRunId,
    threadRunContext,
    threadLive,
    threadRunIsV1,
    thread,
    threadStatus,
    runSummary,
    runSummaryStatus,
    steering,
    steeringStatus,
    retryLive,
    reportText,
    reportVerdict,
    reportLoading,
    reportFailed,
    retryReport,
    triggering,
    cancelling,
    resuming,
    resumeRunId,
    refusal,
    reload,
    viewRun,
    trigger,
    cancel,
    resume,
  };
}

export default useIncidentRca;
