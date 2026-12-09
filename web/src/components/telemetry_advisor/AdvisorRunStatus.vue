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
  <div
    v-if="notices.length"
    class="flex flex-col gap-2 px-4 pt-3"
    data-test="telemetry-advisor-run-status"
  >
    <OBanner
      v-for="notice in notices"
      :key="notice.id"
      :variant="notice.variant"
      dense
      :data-test="`telemetry-advisor-notice-${notice.id}`"
    >
      {{ notice.text }}
    </OBanner>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { advisorSummaryQuery } from "@/services/telemetry_advisor.queries";
import { runNotices } from "./advisorStatus";

const { t } = useI18nTyped();
const store = useStore();
const orgId = useOrgId();
const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);

const notices = computed(() => {
  const summary = summaryQuery.data.value;
  if (!summary) return [];
  const superCluster = store.state.zoConfig?.super_cluster_enabled === true;
  return runNotices(summary, superCluster).map((notice) => {
    let text: I18nText;
    switch (notice.id) {
      case "region":
        text = t("telemetryAdvisor.status.region", { region: raw(notice.region) });
        break;
      case "noRun":
        text = superCluster
          ? t("telemetryAdvisor.status.noRunSuperCluster")
          : t("telemetryAdvisor.status.noRun");
        break;
      case "failed":
        text = t("telemetryAdvisor.status.failed", { error: raw(notice.error) });
        break;
      case "drawLeft":
        text = t("telemetryAdvisor.status.drawLeft", { count: notice.count }, notice.count);
        break;
      default:
        text = t(
          "telemetryAdvisor.status.shortHistory",
          { days: notice.count, window: summary.window_days },
          notice.count,
        );
    }
    return { id: notice.id, variant: notice.variant, text };
  });
});
</script>
