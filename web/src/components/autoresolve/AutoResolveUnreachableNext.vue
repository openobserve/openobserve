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
  <p
    class="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"
    data-test="autoresolve-unreachable-next"
  >
    <span class="text-text-secondary">{{ t("autoresolve.run.outcome.unreachableNext") }}</span>
    <router-link
      v-if="isAdmin"
      :to="toolsetsRoute(orgId)"
      class="text-text-link font-semibold hover:underline"
      data-test="autoresolve-unreachable-check-toolsets"
    >
      {{ t("autoresolve.run.outcome.checkToolsets") }}
    </router-link>
    <router-link
      :to="{ name: 'autoresolve', query: { org_identifier: orgId, goal } }"
      class="text-text-link font-semibold hover:underline"
      data-test="autoresolve-unreachable-start-new"
    >
      {{ t("autoresolve.run.outcome.startNew") }}
    </router-link>
  </p>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import { useI18nTyped } from "@/types/i18n";
import { toolsetsRoute } from "@/utils/autoresolve/autoresolveText";
import { isOrgAdmin } from "@/utils/orgAdmin";

defineProps<{ goal: string }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const store = useStore();
// The AI Toolsets page is admin only.
const isAdmin = computed(() => isOrgAdmin(store?.state));
</script>
