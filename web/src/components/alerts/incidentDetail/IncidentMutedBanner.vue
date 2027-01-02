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
  <div v-if="downtimeId" class="shrink-0 px-3 pt-2">
    <OBanner
      variant="warning"
      dense
      inline-actions
      icon="notifications-paused"
      data-test="incident-detail-muted-banner"
    >
      {{ text }}
      <template #actions>
        <OButton
          variant="ghost"
          size="sm"
          data-test="incident-detail-muted-view"
          @click="openDowntime"
        >
          {{ t("toastMessages.downtimes.viewDowntime") }}
        </OButton>
      </template>
    </OBanner>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useDowntimeLookup } from "@/composables/downtimes/useDowntimeLookup";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { useI18nTyped } from "@/types/i18n";
import { incidentUntil } from "@/utils/incidents/incidentOverview";

const props = defineProps<{
  orgId: string;
  /** The downtime that mutes the incident, if one does. */
  downtimeId?: string | null;
  zone: string;
  /** The page's server clock, microseconds. */
  now: number;
}>();

const { t } = useI18nTyped();
const router = useRouter();
// The downtimes list is read only to name the downtime that mutes this incident.
const { downtimeOf, nameOf } = useDowntimeLookup(() => !!props.downtimeId);

const text = computed(() => {
  if (!props.downtimeId) return null;
  const name = nameOf(props.downtimeId);
  const end = downtimeOf(props.downtimeId)?.current_window?.end;
  return end
    ? t("alerts.downtimes.incident.bannerUntil", {
        name,
        end: incidentUntil(t, props.zone, end, props.now),
      })
    : t("alerts.downtimes.incident.banner", { name });
});

const openDowntime = () => {
  if (!props.downtimeId) return;
  void router.push({
    name: "downtimeDetail",
    params: { id: props.downtimeId },
    query: {
      org_identifier: props.orgId,
      folder: downtimeOf(props.downtimeId)?.folder_id,
    },
  });
};
</script>
