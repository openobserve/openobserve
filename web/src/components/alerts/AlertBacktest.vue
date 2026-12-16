<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<script setup lang="ts">
import {
  computed,
  inject,
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  watchEffect,
  type ComponentPublicInstance,
} from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import AlertLinkNote from "./AlertLinkNote.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { isCountLimit } from "@/utils/alerts/alertReadBack";
import { formatNumber, thresholdSide } from "@/utils/alerts/alertCopy";
import { useAlertStreamQuery } from "@/composables/alerts/useAlertStreamQuery";
import {
  ALERT_BACKTEST_SIGNAL_KEY,
  ALERT_SUGGESTIONS_KEY,
} from "@/composables/alerts/useAlertSuggestions";
import { ALERT_TEST_RUN_KEY } from "@/composables/alerts/useAlertTestRun";
import { ALERT_FORM_CONTEXT_KEY } from "./alertFormContext";
import {
  checkTimeText,
  dayVerdict,
  dayVerdictLine,
  realtimeVolume,
  realtimeWaitWords,
  spanWords,
  testRunDay,
  testValueText,
} from "@/utils/alerts/alertTestRun";
import type { EvaluateAlertResponse } from "@/utils/alerts/alertEvaluate.types";
import store from "@/stores";
import {
  backtestBucketMinutes,
  backtestHintKey,
  backtestWindows,
  crossesLimit,
  cronCheckTimes,
  dailyVolume,
  emptyDayHintKey,
  realtimeDay,
  realtimeNotifications,
  REALTIME_BUCKET_MINUTES,
  windowedCountSql,
} from "@/utils/alerts/alertBacktest";

const props = defineProps<{
  /** The builder's count-per-bucket SQL; its histogram is re-bucketed to fit every check window. */
  query: string;
  streamType: string;
  /** Look-back in minutes. */
  period: number;
  operator: string;
  threshold: number;
  /** The alert's schedule; read by the replay of real check times. */
  triggerCondition?: {
    frequency: number;
    frequency_type?: string;
    cron?: string;
    timezone?: string;
    silence: number;
    warning_threshold?: number | string | null;
    notify_on_warning?: boolean | null;
  };
  /** Must last, in minutes. */
  mustLast?: number;
  /** Real time: matching events notify without a check, so the day is counted from them. */
  realTime?: boolean;
  /** Compares with past windows, which fire on any match while they hold no data. */
  compares?: boolean;
  /** Test it's panel passes the answer it shows; the day is then drawn from it alone, without a row. */
  tested?: EvaluateAlertResponse | null;
  /** Keep firing for, in seconds; once set, flapping advice has nothing to offer. */
  keepFiringFor?: number;
  /** The past window a comparison reads, when it holds no data. */
  baselineEmpty?: I18nText | null;
  /** The function (min or max) whose look back already makes the condition last. */
  sustainedFn?: string | null;
  /** The unit of the tested values. */
  unit?: string | null;
}>();

/** The advice under the day; its action opens a setting by name, or else the element it targets. */
interface DayHint {
  text: I18nText | null;
  action: I18nText | null;
  setting?: string;
  target?: string;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOURS = 24;
const SAID_BY_TEST_IT: string[] = [
  "alerts.sections.backtest.heldByMustLast",
  emptyDayHintKey(true),
  emptyDayHintKey(false),
];
const SUSTAINED_KEYS: string[] = [
  "alerts.sections.backtest.noisySustained",
  "alerts.sections.backtest.noisySustainedLower",
];
// Typing in a filter re-runs the query, so wait for a pause.
const DEBOUNCE_MS = 700;
// A day of a busy stream can scan for minutes; past this the answer is no longer worth the wait.
const TIMEOUT_MS = 30_000;

const { t } = useI18nTyped();
const search = useAlertStreamQuery();

const signal = inject(ALERT_BACKTEST_SIGNAL_KEY, null);
const suggestions = inject(ALERT_SUGGESTIONS_KEY, null);
const inPanel = computed(() => props.tested !== undefined);
// Once Test it has run the alert as it stands, the day is the server's answer, for any query.
const testRun = inject(ALERT_TEST_RUN_KEY, null);
// A real-time row counts its own events: the dry run's counts stop at a cap per check.
const server = computed(() => {
  const tested = inPanel.value ? props.tested : props.realTime ? null : testRun?.fresh.value;
  // A run without a single check has no day to draw.
  return tested?.checks.length ? tested : null;
});
const serverDay = computed(() => (server.value ? testRunDay(server.value) : null));
const serverVerdict = computed(() => (server.value ? dayVerdict(server.value) : null));
// Every check of the tested day failed, so the row gives the reason instead of a verdict.
const failedDay = computed(() =>
  serverVerdict.value?.state === "failed" ? dayVerdictLine(serverVerdict.value, t).text : null,
);
// Some checks failed and the rest sent nothing, which is no quiet day.
const partFailed = computed(() =>
  serverVerdict.value && !failedDay.value && serverDay.value?.errors && !serverDay.value.alerts
    ? dayVerdictLine(serverVerdict.value, t).text
    : null,
);

const isCron = computed(() => props.triggerCondition?.frequency_type === "cron");
// Without a schedule the alert checks once per look-back.
const frequency = computed(() => Number(props.triggerCondition?.frequency) || props.period);
const cronTimes = (endMs: number) =>
  cronCheckTimes(
    props.triggerCondition?.cron ?? "",
    props.triggerCondition?.timezone,
    endMs - DAY_MS,
    endMs,
  );

const sql = computed(() => {
  if (inPanel.value) return null;
  if (props.realTime) return windowedCountSql(props.query, REALTIME_BUCKET_MINUTES);
  if (isCron.value && !cronTimes(Date.now())?.length) return null;
  const bucket = backtestBucketMinutes({
    period: props.period,
    frequency: frequency.value,
    checkTimesMs: isCron.value ? [] : undefined,
  });
  return windowedCountSql(props.query, bucket);
});
// The scan depends on the schedule and look-back too, not only on the SQL.
const runKey = computed(() =>
  sql.value
    ? [
        props.streamType,
        sql.value,
        props.period,
        props.triggerCondition?.frequency_type,
        props.triggerCondition?.frequency,
        props.triggerCondition?.cron,
        props.triggerCondition?.timezone,
      ].join("\u0000")
    : null,
);

const rowRef = ref<ComponentPublicInstance | null>(null);
// Without an observer (tests, old browsers) the row counts as on screen.
const onScreen = ref(typeof IntersectionObserver === "undefined");
const ranKey = ref<string | null>(null);
const timedOut = ref(false);

let startMs = Date.now() - DAY_MS;
const checkTimesMs = shallowRef<number[] | undefined>();
let debounce: ReturnType<typeof setTimeout> | undefined;
let deadline: ReturnType<typeof setTimeout> | undefined;

const stop = () => {
  clearTimeout(deadline);
  search.cancel();
  ranKey.value = null;
};

const start = () => {
  clearTimeout(debounce);
  clearTimeout(deadline);
  if (!sql.value) return;
  const endMs = Date.now();
  startMs = endMs - DAY_MS;
  checkTimesMs.value = isCron.value && !props.realTime ? (cronTimes(endMs) ?? []) : undefined;
  // The oldest check looks back one period before the day starts.
  const queryStartMs = props.realTime ? startMs : startMs - props.period * 60_000;
  const bucketMs =
    (props.realTime
      ? REALTIME_BUCKET_MINUTES
      : backtestBucketMinutes({
          period: props.period,
          frequency: frequency.value,
          checkTimesMs: checkTimesMs.value,
        })) * 60_000;
  timedOut.value = false;
  ranKey.value = runKey.value;
  search.run({
    sql: sql.value,
    streamType: props.streamType,
    startTime: queryStartMs * 1000,
    endTime: endMs * 1000,
    // An explicit size, since -1 stops at the server's default of 1000 rows.
    size: Math.ceil((endMs - queryStartMs) / bucketMs) + 1,
  });
  deadline = setTimeout(() => {
    if (search.state.value !== "loading") return;
    search.cancel();
    timedOut.value = true;
  }, TIMEOUT_MS);
};

watch(
  [runKey, onScreen],
  () => {
    clearTimeout(debounce);
    if (runKey.value === ranKey.value) return;
    // A superseded day scan keeps loading the cluster, so stop it now rather than when the next one starts.
    if (ranKey.value !== null) stop();
    timedOut.value = false;
    if (runKey.value && onScreen.value) debounce = setTimeout(start, DEBOUNCE_MS);
  },
  { immediate: true },
);

const observer =
  typeof IntersectionObserver === "undefined"
    ? null
    : new IntersectionObserver((entries) => {
        onScreen.value = entries.some((entry) => entry.isIntersecting);
      });

watch(
  () => rowRef.value?.$el as Element | undefined,
  (el, prev) => {
    if (prev instanceof Element) observer?.unobserve(prev);
    if (el instanceof Element) observer?.observe(el);
  },
);

onBeforeUnmount(() => {
  if (signal && !inPanel.value) signal.value = null;
  if (testRun && !inPanel.value) testRun.eventDay.value = null;
  clearTimeout(debounce);
  clearTimeout(deadline);
  observer?.disconnect();
});

// The Warning limit as typed; blank means the alert has none.
const warningTyped = computed(() => {
  const typed = props.triggerCondition?.warning_threshold;
  return typed === undefined || typed === null || typed === "" ? null : typed;
});
const limitsReady = computed(
  () =>
    isCountLimit(props.threshold) &&
    (warningTyped.value === null || isCountLimit(warningTyped.value)),
);
const status = computed<"fixLimit" | "loading" | "slow" | "failed" | "ready">(() => {
  if (server.value) return "ready";
  if (!props.realTime && !limitsReady.value) return "fixLimit";
  if (runKey.value !== ranKey.value) return "loading";
  if (timedOut.value) return "slow";
  if (search.state.value === "failed") return "failed";
  if (search.state.value !== "ready") return "loading";
  if (search.partial.value && cutMs.value === null) return "failed";
  // The range limit is shorter than the look back, so no check could be read in full.
  if (cutMs.value !== null && !props.realTime && !result.value.checks.length) return "failed";
  return "ready";
});

// A query range limit on the stream makes the server read only the newest part of the day.
const cutMs = computed(() =>
  search.cutStartUs.value === null ? null : search.cutStartUs.value / 1000,
);
const result = computed(() =>
  backtestWindows(search.hits.value, {
    startMs,
    readFromMs: cutMs.value ?? undefined,
    hours: HOURS,
    period: props.period,
    frequency: frequency.value,
    silence: Number(props.triggerCondition?.silence) || 0,
    checkTimesMs: checkTimesMs.value,
    operator: props.operator,
    threshold: props.threshold,
    warning: warningTyped.value === null ? null : Number(warningTyped.value),
    notifyOnWarning: props.triggerCondition?.notify_on_warning !== false,
    mustLast: props.mustLast,
    keepFiringFor: props.keepFiringFor,
  }),
);
// A real-time day as this row's own scan counted it.
const ownDay = computed(() => realtimeDay(search.hits.value, { startMs, hours: HOURS }));

// The minutes the verdict covers when that is less than the day; null for the whole day.
const coveredMinutes = computed<number | null>(() => {
  if (serverDay.value) return serverDay.value.testedMinutes;
  if (cutMs.value === null) return null;
  const endMs = startMs + DAY_MS;
  const [first, second] = result.value.checks;
  const minutes = props.realTime
    ? (endMs - cutMs.value) / 60_000
    : first
      ? (endMs - first.atMs) / 60_000 +
        (second ? (second.atMs - first.atMs) / 60_000 : props.period)
      : 0;
  return minutes < HOURS * 60 ? Math.round(minutes) : null;
});
const span = computed(() =>
  coveredMinutes.value === null ? null : spanWords(coveredMinutes.value, t),
);

// The smallest gap stands in for "one check" of an irregular cron.
const frequencyMinutes = computed(() => {
  const tested = server.value?.checks.map((check) => check.time / 1000) ?? [];
  const times = tested.length > 1 ? tested : checkTimesMs.value;
  if (!times) return frequency.value;
  const gaps = times.slice(1).map((at, i) => (at - times[i]) / 60_000);
  return gaps.length ? Math.round(Math.min(...gaps)) : 24 * 60;
});

watchEffect(() => {
  if (!signal || inPanel.value) return;
  // Once Test it has answered, its checks are the day, so a replay never contradicts it.
  const r = serverDay.value ?? result.value;
  // Step 3 words these counts as the last 24 hours, so a shorter day gives none.
  signal.value =
    (sql.value || server.value) &&
    status.value === "ready" &&
    !props.realTime &&
    !failedDay.value &&
    span.value === null
      ? {
          checks: r.total,
          alerts: r.alerts,
          singleCheckSpikes: r.singleCheckSpikes,
          refires: r.refires,
          frequencyMinutes: frequencyMinutes.value,
        }
      : null;
});

// Test it states a real-time day from these counts, so its numbers and this row's are one.
watchEffect(() => {
  if (!testRun || inPanel.value || !props.realTime) return;
  const ready = status.value === "ready" && !!sql.value && span.value === null;
  const own = ready ? ownDay.value : null;
  testRun.eventDay.value = own ? { events: own.events, windows: own.windows, startMs } : null;
});

// Without a WHERE, an empty day means the stream itself was quiet, not the filters.
const filtered = computed(() => /\bWHERE\b/i.test(props.query));

// The server and the replay give the same three counts; only the source differs.
const counts = computed(() => serverDay.value ?? result.value);
const silence = computed(() => Number(props.triggerCondition?.silence) || 0);
const volume = computed(() => {
  // A scheduled day holds at most one check a minute, so it is never past the noisy bar.
  if (!props.realTime || span.value !== null) return null;
  return dailyVolume(ownDay.value, silence.value);
});
// The verdict states the exact count; the "About" line rounds it.
const exactRealtime = computed(() => {
  const own = ownDay.value;
  const tested = testRun?.fresh.value;
  // The panel states Test it's number, so the row beside it states the same one.
  if (tested?.is_real_time && span.value === null) {
    const { notifications, lastMs } = realtimeVolume(tested, silence.value, own);
    return { count: notifications, lastMs };
  }
  return realtimeNotifications(own.windows, silence.value);
});
const plural = (key: "matchingEvents" | "notifications", count: number) =>
  t(`alerts.sections.backtest.${key}`, { count: formatNumber(count) }, count);
// A real-time day is its events and the notifications the wait lets through.
const volumeText = computed(() => {
  const v = volume.value;
  if (!v) return null;
  return t("alerts.sections.backtest.realtimeWait", {
    events: plural("matchingEvents", v.count),
    wait: realtimeWaitWords(silence.value, t),
    notifications: plural("notifications", v.notifications),
  });
});
const formContext = inject(ALERT_FORM_CONTEXT_KEY, null);
const waitAction = computed(() =>
  formContext && volume.value
    ? t(
        silence.value > 0
          ? "alerts.sections.backtest.changeWait"
          : "alerts.sections.backtest.addWait",
      )
    : null,
);
// A noisy day puts its fix on the verdict line, so the folded strip still says what to do.
const waitInline = computed(() => !!waitAction.value);
// Firing on more than half the checks reads as noise, whatever the wait lets through.
const tooNoisy = computed(
  () => !props.realTime && counts.value.total > 0 && counts.value.fired > counts.value.total / 2,
);
const openWait = () =>
  formContext?.openSetting
    ? formContext.openSetting("cooldown")
    : formContext?.goToSection("notify");

const hintKey = computed(() => {
  if (props.realTime) return null;
  // A value or PromQL alert compares with its own operator, not the count gate's.
  const operator = server.value?.checks[0]?.operator ?? props.operator;
  return backtestHintKey(counts.value.alerts, counts.value.total, operator, {
    events: counts.value.events,
    filtered: filtered.value,
    pending: counts.value.pending,
    compares: props.compares,
    baselineEmpty: !!props.baselineEmpty,
    sustained: !!props.sustainedFn,
  });
});
// A day with no events has nothing to test, so the form says that alone, without the empty strip.
const emptyDay = computed(
  () =>
    !inPanel.value &&
    status.value === "ready" &&
    !!hintKey.value &&
    [emptyDayHintKey(true), emptyDayHintKey(false)].includes(hintKey.value),
);
const hint = computed<DayHint | null>(() => {
  const key = hintKey.value;
  if (!key || emptyDay.value || failedDay.value) return null;
  const c = counts.value;
  // Part of a day, or a day that fired without notifying, does not say the threshold kept it quiet.
  if (!c.alerts && (c.fired || span.value !== null || serverDay.value?.errors)) return null;
  // Test it's own lines say it, and the form's Would Have Fired row already offers the Must last action.
  if (inPanel.value && SAID_BY_TEST_IT.includes(key)) return null;
  if (key === "alerts.sections.backtest.neverNoBaseline")
    return { text: t(key, { offset: props.baselineEmpty ?? "" }), action: null };
  if (
    key === "alerts.sections.backtest.noisyCompare" ||
    key === "alerts.sections.backtest.neverCompare"
  )
    return {
      text: t(key),
      action: t("alerts.sections.backtest.changeCompare"),
      target: "add-alert-compare-needs-baseline",
    };
  if (SUSTAINED_KEYS.includes(key))
    return {
      text: t(key, { fn: raw(props.sustainedFn ?? "") }),
      action: t("alerts.sections.backtest.changeThreshold"),
    };
  const mustLast = [
    "alerts.sections.backtest.heldByMustLast",
    "alerts.sections.backtest.noisyMustLast",
    "alerts.sections.backtest.noisyMustLastLower",
  ].includes(key);
  return {
    text: t(key),
    action: mustLast ? t("alerts.sections.backtest.changeMustLast") : null,
    setting: "holdFor",
  };
});
// In the form the advice's action rides on the verdict line and its words open with Show.
const hintInline = computed(() => !inPanel.value && !!hint.value?.action);
const noisyDay = computed(
  () =>
    tooNoisy.value ||
    !!volume.value?.noisy ||
    !!hintKey.value?.startsWith("alerts.sections.backtest.noisy"),
);
// With no 24-hour row in the form, no step 3 card can say it, so the panel offers Keep firing for itself.
const flapHint = computed(() => {
  const refires = serverDay.value?.refires ?? 0;
  if (
    !inPanel.value ||
    props.realTime ||
    signal?.value ||
    !refires ||
    span.value !== null ||
    (props.keepFiringFor ?? 0) > 0
  )
    return null;
  return {
    text: t(
      "alerts.form.suggest.keepFiring",
      { count: formatNumber(refires), minutes: formatNumber(2 * frequencyMinutes.value) },
      refires,
    ),
    action: suggestions ? t("alerts.sections.backtest.changeKeepFiring") : null,
  };
});
// Step 3's own suggestion writes the span this advice names, so both say one value.
const openKeepFiring = () => suggestions?.add("keepFiring");
const openHintTarget = async () => {
  const setting = hint.value?.setting;
  // Must last can be folded under Optional Settings, which only openSetting opens.
  if (setting && formContext?.openSetting) return formContext.openSetting(setting);
  formContext?.goToSection("condition");
  await nextTick();
  const row = document.querySelector<HTMLElement>(`[data-test="${hint.value?.target}"]`);
  if (row) formContext?.reveal(row);
};

interface DayHour {
  /** Checks that fired in the hour; real time: its matching events. */
  count: number;
  /** What a full hour holds: its checks, or the busiest hour's events. */
  capacity: number;
  /** The checked value furthest past the threshold's side, when one was read. */
  value: number | null;
  untested: boolean;
}

// A "below" threshold watches the lowest value; every other operator the highest.
const below = computed(
  () => thresholdSide(server.value?.checks[0]?.operator ?? props.operator) === "below",
);
const hourIndex = (msFromStart: number) =>
  Math.min(HOURS - 1, Math.max(0, Math.floor(msFromStart / HOUR_MS)));

// The day by the hour, plus the last notification and the day's extreme value, from the server or the replay.
const day = computed(() => {
  const hours: DayHour[] = Array.from({ length: HOURS }, () => ({
    count: 0,
    capacity: 0,
    value: null,
    untested: false,
  }));
  const extreme = (a: number | null, b: number) =>
    a === null ? b : below.value ? Math.min(a, b) : Math.max(a, b);
  let lastMs: number | null = null;
  const untested =
    coveredMinutes.value === null ? 0 : Math.floor(HOURS - coveredMinutes.value / 60);
  // A real-time day or a many-series check has no single value to set against the threshold.
  let showsValues = !props.realTime;
  let threshold: number | null = props.threshold;
  const r = server.value;
  if (r && serverDay.value) {
    serverDay.value.hourTallies.forEach((tally, i) => {
      hours[i] = {
        count: r.is_real_time ? (serverDay.value!.hours[i] ? tally.events : 0) : tally.fired,
        capacity: tally.checks,
        value: tally.peak,
        untested: tally.checks > 0 && tally.failed === tally.checks,
      };
    });
    const lastSent = r.summary.notified_at.at(-1);
    lastMs = lastSent === undefined ? null : lastSent / 1000;
    showsValues = !r.is_real_time && !r.checks.some((c) => c.groups_total > 1);
    threshold = r.checks.find((c) => c.threshold !== null)?.threshold ?? null;
  } else if (props.realTime) {
    ownDay.value.perHour.forEach((events, i) => (hours[i].count = events));
    lastMs = exactRealtime.value.lastMs;
  } else {
    for (const check of result.value.checks) {
      const hour = hours[hourIndex(check.atMs - startMs)];
      hour.capacity += 1;
      hour.count += check.fired ? 1 : 0;
      hour.value = extreme(hour.value, check.value);
    }
    lastMs = result.value.lastAlertMs;
  }
  for (let i = 0; i < untested; i++) hours[i].untested = true;
  // Real time has no checks, so its busiest hour is the full mark.
  if (props.realTime || r?.is_real_time) {
    const busiest = Math.max(0, ...hours.map((h) => h.count));
    hours.forEach((h) => (h.capacity = busiest));
  }
  const peak = hours.reduce<number | null>(
    (p, h) => (h.value === null ? p : extreme(p, h.value)),
    null,
  );
  return { hours, lastMs, peak, threshold: showsValues ? threshold : null };
});

const timeText = (ms: number) => checkTimeText(ms * 1000, store.state.timezone, Date.now());
// A count that stopped at the server's cap is only a floor.
const peakText = (value: number) => {
  const text = testValueText(value, props.unit, t);
  return server.value?.checks.some((c) => c.value_is_lower_bound && c.value === value)
    ? t("alerts.verdict.atLeast", { value: text })
    : text;
};
const valueClause = computed(() => {
  const { peak, threshold } = day.value;
  if (peak === null || threshold === null) return null;
  const check = server.value?.checks[0];
  const warning = check ? check.warning_threshold : warningTyped.value;
  // A day that never reached the main limit is judged by the Warning one, which comes first.
  const judged =
    warning !== null && !crossesLimit(check?.operator ?? props.operator, peak, threshold)
      ? raw(`${formatNumber(warning)}, ${t("alerts.previewEvaluation.levelWarning")}`)
      : testValueText(threshold, props.unit, t);
  return t(
    below.value
      ? "alerts.sections.backtest.verdictLowest"
      : "alerts.sections.backtest.verdictHighest",
    { peak: peakText(peak), threshold: judged },
  );
});
const verdict = computed(() => {
  const c = counts.value;
  if (tooNoisy.value)
    return t("alerts.sections.backtest.verdictNoisy", {
      count: formatNumber(c.fired),
      total: formatNumber(c.total),
    });
  const alerts = props.realTime ? exactRealtime.value.count : c.alerts;
  const lastMs = day.value.lastMs;
  if (alerts > 0 && lastMs !== null)
    return t(
      span.value === null
        ? "alerts.sections.backtest.verdictSome"
        : "alerts.sections.backtest.verdictSomeSpan",
      { count: formatNumber(alerts), time: timeText(lastMs), span: span.value ?? "" },
      alerts,
    );
  if (!props.realTime && c.fired > 0)
    return t("alerts.testRun.firedNoNotification", {
      span: span.value ?? spanWords(HOURS * 60, t),
      fired: formatNumber(c.fired),
      checks: formatNumber(c.total),
    });
  return span.value === null
    ? t("alerts.sections.backtest.verdictNone")
    : t("alerts.testRun.neverFiredSpan", { span: span.value });
});

// A bar shades by how much of its hour fired: none, up to a third, up to two thirds, more.
const SHADE_CLASSES = ["bg-surface-subtle", "bg-accent/30", "bg-accent/60", "bg-accent"];
const hourShade = (hour: DayHour) => {
  // A dashed hour was never read, so it cannot pass for a quiet one.
  if (status.value !== "ready" || hour.untested)
    return "border-border-default border border-dashed";
  if (hour.count <= 0) return SHADE_CLASSES[0];
  const share = hour.capacity > 0 ? hour.count / hour.capacity : 1;
  return SHADE_CLASSES[share <= 1 / 3 ? 1 : share <= 2 / 3 ? 2 : 3];
};
// An hour's firing checks, or its matching events in real time; neither is the number of alerts sent.
const hourCountText = (count: number) => {
  if (!props.realTime && !server.value?.is_real_time)
    return t("alerts.sections.backtest.hourFired", { count: formatNumber(count) }, count);
  const atLeast = count > 0 && !!server.value?.checks.some((c) => c.value_is_lower_bound);
  const shown = formatNumber(count);
  return t(
    "alerts.sections.backtest.matchingEvents",
    { count: atLeast ? t("alerts.verdict.atLeast", { value: shown }) : shown },
    count,
  );
};
// Each hour says when it is, how often it fired, and its extreme value.
const hourTip = (index: number) => {
  const hour = day.value.hours[index];
  const dayStartMs = server.value ? server.value.end / 1000 - DAY_MS : startMs;
  const from = dayStartMs + index * HOUR_MS;
  const span = { from: timeText(from), to: timeText(from + HOUR_MS) };
  if (hour.untested) return t("alerts.sections.backtest.hourUntested", span);
  const alerts = hourCountText(hour.count);
  if (hour.value === null || day.value.threshold === null)
    return t("alerts.sections.backtest.hourTip", { ...span, alerts });
  return t(
    below.value ? "alerts.sections.backtest.hourTipLowest" : "alerts.sections.backtest.hourTipPeak",
    { ...span, alerts, value: peakText(hour.value) },
  );
};
</script>

<template>
  <component
    :is="inPanel ? 'div' : OSettingRow"
    v-if="inPanel ? server : sql || server"
    ref="rowRef"
    v-bind="inPanel ? {} : { label: t('alerts.sections.backtest.label'), fill: true, wide: true }"
    :data-test="inPanel ? 'alert-test-run-day' : 'add-alert-backtest'"
  >
    <p
      v-if="status !== 'ready'"
      class="text-text-secondary m-0 min-h-8.5 pt-[0.4375rem] text-sm"
      data-test="add-alert-backtest-status"
    >
      <OSpinner
        v-if="status === 'loading'"
        size="xs"
        class="me-1.5 align-text-bottom"
        data-test="add-alert-backtest-spinner"
      />
      {{
        status === "fixLimit"
          ? t("alerts.sections.condition.fixLimit")
          : status === "slow"
            ? t("alerts.sections.backtest.slow")
            : status === "failed"
              ? t("alerts.sections.backtest.failed")
              : t("alerts.sections.backtest.loading")
      }}
      <OButton
        v-if="status === 'slow' || status === 'failed'"
        variant="link"
        data-test="add-alert-backtest-retry"
        @click="start"
      >
        {{ t("common.retry") }}
      </OButton>
    </p>
    <p
      v-else-if="!inPanel"
      class="m-0 min-h-8.5 pt-[0.4375rem] text-sm"
      :class="noisyDay ? 'text-status-warning-text' : 'text-text-body'"
      data-test="add-alert-backtest-result"
    >
      <span
        v-if="failedDay"
        class="text-status-error-text"
        data-test="add-alert-backtest-result-text"
      >
        {{ failedDay }}
      </span>
      <span
        v-else-if="emptyDay"
        class="text-text-secondary"
        data-test="add-alert-backtest-result-text"
      >
        {{
          span
            ? t("alertStarter.dayTest.nothingMatchedSpan", { span })
            : t(
                filtered
                  ? "alerts.sections.backtest.emptyFiltered"
                  : "alerts.sections.backtest.emptyStream",
              )
        }}
      </span>
      <span
        v-else-if="partFailed"
        class="text-status-warning-text"
        data-test="add-alert-backtest-result-text"
      >
        {{ partFailed }}
      </span>
      <span v-else data-test="add-alert-backtest-result-text">
        {{ verdict }} {{ valueClause }}
      </span>
      <span
        v-if="server"
        class="text-text-secondary ms-1 text-xs"
        data-test="add-alert-backtest-source"
      >
        {{ t("alerts.sections.backtest.fromTestIt") }}
      </span>
      <OButton
        v-if="waitInline"
        variant="link"
        class="ms-1"
        data-test="add-alert-backtest-wait-action"
        @click="openWait"
      >
        {{ waitAction }}
      </OButton>
      <OButton
        v-if="hintInline"
        variant="link"
        class="ms-1"
        data-test="add-alert-backtest-hint-action"
        @click="openHintTarget"
      >
        {{ hint?.action }}
      </OButton>
    </p>
    <!-- The strip shows in every state, so the row keeps its height when the answer lands. -->
    <template v-if="status !== 'fixLimit' && !emptyDay && !failedDay">
      <div class="grid grid-cols-24 gap-0.5" :class="inPanel ? '' : 'mt-2'" aria-hidden="true">
        <template v-if="status === 'loading'">
          <OSkeleton
            v-for="index in HOURS"
            :key="index"
            class="h-4"
            data-test="add-alert-backtest-hour-loading"
          />
        </template>
        <span
          v-for="(hour, index) in status === 'loading' ? [] : day.hours"
          :key="index"
          class="rounded-default h-4"
          :class="hourShade(hour)"
          :data-test="
            status === 'ready' && hour.count > 0
              ? 'add-alert-backtest-hour-fired'
              : 'add-alert-backtest-hour'
          "
        >
          <OTooltip v-if="status === 'ready'" :content="hourTip(index)" />
        </span>
      </div>
      <div class="text-text-secondary mt-1 flex justify-between text-xs">
        <span>{{ t("alerts.sections.backtest.dayAgo") }}</span>
        <span>{{ t("alerts.sections.backtest.lastHour") }}</span>
      </div>
    </template>
    <template v-if="status === 'ready'">
      <AlertLinkNote
        v-if="!inPanel && !emptyDay && volumeText"
        class="mt-2"
        :text="volumeText"
        data-test="add-alert-backtest-volume"
      />
      <AlertLinkNote
        v-if="hint && !hintInline"
        class="mt-2"
        :text="hint.text"
        :action="hint.action"
        data-test="add-alert-backtest-hint"
        @action="openHintTarget"
      />
      <AlertLinkNote
        v-if="flapHint"
        class="mt-2"
        :text="flapHint.text"
        :action="flapHint.action"
        data-test="add-alert-backtest-flap"
        @action="openKeepFiring"
      />
    </template>
  </component>
</template>
