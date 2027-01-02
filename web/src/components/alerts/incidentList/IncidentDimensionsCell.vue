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

<!-- Up to two label chips, then how many more there are. -->
<template>
  <div v-if="dimensions.length" class="flex min-w-0 flex-wrap items-center gap-1">
    <template v-for="dim in dimensions.slice(0, SHOWN)" :key="dim.key">
      <span
        v-if="dim.key === 'service'"
        class="inline-flex max-w-full min-w-0"
        data-test="incident-list-service-chip"
        ><ServiceNameLabel
          layout="chip"
          :service-key="incident.group_values?.service ?? ''"
          :display-name="incident.group_values_display?.service"
      /></span>
      <ODimensionChip
        v-else
        :dim-key="dim.key"
        :key-label="dim.label"
        :value="dim.value"
        :tooltip="!dim.label"
        class="min-w-0"
      />
    </template>
    <OTag
      v-if="dimensions.length > SHOWN"
      type="countChip"
      value="neutral"
      class="shrink-0"
      data-test="incident-dimensions-more"
    >
      <span aria-hidden="true">{{ raw(`+${dimensions.length - SHOWN}`) }}</span>
      <span class="sr-only">{{
        t("alerts.incidents.moreDimensions", { count: dimensions.length - SHOWN })
      }}</span>
      <OTooltip max-width="28rem">
        <template #content>
          <div class="space-y-1">
            <div v-for="dim in dimensions.slice(SHOWN)" :key="dim.key">
              <span>{{ dim.label ?? dim.key }}</span
              >=<span>{{ dim.value }}</span>
            </div>
          </div>
        </template>
      </OTooltip>
    </OTag>
  </div>
  <span v-else class="text-text-secondary text-xs">
    {{ t("alerts.incidents.noDimensionsAvailable") }}
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import ServiceNameLabel from "@/components/shared/ServiceNameLabel.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { Incident } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { chipDimensionKeys, dimensionDisplay } from "@/utils/incidents/findingDimensions";

/** Two chips are as tall as a two-line title, so a row is never taller for a column out of sight. */
const SHOWN = 2;

const props = defineProps<{ incident: Incident }>();

const { t } = useI18nTyped();

const dimensions = computed(() => {
  const values = props.incident.group_values ?? {};
  return chipDimensionKeys(values).map((key) => {
    const shown = dimensionDisplay(t, values, key, values[key]);
    return { key, label: shown.label ?? undefined, value: shown.value };
  });
});
</script>
