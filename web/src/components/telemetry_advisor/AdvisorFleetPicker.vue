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
  <section class="flex flex-col gap-2" data-test="telemetry-advisor-fleet">
    <OText v-if="!none" variant="label" as="h4">{{ t("telemetryAdvisor.fleet.title") }}</OText>
    <OSkeleton v-if="targetsQuery.isPending.value" class="rounded-default h-10 w-full" />
    <OText
      v-else-if="targetsQuery.isError.value"
      variant="meta"
      as="p"
      data-test="telemetry-advisor-fleet-error"
    >
      {{ raw(serverMessage(targetsQuery.error.value) ?? "") }}
    </OText>
    <OText
      v-else-if="targets && !targets.available"
      variant="meta"
      as="p"
      data-test="telemetry-advisor-fleet-unavailable"
    >
      {{ raw(targets.reason ?? "") }}
    </OText>
    <OText v-else-if="none" variant="meta" as="p" data-test="telemetry-advisor-fleet-none">
      {{ t("telemetryAdvisor.fleet.none") }}
    </OText>
    <template v-else>
      <OSelect
        v-if="offered.length"
        :model-value="selected"
        :options="offered"
        size="sm"
        clearable
        :placeholder="t('telemetryAdvisor.fleet.pick')"
        data-test="telemetry-advisor-fleet-select"
        @update:model-value="selected = ($event as string) || ''"
      />
      <ul
        v-if="closed.length"
        class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm"
        data-test="telemetry-advisor-fleet-closed"
      >
        <li v-for="line in closed" :key="line">{{ line }}</li>
      </ul>
      <OCheckbox
        v-if="choice && choiceClass === 'unresolved'"
        v-model="confirmed"
        size="sm"
        :label="t('telemetryAdvisor.fleet.confirmUnresolved', { stream: raw(target.stream_name) })"
        data-test="telemetry-advisor-fleet-confirm"
      />
      <OSkeleton v-if="choice && diffQuery.isFetching.value" class="rounded-default h-24 w-full" />
      <OBanner
        v-else-if="diffQuery.isError.value"
        variant="warning"
        dense
        data-test="telemetry-advisor-fleet-diff-error"
      >
        {{ raw(serverMessage(diffQuery.error.value) ?? "") }}
      </OBanner>
      <template v-else-if="diff">
        <OBanner
          v-if="diff.refused"
          variant="info"
          dense
          class="wrap-anywhere"
          data-test="telemetry-advisor-fleet-refused"
        >
          {{ t("telemetryAdvisor.fleet.refused", { reason: raw(diff.refused) }) }}
        </OBanner>
        <template v-else-if="diff.diff">
          <OText variant="meta" as="p">{{
            diff.base === "draft"
              ? t("telemetryAdvisor.fleet.onDraft")
              : t("telemetryAdvisor.fleet.onVersion", { version: diff.token.latest_version })
          }}</OText>
          <OCodeBlock :code="diff.diff" lang="diff" data-test="telemetry-advisor-fleet-diff" />
          <OText variant="meta" as="p">{{ t("telemetryAdvisor.fleet.draftNote") }}</OText>
        </template>
      </template>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OText from "@/lib/core/Typography/OText.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { serverMessage, type FleetChoice, type RuleTarget } from "@/services/telemetry_advisor";
import {
  advisorFleetDiffQuery,
  advisorFleetTargetsQuery,
} from "@/services/telemetry_advisor.queries";
import type { FleetReady } from "./useRuleSave";

const props = defineProps<{
  ruleId: string;
  target: RuleTarget;
  keys: Record<string, string>;
}>();
const ready = defineModel<FleetReady | null>("ready", {
  required: true,
});
/** A configuration is chosen and its diff is still loading, so it is not ready yet. */
const pending = defineModel<boolean>("pending", { default: false });

const { t } = useI18nTyped();
const orgId = useOrgId();
const selected = ref("");
const confirmed = ref(false);

const targetsQuery = useQuery(() =>
  Object.assign(
    advisorFleetTargetsQuery(orgId.value, {
      kind: props.target.kind,
      stream_type: props.target.stream_type,
      stream_name: props.target.stream_name,
      id: props.ruleId,
    }),
    { enabled: !!orgId.value, retry: false },
  ),
);
const targets = computed(() => targetsQuery.data.value ?? null);

const key = (config: string, pipeline: string) => `${config}\u0000${pipeline}`;
const offered = computed(() =>
  (targets.value?.configs ?? []).flatMap((config) =>
    config.targets
      .filter((target) => target.class !== "shared" && !target.has_processor)
      .map((target) => ({
        value: key(config.config_id, target.pipeline),
        label: t("telemetryAdvisor.fleet.option", {
          config: raw(config.config_id),
          pipeline: raw(target.pipeline),
        }),
      })),
  ),
);
const closed = computed(() =>
  (targets.value?.configs ?? []).flatMap((config) => {
    if (config.blocked) {
      return [
        t("telemetryAdvisor.fleet.blocked", {
          config: raw(config.config_id),
          reason: raw(config.blocked),
        }),
      ];
    }
    return config.targets
      .filter((target) => target.class === "shared" || target.has_processor)
      .map((target): I18nText =>
        target.has_processor
          ? t("telemetryAdvisor.fleet.present", {
              config: raw(config.config_id),
              pipeline: raw(target.pipeline),
            })
          : t("telemetryAdvisor.fleet.shared", {
              config: raw(config.config_id),
              pipeline: raw(target.pipeline),
              others: raw(target.others.join(", ")),
            }),
      );
  }),
);
const none = computed(
  () => !!targets.value?.available && !offered.value.length && !closed.value.length,
);

const choice = computed<FleetChoice | null>(() => {
  if (!selected.value) return null;
  const [config_id, pipeline] = selected.value.split("\u0000");
  return { config_id, pipeline, confirm_unresolved: confirmed.value };
});
const choiceClass = computed(() => {
  const value = choice.value;
  if (!value) return null;
  return (
    targets.value?.configs
      .find((c) => c.config_id === value.config_id)
      ?.targets.find((t) => t.pipeline === value.pipeline)?.class ?? null
  );
});

const diffQuery = useQuery(() =>
  Object.assign(
    advisorFleetDiffQuery(orgId.value, {
      id: props.ruleId,
      target: props.target,
      keys: props.keys,
      fleet: choice.value as FleetChoice,
    }),
    { enabled: !!orgId.value && !!choice.value, retry: false },
  ),
);
// A failed refetch keeps the old answer, which is no longer the diff on screen.
const diff = computed(() =>
  choice.value && !diffQuery.isError.value ? (diffQuery.data.value ?? null) : null,
);

watch(selected, () => (confirmed.value = false));
watch(
  [diff, choice],
  ([value, current]) => {
    ready.value =
      value && current && value.diff && !value.refused
        ? { choice: current, token: value.token }
        : null;
  },
  { immediate: true },
);
watch(
  () => !!choice.value && diffQuery.isFetching.value,
  (loading) => (pending.value = loading),
  { immediate: true },
);
</script>
