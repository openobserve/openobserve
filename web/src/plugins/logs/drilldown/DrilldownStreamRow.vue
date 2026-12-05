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
    class="border-card-glass-border flex shrink-0 items-center border-b pb-1.5"
    data-test="logs-drill-down-stream-row"
  >
    <div class="w-72 shrink-0"><slot /></div>
    <!-- Holds the compare button's place while Drill down is not mounted, so the row does not jump. -->
    <OButton
      variant="outline"
      size="xs"
      class="mt-1.5 shrink-0"
      icon-left="tune"
      icon-right="expand-more"
      disabled
      data-test="logs-drill-down-stream-row-compare"
    >
      {{ t("drillDown.compare") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";

const { t } = useI18nTyped();
</script>
