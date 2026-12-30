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
  <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- it only listens to keys bubbling from the controls inside, which hold the focus -->
  <div
    class="flex min-h-0 w-full flex-1 flex-col overflow-hidden"
    data-test="traces-drill-down"
    @keydown.capture="onKeydown"
  >
    <QueryErrorState
      v-if="schemaQuery.isError.value"
      size="hero"
      :error-msg="schemaError"
      data-test="traces-drill-down-schema-error"
    >
      <template #actions>
        <EmptyStateActionCard
          icon="refresh"
          :label="t('common.retry')"
          data-test="traces-drill-down-schema-retry"
          @click="schemaQuery.refetch()"
        />
      </template>
    </QueryErrorState>
    <div
      v-else-if="!fields"
      class="flex flex-1 items-center justify-center"
      data-test="traces-drill-down-loading"
    >
      <OSpinner size="lg" />
    </div>
    <LogsDrillDown
      v-else
      ref="drillDownRef"
      class="min-h-0 flex-1"
      :stream-name="streamName"
      stream-type="traces"
      :range="range"
      :base-filter="baseFilter"
      :fields="fields"
      :samples="samples"
      :pinned="state.pinned"
      :selection="engineSelection"
      :preset="state.preset"
      :custom-selection="customSelection"
      :baseline-mode="state.baselineMode"
      :sidebar-width="sidebarWidth"
      :action-labels="actionLabels"
      :run-key="runKey"
      @update:selection="onSelection"
      @update:custom-selection="onCustomSelection"
      @update:preset="onPreset"
      @update:baseline-mode="patch({ baselineMode: $event })"
      @update:sidebar-width="emit('update:sidebarWidth', $event)"
      @update:pinned="patch({ pinned: $event })"
      @update:analyzing="emit('update:analyzing', $event)"
      @sides="emit('sides', $event)"
      @action="emit('action', $event, fields)"
    >
      <template #sidebar-top>
        <LogsDrillDownStreamSelect
          :streams="streams"
          :model-value="streamName"
          @update:model-value="emit('stream-change', $event)"
        />
      </template>
    </LogsDrillDown>
  </div>
</template>

<script lang="ts" setup>
import { computed, defineAsyncComponent, ref, watch } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import { useI18nTyped } from "@/types/i18n";
import { streamSchemaQuery } from "@/services/stream.queries";
import QueryErrorState from "@/components/common/QueryErrorState.vue";
import EmptyStateActionCard from "@/lib/core/EmptyState/EmptyStateActionCard.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import LogsDrillDownStreamSelect from "@/plugins/logs/LogsDrillDownStreamSelect.vue";
import type { PickerStream } from "@/composables/useStreamPickerOptions";
import type {
  DrillDownAction,
  DrillDownPreset,
  DrillDownRange,
  DrillDownSides,
  DrillDownStreamField,
} from "@/plugins/logs/drilldown/types";
import {
  customSelectionFor,
  drillDownFields,
  type TracesDrillDownState,
} from "./tracesDrillDownState";

const LogsDrillDown = defineAsyncComponent(
  () => import("@/plugins/logs/drilldown/LogsDrillDown.vue"),
);

const props = defineProps<{
  streamName: string;
  streams: readonly PickerStream[];
  range: DrillDownRange;
  /** The search's WHERE body the analysis runs within. */
  baseFilter: string;
  runKey: number;
  /** Span rows of the last search, which rank the fields worth scoring first. */
  samples: Record<string, unknown>[];
  state: TracesDrillDownState;
  /** Field-list width in percent, shared with the Traces page's own field list. */
  sidebarWidth?: number;
}>();

const emit = defineEmits<{
  "update:state": [value: TracesDrillDownState];
  "update:analyzing": [value: boolean];
  sides: [sides: DrillDownSides];
  action: [action: DrillDownAction, fields: DrillDownStreamField[]];
  "stream-change": [stream: string];
  "update:sidebarWidth": [value: number];
}>();

const { t } = useI18nTyped();
const store = useStore();

const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

const schemaQuery = useQuery(() => streamSchemaQuery(org.value, props.streamName, "traces"));

const fields = computed<DrillDownStreamField[] | null>(() => {
  const schema: DrillDownStreamField[] | undefined = schemaQuery.data.value?.schema;
  return schema ? drillDownFields(schema) : null;
});

const schemaError = computed<string>(() => {
  const error = schemaQuery.error.value as {
    response?: { data?: { message?: string } };
    message?: string;
  } | null;
  return error?.response?.data?.message ?? error?.message ?? "";
});

const customSelection = computed(() => customSelectionFor(props.state));

const actionLabels = computed(() => ({ showLogs: t("traces.drillDownShowSpans") }));

const patch = (next: Partial<TracesDrillDownState>) =>
  emit("update:state", { ...props.state, ...next });

// Traces windows end exclusively (bucket and picker ends); the shared engine reads the end as inclusive.
const engineSelection = computed<DrillDownRange | null>(() =>
  props.state.selection
    ? { start: props.state.selection.start, end: props.state.selection.end - 1 }
    : null,
);

// A brushed window replaces the heatmap box, so its duration band goes with it.
const onSelection = (selection: DrillDownRange | null) =>
  patch({
    selection: selection ? { start: selection.start, end: selection.end + 1 } : null,
    duration: null,
  });

// The box is the custom selection; clearing it clears its window too.
const onCustomSelection = (custom: { sql: string; label: string } | null) => {
  if (custom === null) patch({ selection: null, duration: null });
};

// A custom selection wins over a preset, so picking one drops the box.
const onPreset = (preset: DrillDownPreset | null) =>
  patch({ preset, ...(props.state.duration ? { selection: null, duration: null } : {}) });

const isEditable = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest("input, textarea, select") !== null);

// Esc clears the selection, box band included.
const onKeydown = (event: KeyboardEvent) => {
  if (event.key !== "Escape" || event.defaultPrevented || isEditable(event.target)) return;
  if (!props.state.selection) return;
  event.preventDefault();
  patch({ selection: null, duration: null });
};

const drillDownRef = ref<{ cancel: () => void } | null>(null);

// An unmounted analysis never reports its end, so the page's run button would stay on Cancel.
watch(drillDownRef, (instance) => {
  if (!instance) emit("update:analyzing", false);
});

defineExpose({ cancel: () => drillDownRef.value?.cancel() });
</script>
