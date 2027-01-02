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
  <dl class="flex flex-col gap-1.5" data-test="incident-link-list">
    <div
      v-for="group in groups"
      :key="group.relation"
      class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1"
      :data-test="`incident-link-list-${group.relation}`"
    >
      <dt class="text-text-secondary shrink-0 text-xs">{{ relationLabels[group.relation] }}</dt>
      <dd
        v-for="item in group.items"
        :key="item.incident.id"
        class="flex min-w-0 flex-wrap items-baseline gap-x-1.5"
      >
        <OTag type="severity" :value="item.incident.severity" size="sm" class="shrink-0" />
        <OButton
          variant="link"
          class="max-w-full min-w-0 text-start text-xs break-words whitespace-normal! no-underline! enabled:hover:underline!"
          :data-test="`incident-link-list-item-${item.incident.id}`"
          @click="emit('open', item.incident)"
          >{{ incidentLabel(t, item.incident) }}</OButton
        >
        <span
          v-if="item.evidence"
          class="text-text-secondary text-xs"
          :data-test="`incident-link-list-evidence-${item.incident.id}`"
          >{{ item.evidence }}</span
        >
      </dd>
    </div>
  </dl>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import {
  groupByRelation,
  incidentLabel,
  linkEvidenceText,
  type LinkRelation,
  type MapIncident,
  type RelatedIncident,
} from "@/utils/incidents/incidentMap";
import { incidentZone } from "@/utils/incidents/incidentUnfold";

const props = defineProps<{ items: RelatedIncident[] }>();
const emit = defineEmits<{ (e: "open", incident: MapIncident): void }>();

const { t } = useI18nTyped();
const store = useStore();

const relationLabels = computed<Record<LinkRelation, I18nText>>(() => ({
  caused_by: t("alerts.incidents.map.relation.causedBy"),
  causing: t("alerts.incidents.map.relation.causing"),
  related: t("alerts.incidents.map.relation.related"),
}));

const groups = computed(() => {
  const zone = incidentZone(store.state.timezone);
  return groupByRelation(props.items).map((group) => ({
    relation: group.relation,
    items: group.items.map((item) => ({
      incident: item.incident,
      evidence: linkEvidenceText(t, item.link, zone),
    })),
  }));
});
</script>
