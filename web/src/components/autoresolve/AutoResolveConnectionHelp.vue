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
    class="border-border-default flex flex-col gap-1 border-t px-3 py-2 text-xs"
    :data-test="`${testPrefix}-connections-what`"
  >
    <p class="text-text-secondary m-0">{{ t("autoresolve.connectionPicker.whatIsMcp") }}</p>
    <span class="flex flex-wrap gap-x-3 gap-y-1">
      <!-- A new tab keeps the goal and the chosen MCPs on this page. -->
      <a
        v-if="isAdmin"
        :href="toolsetsHref"
        target="_blank"
        rel="noopener noreferrer"
        class="text-text-link font-semibold hover:underline"
        :data-test="`${testPrefix}-connections-add-toolset`"
      >
        {{ t("autoresolve.connectionPicker.addToolset") }}
      </a>
      <a
        :href="AI_TOOLSETS_DOCS_URL"
        target="_blank"
        rel="noopener noreferrer"
        class="text-text-link font-semibold hover:underline"
        :data-test="`${testPrefix}-connections-docs`"
      >
        {{ t("autoresolve.connectionPicker.docs") }}
      </a>
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import { useI18nTyped } from "@/types/i18n";
import { isOrgAdmin } from "@/utils/orgAdmin";
import { AI_TOOLSETS_DOCS_URL, toolsetsRoute } from "@/utils/autoresolve/autoresolveText";

defineProps<{ testPrefix: string }>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const store = useStore();
// The AI Toolsets page is admin only.
const isAdmin = computed(() => isOrgAdmin(store?.state));
const toolsetsHref = computed(() => router.resolve(toolsetsRoute(orgId.value)).href);
</script>
