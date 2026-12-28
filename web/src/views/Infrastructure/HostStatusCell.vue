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
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { formatAge } from "./kubernetes2/kubernetesModel";
import { hostDate, hostStatusLabel, hostStatusVariant } from "./hostsFormat";
import { silenceUs, type HostRow } from "./hostsModel";

const props = defineProps<{
  row: HostRow;
  /** The end of the time range, µs: ages count from here, not from now. */
  endUs: number;
  timezone: string;
}>();

const { t } = useI18nTyped();

const silence = computed(() =>
  props.row.status === "INACTIVE" ? silenceUs(props.row, props.endUs) : null,
);

const label = computed(() => {
  const status = t(hostStatusLabel(props.row.status));
  if (silence.value == null) return status;
  return t("infra.hosts.statusSince", { status, age: raw(formatAge(silence.value)) });
});

const tip = computed(() => {
  if (props.row.status === "ACTIVE" || props.row.lastSeenUs == null) return undefined;
  const date = raw(hostDate(props.row.lastSeenUs, props.timezone));
  return silence.value == null
    ? t("infra.hosts.lastSeenAtTip", { date })
    : t("infra.hosts.inactiveTip", { date });
});
</script>

<template>
  <span class="inline-flex" :data-test="`hosts-status-${row.host_name}`">
    <OTag :variant="hostStatusVariant(row.status)" size="xs">{{ label }}</OTag>
    <OTooltip v-if="tip" :content="tip" />
  </span>
</template>
