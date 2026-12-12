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
  <OPageLayout
    :title="pageTitle"
    :icon="toolsetForm ? undefined : 'build'"
    :subtitle="toolsetForm ? undefined : t('settings.aiToolsetsDesc')"
    :back="toolsetForm ? toolsetBack : undefined"
    :title-data-test="toolsetForm ? 'ai-toolset-form-title' : 'ai-toolsets-page-title'"
    data-assistant-surface
    bleed
    :tabs-below="sharedAppsTab"
    data-test="ai-toolsets-page"
  >
    <template v-if="sharedAppsTab" #header-tabs>
      <OTabs
        :model-value="view"
        align="left"
        data-test="ai-toolsets-view-tabs"
        @change="onViewChange"
      >
        <OTab
          name="toolsets"
          :label="t('aiToolset.sharedApps.tabToolsets')"
          icon="build"
          data-test="ai-toolsets-view-toolsets"
        />
        <OTab
          name="shared_apps"
          :label="t('aiToolset.sharedApps.tab')"
          icon="key"
          data-test="ai-toolsets-view-shared-apps"
        />
      </OTabs>
    </template>
    <template v-if="!toolsetForm" #actions>
      <div :id="PAGE_ACTIONS_SLOT_ID" class="flex items-center gap-2"></div>
    </template>
    <div class="flex h-full min-h-0 flex-col">
      <div v-if="!page.aiEnabled.value" class="px-page-edge pt-3">
        <OInlineNotice
          variant="warning"
          :text="t('assistant.settings.offInDeployment')"
          data-test="ai-toolsets-off-in-deployment"
        />
      </div>
      <SharedOAuthAppsTab
        v-if="view === 'shared_apps'"
        :key="page.org.value"
        class="min-h-0 flex-1 overflow-auto"
      />
      <ToolsetsTab v-else ref="panel" :key="page.org.value" class="min-h-0 flex-1" />
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, provide, ref } from "vue";
import { useRouter } from "vue-router";

import { provideAssistantSurface } from "@/components/ai-assistant/common/assistantUi";
import { useFeatureLock } from "@/composables/useFeatureLock";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import { useI18nTyped } from "@/types/i18n";

import SharedOAuthAppsTab from "./assistant/SharedOAuthAppsTab.vue";
import ToolsetsTab from "./assistant/ToolsetsTab.vue";
import { SETTINGS_SLOTS_KEY, useAssistantSettingsPage } from "./assistant/useAssistantSettingsPage";
import { PAGE_ACTIONS_SLOT_ID } from "./pageActionsSlot";

// Overlays opened from here are teleported to body, so they carry the assistant colour roles with them.
provideAssistantSurface();
provide(SETTINGS_SLOTS_KEY, { actions: ref(true) });

const { t } = useI18nTyped();
const router = useRouter();
const page = useAssistantSettingsPage();
const { locked } = useFeatureLock();

const panel = ref<{ closeForm?: () => Promise<void> } | null>(null);

const toolsetForm = computed(() => {
  // A locked page never mounts the form, so its header and back action must not appear either.
  if (locked.value) return null;
  const action = router.currentRoute.value.query.action;
  return action === "add" || action === "edit" || action === "view" ? action : null;
});
// The installation's apps live in `_meta`, so no other org has the view; the server refuses it there too.
const sharedAppsTab = computed(
  () => !locked.value && !toolsetForm.value && page.isMetaOrg.value && page.isAdmin.value,
);
const view = computed(() =>
  sharedAppsTab.value && router.currentRoute.value.query.view === "shared_apps"
    ? "shared_apps"
    : "toolsets",
);

function onViewChange(name: string | number) {
  const { view: _view, ...rest } = router.currentRoute.value.query;
  void router.push({ query: name === "shared_apps" ? { ...rest, view: "shared_apps" } : rest });
}

const pageTitle = computed(() => {
  if (toolsetForm.value === "view") return t("assistant.toolsets.form.viewTitle");
  if (toolsetForm.value === "edit") return t("assistant.toolsets.form.editTitle");
  if (toolsetForm.value === "add") return t("assistant.toolsets.form.newTitle");
  return t("aiToolset.header");
});
const toolsetBack = computed(() => ({
  label: t("aiToolset.header"),
  onClick: () => void panel.value?.closeForm?.(),
  dataTest: "ai-toolset-back-btn",
}));
</script>
