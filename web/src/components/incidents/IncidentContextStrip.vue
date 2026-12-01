<template>
  <div
    v-if="incident"
    class="bg-accent/8 border-accent/35 text-text-body text-compact flex w-full shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2"
    data-test="incident-context-strip"
  >
    <OIcon name="notifications-active" size="sm" class="text-text-secondary shrink-0" />
    <span class="text-text-heading shrink-0 font-semibold">{{ displayId }}</span>
    <OTruncatedText v-if="incident.title" class="min-w-0">
      {{ incident.title }}
    </OTruncatedText>
    <ODimensionChip
      v-for="{ key, value } in dimensions.slice(0, dimensionLimit)"
      :key="key"
      :dim-key="key"
      :value="value"
      class="max-w-48"
    />
    <OTag
      v-if="dimensions.length > dimensionLimit"
      :label="
        t('alerts.incidents.declare.moreDimensions', { count: dimensions.length - dimensionLimit })
      "
      size="xs"
    />
    <OTag type="incidentPriority" :value="incident.severity" class="shrink-0" />
    <OTag type="incidentPhase" :value="phase" :label="t(`alerts.incidents.v2.phase.${phase}`)" />
    <div class="ms-auto flex flex-wrap items-center gap-2">
      <OToggleGroup
        v-if="page"
        :model-value="mode"
        mobile-dropdown
        :aria-label="t('alerts.incidents.declare.queryWindowLabel')"
        data-test="incident-context-window"
        @update:model-value="changeWindow"
      >
        <OToggleGroupItem value="original" size="xs" :disabled="!original">
          {{ t("alerts.incidents.declare.originalWindow") }}
        </OToggleGroupItem>
        <OToggleGroupItem value="now" size="xs">
          {{ t("alerts.incidents.declare.runForNow") }}
        </OToggleGroupItem>
      </OToggleGroup>
      <OButton
        @click="router.push(back)"
        variant="ghost"
        size="sm-action"
        icon-left="arrow-back"
        data-test="incident-back-btn"
      >
        {{ t("alerts.incidents.declare.back", { incident: displayId }) }}
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useIncidentBack } from "@/composables/incidents/useIncidentBack";
import OTag from "@/lib/core/Badge/OTag.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { incidentPhase } from "@/utils/incidents/incidentPhase";
import type { IncidentWindow } from "@/utils/incidents/incidentWindow";

const props = defineProps<{ page?: "logs" | "traces" | "dashboard" }>();
const emit = defineEmits<{ "change-window": [window: IncidentWindow] }>();
const { t } = useI18nTyped();
const router = useRouter();
const route = useRoute();
const { incident, original, mode, back, selectWindow } = useIncidentBack(props.page);
const phase = computed(() => incidentPhase(incident.value));
const displayId = computed(() => (incident.value ? incidentDisplayId(incident.value) : ""));
const dimensionLimit = 4;
const dimensions = computed(() => {
  const { service, env, environment, region, ...rest } = incident.value?.group_values ?? {};
  const labels = incident.value?.group_values_display;
  return Object.entries({ service, env, environment, region, ...rest }).flatMap(([key, value]) =>
    value ? [{ key, value: labels?.[key] || value }] : [],
  );
});

async function changeWindow(value: unknown) {
  if (value !== "original" && value !== "now") return;
  const window = selectWindow(value);
  if (!window) return;
  const incidentId = route.query.incident;
  const path = route.path;
  const failure = await router.replace({
    query: {
      ...route.query,
      ...(props.page !== "dashboard"
        ? { from: String(window.start_us), to: String(window.end_us), period: undefined }
        : {}),
      incident_window: value,
      incident_from: original.value?.start_us ?? route.query.incident_from,
      incident_to: original.value?.end_us ?? route.query.incident_to,
    },
  });
  if (!failure && route.path === path && route.query.incident === incidentId) {
    emit("change-window", window);
  }
}
</script>
