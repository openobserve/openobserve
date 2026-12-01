<template>
  <div class="grid gap-2" :class="alert && !phone && 'grid-cols-2'">
    <OCard variant="outlined">
      <OCardSection role="header" dense>
        <OIcon name="task-alt" size="sm" class="text-text-secondary" />
        <OText variant="card-title">{{ t("alerts.incidents.resolve.resolutionTitle") }}</OText>
      </OCardSection>
      <OCardSection role="body" dense>
        <dl class="text-compact flex flex-col gap-2">
          <div class="flex items-center justify-between gap-2">
            <dt class="text-text-secondary">{{ t("alerts.incidents.resolve.impactLabel") }}</dt>
            <dd class="text-text-heading font-medium">
              {{ t("alerts.incidents.resolve.impact.none.label") }}
            </dd>
          </div>
          <div v-if="incident.resolution_cause" class="flex items-center justify-between gap-2">
            <dt class="text-text-secondary">{{ t("alerts.incidents.resolve.causeTitle") }}</dt>
            <dd>
              <OBadge variant="blue-soft" size="sm">
                {{ t(`alerts.incidents.resolve.cause.${incident.resolution_cause}`) }}
              </OBadge>
            </dd>
          </div>
        </dl>
        <p
          v-if="note"
          class="border-border-subtle rounded-default text-compact text-text-body mt-2 border p-2 wrap-anywhere"
        >
          {{ note }}
        </p>
        <p v-if="!alert && noImpactCount !== undefined" class="text-text-secondary mt-2 text-xs">
          {{ t("alerts.incidents.resolve.noImpactHistory", noImpactCount) }}
        </p>
      </OCardSection>
    </OCard>

    <OCard v-if="alert" variant="outlined">
      <OCardSection role="header" dense>
        <OIcon name="tune" size="sm" class="text-text-secondary" />
        <OText variant="card-title">{{ t("alerts.incidents.resolve.alertTitle") }}</OText>
      </OCardSection>
      <OCardSection role="body" dense>
        <dl class="text-compact flex items-start justify-between gap-2">
          <dt class="text-text-secondary">{{ t("alerts.incidents.resolve.alertRule") }}</dt>
          <dd class="text-text-heading min-w-0 text-end font-medium wrap-anywhere">
            {{ alert.name }}
          </dd>
        </dl>
        <p v-if="noImpactCount !== undefined" class="text-text-secondary mt-2 text-xs">
          {{ t("alerts.incidents.resolve.noImpactHistory", noImpactCount) }}
        </p>
        <div class="mt-2 flex flex-wrap gap-2">
          <RouterLink v-slot="{ href }" :to="alert.route" custom>
            <OButton
              as="a"
              :href="href"
              size="xs"
              variant="outline"
              icon-left="tune"
              class="max-md:min-h-11"
            >
              {{ t("alerts.incidents.resolve.tune") }}
            </OButton>
          </RouterLink>
          <OButton
            v-if="downtimesEnabled && falseAlarmCause(incident.resolution_cause) && !muted"
            size="xs"
            variant="ghost"
            icon-left="notifications-active"
            class="max-md:min-h-11"
            @click="confirmMute = true"
          >
            {{ t("alerts.incidents.resolve.muteWeek") }}
          </OButton>
        </div>
      </OCardSection>
    </OCard>

    <ODialog
      v-if="confirmMute && alert"
      v-model:open="confirmMute"
      :bottom-sheet="phone"
      :title="t('alerts.incidents.resolve.muteWeek')"
      :primary-button-label="t('alerts.incidents.resolve.muteWeek')"
      :secondary-button-label="t('common.cancel')"
      :primary-button-loading="pending"
      :persistent="pending"
      size="sm"
      initial-focus="secondary"
      @click:primary="muteWeek"
      @click:secondary="confirmMute = false"
    >
      <p class="text-text-body text-compact">
        {{ t("alerts.incidents.resolve.muteWeekImpact", { alert: alert.name }) }}
      </p>
    </ODialog>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { RouterLink } from "vue-router";
import { useAlertActions } from "@/composables/alerts/useAlertActions";
import { useDowntimesEnabled } from "@/composables/downtimes/useDowntimesEnabled";
import { serverNowMs } from "@/composables/useAnnouncementBanners";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { IncidentEvent, IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { MAX_DURATION_SECS } from "@/utils/downtimes/schedule";
import {
  falseAlarmCause,
  incidentResolutionAlert,
  noImpactResolutionCount,
} from "./resolutionAlert";

const props = defineProps<{
  incident: IncidentWithAlerts;
  events: readonly IncidentEvent[];
  phone?: boolean;
}>();

const { t } = useI18nTyped();
const downtimesEnabled = useDowntimesEnabled();
const { mute, pending } = useAlertActions();
const alert = computed(() => incidentResolutionAlert(props.incident));
const noImpactCount = computed(() => noImpactResolutionCount(props.incident, alert.value?.alertId));
const confirmMute = ref(false);
const muted = ref(false);
const note = computed(() => {
  const resolvedAt = props.incident.resolved_at ?? 0;
  const details = props.events.findLast(
    (event) =>
      event.type === "ResolutionRecorded" &&
      event.timestamp >= resolvedAt &&
      typeof event.data?.resolution_note === "string",
  )?.data;
  return typeof details?.resolution_note === "string" ? details.resolution_note : undefined;
});

async function muteWeek() {
  if (!alert.value || pending.value) return;
  const endsAt = serverNowMs() * 1_000 + MAX_DURATION_SECS * 1_000_000;
  if (await mute(alert.value, { endsAt }, { allGroups: true })) {
    muted.value = true;
    confirmMute.value = false;
  }
}
</script>
