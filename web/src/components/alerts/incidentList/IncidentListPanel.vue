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

<!-- The AI analysis of one row, docked beside the list; a drawer over it on a narrow screen. -->
<template>
  <section
    v-if="docked"
    class="border-border-default bg-surface-base flex min-h-0 w-[clamp(25rem,33vw,37.5rem)] shrink-0 flex-col border-s"
    :aria-label="heading"
    data-test="incident-list-panel"
  >
    <header class="border-border-default flex flex-none items-center gap-1 border-b px-4 py-2.5">
      <h2
        ref="titleElement"
        tabindex="-1"
        class="text-text-heading m-0 min-w-0 flex-1 text-sm font-semibold outline-none"
        data-test="incident-list-panel-title"
      >
        <OTruncatedText class="block">{{ heading }}</OTruncatedText>
      </h2>
      <IncidentPanelActions :org="org" :incident="incident" />
      <AssistantIconButton
        :icon="assistantGlyph.close"
        :label="t('common.close')"
        data-test="incident-list-panel-close"
        @click="emit('close')"
      />
    </header>
    <IncidentPanelAnalysis
      :key="incident.id"
      :org="org"
      :incident-id="incident.id"
      @open-full="emit('open-full', $event)"
    />
  </section>
  <ODrawer
    v-else
    open
    bleed
    size="lg"
    :title="heading"
    :return-focus-to="returnFocusTo"
    data-test="incident-list-panel"
    @update:open="(open) => !open && emit('close')"
  >
    <template #header-right>
      <IncidentPanelActions :org="org" :incident="incident" />
    </template>
    <div class="flex h-full min-h-0 flex-col">
      <IncidentPanelAnalysis
        :key="incident.id"
        :org="org"
        :incident-id="incident.id"
        @open-full="emit('open-full', $event)"
      />
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useEscapeToLeave } from "@/components/alerts/incidentDetail/composables/useEscapeToLeave";
import useBreakpoint from "@/composables/useBreakpoint";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import type { Incident } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import IncidentPanelActions from "./IncidentPanelActions.vue";
import IncidentPanelAnalysis from "./IncidentPanelAnalysis.vue";
import { incidentTitle } from "./incidentRowText";

const props = defineProps<{
  org: string;
  incident: Incident;
  /** Where the drawer gives focus back. */
  returnFocusTo: () => HTMLElement | null;
}>();

const emit = defineEmits<{ close: []; "open-full": [view?: "report"] }>();

const { t } = useI18nTyped();
const { lgUp: docked } = useBreakpoint();

const heading = computed(() =>
  raw(`${incidentTitle(t, props.incident)} · ${t("alerts.incidents.aiAnalysis.column")}`),
);

const titleElement = ref<HTMLElement | null>(null);
watch(
  () => props.incident.id,
  async () => {
    await nextTick();
    titleElement.value?.focus();
  },
  { immediate: true },
);

// The drawer closes itself on Esc.
useEscapeToLeave(
  () => emit("close"),
  () => !docked.value,
);
</script>
