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
    class="scroll h-full w-full overflow-auto [anchor-scope:all]"
    data-test="html-renderer-scroll-container"
  >
    <div
      ref="contentRef"
      class="min-h-full shrink-0"
      :id="scopeId"
      :class="['prose prose-sm max-w-none px-2 py-1', isDark && 'prose-invert']"
      data-test="html-renderer"
    ></div>
    <Teleport v-for="embed in refusedEmbeds" :key="embed.key" :to="embed.slot">
      <OBanner
        variant="info"
        dense
        icon="block"
        :content="
          t(
            embed.guarded
              ? 'dashboard.htmlPanelEmbedBlockedDataPanel'
              : 'dashboard.htmlPanelEmbedBlocked',
          )
        "
        data-test="html-renderer-blocked-embed"
      />
    </Teleport>
  </div>
</template>

<script lang="ts">
import { defineComponent, computed, inject, onMounted, ref, shallowRef, watch } from "vue";
import { useTheme } from "@/composables/useTheme";
import { useI18nTyped } from "@/types/i18n";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import {
  escapeHtmlValue,
  processVariableContent,
} from "@/utils/dashboard/variables/variablesUtils";
import {
  hasAuthorStyle,
  PANEL_SCOPE_PREFIX,
  sanitizeHtmlPanel,
} from "@/utils/dashboard/htmlPanelSanitizer";
import {
  GUARDED_DASHBOARD_KEY,
  fillMasked,
  guardPanelResources,
  randomHex,
  referencesDataVariable,
  type DataVariableMask,
} from "@/utils/dashboard/panelResourceGuard";

let refusedEmbedSeq = 0;

type RefusedEmbed = { key: number; slot: HTMLElement; guarded: boolean };

export default defineComponent({
  name: "HTMLRenderer",
  components: { OBanner },
  props: {
    htmlContent: {
      type: String,
      default: "",
    },
    variablesData: {
      type: Object,
      default: () => ({}),
    },
    tabId: {
      type: String,
      default: undefined,
    },
    panelId: {
      type: String,
      default: undefined,
    },
  },
  setup(props): any {
    const { isDark } = useTheme();
    const { t } = useI18nTyped();
    const contentRef = ref<HTMLElement | null>(null);
    const refusedEmbeds = shallowRef<RefusedEmbed[]>([]);
    const guardedDashboard = inject(GUARDED_DASHBOARD_KEY, null);
    const scopeId = `${PANEL_SCOPE_PREFIX}${randomHex()}`;

    const fillVariables = (mask?: DataVariableMask) =>
      // No allLabel: html panels keep the raw sentinel so hand-built var-x=_o2_all_ links round-trip.
      processVariableContent(
        props.htmlContent,
        props.variablesData,
        { tabId: props.tabId, panelId: props.panelId },
        { escapeValue: escapeHtmlValue, mask },
      );

    const processedContent = computed(() => fillVariables());

    // re-serializing through v-html would let CSSOM-decoded text re-parse as markup
    const renderContent = () => {
      const slots: RefusedEmbed[] = [];
      const refuse = (guarded: boolean) => (slot: HTMLElement) =>
        slots.push({ key: ++refusedEmbedSeq, slot, guarded });
      const prefix = `#${scopeId}`;
      const fragment = sanitizeHtmlPanel(processedContent.value ?? "", prefix, refuse(false));
      // a style rule can read page state and toggle this panel's own loads, so a styled panel is guarded too
      const guardAll = guardedDashboard?.value === true || hasAuthorStyle(fragment);
      if (guardAll || referencesDataVariable(props.htmlContent, props.variablesData)) {
        const { masked, usesData } = fillMasked(fillVariables);
        if (guardAll || usesData)
          guardPanelResources(fragment, sanitizeHtmlPanel(masked, prefix), refuse(true));
      }
      contentRef.value?.replaceChildren(fragment);
      refusedEmbeds.value = slots;
    };

    onMounted(renderContent);
    watch([processedContent, () => guardedDashboard?.value], renderContent, { flush: "post" });

    return {
      t,
      contentRef,
      refusedEmbeds,
      isDark,
      scopeId,
      processedContent,
    };
  },
});
</script>
