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

<!-- Status views, search and the severity counts, on one toolbar row. -->
<template>
  <div class="contents">
    <OToggleGroup
      mobile-dropdown
      :model-value="state.view"
      :aria-label="t('alerts.incidents.status')"
      data-test="incident-status-filter-group"
      @update:model-value="chooseView"
    >
      <OToggleGroupItem
        v-for="view in views"
        :key="view.value"
        :value="view.value"
        size="sm"
        :icon-left="view.icon"
        :disabled="unsupported && view.value === 'active'"
        :tooltip="view.value === 'active' ? activeTooltip : undefined"
        :focusable-unavailable="unsupported && view.value === 'active'"
        :data-test="`incident-status-filter-${view.value}`"
      >
        {{ t(view.label) }}
      </OToggleGroupItem>
    </OToggleGroup>
    <span class="flex min-w-0 flex-1 max-md:min-w-32 md:min-w-40">
      <OSearchInput
        :model-value="state.q"
        class="w-full min-w-0"
        :placeholder="t('alerts.incidents.search')"
        :aria-label="t('alerts.incidents.search')"
        :debounce="SEARCH_DEBOUNCE_MS"
        :disabled="unsupported"
        data-test="incident-search-input"
        clearable
        @update:model-value="search"
      />
      <OTooltip :content="t(unsupported ? `${LIST}.unsupportedShort` : `${LIST}.searchTooltip`)" />
    </span>
    <OStatStrip
      :items="stats"
      :loading="loading"
      selectable
      :row="false"
      multiple
      tinted
      :hide-values="unsupported"
      :unavailable-reason="unsupported ? t(`${LIST}.unsupportedShort`) : undefined"
      :selected-keys="state.severity"
      default-key="total"
      :quiet-default="false"
      class="max-md:order-last"
      data-test="incident-list-summary"
      @update:selected-keys="chooseSeverity"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem, StatTone } from "@/lib/data/StatStrip/OStatStrip.types";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nKey } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import {
  SEVERITIES,
  type IncidentListState,
  type IncidentSeverity,
  type IncidentStatusView,
  type IncidentView,
} from "./incidentListState";

const LIST = "alerts.incidents.v8.list";
const SEARCH_DEBOUNCE_MS = 300;

const props = defineProps<{
  state: IncidentListState;
  /** Matches per severity under every filter but severity; null when the server sent none. */
  counts: Partial<Record<IncidentSeverity, number>> | null;
  loading: boolean;
  /** The server knows only one status filter. */
  unsupported: boolean;
}>();

const emit = defineEmits<{
  view: [view: IncidentView];
  search: [text: string];
  severity: [severity: IncidentSeverity[]];
}>();

const { t } = useI18nTyped();

const VIEWS: { value: IncidentStatusView; label: I18nKey; icon: IconName }[] = [
  { value: "active", label: "alerts.incidents.filterActive", icon: "radio-button-unchecked" },
  { value: "open", label: "alerts.incidents.statusOpen", icon: "error-outline" },
  { value: "acknowledged", label: "alerts.incidents.statusAcknowledged", icon: "how-to-reg" },
  { value: "resolved", label: "alerts.incidents.statusResolved", icon: "task-alt" },
  { value: "all", label: "alerts.incidents.filterAll", icon: "format-list-bulleted" },
];
/** Acknowledged is reached from Insights, and shows only while it is the view. */
const views = computed(() =>
  VIEWS.filter(({ value }) => value !== "acknowledged" || props.state.view === value),
);
const SEVERITY_LOOK: Record<IncidentSeverity, { name: I18nKey; icon: IconName; tone: StatTone }> = {
  P1: { name: "alerts.incidents.severityCritical", icon: "error", tone: "error" },
  P2: { name: "alerts.incidents.severityHigh", icon: "warning", tone: "orange" },
  P3: { name: "alerts.incidents.severityMedium", icon: "flag", tone: "warning" },
  P4: { name: "alerts.incidents.severityLow", icon: "info", tone: "info" },
};

const activeTooltip = computed(() =>
  t(props.unsupported ? `${LIST}.unsupportedShort` : `${LIST}.activeTooltip`),
);

// A dash and not a zero while the server gave no counts.
const countOf = (count: number | undefined) => (props.counts ? formatCount(count ?? 0) : "—");
const total = computed(() =>
  SEVERITIES.reduce((sum, severity) => sum + (props.counts?.[severity] ?? 0), 0),
);
const stats = computed<StatItem[]>(() => [
  {
    key: "total",
    label: t("common.all"),
    value: countOf(total.value),
    icon: "format-list-bulleted",
    tone: "primary",
    dataTest: "incident-severity-total",
  },
  ...SEVERITIES.map((severity) => ({
    key: severity,
    label: raw(severity),
    description: t(SEVERITY_LOOK[severity].name),
    icon: SEVERITY_LOOK[severity].icon,
    tone: SEVERITY_LOOK[severity].tone,
    value: countOf(props.counts?.[severity]),
    dataTest: `incident-severity-${severity.toLowerCase()}`,
  })),
]);

const chooseView = (value: unknown) => {
  const view = VIEWS.find((each) => each.value === value);
  if (view) emit("view", view.value);
};
const search = (text: string | number | null | undefined) => emit("search", String(text ?? ""));
const chooseSeverity = (keys: string[]) =>
  emit(
    "severity",
    SEVERITIES.filter((severity) => keys.includes(severity)),
  );
</script>
