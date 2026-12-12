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

<template>
  <ODrawer
    :open="open"
    size="md"
    :title="t('telemetryAdvisor.effect.title')"
    :sub-title="subTitle"
    data-test="telemetry-advisor-effect-drawer"
    @update:open="emit('update:open', $event)"
  >
    <div class="flex flex-col gap-4">
      <OText v-if="rule.condition_text || rule.field" variant="mono" as="p">{{
        rule.condition_text ?? rule.field
      }}</OText>
      <div
        v-if="view?.fleet"
        class="flex flex-col gap-2"
        data-test="telemetry-advisor-effect-fleet"
      >
        <div class="flex items-center gap-2">
          <OTag variant="default-soft" data-test="telemetry-advisor-effect-fleet-state">{{
            t(`telemetryAdvisor.effect.fleet.${view.fleet.state}`)
          }}</OTag>
          <OText variant="meta">{{
            t("telemetryAdvisor.effect.fleet.where", {
              config: raw(view.fleet.config_id),
              pipeline: raw(view.fleet.pipeline ?? ""),
            })
          }}</OText>
        </div>
        <OText variant="body" as="p">{{ fleetLine }}</OText>
      </div>
      <OBanner v-if="effectQuery.isError.value" variant="error" dense>
        {{ raw(serverMessage(effectQuery.error.value) ?? "") }}
      </OBanner>
      <template v-else-if="!measures" />
      <OBanner v-else-if="failed" variant="error" dense data-test="telemetry-advisor-effect-error">
        {{ raw(before.error.value || after.error.value) }}
      </OBanner>
      <div v-else-if="!effect" class="flex flex-col gap-3">
        <OSkeleton class="rounded-default h-8 w-40" />
        <OSkeleton class="rounded-default h-24 w-full" />
      </div>
      <template v-else>
        <div class="flex items-center gap-2">
          <OTag :variant="stateVariant" data-test="telemetry-advisor-effect-state">{{
            t(`telemetryAdvisor.effect.state.${effect.state}`)
          }}</OTag>
        </div>
        <OText variant="body" as="p">{{ explainLine }}</OText>
        <ul
          v-if="effect.state !== 'incomplete'"
          class="flex list-disc flex-col gap-1 ps-5 text-sm"
          data-test="telemetry-advisor-effect-figures"
        >
          <li>
            {{
              t(`telemetryAdvisor.effect.quantity.${rule.kind}`, {
                before: raw(formatCount(Math.round(effect.beforePerDay))),
                after: raw(formatCount(Math.round(effect.afterPerDay))),
              })
            }}
          </li>
          <li v-if="effect.savedBytesPerDay != null">
            {{
              t("telemetryAdvisor.effect.saved", {
                bytes: raw(formatBytes(effect.savedBytesPerDay)),
              })
            }}
          </li>
          <li v-if="effect.others">
            {{
              t("telemetryAdvisor.effect.others", {
                before: raw(formatCount(Math.round(effect.others.before))),
                after: raw(formatCount(Math.round(effect.others.after))),
              })
            }}
          </li>
        </ul>
        <OBanner
          v-if="effect.others?.dropped"
          variant="warning"
          dense
          data-test="telemetry-advisor-effect-collateral"
        >
          {{ t("telemetryAdvisor.effect.collateral") }}
        </OBanner>
        <OText variant="meta" as="p">{{ periodLine }}</OText>
        <OText variant="meta" as="p">{{ t(`telemetryAdvisor.effect.undo.${rule.path}`) }}</OText>
      </template>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes, formatCount, formatOrgTime } from "@/utils/formatters";
import { serverMessage, type RuleView } from "@/services/telemetry_advisor";
import { advisorRuleEffectQuery } from "@/services/telemetry_advisor.queries";
import { useAdvisorSearch } from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import { bytesPerUnit, effectOf, measured } from "./advisorRule";

const props = defineProps<{ open: boolean; rule: RuleView }>();
const emit = defineEmits<{ "update:open": [boolean] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const before = useAdvisorSearch(() => orgId.value);
const after = useAdvisorSearch(() => orgId.value);

const effectQuery = useQuery(() =>
  Object.assign(advisorRuleEffectQuery(orgId.value, props.rule.id), {
    enabled: !!orgId.value && props.open,
    retry: false,
  }),
);
const view = computed(() => effectQuery.data.value ?? null);
/** A Fleet rule changes nothing until a fleet runs it, so only then is the data compared. */
const measures = computed(() => {
  const state = view.value?.fleet?.state;
  return !state || state === "rolling_out" || state === "rolled_out";
});
const fleetLine = computed(() => {
  const fleet = view.value?.fleet;
  if (!fleet) return raw("");
  return t(`telemetryAdvisor.effect.fleet.explain.${fleet.state}`, {
    version: fleet.version ?? 0,
    time: raw(fleet.started_at ? formatOrgTime(fleet.started_at / 1000) : "—"),
  });
});

watch(
  [view, () => props.open],
  ([next, open]) => {
    if (!next || !open || !measures.value) return;
    const streamType = props.rule.stream_type;
    for (const [search, query] of [
      [before, next.before],
      [after, next.after],
    ] as const) {
      search.run({
        streamType,
        sql: query.sql,
        startTime: query.start_time,
        endTime: query.end_time,
      });
    }
  },
  { immediate: true },
);

const failed = computed(() => before.state.value === "error" || after.state.value === "error");
const effect = computed(() => {
  const next = view.value;
  if (!next || before.state.value !== "done" || after.state.value !== "done") return null;
  return effectOf(
    props.rule.kind,
    measured(before.hits.value, next.before.start_time, next.before.end_time),
    measured(after.hits.value, next.after.start_time, next.after.end_time),
    bytesPerUnit(props.rule.kind, next.stored),
    {
      partial: before.partial.value || after.partial.value,
      rolledOut: next.fleet?.state === "rolled_out",
    },
  );
});

const explainLine = computed(() => {
  const state = effect.value?.state;
  if (!state) return raw("");
  if (state === "too_early" && view.value?.fleet)
    return t("telemetryAdvisor.effect.tooEarlyRollout");
  if (state === "unknown" && props.rule.kind === "stream") {
    return t("telemetryAdvisor.effect.explain.unknownStream");
  }
  return t(`telemetryAdvisor.effect.explain.${state}`);
});

const stateVariant = computed(() => {
  switch (effect.value?.state) {
    case "in_effect":
      return "success-soft" as const;
    case "not_in_effect":
      return "amber-soft" as const;
    default:
      return "default-soft" as const;
  }
});

const subTitle = computed(() => raw(props.rule.stream_name));
const periodLine = computed(() => {
  const next = view.value;
  if (!next) return raw("");
  return t(
    next.fleet ? "telemetryAdvisor.effect.periodRollout" : "telemetryAdvisor.effect.period",
    {
      registered: raw(formatOrgTime(next.before.end_time / 1000)),
      since: raw(formatOrgTime(next.after.start_time / 1000)),
    },
  );
});
</script>
