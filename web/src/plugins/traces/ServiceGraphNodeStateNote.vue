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
    v-if="node.state === 'silent' || node.remembered"
    class="px-page-edge pb-2"
    data-test="service-graph-node-state-note"
  >
    <OInlineNotice
      v-if="node.state === 'silent'"
      wrap
      :text="silentText"
      data-test="service-graph-node-state-silent"
    />
    <p v-else class="text-text-secondary text-xs" data-test="service-graph-node-state-idle">
      {{ t("traces.serviceGraph.idleNote", { time: lastSeen }) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import type { TopologyNode } from "@/utils/traces/serviceGraphStates";
import { incidentTime, incidentZone } from "@/utils/incidents/incidentUnfold";

const props = defineProps<{ node: TopologyNode }>();

const { t } = useI18nTyped();
const store = useStore();

const lastSeen = computed(() =>
  props.node.last_seen
    ? raw(incidentTime(incidentZone(store.state.timezone), props.node.last_seen))
    : raw("—"),
);
const silentText = computed(() => {
  const expected = props.node.expected;
  if (!expected) return t("traces.serviceGraph.silentNoteNoExpectation", { time: lastSeen.value });
  const calls = Math.round(expected.calls);
  return t(
    "traces.serviceGraph.silentNote",
    { window: expected.window_minutes, calls, time: lastSeen.value },
    calls,
  );
});
</script>
