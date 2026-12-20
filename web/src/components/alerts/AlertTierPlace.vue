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
import { computed, inject } from "vue";
import { ALERT_SETTING_TIERS_KEY } from "@/composables/alerts/useAlertSettingTiers";
import type { AlertSettingId } from "./alertSettingTiers";

const props = defineProps<{ id: AlertSettingId }>();

const tiers = inject(ALERT_SETTING_TIERS_KEY, null);
const target = computed(() =>
  tiers?.inAdvanced(props.id) ? tiers.advancedSlotFor(props.id) : null,
);
</script>

<template>
  <Teleport :to="target" :disabled="!target">
    <slot />
  </Teleport>
</template>
