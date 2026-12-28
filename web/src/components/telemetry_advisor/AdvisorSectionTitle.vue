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
  <h3 class="flex items-center gap-2">
    <OText variant="card-title" as="span" class="min-w-0 wrap-anywhere"><slot /></OText>
    <OTag
      v-if="outdated"
      variant="amber-soft"
      size="sm"
      data-test="telemetry-advisor-section-outdated"
      >{{ t("telemetryAdvisor.rule.outdated") }}</OTag
    >
    <slot name="info" />
  </h3>
</template>

<script setup lang="ts">
import OText from "@/lib/core/Typography/OText.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useI18nTyped } from "@/types/i18n";

defineProps<{ outdated?: boolean }>();

const { t } = useI18nTyped();
</script>
