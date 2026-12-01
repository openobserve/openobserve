<template>
  <div
    ref="card"
    data-test="incident-recovery-card"
    :data-respond-panel="activeCheck ? undefined : 'recovery'"
    class="min-w-0 tabular-nums"
  >
    <AutoResolveRecovery
      v-if="!accessDenied && autoresolveFix && !activeCheck"
      :org="org"
      :fix="autoresolveFix"
      :run-id="autoResolveRunId"
      :approved-by="autoResolveApprover"
      :applied-at="autoResolveApprovedAt"
      :timezone="timezone"
      :verdict="autoresolveVerdict"
      :agent-verdict="agentVerdict"
      :events="events"
      :checks="checks?.checks"
      :relapsed-at="relapsedAt"
    />
    <div
      v-if="accessDenied"
      data-test="incident-recovery-state"
      class="border-border-subtle text-text-secondary rounded-surface border p-3 text-xs"
      role="status"
    >
      {{ t("alerts.incidents.recovery.hidden") }}
    </div>
    <RespondCardState
      v-else-if="!activeCheck"
      :loading="loading"
      :error="error"
      skeleton-class="h-40"
      @retry="emit('retry')"
    >
      <div
        class="border-border-subtle text-text-secondary rounded-surface flex min-h-9.5 flex-wrap items-center gap-x-2 border px-3 text-xs"
      >
        <span class="flex min-w-0 items-center gap-1 font-medium">
          <OIcon name="stacked-line-chart" size="xs" />
          <span v-if="preview?.state === 'ready'">{{ t("alerts.incidents.recovery.title") }}</span>
        </span>
        <i18n-t
          v-if="budgetLabel && mergeAvailable"
          keypath="alerts.incidents.recovery.watchLimitMerge"
          tag="span"
          scope="global"
          data-test="incident-recovery-state"
        >
          <template #limit>{{ budgetLabel }}</template>
          <template #merge>
            <OButton
              variant="link"
              size="xs"
              :class="{ 'min-h-11': phone }"
              data-test="incident-recovery-merge"
              @click="emit('merge')"
            >
              {{ t("alerts.incidents.recovery.merge") }}
            </OButton>
          </template>
        </i18n-t>
        <span v-else data-test="incident-recovery-state">{{ footer }}</span>
        <OButton
          v-if="editable && preview?.state === 'ready' && !incident.fix_attempt_id"
          variant="link"
          size="xs"
          :class="{ 'min-h-11': phone }"
          data-test="incident-recovery-edit"
          @click="emit('edit-default')"
        >
          {{ t("alerts.incidents.recovery.edit") }}
        </OButton>
        <span v-if="liveText" class="ms-auto">{{ liveText }}</span>
      </div>
    </RespondCardState>
    <IncidentRespondPanel
      v-else
      panel="recovery"
      :layout="panelLayout"
      :timezone="timezone"
      :phone="phone"
      @toggle="toggle"
    >
      <template v-if="tag" #right>
        <OTag
          :label="tag.label"
          :variant="tag.variant"
          :icon="tag.icon"
          shape="rounded"
          size="xs"
        />
      </template>
      <template v-if="tag && phone" #phone-meta>
        <OTag
          :label="tag.label"
          :variant="tag.variant"
          :icon="tag.icon"
          shape="rounded"
          size="xs"
        />
      </template>
      <AutoResolveRecovery
        v-if="autoresolveFix"
        :org="org"
        :fix="autoresolveFix"
        :run-id="autoResolveRunId"
        :approved-by="autoResolveApprover"
        :applied-at="autoResolveApprovedAt"
        :timezone="timezone"
        :verdict="autoresolveVerdict"
        :agent-verdict="agentVerdict"
        :events="events"
        :checks="checks?.checks"
        :relapsed-at="relapsedAt"
      />
      <div v-if="activeCheck.attempt_id">
        <div class="flex items-start gap-2 text-xs" :class="{ 'flex-col gap-0': phone }">
          <p class="text-text-secondary flex-1 wrap-anywhere">
            <span class="text-text-heading font-medium">{{ signal }}</span>
            <template v-if="condition"> · {{ condition }}</template>
          </p>
          <OButton
            v-if="canEdit(activeCheck)"
            :size="phone ? 'icon-md' : 'icon-xs-sq'"
            :class="{ 'size-11!': phone }"
            variant="ghost"
            icon-left="edit"
            :aria-label="t('alerts.incidents.recovery.editCondition')"
            data-test="incident-recovery-edit"
            @click="editCondition()"
          />
        </div>
        <div class="mt-1 flex flex-wrap items-baseline gap-x-2 text-xs">
          <strong v-if="value !== undefined" class="text-text-heading text-xl font-semibold">
            {{ value }}
          </strong>
          <strong
            v-else-if="state === 'no_data'"
            class="text-badge-warning-soft-text text-xl font-semibold"
          >
            {{ t("alerts.incidents.recovery.noDataTag") }}
          </strong>
          <span v-if="state === 'no_data' && latestAt" class="text-text-secondary">
            {{ t("alerts.incidents.recovery.noRows", { time: time(latestAt) }) }}
          </span>
          <span v-else-if="typeof activeCheck.baseline === 'number'" class="text-text-secondary">
            {{
              t("alerts.incidents.recovery.normal", { value: measurement(activeCheck.baseline) })
            }}
          </span>
        </div>
        <RecoveryChart
          v-if="
            !isRespondLine(panelLayout.state) &&
            (impact?.series?.length ||
              activeCheck.recent_samples?.some(({ value }) => value !== null) ||
              activeCheck.pre_fix_samples?.some(({ value }) => value !== null))
          "
          :check="activeCheck"
          :events="events ?? []"
          :fix-at="incident.fix_applied_at"
          :impact="impact"
          :impact-start="impactStart"
          :label="chartLabel"
          :timezone="timezone"
          :phone="phone"
          :failed="urgent"
        />
        <p v-if="latestAt" class="text-text-secondary mt-1 text-xs">
          {{
            t("alerts.incidents.recovery.latest", {
              time: respondTime(latestAt, timezone, "HH:mm:ss"),
              age: recoveryDuration(t, Math.max(0, Math.floor((now - latestAt / 1_000) / 1_000))),
            })
          }}
        </p>
      </div>
      <p v-else-if="!activeCheck.denied_streams?.length" class="text-text-secondary text-xs">
        {{
          hiddenStream
            ? t("alerts.incidents.v2.respond.hidden", { stream: hiddenStream })
            : t("alerts.incidents.recovery.hidden")
        }}
      </p>
      <p data-test="incident-recovery-state" class="mt-1 text-xs font-medium" :class="stateTone">
        {{ stateLine }}
      </p>
      <div v-if="scopes.length > 1" class="border-border-subtle mt-2 border-t pt-2 text-xs">
        <p class="text-text-heading font-medium">
          {{
            t("alerts.incidents.recovery.scopes", {
              recovered: recoveredScopes,
              total: scopes.length,
            })
          }}
        </p>
        <ul class="mt-1 flex flex-col gap-1">
          <li
            v-for="scope in scopes"
            :key="scope.check.check_id"
            class="text-text-secondary flex flex-wrap items-center gap-x-2"
          >
            <span>{{ scope.name }} · {{ scope.words }}</span>
            <OButton
              v-if="scope.check !== activeCheck && canEdit(scope.check)"
              variant="ghost"
              :size="phone ? 'icon-md' : 'icon-xs-sq'"
              :class="{ 'size-11!': phone }"
              icon-left="edit"
              :aria-label="t('alerts.incidents.recovery.editScope', { scope: scope.name })"
              @click="editCondition(scope.check.check_id)"
            />
          </li>
        </ul>
      </div>
      <RecoveryConditionEditor
        v-if="editingCheck"
        :key="editingCheck.check_id"
        class="border-border-subtle mt-2 border-t pt-2"
        :org="org"
        :incident-id="incident.id"
        :check="editingCheck"
        :phone="phone"
        @close="closeEditor"
        @changed="changed"
      />
      <p v-if="liveText" class="text-text-secondary mt-1 text-xs">{{ liveText }}</p>
    </IncidentRespondPanel>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, useTemplateRef } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import type {
  IncidentBrief,
  Incident,
  IncidentDefaultRecoveryCondition,
  IncidentEvent,
  IncidentRecoveryCheck,
  IncidentRecoveryChecks,
} from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import type { IncidentLive } from "@/utils/incidents/incidentUnfold";
import {
  canEditRecoveryCheck,
  currentRecoveryChecks,
  readWatchBudget,
  watchBudgetLabel,
} from "@/utils/incidents/recordRecovery";
import { incidentEventIs, respondTime } from "@/utils/incidents/respondAdapter";
import { isRespondLine, respondMessage } from "@/utils/incidents/respondRules";
import type { RespondPanelLayout } from "@/utils/incidents/respondRules.types";
import IncidentRespondPanel from "../IncidentRespondPanel.vue";
import type { AutoResolveRun } from "@/services/autoresolve";
import type { IncidentPlatformVerdict } from "@/ts/interfaces/incidentAutoResolve";
import AutoResolveRecovery from "./AutoResolveRecovery.vue";
import RespondCardState from "./RespondCardState.vue";
import {
  latestRecoverySample,
  recoveryCheckState,
  recoveryConditionText,
  recoveryDirection,
  recoveryDuration,
  recoveryHiddenStreams,
  recoveryMeasurement,
  recoverySampleCadence,
  recoveryStateLine,
} from "./recoveryState";

const RecoveryChart = defineAsyncComponent(() => import("./RecoveryChart.vue"));
const RecoveryConditionEditor = defineAsyncComponent(() => import("./RecoveryConditionEditor.vue"));

const props = defineProps<{
  org: string;
  incident: Incident;
  layout: RespondPanelLayout;
  checks?: IncidentRecoveryChecks;
  impact?: IncidentBrief["impact"];
  impactStart?: number;
  accessDenied?: boolean;
  preview?: IncidentDefaultRecoveryCondition;
  events?: readonly IncidentEvent[];
  live?: IncidentLive | null;
  timezone: string;
  now: number;
  relapsedAt?: number;
  worseAt?: number;
  autoresolveFix?: IncidentEvent<"FixApplied">;
  autoresolveRun?: AutoResolveRun;
  autoresolveVerdict?: IncidentPlatformVerdict | null;
  nameOf?: (email: string) => string;
  hiddenStream?: string;
  editable?: boolean;
  mergeAvailable?: boolean;
  phone?: boolean;
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{ toggle: []; "edit-default": []; retry: []; changed: []; merge: [] }>();
const { t } = useI18nTyped();

const card = useTemplateRef("card");
const checkRows = computed(() =>
  currentRecoveryChecks(props.incident, props.checks?.checks ?? [], props.relapsedAt),
);
const displayRows = computed(() => {
  const current = checkRows.value.filter((check) => check.state !== "cancelled");
  return current.length ? current : checkRows.value;
});
const warningStates = new Set(["no_data", "low_traffic", "denied", "unverified", "expired"]);
const activeCheck = computed(
  () =>
    displayRows.value.find((check) => warningStates.has(recoveryCheckState(check))) ??
    displayRows.value[0],
);
const state = computed(() => activeCheck.value && recoveryCheckState(activeCheck.value));
const time = (at: number) => respondTime(at, props.timezone);
const signal = computed(() => {
  const check = activeCheck.value;
  const source = props.preview?.signal;
  if (source?.name && source.ref === check?.source_ref) return source.name;
  return t(`alerts.incidents.recovery.source.${check?.source ?? "query"}`);
});
const latestSample = computed(() => {
  const check = activeCheck.value;
  return check?.recent_samples?.findLast(
    (sample) => sample.value !== null && sample.generation === check.generation,
  );
});
const latestAt = computed(() => latestSample.value?.measured_at ?? latestSample.value?.ts);
const measurement = (value: number) => recoveryMeasurement(value, activeCheck.value?.measure?.unit);
const value = computed(() => {
  const check = activeCheck.value;
  if (!check || state.value === "no_data") return;
  const measured = latestRecoverySample(check)?.value ?? check.last_value;
  return typeof measured === "number" ? measurement(measured) : undefined;
});
const condition = computed(() => {
  const check = activeCheck.value;
  if (check?.recover_threshold === undefined || check.alert_threshold === undefined) return;
  return t("alerts.incidents.recovery.liveCondition", {
    comparator: recoveryDirection(t, check.comparator),
    recover: measurement(check.recover_threshold),
    relapse: measurement(check.alert_threshold),
    relapseComparator: t(
      check.comparator === "lt"
        ? "alerts.incidents.recovery.under"
        : "alerts.incidents.recovery.over",
    ),
    duration: recoveryDuration(t, check.pass_window_secs ?? 0),
  });
});
const liveText = computed(() => {
  const live = props.live;
  if (!live || live.unknown === live.total) return undefined;
  if (!props.incident.fix_attempt_id || live.unknown) {
    return t("alerts.incidents.recovery.alertsFiring", { firing: live.firing, total: live.total });
  }
  return t("alerts.incidents.recovery.alertsRecovered", { quiet: live.quiet, total: live.total });
});
const budgetLabel = computed(() => {
  const { fix_attempt_id: attempt, phase } = props.incident;
  if (!attempt || (phase !== "open" && phase !== "mitigated")) return undefined;
  const event = props.events?.findLast(
    (event) =>
      event.type === "FixApplied" &&
      event.data?.attempt_id === attempt &&
      event.data.watch_refused === "budget",
  );
  return event?.data ? watchBudgetLabel(t, readWatchBudget(event.data)) : undefined;
});
const footer = computed(() => {
  if (budgetLabel.value)
    return t("alerts.incidents.recovery.watchLimit", { limit: budgetLabel.value });
  if (props.incident.fix_attempt_id && props.incident.phase !== "resolved") {
    return t("alerts.incidents.recovery.noWatch");
  }
  if (props.incident.phase === "resolved") return t("alerts.incidents.recovery.notVerified");
  return recoveryConditionText(t, props.preview);
});
const matchingRun = computed(() => {
  const provenance = props.autoresolveFix?.data.provenance;
  return provenance && provenance.run_id === props.autoresolveRun?.id
    ? props.autoresolveRun
    : undefined;
});
const autoResolveRunId = computed(() => props.autoresolveFix?.data.provenance?.run_id);
const autoResolveApprover = computed(() => {
  const fix = props.autoresolveFix;
  if (!fix) return "";
  const actor =
    fix.data.attempt_id === props.incident.fix_attempt_id
      ? (props.incident.fix_applied_by ?? fix.data.actor)
      : fix.data.actor;
  return props.nameOf?.(actor) ?? actor;
});
const autoResolveApprovedAt = computed(() => {
  const fix = props.autoresolveFix;
  const provenance = fix?.data.provenance;
  const approval = props.events?.findLast(
    (event) =>
      incidentEventIs(event, "AutoResolveApproved") &&
      event.data.run_id === provenance?.run_id &&
      event.data.revision === provenance?.revision &&
      event.data.option_id === provenance?.option_id,
  );
  return approval?.timestamp ?? props.incident.fix_applied_at ?? fix?.timestamp ?? 0;
});
const agentVerdict = computed(() => {
  const run = matchingRun.value;
  const provenance = props.autoresolveFix?.data.provenance;
  if (!run || !provenance) return;
  return (
    run.plan_history?.find(({ revision }) => revision === provenance.revision)?.attempt?.verdict ??
    (run.revision === provenance.revision ? (run.agent_verdict ?? run.outcome?.verdict) : undefined)
  );
});
const stateLine = computed(() => {
  const check = activeCheck.value;
  if (!check) return footer.value;
  if (
    props.autoresolveFix &&
    props.relapsedAt != null &&
    check.state === "checking" &&
    !recoveryHiddenStreams(t, check)
  ) {
    return t("alerts.incidents.v2.autoresolve.relapsedChecking", { time: time(props.relapsedAt) });
  }
  if (props.worseAt != null && props.relapsedAt == null) {
    return t("alerts.incidents.v2.autoresolve.worseAt", { time: time(props.worseAt) });
  }
  return recoveryStateLine(t, check, {
    now: props.now,
    timezone: props.timezone,
    dueAt: props.checks?.due_at,
    failedAt: props.incident.not_recovering_at ?? undefined,
    relapsedAt: props.relapsedAt,
  });
});
const urgent = computed(
  () =>
    props.relapsedAt !== undefined ||
    props.worseAt !== undefined ||
    typeof props.incident.not_recovering_at === "number",
);
const warning = computed(() => warningStates.has(state.value ?? ""));
const watching = computed(() => state.value === "checking" && !urgent.value);
const verified = computed(() => state.value === "soaking" || state.value === "held");
const tag = computed(() => {
  if (!activeCheck.value?.attempt_id || urgent.value) return;
  if (watching.value) {
    return {
      variant: "blue-soft" as const,
      icon: "sync",
      label: t("alerts.incidents.recovery.watching", {
        time: time(activeCheck.value.timestamps.trigger_at),
      }),
    };
  }
  if (verified.value && activeCheck.value.timestamps.verified_at !== null) {
    return {
      variant: "success-soft" as const,
      icon: "check",
      label: t("alerts.incidents.recovery.verifiedAt", {
        time: time(activeCheck.value.timestamps.verified_at),
      }),
    };
  }
  if (state.value === "no_data" || state.value === "low_traffic") {
    return {
      variant: "warning-soft" as const,
      icon: "warning",
      label: t(
        state.value === "no_data"
          ? "alerts.incidents.recovery.noDataTag"
          : "alerts.incidents.recovery.lowTag",
      ),
    };
  }
  return undefined;
});
const stateTone = computed(() => {
  if (urgent.value) return "text-badge-error-soft-text";
  if (warning.value) return "text-badge-warning-soft-text";
  return "text-text-heading";
});
const chartLabel = computed(() => {
  const reading = value.value ?? t("alerts.incidents.recovery.noDataTag");
  return t("alerts.incidents.recovery.chartLabel", {
    signal: signal.value,
    condition: condition.value ?? "",
    value: reading,
  });
});
const scopes = computed(() =>
  displayRows.value.map((check) => {
    const scope = check.scope;
    const name =
      typeof scope?.region === "string"
        ? scope.region
        : Array.isArray(scope?.rest)
          ? t("alerts.incidents.recovery.rest", { count: scope.rest.length })
          : t("alerts.incidents.recovery.allSources");
    const reading = latestRecoverySample(check);
    const state = recoveryCheckState(check);
    const hidden = recoveryHiddenStreams(t, check);
    const cadence = recoverySampleCadence(t, check);
    let words: string = hidden ?? t(`alerts.incidents.recovery.hiddenState.${state}`);
    if (state !== "no_data" && typeof reading?.value === "number") {
      words = recoveryMeasurement(reading.value, check.measure?.unit);
      if (
        check.recover_threshold !== undefined &&
        (reading.verdict === "breach" || reading.verdict === "not_yet")
      ) {
        words = t("alerts.incidents.recovery.scopeNeeds", {
          value: words,
          comparator: check.comparator === "lt" ? ">" : "<",
          threshold: recoveryMeasurement(check.recover_threshold, check.measure?.unit),
        });
      }
    } else if (state === "held" && cadence && !hidden) {
      return { check, name, words: t("alerts.incidents.recovery.heldCadence", { cadence }) };
    }
    return { check, name, words: cadence ? `${words} · ${cadence}` : words };
  }),
);
const recoveredScopes = computed(
  () =>
    scopes.value.filter(({ check }) => {
      if (check.state === "soaking" || check.state === "held") return true;
      const sample = latestRecoverySample(check);
      const started = check.timestamps.pass_started_at;
      return (
        check.state === "checking" &&
        sample?.eligible &&
        sample.verdict === "pass" &&
        !sample.verification_blocked &&
        started !== null &&
        check.pass_window_secs !== undefined &&
        sample.ts >=
          Math.max(check.timestamps.effect_from_at, started + check.pass_window_secs * 1_000_000)
      );
    }).length,
);

const editId = ref<string>();
const editingCheck = computed(() =>
  displayRows.value.find((check) => check.check_id === editId.value && canEdit(check)),
);
const panelLayout = computed<RespondPanelLayout>(() => {
  const state = props.layout.state;
  const supported = state === "footer" || state === "cut" ? "expanded" : state;
  const summary =
    typeof props.incident.not_recovering_at === "number" &&
    props.relapsedAt === undefined &&
    value.value
      ? t("alerts.incidents.recovery.failedValue", { value: value.value })
      : stateLine.value;
  return {
    ...props.layout,
    state: editingCheck.value ? "expanded" : supported,
    tone: panelTone.value,
    deterioration: undefined,
    summary: respondMessage("summary.value", { params: { value: summary } }),
  };
});
const panelTone = computed<RespondPanelLayout["tone"]>(() => {
  if (urgent.value) return "danger";
  if (warning.value) return "warning";
  if (verified.value) return "success";
  if (watching.value) return "info";
  return undefined;
});
function canEdit(check: IncidentRecoveryCheck) {
  return Boolean(
    props.editable &&
    props.incident.phase !== "resolved" &&
    props.incident.phase !== "merged_away" &&
    canEditRecoveryCheck(check),
  );
}
function editCondition(checkId?: string) {
  const check = checkId
    ? displayRows.value.find((row) => row.check_id === checkId)
    : activeCheck.value;
  if (!check) {
    if (!checkId && props.editable && props.preview?.state === "ready") emit("edit-default");
    return;
  }
  if (!canEdit(check)) return;
  if (isRespondLine(panelLayout.value.state)) emit("toggle");
  editId.value = check.check_id;
}
function closeEditor() {
  editId.value = undefined;
  void nextTick(() => {
    card.value?.querySelector<HTMLElement>('[data-test="incident-recovery-edit"]')?.focus();
  });
}
function changed() {
  closeEditor();
  emit("changed");
}
function toggle() {
  editId.value = undefined;
  emit("toggle");
}
defineExpose({ editCondition });
</script>
