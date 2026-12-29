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

import { computed, onUnmounted, ref, watch } from "vue";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { serverNowMs } from "@/composables/useAnnouncementBanners";
import type { RcaRunError, RcaRunItem } from "@/services/incidents";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatTimestampInTimezone } from "@/utils/date";
import { timezoneAbbr } from "@/utils/formatters";
import { formatRcaLocalClock, humanizeElapsed, userLocalPart } from "@/utils/incidents/rcaCell";
import {
  rcaNeedSubject,
  rcaUnblockingAnswer,
  type RcaUnblockedLine,
} from "@/utils/incidents/rcaSteering";
import {
  finishedStepCount,
  formatRcaClock,
  formatRcaDuration,
  formatRcaElapsed,
  rcaTriggerLabel,
  type RcaCardState,
} from "@/utils/incidents/rcaThread";
import type { RcaAnalysisSource } from "./rcaAnalysisProps";
import type { RcaThreadView } from "./useRcaThreadView";

/** State, times and wording of the shown run: a picked one, else the latest. `props` must be reactive. */
export function useRcaRunFacts(props: RcaAnalysisSource, threadView: RcaThreadView) {
  const { t } = useI18nTyped();
  const timezone = useViewerTimezone();
  const currentRun = computed(() => threadView.currentRun);

  const findRun = (runId: string | null | undefined): RcaRunItem | null =>
    runId ? (props.history.find((run) => run.run_id === runId) ?? null) : null;

  // The server clock the header and graph read, ticked every second while live for the elapsed time.
  const now = ref(serverNowMs());
  let tickTimer: number | null = null;
  watch(
    () => threadView.live,
    (isLive) => {
      if (tickTimer !== null) clearInterval(tickTimer);
      now.value = serverNowMs();
      tickTimer = window.setInterval(() => (now.value = serverNowMs()), isLive ? 1_000 : 30_000);
    },
    { immediate: true },
  );
  onUnmounted(() => {
    if (tickTimer !== null) clearInterval(tickTimer);
  });

  /** The card shows a run picked from the history in its own state, else the latest run. */
  const cardState = computed<RcaCardState>(() => {
    // A picked run is never the latest, so it is never live.
    switch (props.viewedRun?.state ?? props.rca?.state) {
      case "running":
      case "waiting_input":
        return "investigating";
      case "failed":
        return "failed";
      case "cancelled":
        return "cancelled";
      default:
        return "analyzed";
    }
  });

  /** The failure of the shown run: a picked failed run carries only its reason. */
  const cardError = computed<RcaRunError | null>(() => {
    const viewed = props.viewedRun;
    if (!viewed) return props.error;
    if (viewed.state !== "failed") return null;
    return { code: "", reason: viewed.error_reason ?? "", details: null, trigger_type: null };
  });

  // Only the latest run carries a failure class; an older picked run gets the generic reason.
  const shownFailure = computed(() =>
    props.viewedRun && props.viewedRun.run_id !== props.rca?.run_id
      ? null
      : (props.rca?.summary.failure ?? null),
  );

  const cardRunId = computed(() => props.viewedRun?.run_id ?? props.rca?.run_id ?? "");

  /** The latest run is paused for an answer; a picked run never is. */
  const waitingInput = computed(() => !props.viewedRun && props.rca?.state === "waiting_input");

  /** Step a resumed live run restarted from. */
  const liveResumeStep = computed(() =>
    currentRun.value?.trigger === "resume"
      ? (currentRun.value.context_used?.resumed_from?.from_step.title ?? null)
      : null,
  );

  /** Run time of the shown run, from its stats (latest run only) or its timestamps. */
  const runDuration = computed(() => {
    const viewed = props.viewedRun;
    if (viewed) {
      return formatRcaDuration(((viewed.ended_at ?? viewed.started_at) - viewed.started_at) / 1000);
    }
    const rca = props.rca;
    if (!rca) return "";
    const endedAt = currentRun.value?.ended_at ?? rca.updated_at;
    const ms = currentRun.value?.stats?.duration_ms ?? (endedAt - rca.started_at) / 1000;
    return formatRcaDuration(ms);
  });

  /** "18:24 to 18:29 UTC · 5m43s" of a finished run; null without both ends. */
  const runSpan = computed<I18nText | null>(() => {
    const run = props.viewedRun ?? findRun(props.rca?.run_id) ?? currentRun.value;
    if (cardState.value !== "analyzed" || !run?.ended_at || run.ended_at <= run.started_at) {
      return null;
    }
    const clock = (us: number) => formatTimestampInTimezone(us, "HH:mm", timezone.value);
    return raw(
      `${t("alerts.incidents.rcaLight.span", {
        start: clock(run.started_at),
        end: clock(run.ended_at),
        zone: timezoneAbbr(timezone.value, new Date(run.ended_at / 1000)),
      })} · ${runDuration.value}`,
    );
  });

  /** Trigger + age of the shown run: "Auto on incident open · started 1m47s ago". */
  const subtitle = computed<I18nText | string>(() => {
    const rca = props.rca;
    if (!rca) return "";
    const item = props.viewedRun ?? findRun(rca.run_id);
    const trigger = item
      ? rcaTriggerLabel(item.trigger, item.started_by)
      : currentRun.value
        ? rcaTriggerLabel(currentRun.value.trigger, currentRun.value.started_by)
        : null;
    const sinceMs = (us: number) => Math.max(0, now.value - us / 1000);
    let age: I18nText;
    if (cardState.value === "analyzed") {
      const endedAt = item?.ended_at ?? rca.updated_at;
      age = t("alerts.incidents.rcaRun.analyzedAgo", { time: humanizeElapsed(sinceMs(endedAt)) });
    } else if (threadView.live && !props.viewedRun) {
      age = t("alerts.incidents.rcaRun.startedAgo", {
        time: formatRcaElapsed(sinceMs(rca.started_at)),
      });
    } else if (cardState.value === "cancelled") {
      age = t("alerts.incidents.rcaRun.stoppedAfter", { duration: runDuration.value });
    } else {
      const endedAt = props.viewedRun
        ? (props.viewedRun.ended_at ?? props.viewedRun.started_at)
        : (currentRun.value?.ended_at ?? rca.updated_at);
      age = t("alerts.incidents.rcaRun.failedAgo", { time: humanizeElapsed(sinceMs(endedAt)) });
    }
    return trigger ? raw(`${trigger} · ${age}`) : age;
  });

  // A re-run follows a completed run: the banners offer its modes. A picked
  // run is not a re-run in progress, so it never offers them.
  const hasEarlierReport = computed(() => {
    if (cardState.value === "analyzed" || props.viewedRun) return false;
    const shown = props.reportRun;
    return !!shown && shown.run_id !== props.rca?.run_id;
  });

  const staleSince = computed(() => (props.rca ? formatRcaClock(props.rca.updated_at) : ""));

  // "Cancelled by <user> at HH:MM:SS <zone> after <duration>. <n> of <m> checks finished; …"
  const cancelledText = computed<I18nText | null>(() => {
    const rca = props.rca;
    if (!rca || cardState.value !== "cancelled") return null;
    const viewed = props.viewedRun;
    const runId = viewed?.run_id ?? rca.run_id;
    const endedAt = viewed
      ? (viewed.ended_at ?? viewed.started_at)
      : (currentRun.value?.ended_at ?? rca.updated_at);
    const zone = timezone.value;
    const clock = formatTimestampInTimezone(endedAt, "HH:mm:ss", zone);
    const time = `${clock} ${timezoneAbbr(zone, new Date(endedAt / 1000))}`;
    const current = props.thread?.run_id === runId ? props.thread : null;
    // The summary can count a step the last thread read did not see yet; it describes the latest run.
    const total = Math.max(current?.steps.length ?? 0, viewed ? 0 : rca.summary.steps);
    // Without a thread: the latest run's stored Resume count, else all but the step open at the cancel.
    const done = current
      ? finishedStepCount(current)
      : viewed
        ? 0
        : (rca.summary.reusable_steps ?? Math.max(total - 1, 0));
    const user = viewed
      ? viewed.cancelled_by
      : (currentRun.value?.cancelled_by ?? rca.summary.cancelled_by);
    const values = { time, duration: runDuration.value, done, total };
    return user
      ? t("alerts.incidents.rcaRun.cancelledByChecks", { ...values, user: userLocalPart(user) })
      : t("alerts.incidents.rcaRun.cancelledAtChecks", values);
  });

  /** The thread of the latest run, when that is the thread shown. */
  const latestThread = computed(() =>
    props.thread && props.thread.run_id === props.rca?.run_id ? props.thread : null,
  );

  /** The step the paused run stopped after. */
  const pausedStep = computed(() =>
    waitingInput.value ? (latestThread.value?.steps.at(-1)?.title ?? null) : null,
  );

  const pausedQuestion = computed(() => {
    if (!waitingInput.value) return null;
    return (
      props.steering?.open_question?.question ??
      latestThread.value?.questions?.at(-1)?.question ??
      null
    );
  });

  /** The answer deadline in the viewer's local time, with its zone. */
  const deadlineText = computed(() => {
    if (!waitingInput.value) return null;
    const deadline = props.steering?.open_question?.deadline_at ?? props.rca?.summary.deadline_at;
    return deadline ? formatRcaLocalClock(deadline, timezone.value) : null;
  });

  /** "Unblocked by <author> at <time> <zone>" from the newest read answer, in local time. */
  const unblocked = computed<RcaUnblockedLine | null>(() => {
    if (cardState.value !== "analyzed") return null;
    const answer = rcaUnblockingAnswer(props.steering?.items ?? []);
    if (!answer?.read_at) return null;
    const author =
      (props.viewedRun ? null : props.rca?.summary.unblocked_by) ?? answer.author_email;
    const question = props.thread?.questions?.find((q) => q.question_id === answer.question_id);
    return {
      author: userLocalPart(author),
      time: formatRcaLocalClock(answer.read_at, timezone.value),
      need: rcaNeedSubject(question?.need),
    };
  });

  return {
    findRun,
    cardState,
    cardError,
    shownFailure,
    cardRunId,
    waitingInput,
    liveResumeStep,
    runSpan,
    subtitle,
    hasEarlierReport,
    staleSince,
    cancelledText,
    pausedStep,
    pausedQuestion,
    deadlineText,
    unblocked,
  };
}

export type RcaRunFacts = ReturnType<typeof useRcaRunFacts>;
