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
  <span class="inline-flex max-w-full min-w-0 items-center gap-1.5">
    <span class="text-text-secondary shrink-0" data-test="telemetry-advisor-target-type">{{
      t(`telemetryAdvisor.tabs.${finding.stream_type}`)
    }}</span>
    <!-- The router ignores the query when it marks a link current, so every stream link would match. -->
    <ONameLinkCell :to="to" aria-current="false" data-test="telemetry-advisor-target-stream">
      <span class="text-text-body">{{ finding.stream_name }}</span>
    </ONameLinkCell>
    <template v-if="finding.field">
      <span class="text-text-secondary">{{ raw("·") }}</span>
      <OText variant="mono" truncate>{{ finding.field }}</OText>
    </template>
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import ONameLinkCell from "@/lib/core/Table/cells/ONameLinkCell.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import type { FindingView } from "@/services/telemetry_advisor";
import { streamLocation, subTabFor } from "./advisorRoute";

const props = defineProps<{
  finding: Pick<FindingView, "kind" | "stream_type" | "stream_name" | "field">;
}>();
const { t } = useI18nTyped();
const orgId = useOrgId();
const to = computed(() =>
  streamLocation(
    orgId.value,
    props.finding.stream_type,
    props.finding.stream_name,
    subTabFor(props.finding.kind, props.finding.stream_type),
  ),
);
</script>
