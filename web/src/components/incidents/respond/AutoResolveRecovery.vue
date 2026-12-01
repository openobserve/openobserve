<template>
  <div class="text-text-secondary mb-2 flex flex-col gap-1 text-xs">
    <div class="flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <OIcon name="auto-awesome" size="xs" />
      <span class="text-text-heading font-medium wrap-anywhere">
        {{ t("alerts.incidents.v2.autoresolve.fix", { summary: fix.data.summary }) }}
      </span>
      <RouterLink
        v-if="runId"
        v-slot="{ href, navigate }"
        :to="autoResolveRunRoute(org, runId)"
        custom
      >
        <OButton :href="href" as="a" variant="link" size="xs" @click="navigate">
          {{ t("alerts.incidents.v2.autoresolve.title") }}
        </OButton>
      </RouterLink>
      <span v-else>{{ t("alerts.incidents.v2.autoresolve.title") }}</span>
      <span>{{
        t("alerts.incidents.v2.autoresolve.approvedBy", {
          name: approvedBy,
          time: respondTime(appliedAt, timezone),
        })
      }}</span>
      <OTag
        v-if="verdictLabel"
        type="incidentAutoResolveVerdict"
        :value="verdict"
        :label="verdictLabel"
        size="xs"
      />
      <span v-if="agentVerdict">
        {{
          t("alerts.incidents.v2.autoresolve.agentCheck", {
            verdict: t(`alerts.incidents.v2.autoresolve.verdict.${agentVerdict}`),
          })
        }}
      </span>
    </div>
    <p v-if="heldWatchPair">{{ heldWatchPair }}</p>
    <p v-if="historyLine">{{ historyLine }}</p>
    <div v-if="fix.data.omitted_signals?.length">
      <p class="text-text-heading font-medium">
        {{ t("alerts.incidents.v2.autoresolve.omittedSignals") }}
      </p>
      <ul>
        <li v-for="signal in fix.data.omitted_signals" :key="signal.alert_id">
          {{
            t("alerts.incidents.v2.autoresolve.omittedSignal", {
              name: signal.name || signal.alert_id,
              reason: t(`alerts.incidents.v2.autoresolve.omission.${signal.reason}`),
            })
          }}
        </li>
      </ul>
    </div>
    <p>{{ t("alerts.incidents.v2.autoresolve.watchCap") }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { RouterLink } from "vue-router";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IncidentEvent, IncidentRecoveryCheck } from "@/services/incidents";
import type { IncidentPlatformVerdict } from "@/ts/interfaces/incidentAutoResolve";
import { useI18nTyped } from "@/types/i18n";
import { incidentEventIs, respondTime } from "@/utils/incidents/respondAdapter";
import { recoveryMeasurement } from "./recoveryState";
import { autoResolveRunRoute } from "./useIncidentAutoResolve";

const props = defineProps<{
  org: string;
  fix: IncidentEvent<"FixApplied">;
  runId?: string;
  approvedBy: string;
  appliedAt: number;
  timezone: string;
  verdict?: IncidentPlatformVerdict | null;
  agentVerdict?: string | null;
  events?: readonly IncidentEvent[];
  checks?: readonly IncidentRecoveryCheck[];
  relapsedAt?: number;
}>();
const { t } = useI18nTyped();
const relapse = computed(() =>
  props.events?.findLast(
    (event): event is IncidentEvent<"RecoveryRelapsed"> =>
      incidentEventIs(event, "RecoveryRelapsed") &&
      event.data.attempt_id === props.fix.data.attempt_id &&
      event.timestamp === props.relapsedAt,
  ),
);
const historyLine = computed(() => {
  const event = relapse.value;
  if (!event) return;
  const time = (timestamp: number) => respondTime(timestamp, props.timezone);
  const earlier = props.events?.filter(
    (item) => item.data?.attempt_id === event.data.attempt_id && item.timestamp < event.timestamp,
  );
  const verified = earlier?.findLast((item) => item.type === "RecoveryVerified");
  const held = earlier?.findLast((item) => item.type === "RecoveryHeld");
  return [
    verified &&
      t("alerts.incidents.v2.autoresolve.verdictAt", {
        verdict: t("alerts.incidents.v2.autoresolve.verdict.verified"),
        time: time(verified.timestamp),
      }),
    held &&
      t("alerts.incidents.v2.autoresolve.verdictAt", {
        verdict: t("alerts.incidents.v2.autoresolve.verdict.held"),
        time: time(held.timestamp),
      }),
    t("alerts.incidents.v2.autoresolve.verdictAt", {
      verdict: t("alerts.incidents.v2.autoresolve.verdict.relapsed"),
      time: time(event.timestamp),
    }),
  ]
    .filter(Boolean)
    .join(" · ");
});
const heldWatchPair = computed(() => {
  const event = relapse.value;
  if (event?.data.phase !== "held_watch" || event.data.generation == null) return;
  const check = props.checks?.find((item) => item.check_id === event.data.check_id);
  const pair = check?.recent_samples
    ?.filter(
      (sample) => sample.generation === event.data.generation && sample.ts <= event.timestamp,
    )
    .slice(-2);
  if (!check || pair?.length !== 2 || check.alert_threshold == null) return;
  const [first, last] = pair;
  if (
    !first?.eligible ||
    !last?.eligible ||
    first.verdict !== "breach" ||
    last.verdict !== "breach" ||
    first.value == null ||
    last.value == null
  )
    return;
  const sample = (time: number, value: number) =>
    t("alerts.incidents.v2.autoresolve.watchSample", {
      time: respondTime(time, props.timezone, "HH:mm:ss"),
      value: recoveryMeasurement(value, check.measure?.unit),
    });
  return t("alerts.incidents.v2.autoresolve.heldWatchPair", {
    first: sample(first.measured_at ?? first.ts, first.value),
    last: sample(last.measured_at ?? last.ts, last.value),
    comparator: t(
      check.comparator === "lt"
        ? "alerts.incidents.recovery.under"
        : "alerts.incidents.recovery.over",
    ),
    threshold: recoveryMeasurement(check.alert_threshold, check.measure?.unit),
  });
});
const verdictLabel = computed(() =>
  props.verdict
    ? t("alerts.incidents.v2.autoresolve.incidentCheck", {
        verdict: t(`alerts.incidents.v2.autoresolve.verdict.${props.verdict}`),
      })
    : undefined,
);
</script>
