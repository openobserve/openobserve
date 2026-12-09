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
  <div class="flex min-h-0 flex-1 flex-col">
    <OBanner
      variant="warning"
      dense
      class="mx-4 mt-3 shrink-0"
      data-test="telemetry-advisor-sensitive-caveat"
    >
      {{ t("telemetryAdvisor.sensitive.caveat") }}
    </OBanner>
    <AdvisorSensitiveTable />
  </div>
</template>

<script setup lang="ts">
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { useI18nTyped } from "@/types/i18n";
import AdvisorSensitiveTable from "./AdvisorSensitiveTable.vue";

const { t } = useI18nTyped();
</script>
