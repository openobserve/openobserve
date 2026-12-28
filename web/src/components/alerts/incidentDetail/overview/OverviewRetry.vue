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

<!-- A card's own read failed: what is missing, and a way to try again. -->
<template>
  <div class="flex flex-wrap items-center gap-2" role="alert" data-test="incident-overview-failed">
    <OIcon name="error-outline" size="sm" class="text-status-error-text shrink-0" />
    <span class="text-text-body min-w-0 text-sm">{{ text }}</span>
    <OButton
      variant="outline"
      size="xs"
      icon-left="refresh"
      data-test="incident-overview-retry"
      @click="$emit('retry')"
      >{{ t("common.retry") }}</OButton
    >
  </div>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{ text: I18nText }>();
defineEmits<{ retry: [] }>();

const { t } = useI18nTyped();
</script>
