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
  <ODropdownItem
    v-if="menu || triage"
    :class="triage ? undefined : 'md:hidden'"
    :disabled="!!reason"
    :focusable-unavailable="!!reason"
    :description="reason"
    :data-test="`alert-list-${name}-autoresolve-${triage ? 'triage' : 'menu'}`"
    @select="emit('open')"
  >
    <template #icon-left>
      <OIcon
        :class="lockedReason ? 'lock-chip' : undefined"
        :name="lockedReason ? 'lock' : 'build'"
        size="sm"
      />
    </template>
    {{ triage ? t("alerts.autoresolve.triage") : t("alerts.autoresolve.label") }}
  </ODropdownItem>
  <!-- A disabled button takes no pointer events, so the reason hangs off the wrapper. -->
  <span v-else class="inline-flex max-md:hidden">
    <OTooltip v-if="reason" side="bottom" exclusive :content="reason" />
    <OButton
      variant="ghost"
      size="icon-xs-sq"
      :icon-left="lockedReason ? 'lock' : 'build'"
      :disabled="!!reason"
      :aria-label="t('alerts.autoresolve.label')"
      :data-test="`alert-list-${name}-autoresolve`"
      @click.stop="emit('open')"
    >
      <OTooltip v-if="!reason" side="bottom" exclusive :content="t('alerts.autoresolve.label')" />
    </OButton>
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";

const props = withDefaults(
  defineProps<{
    /** The row's alert name, for the test hooks its edit and clone actions also carry. */
    name: string;
    /** The row's item of the ⋮ menu on a narrow screen, in place of the icon button. */
    menu?: boolean;
    /** The ⋮ menu's item that starts one run on the alert now, shown at every width. */
    triage?: boolean;
    /** Why the row's Edit is locked; the same lock holds here. */
    lockedReason?: I18nText;
    /** A real-time, anomaly or composite row, which cannot start an AutoResolve. */
    unsupported?: boolean;
  }>(),
  { menu: false, triage: false, lockedReason: undefined, unsupported: false },
);

const emit = defineEmits<{ open: [] }>();

const { t } = useI18nTyped();

const reason = computed<I18nText | undefined>(
  () =>
    props.lockedReason ?? (props.unsupported ? t("alerts.autoresolve.scheduledOnly") : undefined),
);
</script>
