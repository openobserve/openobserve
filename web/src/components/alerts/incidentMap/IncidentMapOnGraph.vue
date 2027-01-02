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

<!-- The incidents drawn on the map, worst first; a click selects the service each one sits on. -->
<template>
  <section
    class="border-border-default bg-surface-base rounded-surface flex min-h-0 flex-col overflow-hidden border"
    data-test="incident-map-on-graph"
  >
    <div class="border-border-default flex shrink-0 items-center gap-2 border-b px-3 py-2">
      <h2 class="text-text-heading text-sm font-semibold">
        {{ t("alerts.incidents.v8.map.onMap") }}
      </h2>
      <OTag v-if="items" type="countChip" value="neutral" data-test="incident-map-on-graph-count">{{
        items.length
      }}</OTag>
    </div>
    <div class="min-h-0 flex-1 overflow-y-auto p-1.5">
      <p
        v-if="items && !items.length"
        class="text-text-secondary px-1.5 py-1 text-sm"
        data-test="incident-map-on-graph-empty"
      >
        {{ t("alerts.incidents.v8.map.onMapEmpty") }}
      </p>
      <ul v-else class="flex flex-col">
        <li v-for="incident in sorted" :key="incident.id">
          <button
            type="button"
            class="rounded-default hover:bg-surface-subtle-hover focus-visible:outline-focus-ring-accent flex w-full min-w-0 cursor-pointer items-center gap-2 px-1.5 py-1.5 text-start outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
            :class="isShown(incident) ? 'bg-surface-accent-hover' : ''"
            :aria-current="isShown(incident) ? 'true' : undefined"
            :aria-label="
              t('alerts.incidents.v8.map.show', {
                target: targetOf(incident),
                severity: raw(incident.severity),
                title: incidentTitle(t, incident),
              })
            "
            :data-test="`incident-map-on-graph-item-${incident.id}`"
            @click="emit('select', incident)"
          >
            <OTag type="severity" :value="incident.severity" class="shrink-0" />
            <span class="flex min-w-0 flex-1 flex-col">
              <OTruncatedText class="text-text-heading text-sm font-medium">{{
                targetOf(incident)
              }}</OTruncatedText>
              <OTruncatedText class="text-text-secondary text-xs">{{
                incidentTitle(t, incident)
              }}</OTruncatedText>
            </span>
            <span class="flex shrink-0 flex-col items-end gap-0.5">
              <span class="text-text-secondary text-xs tabular-nums">{{
                incidentAge(incident.last_alert_at, now * 1000)
              }}</span>
              <OTag
                v-if="incident.status === 'resolved'"
                type="incidentStatus"
                :value="incident.status"
              />
            </span>
          </button>
        </li>
      </ul>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useNow } from "@/composables/useNow";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { incidentAge } from "@/utils/incidents/incidentUnfold";
import { incidentTitle, placedFocus, type MapIncident } from "@/utils/incidents/incidentMap";

const props = defineProps<{
  /** `null` until an overlay has loaded. */
  items: MapIncident[] | null;
  isShown: (incident: MapIncident) => boolean;
}>();
const emit = defineEmits<{ select: [incident: MapIncident] }>();

const { t } = useI18nTyped();
const now = useNow();

const sorted = computed(() =>
  [...(props.items ?? [])].sort(
    (a, b) => a.severity.localeCompare(b.severity) || b.last_alert_at - a.last_alert_at,
  ),
);

/** The service, or what an incident without one is drawn on: "host:db-1" reads "db-1". */
const targetOf = (incident: MapIncident): I18nText => {
  if (incident.service) return raw(incident.service);
  const anchor = placedFocus(incident) ?? "";
  return anchor ? raw(anchor.slice(anchor.indexOf(":") + 1)) : incidentTitle(t, incident);
};
</script>
