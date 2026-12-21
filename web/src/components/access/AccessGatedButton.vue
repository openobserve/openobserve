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
  <OButton :disabled="disabled || denied" :focusable-unavailable="denied">
    <template v-if="$slots['icon-left']" #icon-left><slot name="icon-left" /></template>
    <OTooltip v-if="denied" side="bottom" :content="reason" />
    <slot />
    <template v-if="denied" #unavailable-reason>{{ reason }}</template>
  </OButton>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { ForbiddenState } from "@/utils/featureGate";
import { useI18nTyped } from "@/types/i18n";
import { gatedCreateReason, type InlineResource } from "./gatedCreateReason";

const props = withDefaults(
  defineProps<{
    /** The list this page already reads; only a role refusal (true) gates the action, a license denial has its own lock. */
    forbidden?: ForbiddenState;
    /** Names what the role cannot create, in the `accessBoundary.resourcesInline` wording. */
    resource: InlineResource;
    /** The resource whose list was refused, when it is not the one being created (e.g. the folders). */
    readResource?: InlineResource;
    disabled?: boolean;
  }>(),
  { forbidden: false, readResource: undefined, disabled: false },
);

const { t } = useI18nTyped();
const denied = computed(() => props.forbidden === true);
const reason = computed(() => gatedCreateReason(t, props.resource, props.readResource));
</script>
