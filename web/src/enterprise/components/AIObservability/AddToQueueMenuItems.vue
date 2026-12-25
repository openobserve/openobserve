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

<!-- The queue list and Manage queues link, shared by the Add to queue menu and submenus. -->
<template>
  <ODropdownGroup :label="t('aiObservability.discovery.addToQueueMenu.sectionTitle')">
    <span
      v-if="loading"
      class="text-text-secondary block px-3 py-2 text-xs"
      data-test="add-to-queue-menu-loading"
    >
      {{ t("aiObservability.discovery.addToQueueMenu.loading") }}
    </span>
    <span
      v-else-if="!queues.length"
      class="text-text-secondary block px-3 py-2 text-xs"
      data-test="add-to-queue-menu-empty"
    >
      {{ t("aiObservability.discovery.addToQueueMenu.noQueues") }}
    </span>
    <template v-else>
      <ODropdownItem
        v-for="queue in queues"
        :key="queue.id"
        :disabled="disabled || !accepts(queue)"
        :data-test="`add-to-queue-menu-item-${queue.id}`"
        @select="onSelect(queue)"
      >
        <span class="flex min-w-0 flex-col">
          <OTruncatedText class="font-medium">{{ raw(queue.name) }}</OTruncatedText>
          <span class="text-text-secondary text-2xs">
            {{
              accepts(queue)
                ? t("aiObservability.discovery.addToQueueMenu.dimensions", {
                    count: queue.scoreConfigs.length,
                  })
                : t("aiObservability.discovery.addToQueueMenu.accepts", {
                    types: refTypeList(queue),
                  })
            }}
          </span>
        </span>
      </ODropdownItem>
    </template>
  </ODropdownGroup>

  <ODropdownSeparator />

  <ODropdownItem
    icon-left="format-list-bulleted"
    data-test="add-to-queue-menu-manage"
    @select="manageQueues"
  >
    {{ t("aiObservability.discovery.addToQueueMenu.manageQueues") }}
  </ODropdownItem>
</template>

<script setup lang="ts">
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { DiscoveryScope } from "@/services/llm-discovery.service";
import type { LlmQueue } from "@/services/llm-queues.service";

defineOptions({ name: "AddToQueueMenuItems" });

const props = withDefaults(
  defineProps<{
    scope: DiscoveryScope;
    queues: LlmQueue[];
    loading?: boolean;
    disabled?: boolean;
  }>(),
  { loading: false, disabled: false },
);

const emit = defineEmits<{
  (_e: "select", _queue: LlmQueue): void;
  (_e: "manage"): void;
}>();

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();

// A queue with no declared ref types accepts traces (the backend default).
function refTypes(queue: LlmQueue): string[] {
  return queue.allowedRefTypes.length ? queue.allowedRefTypes : ["trace"];
}

function accepts(queue: LlmQueue): boolean {
  return refTypes(queue).includes(props.scope);
}

function refTypeList(queue: LlmQueue) {
  return raw(refTypes(queue).join(", "));
}

function onSelect(queue: LlmQueue) {
  if (accepts(queue)) emit("select", queue);
}

// Navigation lives here so every host reaches Queues the same way.
function manageQueues() {
  emit("manage");
  router.push({
    name: "aiQueues",
    query: { org_identifier: store.state.selectedOrganization?.identifier ?? "" },
  });
}
</script>
