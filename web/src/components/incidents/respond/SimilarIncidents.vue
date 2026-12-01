<template>
  <ul v-if="listed.length" class="divide-border-subtle divide-y text-xs">
    <li
      v-for="incident in listed"
      :key="incident.incident_id"
      class="flex min-w-0 flex-col gap-1 py-2"
    >
      <div class="flex flex-wrap items-baseline gap-x-2">
        <RouterLink
          v-slot="{ href, navigate }"
          :to="{
            name: 'incidentDetail',
            params: { id: incident.incident_id },
            query: { org_identifier: org },
          }"
          custom
        >
          <OButton
            as="a"
            variant="link"
            size="xs"
            :href="href"
            class="text-start font-medium wrap-anywhere whitespace-normal"
            @click="navigate"
          >
            {{ incident.title }}
          </OButton>
        </RouterLink>
        <span v-if="incident.kind === 'recurrence'" class="text-text-secondary font-medium">
          {{ t("alerts.incidents.v2.respond.similar.recurrence") }}
        </span>
      </div>
      <p class="text-text-secondary">
        <time
          :datetime="new Date(incident.first_alert_at / 1_000).toISOString()"
          :title="respondTime(incident.first_alert_at, 'UTC', 'd LLL yyyy HH:mm ZZZZ')"
        >
          {{ respondTime(incident.first_alert_at, timezone, "d LLL yyyy HH:mm") }}
        </time>
        <template v-if="incident.cause_class"> · {{ cause(incident.cause_class) }}</template>
      </p>
      <p v-if="incident.past_fix" class="text-text-body wrap-anywhere">
        {{ t("alerts.incidents.v2.respond.similar.fixedBy", { fix: incident.past_fix.summary }) }}
        <template v-if="incident.past_fix.source_ref">
          ·
          {{
            t("alerts.incidents.v2.respond.similar.targetRef", {
              ref: incident.past_fix.source_ref,
            })
          }}
        </template>
        <template v-if="incident.past_fix.command">
          · <code class="font-mono whitespace-pre-wrap">{{ incident.past_fix.command }}</code>
        </template>
      </p>
      <p v-if="incident.past_fix" class="text-text-secondary wrap-anywhere">
        {{
          t("alerts.incidents.v2.respond.similar.usedOn", {
            id: incidentDisplayId({ id: incident.incident_id, number: incident.number }),
          })
        }}
        <template v-if="!incident.past_fix.verified">
          · {{ t("alerts.incidents.v2.respond.similar.unverified") }}
        </template>
      </p>
      <p v-if="incident.matchReasons.length" class="text-text-secondary">
        {{ incident.matchReasons.join(" · ") }}
      </p>
    </li>
  </ul>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type { SimilarIncident } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { SIMILAR_DISPLAY_LIMIT } from "@/utils/incidents/respondRules";

const props = defineProps<{
  incidents: readonly SimilarIncident[];
  org: string;
  timezone: string;
}>();
const { t } = useI18nTyped();
const cause = (value: string) => t(`alerts.incidents.resolve.cause.${value}`);

function matchReason(reason: string) {
  if (reason === "same_fingerprint") {
    return t("alerts.incidents.v2.respond.similar.sameFingerprint");
  }
  const [feature, value] = reason.split(":", 2);
  if (!value) return undefined;
  if (feature === "services")
    return t("alerts.incidents.v2.respond.similar.sharedServices", { count: value });
  if (feature === "alerts")
    return t("alerts.incidents.v2.respond.similar.sharedAlerts", { count: value });
  if (feature === "same_reviewed_cause") {
    return t("alerts.incidents.v2.respond.similar.sameCause", { cause: cause(value) });
  }
  return undefined;
}

const listed = computed(() =>
  props.incidents.slice(0, SIMILAR_DISPLAY_LIMIT).map((incident) => ({
    ...incident,
    matchReasons: incident.reasons.map(matchReason).filter(Boolean),
  })),
);
</script>
