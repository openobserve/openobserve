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
    class="rounded-t-default sticky top-0 z-1999 flex h-7.5 items-center justify-start bg-[color-mix(in_srgb,currentColor_5%,transparent)]"
    data-test="trace-header"
    :style="
      isSidebarOpen && {
        width: splitterWidth + 'px',
      }
    "
  >
    <div
      class="relative flex flex-nowrap items-center justify-start px-2"
      :style="{
        width: splitterWidth + 'px',
      }"
      data-test="trace-header-operation-name"
    >
      {{ t("traces.traceHeader.operationName") }}
      <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- mouse grip for the divider below it, which is a focusable separator with arrow keys -->
      <div
        class="bg-accent absolute -top-0.5 -right-2.5 z-10 inline-flex h-5 w-5 cursor-col-resize items-center justify-center rounded-full"
        @mousedown="handleMouseDown"
        data-test="trace-header-resize-btn"
      >
        <OIcon name="drag-indicator" size="sm" class="text-white" />
      </div>
    </div>
    <div
      class="@container/tics relative flex flex-nowrap items-center justify-start"
      :style="{
        width: `calc(100% - ${splitterWidth}px)`,
      }"
      data-test="trace-header-tics"
      v-if="!isSidebarOpen && baseTracePosition && baseTracePosition.tics?.length"
    >
      <div class="w-1/4 ps-3 text-xs" data-test="trace-header-tic-label-0">
        {{ baseTracePosition.tics?.[0]?.label || "" }}
      </div>
      <div class="w-1/4 ps-1 text-xs" data-test="trace-header-tic-label-1">
        <span class="@max-3xs/tics:hidden">{{ baseTracePosition.tics?.[1]?.label || "" }}</span>
      </div>
      <div class="w-1/4 ps-1 text-xs" data-test="trace-header-tic-label-2">
        <span class="@max-3xs/tics:hidden">{{ baseTracePosition.tics?.[2]?.label || "" }}</span>
      </div>
      <!-- A narrow quarter can't fit two labels, so it keeps only the trace end. -->
      <div
        class="@container/lastq flex w-1/4 items-center justify-between gap-1 px-1 text-xs @max-3xs/tics:justify-end"
        data-test="trace-header-tic-label-3"
      >
        <div class="hidden @min-[8rem]/lastq:block">
          {{ baseTracePosition.tics?.[3]?.label || "" }}
        </div>
        <div class="ms-auto">{{ baseTracePosition.tics?.[4]?.label || "" }}</div>
      </div>
      <div
        v-for="(tick, index) in baseTracePosition['tics']"
        class="trace-tic bg-border-default absolute -top-0.75 z-1 h-6.5 w-px"
        :class="{
          'z-5 hidden': index === 0,
          '@max-3xs/tics:hidden': index === 3,
        }"
        :key="tick.value + index"
        :style="{
          left: tick.left,
        }"
        :data-test="`trace-header-tic-line-${index}`"
      ></div>
    </div>
  </div>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";

export default defineComponent({
  name: "TraceNavbar",
  components: { OIcon },
  props: {
    baseTracePosition: {
      type: Object,
      default: () => null,
    },
    spanDimensions: {
      type: Object,
      default: () => {},
    },
    splitterWidth: {
      type: Number,
      default: 0,
    },
    isSidebarOpen: {
      type: Boolean,
      default: false,
    },
  },
  methods: {
    handleMouseDown(event: any) {
      this.$emit("resize-start", event); // Pass the MouseEvent to the parent
    },
  },

  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    return {
      store,
      t,
    };
  },
});
</script>
