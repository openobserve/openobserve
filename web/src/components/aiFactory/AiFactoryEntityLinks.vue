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

<!--
  Links from an entity to its logs, metrics, traces and incidents. The server hands
  back relative UI urls already filtered to the entity.
-->
<template>
  <div v-if="entries.length" class="flex flex-wrap items-center gap-2" data-test="ai-factory-links">
    <span class="text-text-secondary text-xs">{{ t("aiFactory.fleet.links.title") }}</span>
    <OButton
      v-for="entry in entries"
      :key="entry.key"
      variant="outline"
      size="xs"
      :data-test="`ai-factory-link-${entry.key}`"
      @click="go(entry.url)"
    >
      {{ t(`aiFactory.fleet.links.${entry.key}`) }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";

import OButton from "@/lib/core/Button/OButton.vue";
import type { EntityLinks } from "@/services/ai_factory";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{ links?: EntityLinks | null }>();

const { t } = useI18nTyped();
const router = useRouter();

const entries = computed(() =>
  (["logs", "metrics", "traces", "incidents"] as const)
    .filter((key) => !!props.links?.[key])
    .map((key) => ({ key, url: props.links?.[key] as string })),
);

const go = (url: string) => router.push(url);
</script>
