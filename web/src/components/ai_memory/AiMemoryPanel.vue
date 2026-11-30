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
  <OPopover
    v-if="available"
    side="bottom"
    align="end"
    content-class="w-[min(26rem,calc(100vw-1.5rem))] max-h-[70vh] overflow-x-hidden overflow-y-auto p-3"
  >
    <template #trigger>
      <OButton
        :variant="triggerVariant"
        :size="triggerSize"
        data-test="ai-memory-panel-btn"
        class="max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
        :aria-label="t('aiMemory.header')"
      >
        <OIcon name="psychology" size="sm" />
        <OTooltip :content="t('aiMemory.header')" />
      </OButton>
    </template>
    <div class="flex min-w-0 flex-col gap-4" data-test="ai-memory-panel">
      <AiMemoryEditor :target="{ scope: 'user' }" :title="t('aiMemory.yourNotes')" compact />
      <OSeparator />
      <AiMemoryEditor :target="{ scope: 'org' }" :title="t('aiMemory.orgMemory')" readonly compact>
        <template #actions>
          <OButton
            @click="openPage"
            variant="ghost"
            size="icon-xs"
            icon-left="open-in-new"
            :aria-label="t('aiMemory.editInSettings')"
            data-test="ai-memory-panel-link"
          >
            <OTooltip :content="t('aiMemory.editInSettings')" />
          </OButton>
        </template>
      </AiMemoryEditor>
    </div>
  </OPopover>
</template>

<script setup lang="ts">
import { computed, getCurrentInstance } from "vue";
import { useStore } from "vuex";
import { buildFeatureGateContext, checkFeatureAccess } from "@/utils/enterpriseFeatures";
import { featureState } from "@/utils/featureGate";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { useI18nTyped } from "@/types/i18n";
import AiMemoryEditor from "./AiMemoryEditor.vue";

withDefaults(
  defineProps<{
    triggerVariant?: "ghost" | "ghost-muted";
    triggerSize?: "icon" | "icon-sm" | "icon-xs-sq";
  }>(),
  { triggerVariant: "ghost", triggerSize: "icon-sm" },
);

const { t } = useI18nTyped();
const store = useStore();
const org = computed(() => store.state.selectedOrganization?.identifier);
// Memory and its settings tab ship with toolsets: the same edition gate and `ai_toolsets` license.
const available = computed(
  () =>
    checkFeatureAccess("aiToolsets", buildFeatureGateContext(store.state.zoConfig)).allowed &&
    featureState(store.state.zoConfig?.features, "ai_toolsets") === "enabled",
);
const router = getCurrentInstance()?.proxy?.$router;

function openPage() {
  void router?.push({ name: "aiMemory", query: { org_identifier: org.value } });
}
</script>
