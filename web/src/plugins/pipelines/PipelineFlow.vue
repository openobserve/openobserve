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

<!-- src/components/PipelineFlow.vue -->
<template>
  <div data-test="pipeline-flow-container" class="flex items-center justify-between">
    <div
      data-test="pipeline-flow-unsaved-changes-warning-text"
      v-show="pipelineObj.dirtyFlag"
      class="text-status-warning-text border-status-warning-text rounded-default me-3 flex items-center border px-2"
    >
      <OIcon name="info" class="me-1" size="sm" />
      {{ t("pipeline.unsavedChangesDetected") }}
    </div>

    <!-- Edge deletion help notification -->
    <div
      v-if="showEdgeHelpNotification"
      class="edge-help-notification bg-surface-base text-text-body rounded-default border-border-default absolute top-5 left-1/2 z-1000 flex -translate-x-1/2 items-center border px-4 py-2.5 text-sm shadow-lg dark:shadow-lg"
    >
      <OIcon name="info" class="me-1" size="sm" />
      {{ t("pipeline.edgeDeleteHint") }}
    </div>
  </div>

  <VueFlow
    @drop="onDrop"
    ref="vueFlowRef"
    v-model:nodes="pipelineObj.currentSelectedPipeline.nodes"
    v-model:edges="pipelineObj.currentSelectedPipeline.edges"
    :connect-on-click="false"
    @node-change="onNodeChange"
    @nodes-change="onNodesChange"
    @edges-change="onEdgesChange"
    @edge-click="onEdgeClick"
    @connect="onConnect"
    @dragover="onDragOver"
    :default-viewport="{ zoom: 0.8 }"
    :min-zoom="0.2"
    :max-zoom="4"
    @dragleave="onDragLeave"
    class="basic-flow"
  >
    <template #edge-custom="customEdgeProps">
      <FlowEdge
        :id="customEdgeProps.id"
        :source-x="customEdgeProps.sourceX"
        :source-y="customEdgeProps.sourceY"
        :target-x="customEdgeProps.targetX"
        :target-y="customEdgeProps.targetY"
        :source-position="customEdgeProps.sourcePosition"
        :target-position="customEdgeProps.targetPosition"
        :data="customEdgeProps.data"
        :marker-end="customEdgeProps.markerEnd"
        :style="customEdgeProps.style"
        :is-in-view="false"
      />
    </template>
    <!-- Drag-over highlight: same role as OFile's drop target, so it shares
           --color-file-drag-bg (theme-aware; the old raw blue had no dark step).
           Stays a binding because the fill is driven by isDragOver at runtime. -->
    <DropzoneBackground
      class="[transition:background-color_0.2s_ease]"
      :class="isDragOver ? 'bg-file-drag-bg' : 'bg-transparent'"
    >
      <p v-if="isDragOver">{{ t("pipeline.dropHere") }}</p>
    </DropzoneBackground>
    <template #node-input="{ id, data }">
      <CustomNode :id="id" :data="data" io_type="input" />
    </template>
    <template #node-output="{ id, data }">
      <CustomNode :id="id" :data="data" io_type="output" />
    </template>
    <template #node-default="{ id, data }">
      <CustomNode :id="id" :data="data" io_type="default" />
    </template>
    <FlowControls :show-interactive="false" class="controls-grp" position="top-left">
      <!-- Node-rail toggle. `#top` puts it ABOVE zoom-in / zoom-out / fit-view
             (the default slot would append it below them). The glyph is a bare
             32x32 currentColor <svg>, exactly like Vue Flow's own control icons
             — an OIcon here rendered at a different weight and box, so it read
             as a foreign control in the stack. `.vue-flow__controls-button svg`
             does the sizing, so no width/height of our own. -->
      <template #top>
        <ControlButton
          data-test="pipeline-node-sidebar-collapse-btn"
          :title="
            pipelineObj.showNodePalette ? t('pipeline.collapseNodes') : t('pipeline.openNodes')
          "
          @click="pipelineObj.showNodePalette = !pipelineObj.showNodePalette"
        >
          <!-- » chevrons; mirrored in place to « once the rail is open. -->
          <svg viewBox="0 0 32 32">
            <path
              :transform="pipelineObj.showNodePalette ? 'translate(32,0) scale(-1,1)' : undefined"
              d="M2 5.5 5.5 2 19.5 16 5.5 30 2 26.5 12.5 16ZM14.5 5.5 18 2 32 16 18 30 14.5 26.5 25 16Z"
            />
          </svg>
        </ControlButton>
      </template>
    </FlowControls>
  </VueFlow>
  <!-- Empty-canvas start node. It is an OVERLAY, not a Vue Flow node: a real
         node would land in `currentSelectedPipeline.nodes` and show up in save,
         validation and the dirty flag. It borrows `vue-flow__node-input` so it
         is chrome-for-chrome the same card a Stream/Query source renders as —
         picking a source swaps the icon and label, and the frame never moves.
         Sits near the TOP, not the middle: the graph runs downwards, so the
         first node belongs where a source lives, leaving the canvas below it
         free for the steps that follow. -->

  <div v-if="needsSource" class="absolute top-32 left-1/2 z-10 -translate-x-1/2">
    <!-- Scaled by the LIVE viewport zoom. Real nodes are drawn inside
           `.vue-flow__viewport`, which carries the canvas transform, so at the
           default 0.8 zoom this overlay — a sibling of that transform, not a
           child — rendered 1.25x larger than the node it stands in for.
           Matching the zoom keeps it the size of the node it becomes.

           `relative!` / `origin-top!` undo two things `.vue-flow__node` sets for
           nodes VUE FLOW positions: `position:absolute` (which took this card
           out of flow, collapsing the centring wrapper to zero width) and
           `transform-origin:0 0` (which scaled it toward the top-left). This
           card is positioned by us, so it needs neither. -->
    <div
      role="button"
      tabindex="0"
      data-test="pipeline-flow-start-node"
      class="vue-flow__node vue-flow__node-input focus-visible:ring-accent relative! w-max origin-top! scale-[var(--ghost-zoom,1)] cursor-pointer! whitespace-nowrap focus-visible:ring-2 focus-visible:outline-none"
      :style="{ '--ghost-zoom': viewport.zoom }"
      @click="openSourcePicker($event)"
      @keydown.enter.self.prevent="openSourcePickerByKey($event)"
      @keydown.space.self.prevent="openSourcePickerByKey($event)"
    >
      <FlowNodeCard icon="add" io-type="input" :has-input="false" :has-output="false">
        <template #body>{{ t("pipeline.chooseSource") }}</template>
      </FlowNodeCard>
    </div>
  </div>
  <!-- Add UI elements or buttons to interact with the methods -->
</template>

<script lang="ts">
import { ref, onMounted, onBeforeUnmount, watch, computed } from "vue";
import type { Ref } from "vue";
import useNarrowPage from "@/composables/useNarrowPage";
import { VueFlow, useVueFlow } from "@vue-flow/core";
import type { VueFlowStore } from "@vue-flow/core";
import { ControlButton } from "@vue-flow/controls";
import FlowControls from "@/components/flow/FlowControls.vue";
// import vueFlowConfig from "./vueFlowConfig";
// Token-driven canvas styling: vue-flow node chrome and the input/default/output role colours.
import "@/components/flow/flow-canvas.css";
import CustomNode from "./CustomNode.vue";
import FlowEdge from "@/components/flow/FlowEdge.vue";
import FlowNodeCard from "@/components/flow/FlowNodeCard.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import DropzoneBackground from "./DropzoneBackground.vue";
import useDragAndDrop from "./useDnD";
import { useI18nTyped } from "@/types/i18n";

/* import the required styles */

import { useStore } from "vuex";

export default {
  components: {
    VueFlow,
    CustomNode,
    OIcon,
    DropzoneBackground,
    FlowControls,
    ControlButton,
    FlowEdge,
    FlowNodeCard,
  },
  setup() {
    const { t } = useI18nTyped();
    const {
      onDragOver,
      onDrop,
      onDragLeave,
      onNodeChange,
      onNodesChange,
      onEdgesChange,
      onConnect,
      validateConnection,
      openSourcePicker,
      pipelineObj,
    } = useDragAndDrop(t);
    const store = useStore();

    // Mirror the hook's drag-over state (pipelineObj.isDragOver) into a local
    // ref so the dropzone highlight and "Drop here" hint react to dragging.
    const isDragOver = ref(pipelineObj.isDragOver);
    watch(
      () => pipelineObj.isDragOver,
      (value) => {
        isDragOver.value = value;
      },
    );
    // The picker opens at the click point; a key press has none, so the card's own place stands in.
    const openSourcePickerByKey = (event: KeyboardEvent) => {
      const { left, top, width, height } = (
        event.currentTarget as HTMLElement
      ).getBoundingClientRect();
      openSourcePicker(
        new MouseEvent("click", { clientX: left + width / 2, clientY: top + height / 2 }),
      );
    };
    const vueFlowRef: Ref<VueFlowStore | null> = ref(null);
    const isCanvasEmpty = computed(() => pipelineObj.currentSelectedPipeline.nodes.length === 0);
    // The start node ("Choose a Source") shows whenever the pipeline has NO
    // SOURCE — not only when the canvas is empty. A pipeline needs exactly one
    // source, and the palette is collapsed by default, so if the user deletes
    // the source while other nodes remain they'd be stranded with no way to add
    // one back. Keying off "no input node" (io_type/type "input", the same
    // source test hasInputNodeFn uses) covers both the empty canvas and the
    // source-deleted-mid-graph case.
    const needsSource = computed(
      () =>
        !pipelineObj.currentSelectedPipeline.nodes.some(
          (n: any) => n.io_type === "input" || n.type === "input",
        ),
    );
    const showEdgeHelpNotification = ref(false);
    let notificationTimeout: ReturnType<typeof setTimeout> | null = null;
    let fitTimeout: ReturnType<typeof setTimeout> | null = null;

    // `viewport` is the live canvas transform; the empty-canvas start node
    // reads its zoom so it renders at the same scale as real nodes.
    const { setViewport, viewport } = useVueFlow();

    // Handle edge click events
    const onEdgeClick = () => {
      // Clear any existing timeout
      if (notificationTimeout) {
        clearTimeout(notificationTimeout);
        notificationTimeout = null;
      }

      // Always show notification on edge click (even if already visible)
      showEdgeHelpNotification.value = true;

      // Auto-hide notification after 3.5 seconds
      notificationTimeout = setTimeout(() => {
        showEdgeHelpNotification.value = false;
        notificationTimeout = null;
      }, 3500);
    };

    watch(
      () => pipelineObj.currentSelectedPipeline,
      () => {
        if (pipelineObj.dirtyFlag) {
          pipelineObj.dirtyFlag = false;
        }
      },
    );
    const fitToNodes = () => {
      if (!vueFlowRef.value) return;
      if (pipelineObj.currentSelectedPipeline.nodes.length > 4) {
        vueFlowRef.value.fitView({ padding: 0.1 });
      } else {
        vueFlowRef.value.fitView({ padding: 1 });
      }
    };
    const scheduleFitToNodes = () => {
      if (fitTimeout) clearTimeout(fitTimeout);
      fitTimeout = setTimeout(() => {
        fitTimeout = null;
        fitToNodes();
      }, 100);
    };
    onMounted(async () => {
      scheduleFitToNodes();
    });
    // On a narrow page a loaded pipeline (a new object, not a node pushed by the user) re-fits: its saved coordinates land off-screen.
    const narrowPage = useNarrowPage();
    watch([() => pipelineObj.currentSelectedPipeline, narrowPage], ([pipeline, narrow]) => {
      if (narrow && pipeline?.nodes?.length) scheduleFitToNodes();
    });
    onBeforeUnmount(() => {
      if (notificationTimeout) clearTimeout(notificationTimeout);
      if (fitTimeout) clearTimeout(fitTimeout);
    });

    function resetTransform() {
      setViewport({ x: 0, y: 0, zoom: 1 });
    }
    const zoomIn = () => {
      if (vueFlowRef.value) vueFlowRef.value.zoomIn();
    };

    const zoomOut = () => {
      if (vueFlowRef.value) vueFlowRef.value.zoomOut();
    };

    return {
      pipelineObj,
      onDragOver,
      onDrop,
      onDragLeave,
      isDragOver,
      onNodeChange,
      onNodesChange,
      onEdgesChange,
      onConnect,
      validateConnection,
      onEdgeClick,
      showEdgeHelpNotification,
      zoomIn,
      zoomOut,
      vueFlowRef,
      resetTransform,
      isCanvasEmpty,
      needsSource,
      openSourcePicker,
      openSourcePickerByKey,
      viewport,
      store,
      setViewport,
      t,
    };
  },
};
</script>

<style scoped>
/* keep(keyframes): entry animation for the edge-deletion help toast; the animation reference must live in this scoped block (not a Tailwind utility) so Vue's scoped keyframe-name hashing resolves it */
.edge-help-notification {
  animation: pipeline-flow-slide-down 0.3s ease-out;
}

@keyframes pipeline-flow-slide-down {
  from {
    opacity: 0;
    transform: translateX(-50%) translateY(-0.625rem);
  }
  to {
    opacity: 1;
    transform: translateX(-50%) translateY(0);
  }
}
</style>
