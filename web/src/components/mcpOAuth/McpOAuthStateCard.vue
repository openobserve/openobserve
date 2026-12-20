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
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";

defineProps<{
  title: I18nText;
  working?: boolean;
  icon?: IconName;
  retry?: boolean;
  switchAccount?: boolean;
  switching?: boolean;
}>();

const emit = defineEmits<{ retry: []; switchAccount: [] }>();

const { t } = useI18nTyped();
</script>

<template>
  <div>
    <div
      v-if="working"
      class="flex flex-col items-center gap-3 py-10 text-center"
      role="status"
      data-test="mcp-oauth-working"
    >
      <OSpinner size="md" />
      <p class="text-text-heading text-base font-medium">{{ title }}</p>
    </div>
    <OEmptyState
      v-else
      size="compact"
      variant="error"
      :backdrop="false"
      data-test="mcp-oauth-failure"
    >
      <template #title>
        <span class="font-semibold">{{ title }}</span>
      </template>
      <template #illustration>
        <span
          class="bg-status-error-bg text-status-error-text flex size-14 items-center justify-center rounded-full"
        >
          <OIcon :name="icon ?? 'error'" size="lg" />
        </span>
      </template>
      <template v-if="retry || switchAccount" #actions>
        <OButton
          v-if="retry"
          variant="outline"
          size="sm-action"
          data-test="mcp-oauth-try-again"
          @click="emit('retry')"
        >
          {{ t("mcpOAuth.tryAgain") }}
        </OButton>
        <OButton
          v-if="switchAccount"
          variant="outline"
          size="sm-action"
          :loading="switching"
          data-test="mcp-oauth-switch-account"
          @click="emit('switchAccount')"
        >
          {{ t("mcpOAuth.switchAccount") }}
        </OButton>
      </template>
    </OEmptyState>
  </div>
</template>
