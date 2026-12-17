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

<!-- The push relay's deployment-wide notices, for org admins only. -->
<template>
  <div
    v-if="
      status &&
      (status.push_stops_at !== null || status.clock_skew !== null || status.update_needed)
    "
    data-test="oncall-relay-banner-host"
  >
    <OBanner variant="warning" data-test="oncall-relay-banner">
      <div class="flex flex-col gap-1">
        <span v-if="status.push_stops_at !== null" data-test="oncall-relay-push-stops">
          {{ t("oncall.relayPushStops", { date: stopsOn(status.push_stops_at) }) }}
        </span>
        <span v-if="status.clock_skew !== null" data-test="oncall-relay-clock-skew">
          {{ t("oncall.relayClockSkew", { n: Math.abs(status.clock_skew.secs) }) }}
        </span>
        <span v-if="status.update_needed" data-test="oncall-relay-update-needed">
          {{ t("oncall.relayUpdateNeeded") }}
        </span>
      </div>
    </OBanner>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";

import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import oncallService from "@/services/oncall";
import type { RelayStatus } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatTimestampInTimezoneOrLocal } from "@/utils/date";
import { isOrgAdmin } from "@/utils/orgAdmin";

const store = useStore();
const { t } = useI18nTyped();
const status = ref<RelayStatus | null>(null);

const stopsOn = (micros: number) =>
  raw(formatTimestampInTimezoneOrLocal(micros, "MMM d, yyyy", store.state.timezone));

const orgId = computed(() => store.state.selectedOrganization?.identifier as string | undefined);
// The admin flag can land after mount, once the org's config loads, so it is watched too.
const orgAdmin = computed(() => isOrgAdmin(store.state));
// The relay only matters while this deployment sends push.
const pushOn = computed(() => store.state.zoConfig?.oncall_push_on === true);

watch(
  [orgId, orgAdmin, pushOn],
  async ([org, admin, on]) => {
    status.value = null;
    if (!org || !admin || !on) return;
    try {
      const reply = (await oncallService.getRelayStatus({ org_identifier: org })).data;
      // The pages stay mounted across an org switch, so a late reply must not show another org's notice.
      if (org === orgId.value && orgAdmin.value && pushOn.value) status.value = reply;
    } catch (err) {
      console.error("Failed to read the push relay status:", err);
    }
  },
  { immediate: true },
);
</script>
