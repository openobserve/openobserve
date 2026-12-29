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
    data-test="markdown-renderer-scroll-container"
  >
    <div
      ref="contentRef"
      :class="['prose prose-sm max-w-none px-2 py-1', isDark && 'prose-invert']"
      data-test="markdown-renderer"
    ></div>
  </div>
</template>

<script lang="ts">
import { defineComponent, inject, ref, watchEffect } from "vue";
import { useTheme } from "@/composables/useTheme";
import { renderMarkdownPanel } from "@/utils/dashboard/markdownPanel";
import { GUARDED_DASHBOARD_KEY } from "@/utils/dashboard/panelResourceGuard";
import { useI18nTyped } from "@/types/i18n";

export default defineComponent({
  name: "MarkdownRenderer",
  props: {
    markdownContent: {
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
    const guardedDashboard = inject(GUARDED_DASHBOARD_KEY, null);

    // Compare against the previous output because interactions can change the mounted DOM.
    let previousOutput: Node | undefined;
    watchEffect(
      () => {
        const fragment = renderMarkdownPanel(
          props.markdownContent,
          props.variablesData,
          { tabId: props.tabId, panelId: props.panelId },
          {
            allLabel: t("dashboard.variableQueryValueSelector.all"),
            guardAll: guardedDashboard?.value === true,
          },
        );
        if (!contentRef.value || previousOutput?.isEqualNode(fragment)) return;
        previousOutput = fragment.cloneNode(true);
        contentRef.value.replaceChildren(fragment);
      },
      { flush: "post" },
    );

    return {
      isDark,
      contentRef,
    };
  },
});
</script>
