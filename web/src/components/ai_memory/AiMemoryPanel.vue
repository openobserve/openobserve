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
    v-if="available"
    :class="row ? 'border-border-subtle shrink-0 border-t p-2' : 'contents'"
    data-test="ai-memory-panel-entry"
  >
    <OPopover
      v-model:open="open"
      :side="row ? 'top' : 'bottom'"
      :align="row ? 'start' : 'end'"
      :aria-label="t('aiMemory.header')"
      content-class="w-[min(26rem,calc(100vw-1.5rem))] max-h-[70vh] overflow-x-hidden overflow-y-auto p-4"
      @open-auto-focus="focusBody"
    >
      <template #trigger>
        <OButton
          v-if="row"
          variant="ghost"
          size="sm"
          block
          :icon-left="assistantGlyph.memory"
          class="justify-start! ps-3! pe-2! pointer-coarse:min-h-11"
          data-test="ai-memory-panel-btn"
        >
          {{ t("aiMemory.header") }}
        </OButton>
        <AssistantIconButton
          v-else
          :label="t('aiMemory.header')"
          :icon="assistantGlyph.memory"
          data-test="ai-memory-panel-btn"
        />
      </template>
      <div
        ref="body"
        tabindex="-1"
        class="flex min-w-0 flex-col gap-4 outline-none"
        data-test="ai-memory-panel"
      >
        <AiMemoryEditor :target="{ scope: 'user' }" :title="t('aiMemory.yourNotes')" compact />
        <OSeparator />
        <AiMemoryEditor
          :target="{ scope: 'org' }"
          :title="t('aiMemory.orgMemory')"
          readonly
          compact
        >
          <template v-if="isAdmin" #actions>
            <OButton
              variant="ghost"
              size="icon-xs-sq"
              icon-left="open-in-new"
              :aria-label="t('aiMemory.editInSettings')"
              data-test="ai-memory-panel-link"
              @click="openPage"
            >
              <OTooltip :content="t('aiMemory.editInSettings')" side="bottom" />
            </OButton>
          </template>
        </AiMemoryEditor>
      </div>
    </OPopover>
  </div>
</template>

<script setup lang="ts">
import { computed, getCurrentInstance, ref } from "vue";
import { useStore } from "vuex";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAssistantCapability } from "@/composables/assistant";
import { aiToolsetsState } from "@/utils/enterpriseFeatures";
import { isOrgAdmin } from "@/utils/orgAdmin";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { useI18nTyped } from "@/types/i18n";
import AiMemoryEditor from "./AiMemoryEditor.vue";

defineProps<{
  /** A labelled row pinned under the Chats rail, instead of the header's icon button. */
  row?: boolean;
}>();

const { t } = useI18nTyped();
const open = ref(false);
const body = ref<HTMLElement | null>(null);
const store = useStore();
const capability = useAssistantCapability();
const org = computed(() => store.state.selectedOrganization?.identifier);
// Memory and its settings page ship with toolsets: the same edition gate and `ai_toolsets` license.
const available = computed(
  () => capability.value.canChat !== "no" && aiToolsetsState(store.state.zoConfig) === "enabled",
);
// The settings page is admin only; members keep their own notes and read org memory here.
const isAdmin = computed(() => isOrgAdmin(store.state));
const router = getCurrentInstance()?.proxy?.$router;

// While the notes load, the first control is the settings link, whose tooltip would take the first Escape.
function focusBody(event: Event) {
  event.preventDefault();
  body.value?.focus();
}

function openPage() {
  open.value = false;
  void router?.push({ name: "aiMemory", query: { org_identifier: org.value } });
}
</script>
