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
  <div class="flex min-h-0 flex-1 flex-col justify-center-safe overflow-auto pt-5 pb-20">
    <OEmptyState
      size="compact"
      :backdrop="false"
      :title="t('alerts.incidents.v2.dayOne.title')"
      :description="t('alerts.incidents.v2.dayOne.description')"
      class="shrink-0 [&_h2]:text-xl! [&_h2]:font-semibold! [&_p]:max-w-130 [&>div:last-child]:gap-4.5!"
      data-test="incident-day-one"
    >
      <template #illustration>
        <span
          class="text-tabs-active-text bg-tabs-active-bg inline-flex size-14 items-center justify-center rounded-2xl"
          aria-hidden="true"
        >
          <OIcon name="notifications-active" size="md" />
        </span>
      </template>
      <template #extra>
        <section
          id="incident-setup"
          aria-labelledby="incident-setup-heading"
          class="border-border-default bg-surface-base dark:bg-surface-panel rounded-surface w-full max-w-150 border px-4.5 pt-3.5 pb-1 text-start"
          data-test="incident-day-one-setup"
        >
          <div class="mb-2.5 flex items-start justify-between gap-2">
            <h3 id="incident-setup-heading" class="text-text-heading text-compact! font-semibold!">
              {{ t("alerts.incidents.v2.dayOne.setup") }}
            </h3>
            <span v-if="isAdmin" class="text-text-secondary shrink-0 text-xs tabular-nums">
              {{
                t("alerts.incidents.v2.dayOne.progress", { done: complete, total: steps.length })
              }}
            </span>
          </div>
          <div
            v-for="step in steps"
            :key="step.title"
            class="border-border-subtle flex min-h-15 flex-wrap items-center gap-x-3 gap-y-1 border-t py-3"
          >
            <span
              class="text-text-secondary bg-surface-subtle rounded-default inline-flex size-8 items-center justify-center"
              aria-hidden="true"
            >
              <OIcon :name="step.icon" size="md" />
            </span>
            <div class="min-w-0 flex-1">
              <h4 class="text-text-heading text-compact! leading-4! font-semibold!">
                {{ step.title }}
              </h4>
              <div class="text-text-secondary mt-0.5 text-xs">{{ step.description }}</div>
            </div>
            <OTag
              v-if="isAdmin && step.done"
              variant="success-soft"
              size="md"
              shape="rounded"
              icon="check"
              :label="t('alerts.incidents.v2.dayOne.done')"
              class="px-1.5! py-0.5!"
            />
            <RouterLink
              v-else-if="isAdmin && step.to"
              v-slot="{ href, navigate }"
              :to="step.to"
              custom
            >
              <OButton
                as="a"
                variant="outline"
                size="sm"
                class="max-[47.5rem]:min-h-11"
                :href="href"
                icon-right="chevron-right"
                @click="navigate"
              >
                {{ step.action }}
              </OButton>
            </RouterLink>
            <OButton
              v-else-if="isAdmin && step.setupChanges"
              variant="outline"
              size="sm"
              icon-right="chevron-right"
              class="max-[47.5rem]:min-h-11"
              @click="changeSetupOpen = true"
            >
              {{ step.action }}
            </OButton>
          </div>
        </section>
        <OButton
          as="a"
          variant="link"
          size="sm"
          href="https://openobserve.ai/docs/alerts/"
          target="_blank"
          rel="noopener"
          icon-left="help-outline"
          class="max-[47.5rem]:min-h-11"
        >
          {{ t("alerts.incidents.v2.dayOne.help") }}
        </OButton>
      </template>
    </OEmptyState>
  </div>

  <ODialog
    v-if="isAdmin"
    v-model:open="changeSetupOpen"
    :title="t('alerts.incidents.v2.dayOne.changes')"
  >
    <p class="text-text-body text-sm">{{ t("alerts.incidents.v2.dayOne.changeSetup") }}</p>
    <code class="text-text-body mt-2 block text-xs break-all">{{ changeEndpoint }}</code>
  </ODialog>
</template>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, ref } from "vue";
import type { RouteLocationRaw } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { alertsListQuery } from "@/services/alerts.queries";
import { alertSourcesQuery } from "@/services/alert_sources.queries";
import { ownershipRulesQuery } from "@/services/oncall.queries";
import { slosQuery } from "@/services/slos.queries";
import { useI18nTyped } from "@/types/i18n";
import { featureState } from "@/utils/featureGate";

interface SetupStep {
  icon: IconName;
  title: string;
  description: string;
  action?: string;
  done: boolean;
  to?: RouteLocationRaw;
  setupChanges?: boolean;
}

const props = defineProps<{ isAdmin: boolean }>();
const { t } = useI18nTyped();
const store = useStore();
const org = useOrgId();
const canReadSetup = computed(() => Boolean(org.value && props.isAdmin));
const onCallEnabled = computed(() => store.state.zoConfig?.oncall_enabled === true);
const sloEnabled = computed(
  () => featureState(store.state.zoConfig?.features, "anomaly_detection") === "enabled",
);

const alerts = useQuery(() => ({
  ...alertsListQuery(org.value, "", undefined, undefined, { silentForbidden: true }),
  enabled: canReadSetup.value,
}));
const slos = useQuery(() => ({
  ...slosQuery(org.value),
  enabled: canReadSetup.value && sloEnabled.value,
}));
const rules = useQuery(() => ({
  ...ownershipRulesQuery(org.value),
  enabled: canReadSetup.value && onCallEnabled.value,
}));
const sources = useQuery(() => ({
  ...alertSourcesQuery(org.value),
  enabled: canReadSetup.value,
}));

const changeSetupOpen = ref(false);
const changeEndpoint = computed(
  () => `POST /api/v2/${encodeURIComponent(org.value)}/alerts/incidents/changes`,
);
const link = (name: string) => ({ name, query: { org_identifier: org.value } });
const steps = computed<SetupStep[]>(() => {
  const rows = props.isAdmin ? (alerts.data.value ?? []) : [];
  const count = rows.length;
  const neverFired =
    count > 0 && rows.every((alert) => !alert.last_triggered_at && !alert.status_unavailable);
  return [
    {
      icon: "shield",
      title: t("menu.alerts"),
      description: count
        ? t(
            neverFired
              ? "alerts.incidents.v2.dayOne.alertsNeverFired"
              : "alerts.incidents.v2.dayOne.alertCount",
            { count },
            count,
          )
        : t("alerts.incidents.v2.dayOne.alertsDescription"),
      action: t("alerts.incidents.v2.dayOne.createAlert"),
      done: count > 0,
      to: link("addAlert"),
    },
    {
      icon: "query-stats",
      title: t("alerts.incidents.v2.dayOne.slo"),
      description: t("alerts.incidents.v2.dayOne.sloDescription"),
      action: t("alerts.incidents.v2.dayOne.createSlo"),
      done: Boolean(slos.data.value?.length),
      to: sloEnabled.value ? link("addSlo") : undefined,
    },
    {
      icon: "group",
      title: t("alerts.incidents.v2.dayOne.route"),
      description: t("alerts.incidents.v2.dayOne.routeDescription"),
      action: t("alerts.incidents.v2.dayOne.addRules"),
      done: Boolean(rules.data.value?.length),
      to: onCallEnabled.value ? link("onCallRouting") : undefined,
    },
    {
      icon: "history",
      title: t("alerts.incidents.v2.dayOne.changes"),
      description: t("alerts.incidents.v2.dayOne.changesDescription"),
      action: t("alerts.incidents.v2.dayOne.setUp"),
      done:
        sources.data.value?.some(
          (source) => source.source_type === "change_events" && source.enabled,
        ) ?? false,
      setupChanges: true,
    },
  ];
});
const complete = computed(() => steps.value.filter((step) => step.done).length);
</script>
