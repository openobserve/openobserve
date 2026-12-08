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
  <OPageLayout data-test="route-page-skeleton">
    <template #title>
      <OSkeleton type="text" class="h-6 w-48" aria-hidden="true" />
    </template>
    <div class="flex flex-col gap-3">
      <span role="status" class="sr-only">{{ t("components.skeleton.loading") }}</span>
      <OSkeleton class="h-8 w-full" aria-hidden="true" />
      <OSkeleton v-for="n in 6" :key="n" class="h-9 w-full" aria-hidden="true" />
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useI18nTyped } from "@/types/i18n";

const { t } = useI18nTyped();
</script>
