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

<!-- A row's actions: icon buttons, or one menu with the same actions on a phone. -->
<template>
  <div class="flex items-center justify-end">
    <template v-if="!isMobile">
      <OButton
        v-for="action in actions"
        :key="action.id"
        :variant="action.variant"
        size="icon-xs-sq"
        :aria-label="action.name"
        :data-test="action.dataTest"
        @click.stop="action.run"
        ><OIcon :name="action.icon" size="sm" aria-hidden="true" /><OTooltip
          :content="action.label"
      /></OButton>
    </template>
    <ODropdown v-else side="bottom" align="end">
      <template #trigger>
        <OButton
          icon-left="more-vert"
          :title="t('dashboard.moreActions')"
          variant="ghost"
          size="icon-xs-sq"
          data-test="incident-row-more-actions"
          @click.stop
        />
      </template>
      <ODropdownItem
        v-for="action in actions"
        :key="action.id"
        :icon-left="action.icon"
        :data-test="`${action.dataTest}-menu`"
        @select="action.run"
      >
        <span>{{ action.label }}</span>
      </ODropdownItem>
    </ODropdown>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import useBreakpoint from "@/composables/useBreakpoint";
import OButton from "@/lib/core/Button/OButton.vue";
import type { ButtonVariant } from "@/lib/core/Button/OButton.types";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { Incident } from "@/services/incidents";
import { useI18nTyped, type I18nText } from "@/types/i18n";

const props = defineProps<{
  status: Incident["status"];
  /** AutoResolve is on for this user. */
  autoResolve: boolean;
}>();

const emit = defineEmits<{ acknowledge: []; resolve: []; reopen: []; triage: [] }>();

interface RowAction {
  id: string;
  label: I18nText;
  name: I18nText;
  icon: IconName;
  variant: ButtonVariant;
  dataTest: string;
  run: () => void;
}

const { t } = useI18nTyped();
const { isMobile } = useBreakpoint();

const actions = computed<RowAction[]>(() => {
  const shown: RowAction[] = [];
  if (props.status === "open")
    shown.push({
      id: "acknowledge",
      label: t("alerts.incidents.acknowledge"),
      name: t("alerts.incidents.acknowledgeAriaLabel"),
      icon: "check-circle",
      variant: "ghost-warning",
      dataTest: "incident-ack-btn",
      run: () => emit("acknowledge"),
    });
  if (props.status !== "resolved")
    shown.push({
      id: "resolve",
      label: t("alerts.incidents.resolve"),
      name: t("alerts.incidents.resolve"),
      icon: "task-alt",
      variant: "ghost-primary",
      dataTest: "incident-resolve-btn",
      run: () => emit("resolve"),
    });
  else
    shown.push({
      id: "reopen",
      label: t("alerts.incidents.reopen"),
      name: t("alerts.incidents.reopen"),
      icon: "restart-alt",
      variant: "ghost-warning",
      dataTest: "incident-reopen-btn",
      run: () => emit("reopen"),
    });
  if (props.autoResolve)
    shown.push({
      id: "triage",
      label: t("autoresolve.incident.triage"),
      name: t("autoresolve.incident.triage"),
      icon: "build",
      variant: "ghost",
      dataTest: "incident-autoresolve-triage-btn",
      run: () => emit("triage"),
    });
  return shown;
});
</script>
