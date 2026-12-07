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

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { useI18nTyped } from "@/types/i18n";
import type { McpRegionNote } from "@/types/mcpOAuth";
import { regionNoteParts, type McpRegionPage } from "@/utils/mcpOAuth";

const props = defineProps<{
  region: McpRegionNote | null | undefined;
  org: string;
  page: McpRegionPage;
  testId: string;
}>();

const { t, locale } = useI18nTyped();

const note = computed(() => regionNoteParts(props.region, props.org, locale.value, props.page));
const regionLink = (href: string | null) =>
  href
    ? {
        href,
        target: "_blank",
        rel: "noopener noreferrer",
        class: "text-text-link underline underline-offset-2 hover:opacity-80",
      }
    : {};
</script>

<template>
  <OBanner v-if="note" icon="public" dense class="max-w-2xl" :data-test="`${testId}-note`">
    <i18n-t keypath="mcpOAuth.regionNote" tag="p">
      <template #region>
        <strong>{{ note.region }}</strong>
      </template>
      <template #others>
        <template v-if="note.kind === 'inline'">
          <template v-for="(part, index) in note.parts" :key="index">
            <component
              :is="part.href ? 'a' : 'span'"
              v-if="part.kind === 'region'"
              v-bind="regionLink(part.href)"
              class="whitespace-nowrap"
              >{{ part.name }}</component
            ><template v-else>{{ part.text }}</template>
          </template>
        </template>
        <OPopover v-else side="bottom" align="end" :aria-label="t('mcpOAuth.otherRegionsLabel')">
          <template #trigger>
            <OButton variant="link" :data-test="`${testId}-more`">
              {{ t("mcpOAuth.otherRegions", { count: note.regions.length }) }}
            </OButton>
          </template>
          <ul class="max-h-80 w-56 overflow-y-auto p-2 text-sm" :data-test="`${testId}-list`">
            <li v-for="(other, index) in note.regions" :key="index" class="px-2 py-1">
              <component :is="other.href ? 'a' : 'span'" v-bind="regionLink(other.href)">{{
                other.name
              }}</component>
            </li>
          </ul>
        </OPopover>
      </template>
    </i18n-t>
  </OBanner>
</template>
