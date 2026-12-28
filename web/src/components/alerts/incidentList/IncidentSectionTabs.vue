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
  <OTabs
    :model-value="activeSection"
    align="left"
    data-test="incident-section-tabs"
    @change="openSection"
  >
    <OTab
      v-for="section in sections"
      :key="section.route"
      :name="section.route"
      :label="section.label"
      :data-test="`incident-section-tab-${section.route}`"
    />
  </OTabs>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useMapIncidentNav } from "@/components/alerts/incidentMap/useMapIncidentNav";
import { useOrgId } from "@/composables/query";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import { useI18nTyped } from "@/types/i18n";

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const orgId = useOrgId();
const { mapBuilt } = useMapIncidentNav();

// The three pages are flat sibling routes; the map ships only with the enterprise build.
const sections = computed(() => [
  { route: "incidentList", label: t("menu.incidents") },
  { route: "incidentInsights", label: t("alerts.incidents.v8.insights.title") },
  ...(mapBuilt ? [{ route: "incidentMap", label: t("menu.incidentMap") }] : []),
]);
const activeSection = computed(
  () => sections.value.find((section) => section.route === route.name)?.route ?? "incidentList",
);

// Each page has its own filters and time range in the query, so only the org goes along.
const openSection = (name: string | number) => {
  if (name === activeSection.value) return;
  void router.push({ name: String(name), query: { org_identifier: orgId.value } });
};
</script>
