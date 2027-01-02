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
  <aside
    class="border-border-default bg-surface-base rounded-surface flex min-h-0 flex-col overflow-hidden border"
    data-test="incident-map-not-on-graph"
  >
    <div class="border-border-default flex shrink-0 items-center gap-2 border-b px-3 py-2">
      <h2 class="text-text-heading text-sm font-semibold">
        {{ t("alerts.incidents.map.notOnGraph") }}
      </h2>
      <OTag
        v-if="items"
        type="countChip"
        value="neutral"
        data-test="incident-map-not-on-graph-count"
        >{{ items.length }}</OTag
      >
    </div>
    <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3">
      <OEmptyState
        v-if="items && !items.length"
        size="compact"
        hide-action
        :description="t('alerts.incidents.map.notOnGraphEmpty')"
        data-test="incident-map-not-on-graph-empty"
      />
      <section
        v-for="group in groups"
        :key="group.reason"
        class="flex flex-col gap-2"
        :data-test="`incident-map-not-on-graph-${group.reason}`"
      >
        <h3 class="text-text-label text-xs font-medium">
          {{ reasonLabels[group.reason] }}
        </h3>
        <ul class="flex flex-col gap-2">
          <li
            v-for="item in group.items"
            :key="item.incident.id"
            class="flex min-w-0 flex-col gap-0.5"
            :data-test="`incident-map-not-on-graph-item-${item.incident.id}`"
          >
            <div class="flex min-w-0 items-center gap-2">
              <OTag type="severity" :value="item.incident.severity" class="shrink-0" />
              <OButton
                variant="link"
                class="min-w-0 text-xs no-underline! enabled:hover:underline!"
                :data-test="`incident-map-not-on-graph-open-${item.incident.id}`"
                @click="emit('open-incident', item.incident)"
              >
                <OTruncatedText>{{ incidentTitle(t, item.incident) }}</OTruncatedText>
              </OButton>
            </div>
            <span
              class="text-text-secondary text-xs wrap-anywhere"
              :data-test="`incident-map-not-on-graph-age-${item.incident.id}`"
            >
              <template v-if="item.incident.service">{{ item.incident.service }} · </template
              >{{ incidentAge(item.incident.last_alert_at, now * 1000) }}
            </span>
          </li>
        </ul>
      </section>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useNow } from "@/composables/useNow";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { incidentAge } from "@/utils/incidents/incidentUnfold";
import {
  incidentTitle,
  type MapIncident,
  type NotOnGraphIncident,
  type NotOnGraphReason,
} from "@/utils/incidents/incidentMap";

/** `null` until an overlay has loaded: the list says nothing about a window nobody has read. */
const props = defineProps<{ items: NotOnGraphIncident[] | null }>();
const emit = defineEmits<{ (e: "open-incident", incident: MapIncident): void }>();

const { t } = useI18nTyped();
const now = useNow();

const REASONS: readonly NotOnGraphReason[] = ["no_service", "not_in_graph", "not_drawn"];
const reasonLabels = computed<Record<NotOnGraphReason, I18nText>>(() => ({
  no_service: t("alerts.incidents.map.reason.noService"),
  not_in_graph: t("alerts.incidents.map.reason.notInGraph"),
  not_drawn: t("alerts.incidents.map.reason.notDrawn"),
}));

const groups = computed(() =>
  REASONS.map((reason) => ({
    reason,
    items: (props.items ?? []).filter((item) => item.reason === reason),
  })).filter((group) => group.items.length),
);
</script>
