<template>
  <OTable
    v-bind="$attrs"
    :data="data"
    :forbidden="forbidden"
    :columns="columns"
    :row-rail-tone="rowRail"
    :scroll-label="t('alerts.incidents.title')"
    :error="error ? t('alerts.incidents.errorLoading') : undefined"
    dense
    horizontal-scroll
    wrap
  >
    <template #toolbar>
      <OToggleGroup
        mobile-dropdown
        :model-value="view"
        :aria-label="t('alerts.incidents.list.savedViews')"
        @update:model-value="selectView"
      >
        <OToggleGroupItem
          v-for="value in views"
          :key="value"
          :value="value"
          size="sm"
          :data-test="`incident-list-view-${value}`"
          :menu-item-data-test="`incident-list-view-${value}`"
        >
          <template v-if="value === 'assigned_to_me'" #icon-left>
            <OIcon name="person" size="xs" />
          </template>
          {{ t(`alerts.incidents.list.views.${value}`) }}
          <span v-if="viewCounts?.[value] !== undefined" class="tabular-nums">
            {{ viewCounts?.[value]?.toLocaleString() }}
          </span>
        </OToggleGroupItem>
      </OToggleGroup>
      <slot name="search" />
    </template>
    <template #toolbar-before-columns><slot name="toolbar-before-columns" /></template>
    <template #subheader>
      <div class="px-page-edge flex flex-wrap items-center gap-2 py-2">
        <div
          v-if="countedSeverities.length"
          class="flex flex-wrap gap-1"
          data-test="incident-list-summary"
        >
          <OButton
            v-for="severity in countedSeverities"
            :key="severity"
            variant="outline"
            :active="severityFilters.includes(severity)"
            :aria-pressed="severityFilters.includes(severity)"
            size="xs"
            class="gap-1! px-1.5! tabular-nums"
            @click="emit('selectSeverity', severity)"
          >
            <OTag type="incidentPriority" :value="severity" size="sm" />
            {{ severityCounts?.[severity] }}
          </OButton>
        </div>
        <span
          v-if="countedSeverities.length"
          class="bg-border-subtle h-5 w-px"
          aria-hidden="true"
        />
        <ODropdown align="start">
          <template #trigger>
            <OButton
              size="xs"
              variant="outline"
              icon-right="expand-more"
              :aria-label="t('alerts.incidents.severity')"
              data-test="incident-list-severity-filter"
            >
              {{
                severityFilters.length ? severityFilters.join(", ") : t("alerts.incidents.severity")
              }}
            </OButton>
          </template>
          <ODropdownItem @select="emit('clearSeverity')">{{ t("common.all") }}</ODropdownItem>
          <ODropdownItem
            v-for="severity in severities"
            :key="severity"
            :icon-left="severityFilters.includes(severity) ? 'check' : undefined"
            @select="emit('selectSeverity', severity)"
          >
            <OTag type="incidentPriority" :value="severity" size="sm" />
          </ODropdownItem>
        </ODropdown>
        <OSelect
          v-if="view !== 'my_team' && (teamOptions.length || filters.ownerTeam)"
          class="w-auto! max-w-40"
          size="xs"
          multiple
          clearable
          :model-value="teamValue"
          :options="teamOptions"
          :placeholder="t('alerts.incidents.owner.team')"
          :aria-label="t('alerts.incidents.owner.team')"
          data-test="incident-list-team-filter"
          @update:model-value="setTeam"
        />
        <OButton
          v-else-if="hasTeams || view === 'my_team'"
          size="xs"
          variant="outline"
          icon-right="expand-more"
          disabled
          :aria-label="t('alerts.incidents.owner.team')"
          data-test="incident-list-team-filter"
        >
          {{
            t(
              view === "my_team"
                ? "alerts.incidents.list.views.my_team"
                : "alerts.incidents.owner.team",
            )
          }}
        </OButton>
        <OPopover v-model:open="serviceOpen" align="start">
          <template #trigger>
            <OButton
              variant="outline"
              size="xs"
              icon-right="expand-more"
              data-test="incident-list-service-filter"
            >
              <span class="max-w-40 truncate">{{
                filters.service || t("alerts.incidents.list.service")
              }}</span>
            </OButton>
          </template>
          <form class="flex items-center gap-2 p-2" @submit.prevent="applyService">
            <OInput
              v-model="service"
              size="sm"
              :aria-label="t('alerts.incidents.list.service')"
              :placeholder="t('alerts.incidents.list.service')"
              data-test="incident-list-service-input"
            />
            <OButton type="submit" size="sm" variant="primary">{{ t("common.apply") }}</OButton>
          </form>
        </OPopover>
        <OSelect
          class="w-auto! max-w-40"
          size="xs"
          multiple
          clearable
          :disabled="view === 'assigned_to_me'"
          :options="assigneeOptions"
          :model-value="assigneeValue"
          :placeholder="t('alerts.incidents.list.assignee')"
          :aria-label="t('alerts.incidents.list.assignee')"
          data-test="incident-list-assignee-filter"
          @update:model-value="setAssignee"
        />
        <OSelect
          class="w-auto! max-w-40"
          size="xs"
          multiple
          clearable
          :options="aiOutcomeOptions"
          :model-value="aiOutcomeValue"
          :placeholder="t('alerts.incidents.list.aiOutcome')"
          :aria-label="t('alerts.incidents.list.aiOutcome')"
          data-test="incident-list-ai-outcome-filter"
          @update:model-value="setAiOutcome"
        />
        <ODateTimeRange
          class="w-auto! max-w-full"
          size="xs"
          :key="`${filters.startTime}:${filters.endTime}`"
          :mode="
            !relativeRange && (filters.startTime !== undefined || filters.endTime !== undefined)
              ? 'absolute'
              : 'relative'
          "
          :relative-unit="relativeRange?.unit"
          :relative-amount="relativeRange?.amount"
          :start-date="datePart(filters.startTime, 'yyyy-MM-dd')"
          :start-time="datePart(filters.startTime, 'HH:mm')"
          :end-date="datePart(filters.endTime, 'yyyy-MM-dd')"
          :end-time="datePart(filters.endTime, 'HH:mm')"
          :timezone="zone"
          :placeholder="t('alerts.incidents.list.timeRange')"
          data-test="incident-list-time-filter"
          @change="setRange"
        />
        <OButton
          v-if="filters.startTime !== undefined || filters.endTime !== undefined"
          variant="ghost"
          size="icon-xs-sq"
          icon-left="close"
          :aria-label="t('alerts.incidents.list.clearTime')"
          @click="setFilters({ startTime: undefined, endTime: undefined })"
        />
      </div>
      <div
        v-if="selectedRows.length"
        class="border-border-subtle flex flex-wrap items-center gap-2 border-t px-3 py-2"
        data-test="incident-list-bulk-bar"
      >
        <span class="text-text-secondary text-xs">
          {{ t("alerts.incidents.list.selected", selectedRows.length) }}
        </span>
        <OButton
          variant="outline"
          size="sm"
          :loading="action === 'ack'"
          :disabled="
            busy ||
            selectedRows.some((row) => row.status === 'resolved' || row.phase === 'merged_away')
          "
          data-test="incident-bulk-ack-btn"
          @click="ackSelected"
        >
          {{
            t(
              bulkOwnsAll(selectedRows)
                ? "alerts.incidents.list.ackAndOwn"
                : "alerts.incidents.acknowledge",
            )
          }}
        </OButton>
        <OButton
          v-if="canAssignSelected"
          variant="outline"
          size="sm"
          :disabled="busy || pending"
          data-test="incident-list-bulk-assign"
          @click="assigning = selectedRows"
        >
          {{ t("alerts.incidents.owner.assign") }}
        </OButton>
        <ul
          v-if="selectedRefusals.length"
          class="text-badge-error-soft-text w-full text-xs"
          role="status"
        >
          <li v-for="refusal in selectedRefusals" :key="refusal.id">
            {{ t("alerts.incidents.list.ackRowRefused", refusal) }}
          </li>
        </ul>
      </div>
    </template>
    <template #cell-select="{ row }">
      <OCheckbox
        :model-value="selection.has(row.id)"
        :disabled="busy || pending"
        :aria-label="t('alerts.incidents.list.selectRow', { incident: rowTitle(row) })"
        size="sm"
        data-test="incident-list-row-select"
        @update:model-value="toggleRow(row.id, $event === true)"
        @click.stop
      />
    </template>
    <template #cell-severity="{ row }">
      <OTag type="incidentPriority" :value="row.severity" size="sm" />
    </template>
    <template #cell-title="{ row }">
      <div class="grid min-w-0 gap-1">
        <RouterLink
          :to="incidentLink(row)"
          class="text-text-heading w-fit max-w-full truncate font-medium hover:underline"
          data-test="incident-list-title"
          :title="grouping?.id === row.id ? grouping.reason : rowTitle(row)"
          @click.stop
          @pointerenter="showGrouping(row)"
          @focus="showGrouping(row)"
        >
          {{ rowTitle(row) }}
        </RouterLink>
        <div class="flex flex-wrap items-center gap-1">
          <OTag
            v-for="(chip, index) in rowChips(row)"
            :key="index"
            variant="default-soft"
            size="sm"
            shape="rounded"
            :label="chip"
          />
          <OTag
            v-if="row.declared_from"
            variant="default-soft"
            size="sm"
            shape="rounded"
            :icon="declaredIcons[row.declared_from]"
            :label="
              t('alerts.incidents.list.declaredFrom', { source: declaredKind(row.declared_from) })
            "
          />
          <IncidentMutedTag
            v-if="row.muted_by_downtime_id"
            :label="mutedLabel(row.muted_by_downtime_id)"
            :tooltip="mutedTooltip(row.muted_by_downtime_id)"
            :to="mutedRoute(row.muted_by_downtime_id)"
          />
        </div>
      </div>
    </template>
    <template #cell-phase="{ row }">
      <IncidentListPhase :incident="row" />
    </template>
    <template #cell-impact="{ row }">
      <div class="grid gap-1">
        <span :class="row.impact_headline ? 'text-text-body' : 'text-text-muted'">
          {{ row.impact_headline || t("alerts.incidents.list.notMeasured") }}
        </span>
        <span v-if="row.impact_headline && row.impact_source" class="text-text-secondary text-xs">
          {{ impactSource(row) }}
        </span>
      </div>
    </template>
    <template #cell-cause="{ row }">
      <div v-if="row.cause_line" class="flex items-start gap-2">
        <AssistantSpark :size="16" muted class="mt-0.5 size-3!" />
        <p class="wrap-anywhere">
          <span class="text-text-secondary">{{ causeTrust(row) }}</span
          >{{ t("alerts.incidents.list.causeText", { cause: row.cause_line }) }}
        </p>
      </div>
      <IncidentAiAnalysisCell
        v-else-if="row.rca"
        :incident="row"
        :now="now"
        :rca-enabled="rcaEnabled"
        @open="router.push(incidentLink(row))"
        @started="emit('reload')"
        @failed="emit('reload')"
      />
      <span v-else class="text-text-muted block truncate">{{
        t("alerts.incidents.list.notAnalysed")
      }}</span>
    </template>
    <template #cell-owner="{ row }">
      <div class="grid gap-1" data-test="incident-list-owner">
        <span v-if="teamNames.get(row.owner_team_id ?? '')">{{
          teamNames.get(row.owner_team_id ?? "")
        }}</span>
        <div
          v-if="row.assigned_to"
          class="text-text-secondary flex min-w-0 items-center gap-1 text-xs wrap-anywhere"
        >
          <OAvatar :value="row.assigned_to" :name="nameOf(row.assigned_to)" size="sm" />
          {{ nameOf(row.assigned_to) }}
        </div>
        <span v-else class="text-badge-error-soft-text">{{
          t("alerts.incidents.list.unowned")
        }}</span>
      </div>
    </template>
    <template #[startedSlot]="{ row }">
      <div class="grid gap-1 tabular-nums">
        <OTimeCell
          :value="startedAt(row)"
          :timezone="zone"
          unit="us"
          mode="absolute"
          format="HH:mm"
        />
        <OTimeCell :value="startedAt(row)" :now="now" unit="us" class="text-xs" />
      </div>
    </template>
    <template #[updatedSlot]="{ row }">
      <div class="relative py-1">
        <OTimeCell :value="row.updated_at" :now="now" unit="us" class="tabular-nums" />
        <div
          class="bg-surface-base rounded-default pointer-events-none absolute end-0 top-0 z-10 hidden items-center opacity-0 focus-within:pointer-events-auto focus-within:opacity-100 md:flex md:group-hover/row:pointer-events-auto md:group-hover/row:opacity-100"
        >
          <OButton
            v-if="needsOwnership(row)"
            variant="outline"
            size="xs"
            icon-left="front-hand"
            class="whitespace-nowrap"
            :disabled="busy || pending"
            data-test="incident-take-ownership-btn"
            @click.stop="ackRow(row)"
          >
            {{ t("alerts.incidents.owner.takeOwnership") }}
          </OButton>
          <OButton
            v-if="canAssign(row)"
            variant="ghost"
            size="icon-xs-sq"
            icon-left="person-add"
            :disabled="busy || pending"
            :aria-label="t('alerts.incidents.owner.assign')"
            :title="t('alerts.incidents.owner.assign')"
            data-test="incident-list-row-assign"
            @click.stop="assigning = [row]"
          />
          <OButton
            v-if="row.status !== 'resolved'"
            variant="ghost"
            size="icon-xs-sq"
            icon-left="task-alt"
            :disabled="busy || pending"
            :aria-label="t('alerts.incidents.resolve.submit')"
            :title="t('alerts.incidents.resolve.submit')"
            data-test="incident-list-row-resolve"
            @click.stop="emit('resolve', row)"
          />
        </div>
        <ODropdown
          v-if="needsOwnership(row) || canAssign(row) || row.status !== 'resolved'"
          align="end"
        >
          <template #trigger>
            <OButton
              class="bg-surface-base absolute end-0 top-0 md:hidden"
              variant="outline"
              size="icon-xs-sq"
              icon-left="more-horiz"
              :aria-label="t('alerts.incidents.v2.more')"
              data-test="incident-list-row-actions"
              @click.stop
            />
          </template>
          <ODropdownItem
            v-if="needsOwnership(row)"
            :disabled="busy || pending"
            @select="ackRow(row)"
          >
            {{ t("alerts.incidents.owner.takeOwnership") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="canAssign(row)"
            :disabled="busy || pending"
            @select="assigning = [row]"
          >
            {{ t("alerts.incidents.owner.assign") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="row.status !== 'resolved'"
            :disabled="busy || pending"
            @select="emit('resolve', row)"
          >
            {{ t("alerts.incidents.resolve.submit") }}
          </ODropdownItem>
        </ODropdown>
      </div>
    </template>
    <template #pagination-bar><slot name="pagination-bar" /></template>
    <template #error>
      <OEmptyState
        size="hero"
        :title="t('alerts.incidents.errorLoading')"
        :action-label="t('alerts.incidents.v2.retry')"
        @action="emit('reload')"
      />
    </template>
    <template #empty>
      <OEmptyState
        v-if="view === 'needs_response' && !filtered"
        size="hero"
        :title="t('alerts.incidents.v2.noResponseNeeded')"
        :action-label="t('common.all')"
        @action="emit('selectView', 'all')"
      />
      <OEmptyState
        v-else
        size="hero"
        preset="no-incidents"
        :title="emptyTitle"
        :filtered="filtered"
        :hide-action="!filtered"
        @action="$event === 'clear-filters' && emit('clear')"
      />
    </template>
  </OTable>
  <IncidentAssigneeDialog
    v-if="assigning.length"
    :org="org"
    :title="t('alerts.incidents.owner.assign')"
    :initial="assigning.length === 1 ? assigning[0].assigned_to : undefined"
    :saving="action === 'assign'"
    @save="assign"
    @close="assigning = []"
  />
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, h, ref, watch } from "vue";
import { isAxiosError } from "axios";
import { DateTime } from "luxon";
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { useRoute, useRouter, type RouteLocationRaw } from "vue-router";
import { useStore } from "vuex";
import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import IncidentAiAnalysisCell from "@/components/alerts/IncidentAiAnalysisCell.vue";
import IncidentListPhase from "./IncidentListPhase.vue";
import IncidentMutedTag from "@/components/alerts/downtimes/IncidentMutedTag.vue";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { OTableColumnDef, RowRailTone } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import type { CheckboxModelValue } from "@/lib/forms/Checkbox/OCheckbox.types";
import ODateTimeRange from "@/lib/forms/DateTimeRange/ODateTimeRange.vue";
import type {
  DateTimeRangeRelativeValue,
  DateTimeRangeValue,
} from "@/lib/forms/DateTimeRange/ODateTimeRange.types";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue, SelectOption } from "@/lib/forms/Select/OSelect.types";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import type { Incident } from "@/services/incidents";
import {
  incidentBriefQuery,
  takeIncidentOwnershipMutation,
  updateIncidentMutation,
} from "@/services/incidents.queries";
import { incidentKeys } from "@/services/incidents.querykeys";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import { orgUsersQuery } from "@/services/users.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { incidentRefusalToast } from "@/utils/alerts/ackState";
import { subtractRelativeTime } from "@/utils/date";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import {
  needsOwnership,
  ownershipBody,
  ownershipSnapshot,
} from "@/utils/incidents/incidentOwnership";
import type { ForbiddenState } from "@/utils/featureGate";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import {
  bulkOwnsAll,
  incidentListViews,
  listStartedSort,
  listUpdatedSort,
  type IncidentListView,
  type ListFacets,
} from "@/utils/incidents/listAdapter";

defineOptions({ inheritAttrs: false });

const IncidentAssigneeDialog = defineAsyncComponent(
  () => import("@/components/incidents/header/IncidentAssigneeDialog.vue"),
);
const props = defineProps<{
  org: string;
  data: Incident[];
  view: IncidentListView;
  filters: ListFacets;
  hasMyTeamView: boolean;
  hasTeams: boolean;
  severityCounts?: Record<Incident["severity"], number>;
  viewCounts?: Partial<Record<IncidentListView, number>>;
  severityFilters: Incident["severity"][];
  filtered: boolean;
  pending: boolean;
  forbidden?: ForbiddenState;
  error?: boolean;
  timezone?: string;
  now: number;
  rcaEnabled: boolean;
  mutedLabel: (id: string) => I18nText;
  mutedTooltip: (id: string) => I18nText;
  mutedRoute: (id: string) => RouteLocationRaw | null;
}>();
const emit = defineEmits<{
  selectView: [view: IncidentListView];
  selectSeverity: [severity: Incident["severity"]];
  clearSeverity: [];
  filter: [filters: ListFacets];
  clear: [];
  resolve: [incident: Incident];
  reload: [];
}>();
const { t } = useI18nTyped();
const { nameOf, optionOf } = useOrgUserNames();
const store = useStore();
const route = useRoute();
const router = useRouter();
const queryClient = useQueryClient();
const viewer = computed<string>(() => store.state.userInfo?.email ?? "");
const zone = computed(() => incidentZone(props.timezone));
const views = computed(() =>
  incidentListViews.filter((view) => view !== "my_team" || props.hasMyTeamView),
);
const severities = ["P1", "P2", "P3", "P4"] as const;
const countedSeverities = computed(() =>
  severities.filter((severity) => (props.severityCounts?.[severity] ?? 0) > 0),
);
const emptyTitle = computed(() =>
  props.filtered ? undefined : t(`alerts.incidents.list.empty.${props.view}`),
);

function selectView(value: unknown) {
  const view = views.value.find((item) => item === value);
  if (view) emit("selectView", view);
}
function setFilters(facets: ListFacets) {
  emit("filter", { ...props.filters, ...facets });
}

const teams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled: Boolean(props.org && store.state.zoConfig?.oncall_enabled === true),
}));
const teamOptions = computed(() =>
  (teams.data.value ?? []).map((team) => ({ value: team.id, label: raw(team.name) })),
);
const teamNames = computed(
  () => new Map(teamOptions.value.map((team) => [team.value, team.label])),
);
const users = useQuery(() => ({ ...orgUsersQuery(props.org), enabled: Boolean(props.org) }));
const assigneeLimit = 20;
const teamValue = computed(() => props.filters.ownerTeam?.split(","));
const assigneeValue = computed(() =>
  props.view === "assigned_to_me" ? ["me"] : (props.filters.assignedTo?.split(",") ?? []),
);
const aiOutcomeValue = computed(() => props.filters.aiOutcome?.split(","));
const assigneeOptions = computed<SelectOption[]>(() => {
  const people: { email: string }[] = users.data.value ?? [];
  return [
    { value: "me", label: t("alerts.incidents.list.me") },
    { value: "none", label: t("alerts.incidents.list.unassigned") },
    ...people.map(({ email }) => optionOf(email)),
  ].map((option) => ({
    ...option,
    disabled:
      assigneeValue.value.length >= assigneeLimit && !assigneeValue.value.includes(option.value),
  }));
});
const aiOutcomes = ["correct", "partly", "wrong", "cannot_tell", "none"] as const;
const aiOutcomeOptions = computed<SelectOption[]>(() =>
  aiOutcomes.map((value) => ({ value, label: t(`alerts.incidents.list.aiOutcomes.${value}`) })),
);
function commaFilter(value: SelectModelValue) {
  const values = Array.isArray(value) ? value : [value];
  return values.filter((item): item is string => typeof item === "string" && item !== "");
}
function setTeam(value: SelectModelValue) {
  setFilters({ ownerTeam: commaFilter(value).join(",") || undefined });
}
function setAssignee(value: SelectModelValue) {
  setFilters({ assignedTo: commaFilter(value).slice(0, assigneeLimit).join(",") || undefined });
}
function setAiOutcome(value: SelectModelValue) {
  setFilters({ aiOutcome: commaFilter(value).join(",") || undefined });
}
const serviceOpen = ref(false);
const service = ref("");
watch(serviceOpen, (open) => {
  if (open) service.value = props.filters.service ?? "";
});
function applyService() {
  setFilters({ service: service.value.trim() || undefined });
  serviceOpen.value = false;
}
function datePart(value: number | undefined, format: string) {
  return value === undefined
    ? undefined
    : DateTime.fromMillis(value / 1000, { zone: zone.value }).toFormat(format);
}
const pickedRange = ref<{
  startTime: number;
  endTime: number;
  value: DateTimeRangeRelativeValue;
}>();
const relativeRange = computed(() => {
  const range = pickedRange.value;
  if (
    range &&
    range.startTime === props.filters.startTime &&
    range.endTime === props.filters.endTime
  )
    return range.value;
  return undefined;
});
function setRange(value: DateTimeRangeValue) {
  if (value.type === "relative") {
    const now = new Date();
    const start = subtractRelativeTime(now, { [value.unit]: value.amount });
    const startTime = start.getTime() * 1000;
    const endTime = now.getTime() * 1000;
    pickedRange.value = { startTime, endTime, value };
    setFilters({ startTime, endTime });
    return;
  }
  const timezone = value.timezone || zone.value;
  const start = value.startTime
    ? DateTime.fromISO(`${value.startDate}T${value.startTime}`, { zone: timezone })
    : DateTime.fromISO(value.startDate, { zone: timezone }).startOf("day");
  const end = value.endTime
    ? DateTime.fromISO(`${value.endDate}T${value.endTime}`, { zone: timezone })
    : DateTime.fromISO(value.endDate, { zone: timezone }).endOf("day");
  if (start.isValid && end.isValid && start.toMillis() <= end.toMillis()) {
    setFilters({ startTime: start.toMillis() * 1000, endTime: end.toMillis() * 1000 });
  }
}

const selection = ref(new Set<string>());
const selectedRows = computed(() => props.data.filter((row) => selection.value.has(row.id)));
const assigning = ref<Incident[]>([]);
const action = ref<"ack" | "assign">();
const busy = computed(() => action.value !== undefined);
const ackRefusals = ref(new Map<string, I18nText>());
const selectedRefusals = computed(() =>
  selectedRows.value.flatMap((row) => {
    const reason = ackRefusals.value.get(row.id);
    return reason ? [{ id: row.id, incident: rowTitle(row), reason }] : [];
  }),
);
let selectionVersion = 0;
watch([() => props.org, () => props.view, () => props.pending, () => props.forbidden], () => {
  selectionVersion++;
  selection.value.clear();
  ackRefusals.value.clear();
  assigning.value = [];
});
function toggleRow(id: string, checked: boolean) {
  if (checked) selection.value.add(id);
  else selection.value.delete(id);
}
const selectionHeader = () =>
  h(OCheckbox, {
    modelValue:
      selectedRows.value.length === 0
        ? false
        : selectedRows.value.length === props.data.length
          ? true
          : "indeterminate",
    disabled: busy.value || props.pending || props.data.length === 0,
    ariaLabel: t("alerts.incidents.list.selectAll"),
    size: "sm",
    "onUpdate:modelValue": (checked: CheckboxModelValue) => {
      selection.value = new Set(checked === true ? props.data.map((row) => row.id) : []);
    },
  });
const startedSlot = `cell-${listStartedSort}` as const;
const updatedSlot = `cell-${listUpdatedSort}` as const;
const columns: OTableColumnDef<Incident>[] = [
  { id: "select", header: selectionHeader, size: 36, hideable: false },
  {
    id: "severity",
    header: t("alerts.incidents.list.sev"),
    accessorKey: "severity",
    size: 62,
    sortable: true,
    hideable: true,
  },
  {
    id: "title",
    header: t("alerts.incidents.list.incident"),
    size: 350,
    resizable: true,
    meta: { flex: true },
  },
  { id: "phase", header: t("alerts.incidents.list.phase"), size: 145, hideable: true },
  { id: "impact", header: t("alerts.incidents.list.impact"), size: 120, hideable: true },
  {
    id: "cause",
    header: t("alerts.incidents.list.cause"),
    size: 200,
    resizable: true,
    hideable: true,
  },
  { id: "owner", header: t("alerts.incidents.owner.lead"), size: 145, hideable: true },
  {
    id: listStartedSort,
    header: t("alerts.incidents.list.started"),
    accessorKey: listStartedSort,
    size: 90,
    sortable: true,
    hideable: true,
  },
  {
    id: listUpdatedSort,
    header: t("alerts.incidents.list.updated"),
    accessorKey: listUpdatedSort,
    sortable: true,
    size: 100,
  },
];
const rails: Record<Incident["severity"], RowRailTone> = { P1: "p1", P2: "p2", P3: "p3", P4: "p4" };
const rowRail = (row: Incident) => rails[row.severity];
const rowTitle = (row: Incident) => row.title || incidentDisplayId(row);
const rowChips = (row: Incident) =>
  [
    raw(row.group_values_display?.service ?? row.group_values?.service),
    raw(row.group_values?.env ?? row.group_values?.environment),
    row.alert_count > 0 ? t("alerts.incidents.list.alerts", row.alert_count) : undefined,
  ].filter((chip): chip is I18nText => Boolean(chip));
const declaredIcons: Record<NonNullable<Incident["declared_from"]>, IconName> = {
  logs: "search",
  panel: "dashboard",
  traces: "timeline",
  metrics: "query-stats",
  page: "notifications-active",
};
const declaredKind = (kind: NonNullable<Incident["declared_from"]>) =>
  t(`alerts.incidents.v2.respond.started.kind.${kind}`);
function impactSource(row: Incident) {
  if (!row.impact_source) return undefined;
  if (row.impact_source === "declared" && row.declared_from) {
    return t("alerts.incidents.v2.respond.impact.source.declared", {
      kind: declaredKind(row.declared_from),
    });
  }
  return t(`alerts.incidents.list.impactSource.${row.impact_source}`);
}
function incidentLink(row: Incident) {
  return {
    name: "incidentDetail",
    params: { id: row.id },
    query: { ...route.query, org_identifier: props.org, view: props.view },
  };
}
const grouping = ref<{ id: string; reason?: I18nText }>();
async function showGrouping(row: Incident) {
  if (grouping.value?.id === row.id && grouping.value.reason) return;
  grouping.value = { id: row.id };
  const brief = await queryClient
    .fetchQuery(incidentBriefQuery(props.org, row.id))
    .catch(() => undefined);
  if (grouping.value?.id !== row.id || !brief?.body?.grouping) return;
  grouping.value = {
    id: row.id,
    reason: t(`alerts.incidents.list.grouping.${brief.body.grouping.reason}`),
  };
}
const startedAt = (row: Incident) => row.impact_start_at ?? row.first_alert_at;
function causeTrust(row: Incident) {
  if (
    row.rca?.state === "completed" &&
    row.rca.outcome &&
    !["inconclusive", "blocked"].includes(row.rca.outcome) &&
    row.rca.confidence
  ) {
    return t("alerts.incidents.list.causeVerdict", {
      band: t(`alerts.incidents.v2.respond.cause.band.${row.rca.confidence}`),
    });
  }
  return t("alerts.incidents.list.aiTheory");
}

const deniedAssignments = ref(new Set<string>());
watch(
  () => props.org,
  () => deniedAssignments.value.clear(),
);
const canEditIncidents = computed(
  () =>
    (fullConfigLoad.loadedOrg === props.org && store.state.zoConfig?.is_org_admin === true) ||
    ["editor", "root"].includes(
      String(store.state.currentuser?.role ?? store.state.userInfo?.role ?? "").toLowerCase(),
    ),
);
const canAssign = (row: Incident) => canEditIncidents.value && !deniedAssignments.value.has(row.id);
const canAssignSelected = computed(
  () => selectedRows.value.length > 0 && selectedRows.value.every(canAssign),
);
const acknowledge = useMutation(() => takeIncidentOwnershipMutation(props.org));
const update = useMutation(() => updateIncidentMutation(props.org));

function rejectedWith(result: PromiseSettledResult<unknown>, status: number) {
  return (
    result.status === "rejected" &&
    isAxiosError(result.reason) &&
    result.reason.response?.status === status
  );
}

async function acknowledgeRows(rows: Incident[]) {
  if (!rows.length || busy.value || props.forbidden || props.pending) return;
  const org = props.org;
  action.value = "ack";
  try {
    const results = await Promise.allSettled(
      rows.map((row) =>
        acknowledge.mutateAsync({ id: row.id, body: ownershipBody(ownershipSnapshot(row)) }),
      ),
    );
    if (results.some((result) => rejectedWith(result, 409))) {
      await queryClient.invalidateQueries({ queryKey: incidentKeys.all(org) });
    }
    return results;
  } finally {
    action.value = undefined;
  }
}

async function ackRow(row: Incident) {
  const [outcome] = (await acknowledgeRows([row])) ?? [];
  if (outcome?.status === "fulfilled" && outcome.value.ack.changed) {
    toast({ variant: "success", message: t("alerts.incidents.statusUpdated") });
  } else if (outcome?.status === "rejected") {
    if (rejectedWith(outcome, 409)) {
      toast({ variant: "warning", message: t("alerts.incidents.owner.changed") });
      return;
    }
    toast(
      incidentRefusalToast(outcome.reason, "acknowledged", t) ?? {
        variant: "error",
        message: t("alerts.incidents.owner.takeFailed"),
      },
    );
  } else if (outcome) {
    toast({ variant: "warning", message: t("alerts.incidents.owner.changed") });
  }
}

async function ackSelected() {
  const rows = selectedRows.value;
  const actor = viewer.value;
  const org = props.org;
  const version = selectionVersion;
  const outcomes = await acknowledgeRows(rows);
  if (!outcomes || org !== props.org) return;
  const failedIds = new Set<string>();
  const refusals = new Map<string, I18nText>();
  let acknowledged = 0;
  let lead = 0;
  for (const [index, result] of outcomes.entries()) {
    if (result.status === "fulfilled" && result.value.ack.acked === actor) {
      acknowledged++;
      if (result.value.ack.assigned_to === actor) lead++;
      continue;
    }
    const id = rows[index].id;
    failedIds.add(id);
    if (result.status === "rejected" && rejectedWith(result, 403)) {
      refusals.set(
        id,
        incidentRefusalToast(result.reason, "acknowledged", t)?.message ??
          t("alerts.incidents.owner.refused"),
      );
    }
  }
  const failed = failedIds.size;
  toast({
    variant: failed ? "warning" : "success",
    message: t(
      failed ? "alerts.incidents.list.ackPartial" : "alerts.incidents.list.ackOutcome",
      { count: acknowledged, lead, failed },
      acknowledged,
    ),
  });
  if (version === selectionVersion && !props.forbidden) {
    selection.value = failedIds;
    ackRefusals.value = refusals;
  }
}

async function assign(email: string) {
  const rows = assigning.value;
  if (busy.value || props.forbidden || props.pending || !rows.length || !rows.every(canAssign))
    return;
  const org = props.org;
  const version = selectionVersion;
  action.value = "assign";
  try {
    const results = await Promise.allSettled(
      rows.map((row) => update.mutateAsync({ id: row.id, updates: { assigned_to: email } })),
    );
    if (org !== props.org) return;
    const failed = results.filter((result) => result.status === "rejected");
    for (const [index, result] of results.entries()) {
      if (rejectedWith(result, 403)) deniedAssignments.value.add(rows[index].id);
    }
    toast({
      variant: failed.length ? "warning" : "success",
      message: t(
        failed.length
          ? "alerts.incidents.list.assignPartial"
          : "alerts.incidents.list.assignOutcome",
        {
          count: rows.length - failed.length,
          failed: failed.length,
        },
        rows.length - failed.length,
      ),
    });
    if (version === selectionVersion) {
      assigning.value = [];
      selection.value.clear();
      ackRefusals.value.clear();
    }
  } finally {
    action.value = undefined;
  }
}
</script>
