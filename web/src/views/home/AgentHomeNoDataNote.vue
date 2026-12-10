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
    class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs"
    role="note"
    data-test="agent-home-no-data-note"
  >
    <OIcon name="info-outline" size="xs" class="shrink-0" />
    <span>{{ t("home.agent.firstRun.title") }}</span>
    <OButton variant="link" data-test="agent-home-no-data-sources" @click="openSources">
      {{ t("home.noDataState.allSources") }}
    </OButton>
  </p>
</template>

<script setup lang="ts">
import { useRouter } from "vue-router";

import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useI18nTyped } from "@/types/i18n";

const props = defineProps<{ org: string }>();

const { t } = useI18nTyped();
const router = useRouter();

function openSources(): void {
  void router
    .push({ name: "recommended", query: { org_identifier: props.org } })
    .catch(() => undefined);
}
</script>
