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

<!-- Shows a tab for the whole incident, or only for the pod (or its like) that fired. -->
<template>
  <OToggleGroup
    v-model="scope"
    :aria-label="t('alerts.incidents.v8.telemetry.scopeLabel')"
    data-test="incident-telemetry-scope"
  >
    <OToggleGroupItem value="incident" size="sm" data-test="incident-telemetry-scope-incident">{{
      t("alerts.incidents.v8.telemetry.wholeIncident")
    }}</OToggleGroupItem>
    <OToggleGroupItem
      value="target"
      size="sm"
      :tooltip="raw(target.value)"
      data-test="incident-telemetry-scope-target"
      >{{
        target.several
          ? t(`alerts.incidents.v8.telemetry.lastTarget.${target.kind}`)
          : t(`alerts.incidents.v8.telemetry.thisTarget.${target.kind}`)
      }}</OToggleGroupItem
    >
  </OToggleGroup>
</template>

<script setup lang="ts">
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { ScopeTarget, TelemetryScope } from "./telemetryScope";

defineProps<{ target: ScopeTarget }>();
const scope = defineModel<TelemetryScope>({ required: true });

const { t } = useI18nTyped();
</script>
