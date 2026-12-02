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
  <FeatureLockBoundary :feature="lockedFeature">
    <!-- A toolset form takes the page header, with a back link to the list, as Settings editors do. -->
    <OPageLayout
      :title="pageTitle"
      :icon="toolsetForm ? undefined : assistantGlyph.assistant"
      :subtitle="toolsetForm ? undefined : t('assistant.settings.subtitle')"
      :back="toolsetForm ? toolsetBack : undefined"
      :title-data-test="toolsetForm ? 'ai-toolset-form-title' : 'settings-assistant-page-title'"
      data-assistant-surface
      :tabs-below="!toolsetForm"
      bleed
    >
      <template v-if="!toolsetForm" #header-tabs>
        <FeatureLockExempt>
          <OTabs :model-value="activeTab" align="left" data-test="settings-assistant-tabs">
            <ORouteTab
              v-for="entry in TABS"
              :key="entry.id"
              :name="entry.id"
              :label="t(entry.labelKey)"
              :icon="entry.icon"
              :to="{
                name: 'assistantSettings',
                params: { tab: entry.id },
                query: { org_identifier: page.org.value },
              }"
              :data-test="`settings-assistant-tab-${entry.id}`"
            />
          </OTabs>
        </FeatureLockExempt>
      </template>
      <component
        :is="listTab ? 'div' : ConstrainedPage"
        v-bind="listTab ? LIST_BODY : FORM_BODY"
        :data-test="`settings-assistant-panel-${activeTab}`"
      >
        <div
          v-if="adminHelper || offInDeployment"
          :class="['flex flex-col gap-4', listTab ? 'px-page-edge pt-3' : 'pb-4']"
        >
          <div
            v-if="adminHelper"
            class="border-border-default rounded-surface flex flex-wrap items-center gap-3 border p-3"
            data-test="settings-assistant-admin-only"
          >
            <p class="text-text-body min-w-0 flex-1 text-sm">
              {{ t("assistant.settings.adminOnly") }}
            </p>
            <AssistantAskAdminPopover kind="settings" :org="page.org.value">
              <template #trigger>
                <OButton
                  variant="outline"
                  size="sm-action"
                  class="max-md:min-h-11"
                  data-test="settings-assistant-ask-admin"
                  >{{ t("assistant.gate.noPermission.askAdmin") }}</OButton
                >
              </template>
            </AssistantAskAdminPopover>
          </div>
          <p
            v-if="offInDeployment"
            class="text-text-secondary text-sm"
            data-test="settings-assistant-off-in-deployment"
          >
            {{ t("assistant.settings.offInDeployment") }}
          </p>
        </div>
        <component
          :is="TAB_COMPONENTS[activeTab]"
          :key="`${page.org.value}:${activeTab}`"
          ref="panel"
          :class="listTab ? 'min-h-0 flex-1' : ''"
        />
      </component>
    </OPageLayout>
  </FeatureLockBoundary>
</template>

<script lang="ts">
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { I18nKey } from "@/types/i18n";

export type AssistantSettingsTab =
  | "status"
  | "access"
  | "data"
  | "history"
  | "usage"
  | "toolsets"
  | "memory"
  | "permissions"
  | "activity";

export interface AssistantSettingsViewProps {
  tab?: AssistantSettingsTab;
}

/** The tabs this build renders, in strip order; an unknown or unbuilt tab id lands on Status. */
export const SETTINGS_TABS: {
  id: AssistantSettingsTab;
  labelKey: I18nKey;
  icon: IconName;
  writes: boolean;
  /** A table tab runs full width and height, like every Settings list; the rest sit in the form column. */
  list: boolean;
}[] = [
  {
    id: "status",
    labelKey: "assistant.settings.tabs.status",
    icon: "monitor-heart",
    writes: true,
    list: false,
  },
  {
    id: "access",
    labelKey: "assistant.settings.tabs.access",
    icon: "manage-accounts",
    writes: true,
    list: false,
  },
  {
    id: "data",
    labelKey: "assistant.settings.tabs.data",
    icon: "database",
    writes: true,
    list: false,
  },
  {
    id: "history",
    labelKey: "assistant.settings.tabs.history",
    icon: "history",
    writes: false,
    list: false,
  },
  {
    id: "usage",
    labelKey: "assistant.settings.tabs.usage",
    icon: "data-usage",
    writes: false,
    list: false,
  },
  {
    id: "toolsets",
    labelKey: "assistant.settings.tabs.toolsets",
    icon: "build",
    writes: false,
    list: true,
  },
  {
    id: "memory",
    labelKey: "assistant.settings.tabs.memory",
    icon: "psychology",
    writes: false,
    list: true,
  },
  {
    id: "permissions",
    labelKey: "assistant.settings.tabs.permissions",
    icon: "verified-user",
    writes: false,
    list: true,
  },
  {
    id: "activity",
    labelKey: "assistant.settings.tabs.activity",
    icon: "timeline",
    writes: false,
    list: true,
  },
];
</script>

<script setup lang="ts">
import { computed, ref, watch, type Component } from "vue";
import { useRouter } from "vue-router";

import { provideAssistantSurface } from "@/components/ai-assistant/common/assistantUi";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import ConstrainedPage from "@/components/common/ConstrainedPage.vue";
import FeatureLockBoundary from "@/components/common/FeatureLockBoundary.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import AssistantAskAdminPopover from "@/components/ai-assistant/gate/AssistantAskAdminPopover.vue";
import { useAssistantName } from "@/composables/assistant";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORouteTab from "@/lib/navigation/Tabs/ORouteTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import { useI18nTyped } from "@/types/i18n";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";

import AccessTab from "./AccessTab.vue";
import ActivityTab from "./ActivityTab.vue";
import DataTab from "./DataTab.vue";
import HistoryTab from "./HistoryTab.vue";
import PermissionsTab from "./PermissionsTab.vue";
import StatusTab from "./StatusTab.vue";
import ToolsetsTab from "./ToolsetsTab.vue";
import MemoryTab from "./MemoryTab.vue";
import UsageTab from "./UsageTab.vue";
import { useAssistantSettingsPage } from "./useAssistantSettingsPage";

// Overlays opened from here are teleported to body, so they carry the assistant colour roles with them.
provideAssistantSurface();

// Toolsets and AI Memory are self-hosted enterprise only, as their old Settings pages were.
const TABS = SETTINGS_TABS.filter(
  (entry) =>
    (entry.id !== "toolsets" && entry.id !== "memory") ||
    checkFeatureAccess("aiToolsets", buildFeatureGateContext()).allowed,
);

const FORM_BODY = { size: "lg", align: "left", padded: false, class: "px-page-edge py-3" } as const;
const LIST_BODY = { class: "flex h-full min-h-0 flex-col" } as const;

const TAB_COMPONENTS: Partial<Record<AssistantSettingsTab, Component>> = {
  status: StatusTab,
  access: AccessTab,
  data: DataTab,
  history: HistoryTab,
  usage: UsageTab,
  toolsets: ToolsetsTab,
  memory: MemoryTab,
  permissions: PermissionsTab,
  activity: ActivityTab,
};

const props = withDefaults(defineProps<AssistantSettingsViewProps>(), { tab: undefined });

const { t } = useI18nTyped();
const name = useAssistantName();
const router = useRouter();
const page = useAssistantSettingsPage();

const panel = ref<{ closeForm?: () => void } | null>(null);

const known = computed(() => TABS.find((entry) => entry.id === props.tab));
const activeTab = computed<AssistantSettingsTab>(() => known.value?.id ?? "status");
// The old `ai_toolsets` route was license-tagged; the tab now carries that page lock.
const { locked: toolsetsLocked } = useLicenseLock("ai_toolsets");
const lockedFeature = computed(() =>
  activeTab.value === "toolsets" && toolsetsLocked.value ? "ai_toolsets" : null,
);
const adminHelper = computed(() => !page.isAdmin.value && (known.value?.writes ?? true));
const offInDeployment = computed(() => !page.aiEnabled.value && activeTab.value !== "status");
const listTab = computed(() => known.value?.list ?? false);
const toolsetForm = computed(() => {
  const action = router.currentRoute.value.query.action;
  return activeTab.value === "toolsets" && (action === "add" || action === "edit") ? action : null;
});
const pageTitle = computed(() => {
  if (toolsetForm.value === "edit") return t("assistant.toolsets.form.editTitle");
  if (toolsetForm.value === "add") return t("assistant.toolsets.form.newTitle");
  return t("assistant.settings.pageTitle", name);
});
const toolsetBack = computed(() => ({
  label: t("assistant.settings.tabs.toolsets"),
  onClick: () => panel.value?.closeForm?.(),
  dataTest: "ai-toolset-back-btn",
}));

watch(
  () => props.tab,
  (tab) => {
    if (tab && known.value) return;
    void router.replace({
      name: "assistantSettings",
      params: { tab: "status" },
      query: router.currentRoute.value.query,
    });
  },
  { immediate: true },
);
</script>
