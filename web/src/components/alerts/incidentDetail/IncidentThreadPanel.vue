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

<!-- The investigation thread beside every tab: a column on a wide page, a drawer on a narrow one. -->
<template>
  <div
    v-if="open && lgUp"
    class="border-border-default flex min-h-0 w-85 shrink-0 flex-col border-s"
    data-test="incident-thread-panel"
  >
    <RcaThreadColumn
      ref="threadColumn"
      variant="panel"
      v-bind="view.column"
      :run-label="view.runLabel"
      :timezone="timezone"
      v-on="passed"
      @close="close"
    />
  </div>
  <ODrawer
    v-else-if="!lgUp"
    v-model:open="open"
    size="sm"
    bleed
    :show-close="false"
    :aria-label="t('alerts.incidents.rcaThread.title')"
    data-test="incident-thread-drawer"
  >
    <div class="flex h-full min-h-0 flex-col">
      <RcaThreadColumn
        ref="threadColumn"
        variant="panel"
        v-bind="view.column"
        :run-label="view.runLabel"
        :timezone="timezone"
        v-on="passed"
        @close="open = false"
      />
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import RcaThreadColumn from "@/components/alerts/rca/RcaThreadColumn.vue";
import type { RcaThreadTarget, RcaThreadView } from "@/components/alerts/rca/useRcaThreadView";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import useBreakpoint from "@/composables/useBreakpoint";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<{ view: RcaThreadView }>();

const open = defineModel<boolean>("open", { required: true });

const emit = defineEmits<{
  /** Reconnect the live stream of a thread that could not be read. */
  retry: [];
  /** Show this evidence entry in the analysis. */
  "open-evidence": [number: number];
  /** Start a new analysis from a message the run did not take. */
  "reanalyze-with": [text: string];
  "open-case": [];
  /** Closed from the column's own button, which had the focus; a drawer gives it back itself. */
  closed: [];
}>();

const { t } = useI18nTyped();
const { lgUp } = useBreakpoint();
const timezone = useViewerTimezone();
const threadColumn = ref<InstanceType<typeof RcaThreadColumn> | null>(null);

const close = () => {
  open.value = false;
  emit("closed");
};
// On a narrow page the evidence and the dialog are behind the drawer, so it closes first.
const leave = () => {
  if (!lgUp.value) open.value = false;
};
const passed = {
  retry: () => emit("retry"),
  "open-evidence": (number: number) => {
    leave();
    emit("open-evidence", number);
  },
  "reanalyze-with": (text: string) => {
    leave();
    emit("reanalyze-with", text);
  },
  "open-case": () => emit("open-case"),
};

/** The part to bring forward once the thread is on the page; the drawer mounts it later. */
const pending = ref<RcaThreadTarget | null>(null);
watch(
  [threadColumn, pending],
  ([column, target]) => {
    if (!column || !target) return;
    pending.value = null;
    if (target === "latest") void column.scrollToLatest();
    else if (target === "composer") void column.focusComposer();
    else column.focusThread();
  },
  { flush: "post" },
);

/** Opens the panel and brings one part of the thread forward. */
const focus = (target: RcaThreadTarget) => {
  open.value = true;
  pending.value = target;
};

defineExpose({ focus });
</script>
