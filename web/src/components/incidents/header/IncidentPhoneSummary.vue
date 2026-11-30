<template>
  <section
    class="border-border-subtle bg-surface-base @container/phone-summary grid gap-2 border-b px-3 py-2"
    data-test="incident-phone-summary"
  >
    <h2 class="text-text-heading text-base! font-semibold! wrap-anywhere">
      {{ incident.title || t("alerts.incidents.v2.untitled") }}
    </h2>
    <p class="text-text-secondary text-xs wrap-anywhere">{{ meta }}</p>
    <div class="text-compact flex flex-wrap items-center gap-2">
      <OTag variant="default-soft" :label="impact" icon="timer" />
      <OPopover :aria-label="t('alerts.incidents.owner.manage')">
        <template #trigger>
          <OButton variant="ghost" size="xs" class="min-h-11 gap-1! px-1! font-normal!">
            <span class="text-text-muted">{{ t("alerts.incidents.owner.phoneLead") }}</span>
            <span class="text-text-body">
              {{
                incident.assigned_to
                  ? nameOf(incident.assigned_to)
                  : t("alerts.incidents.owner.noneYet")
              }}
            </span>
          </OButton>
        </template>
        <slot />
      </OPopover>
      <slot name="duplicates" />
    </div>
    <slot name="primary" />
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import type { Incident } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { formatIncidentElapsed } from "../useIncidentPoll";

const props = defineProps<{
  incident: Incident;
  declaredAt?: number;
  declaredBy?: string;
  timezone: string;
  now: number;
}>();
const { t } = useI18nTyped();
const { nameOf } = useOrgUserNames();
const meta = computed(() => {
  const incident = props.incident;
  const time = respondTime(props.declaredAt ?? incident.created_at, props.timezone);
  const declared = props.declaredBy
    ? t("alerts.incidents.owner.phoneDeclared", { time, name: props.declaredBy })
    : t("alerts.incidents.owner.phoneOpened", { time });
  return [
    incident.group_values_display?.service ?? incident.group_values?.service,
    incident.group_values?.env ?? incident.group_values?.environment,
    declared,
  ]
    .filter(Boolean)
    .join(" · ");
});
const impact = computed(() => {
  const incident = props.incident;
  const start = incident.impact_start_at ?? incident.first_alert_at;
  const end =
    incident.phase === "open"
      ? undefined
      : (incident.impact_end_at ?? incident.mitigated_at ?? incident.resolved_at);
  const age = formatIncidentElapsed(((end ?? props.now * 1000) - start) / 1000, t);
  if (incident.phase === "resolved") {
    return incident.customer_impact === "none"
      ? t("alerts.incidents.record.noCustomerImpact")
      : t("alerts.incidents.v2.lasted", { age });
  }
  if (end != null)
    return t("alerts.incidents.v2.impactEnded", { age, time: respondTime(end, props.timezone) });
  return t("alerts.incidents.v2.impact", { age });
});
</script>
