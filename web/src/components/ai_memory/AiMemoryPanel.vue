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
    v-model:open="open"
    :anchor="anchor ?? undefined"
    side="bottom"
    align="end"
    :aria-label="t('aiMemory.header')"
    content-class="w-[min(26rem,calc(100vw-1.5rem))] max-h-[70vh] overflow-x-hidden overflow-y-auto p-4"
    @open-auto-focus="focusBody"
    @close-auto-focus="(event) => emit('close-auto-focus', event)"
  >
    <template v-if="anchor === undefined" #trigger>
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
    <div
      ref="body"
      tabindex="-1"
      class="flex min-w-0 flex-col gap-4 outline-none"
      data-test="ai-memory-panel"
    >
      <AiMemoryEditor :target="{ scope: 'user' }" :title="t('aiMemory.yourNotes')" compact />
      <OSeparator />
      <AiMemoryEditor :target="{ scope: 'org' }" :title="t('aiMemory.orgMemory')" readonly compact>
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
</template>

<script setup lang="ts">
import { computed, getCurrentInstance, ref } from "vue";
import { useStore } from "vuex";
import { aiToolsetsState } from "@/utils/enterpriseFeatures";
import { isOrgAdmin } from "@/utils/orgAdmin";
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
    /** Opens against this element instead of drawing its own trigger; null while it mounts. */
    anchor?: Element | null;
  }>(),
  { triggerVariant: "ghost", triggerSize: "icon-sm", anchor: undefined },
);

const open = defineModel<boolean>("open", { default: false });

const emit = defineEmits<{
  /** The popover is unmounting; a host that opened it from a menu hands focus back there. */
  (e: "close-auto-focus", event: Event): void;
}>();

const { t } = useI18nTyped();
const body = ref<HTMLElement | null>(null);
const store = useStore();
const org = computed(() => store.state.selectedOrganization?.identifier);
// Memory and its settings page ship with toolsets: the same edition gate and `ai_toolsets` license.
const available = computed(() => aiToolsetsState(store.state.zoConfig) === "enabled");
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
