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
  <OverviewCard
    :title="t('alerts.incidents.stableDimensions')"
    data-test="incident-overview-dimensions"
  >
    <dl
      v-if="services.length || dimensions.length"
      class="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)]"
    >
      <template v-if="services.length">
        <dt class="text-text-secondary border-border-default border-b py-2 text-xs">
          {{ t("alerts.incidents.overview.servicesAffected") }}
        </dt>
        <dd
          class="text-text-body border-border-default flex min-w-0 items-baseline gap-1.5 border-b py-2 text-sm"
          data-test="incident-overview-services"
        >
          <span class="text-text-heading font-semibold tabular-nums">{{
            services.length.toLocaleString(locale)
          }}</span>
          <span class="text-text-secondary">·</span>
          <span
            class="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5"
            data-test="incident-detail-dimension-service"
          >
            <span v-for="(service, index) in shownServices" :key="service.key" class="min-w-0">
              <router-link
                v-if="!tracesLocked"
                :to="serviceRoute(service.key)"
                class="text-accent hover:underline"
                data-test="incident-overview-service-link"
                ><ServiceNameLabel
                  class="max-w-full"
                  :service-key="service.key"
                  :display-name="service.display"
              /></router-link>
              <ServiceNameLabel
                v-else
                class="max-w-full"
                :service-key="service.key"
                :display-name="service.display"
              /><template v-if="index < shownServices.length - 1">,</template>
            </span>
            <OPopover
              v-if="moreServices.length"
              side="bottom"
              align="start"
              :aria-label="t('alerts.incidents.overview.servicesAffected')"
            >
              <template #trigger>
                <OButton
                  variant="ghost-primary"
                  size="xs"
                  data-test="incident-overview-services-more"
                  >{{
                    t("alerts.incidents.overview.servicesMore", { count: moreServices.length })
                  }}</OButton
                >
              </template>
              <ul
                class="flex max-h-64 max-w-80 flex-col gap-1 overflow-y-auto p-3 text-sm"
                data-test="incident-overview-services-list"
              >
                <li v-for="service in moreServices" :key="service.key">
                  <router-link
                    v-if="!tracesLocked"
                    :to="serviceRoute(service.key)"
                    class="text-accent hover:underline"
                    data-test="incident-overview-service-link"
                    ><ServiceNameLabel
                      class="max-w-full"
                      :service-key="service.key"
                      :display-name="service.display"
                  /></router-link>
                  <ServiceNameLabel
                    v-else
                    class="max-w-full"
                    :service-key="service.key"
                    :display-name="service.display"
                  />
                </li>
              </ul>
            </OPopover>
            <OButton
              v-if="mapBuilt"
              variant="ghost-primary"
              size="xs"
              data-test="incident-overview-service-graph"
              @click="openMap(incident)"
              >{{ t("alerts.incidents.overview.serviceGraph") }}</OButton
            >
          </span>
        </dd>
      </template>
      <template v-for="(dim, index) in dimensions" :key="dim.key">
        <dt
          class="text-text-secondary border-border-default border-b py-2 text-xs"
          :class="{ 'border-b-0': index === dimensions.length - 1 }"
          data-test="incident-dimension-row"
        >
          {{ dim.label }}
        </dt>
        <dd
          class="text-text-body border-border-default border-b py-2 text-sm break-words"
          :class="{ 'border-b-0': index === dimensions.length - 1 }"
          data-test="incident-dimension-value"
        >
          {{ dim.value }}
        </dd>
      </template>
    </dl>
    <p v-else class="text-text-secondary py-2 text-sm">
      {{ t("alerts.incidents.noDimensionsAvailable") }}
    </p>
  </OverviewCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { useMapIncidentNav } from "@/components/alerts/incidentMap/useMapIncidentNav";
import ServiceNameLabel from "@/components/shared/ServiceNameLabel.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OButton from "@/lib/core/Button/OButton.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { getIntlLocale } from "@/locales";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import type { FieldAlias } from "@/services/service_streams";
import { useI18nTyped } from "@/types/i18n";
import { servicesAffected } from "@/utils/incidents/incidentOverview";
import { incidentDimensions, serviceWhere } from "./dimensions";
import OverviewCard from "./OverviewCard.vue";

const props = defineProps<{
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  /** Names a dimension by its semantic group. */
  semanticGroups: FieldAlias[];
  /** The incident's padded window, microseconds. */
  timeRange: { startTime: number; endTime: number };
  /** The page's server clock, microseconds. */
  now: number;
}>();

const SHOWN_SERVICES = 3;

const { t } = useI18nTyped();
const store = useStore();
const locale = getIntlLocale();
const { openMap, mapBuilt } = useMapIncidentNav();
const { locked: tracesLocked } = useLicenseLock("traces");

const services = computed(() =>
  servicesAffected(
    props.incident.group_values,
    props.incident.group_values_display,
    props.incident.topology_context,
  ),
);
const shownServices = computed(() => services.value.slice(0, SHOWN_SERVICES));
const moreServices = computed(() => services.value.slice(SHOWN_SERVICES));

const dimensions = computed(() =>
  incidentDimensions(
    t,
    props.incident.group_values ?? {},
    props.triggers,
    props.semanticGroups,
    // The service dimension is the Services affected row, so it is not listed twice.
  ).filter(({ key }) => !services.value.length || key !== "service"),
);

const serviceRoute = (service: string) => {
  const { startTime: from, endTime } = props.timeRange;
  const to = props.incident.status === "resolved" ? endTime : props.now;
  const where = serviceWhere(props.incident.group_values ?? {});
  return {
    name: "traces",
    query: {
      org_identifier: store.state.selectedOrganization?.identifier,
      tab: "services-catalog",
      panel: "operations",
      panelSvc: service,
      ...(where && { panelWhere: where }),
      ...(from && to && { from: String(from), to: String(Math.max(from, to)) }),
    },
  };
};
</script>
