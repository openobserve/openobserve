<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <section
    id="incident-action-items-panel"
    ref="panel"
    role="tabpanel"
    aria-labelledby="incident-action-items-tab"
    :aria-busy="page.isFetching.value"
    class="flex min-h-0 flex-1 flex-col"
    tabindex="0"
  >
    <OTable
      v-model:selected-ids="selectedIds"
      :data="rows"
      :columns="columns"
      :row-rail-tone="rowRail"
      :loading="page.isPending.value"
      :loading-reset-key="params"
      :forbidden="forbidden"
      :error="
        page.isError.value && !forbidden ? t('alerts.incidents.actionList.loadError') : undefined
      "
      :scroll-label="t('alerts.incidents.actionList.tab')"
      row-key="id"
      selection="multiple"
      pagination="none"
      sorting="none"
      :frame="false"
      :default-columns="false"
      horizontal-scroll
      wrap
      dense
    >
      <template #toolbar>
        <OToggleGroup
          :model-value="view"
          :aria-label="t('alerts.incidents.list.savedViews')"
          mobile-dropdown
          @update:model-value="selectView"
        >
          <OToggleGroupItem v-for="value in views" :key="value" :value="value" size="sm">
            {{ t(`alerts.incidents.actionList.views.${value}`) }}
            <span v-if="viewCounts && value !== 'all' && value !== 'done'">
              {{ viewCounts[value] }}
            </span>
          </OToggleGroupItem>
        </OToggleGroup>
        <OSearchInput
          v-model="search"
          :placeholder="t('alerts.incidents.actionList.search')"
          :aria-label="t('alerts.incidents.actionList.search')"
          :debounce="300"
          size="sm"
          class="w-56 max-w-full"
        />
        <OSelect
          :model-value="incidentDays"
          :options="dateOptions"
          @update:model-value="incidentDays = $event === '14' ? '14' : 'all'"
          :aria-label="t('alerts.incidents.title')"
          size="sm"
          class="w-auto"
        />
        <OSelect
          :model-value="team"
          :options="teamOptions"
          @update:model-value="team = typeof $event === 'string' ? $event : ''"
          :placeholder="t('alerts.incidents.actionList.team')"
          :aria-label="t('alerts.incidents.actionList.team')"
          size="sm"
          clearable
          searchable
          class="w-auto max-w-40"
        />
        <OInput
          v-model="owner"
          type="email"
          :placeholder="t('alerts.incidents.actionList.owner')"
          :aria-label="t('alerts.incidents.actionList.owner')"
          size="sm"
          class="w-40"
          clearable
        />
        <OSelect
          :model-value="kind"
          :options="kindOptions"
          @update:model-value="kind = actionKinds.find((value) => value === $event)"
          :placeholder="t('alerts.incidents.review.actions.type')"
          :aria-label="t('alerts.incidents.review.actions.type')"
          size="sm"
          clearable
          class="w-auto"
        />
      </template>

      <template #toolbar-trailing>
        <span v-if="page.dataUpdatedAt.value" class="text-text-secondary text-xs">
          {{ t("alerts.incidents.actionList.updated", { time: updatedTime }) }}
        </span>
        <ORefreshButton :loading="page.isFetching.value" @click="refresh" />
      </template>

      <template #cell-priority="{ row }">
        <OTag type="incidentPriority" :value="row.priority" size="sm" />
      </template>
      <template #cell-title="{ row }">
        <OButton
          :id="`action-item-title-${row.id}`"
          variant="link"
          size="sm"
          class="h-auto! min-w-0 text-start whitespace-normal!"
          @click="showItem(row)"
        >
          {{ row.title }}
        </OButton>
        <p v-if="vague(row.title)" class="text-badge-warning-soft-text text-xs">
          {{ t("alerts.incidents.actionList.vague") }}
        </p>
        <p
          v-if="row.origin === 'system' && row.state === 'proposed'"
          class="text-text-secondary text-xs"
        >
          {{ t("alerts.incidents.actionList.systemProposed", { detail: row.detail ?? "" }) }}
        </p>
      </template>
      <template #cell-kind="{ row }">
        <OTag :label="t(`alerts.incidents.review.actions.kinds.${row.kind}`)" size="sm" />
      </template>
      <template #cell-owner="{ row }">
        <div class="flex items-center gap-2">
          <OAvatar
            v-if="emailOf(row)"
            :value="emailOf(row)"
            :name="nameOf(emailOf(row) ?? '')"
            size="sm"
          />
          <span>{{ ownerOf(row) }}</span>
        </div>
        <p
          v-if="row.suggested_owner_email && !row.owner_email && row.state === 'proposed'"
          class="text-text-secondary text-xs"
        >
          {{ t("alerts.incidents.actionList.prefilled") }}
        </p>
      </template>
      <template #cell-due="{ row }">
        <span :class="{ 'text-badge-error-soft-text font-semibold': overdue(row) }">
          {{ dueOf(row) }}
        </span>
        <p
          v-if="row.due_at == null && row.suggested_due_at != null && row.state === 'proposed'"
          class="text-text-secondary text-xs"
        >
          {{ t("alerts.incidents.actionList.prefilled") }}
        </p>
      </template>
      <template #cell-state="{ row }">
        <div class="flex flex-wrap items-center gap-2">
          <OTag
            v-if="row.state === 'proposed' && row.origin === 'ai'"
            :label="t('alerts.incidents.actionList.aiProposed')"
            size="sm"
          />
          <OTag v-else type="incidentActionItemState" :value="row.state" size="sm" />
          <template v-if="row.state === 'proposed' && writable(row.incident_id)">
            <OButton
              v-if="prefilled(row)"
              variant="primary"
              size="xs"
              data-test="action-item-accept"
              :aria-label="t('alerts.incidents.actionList.acceptItem', { title: row.title })"
              :loading="pendingId === row.id"
              :disabled="!!pendingId"
              @click="accept(row)"
            >
              {{ t("alerts.incidents.review.actions.accept") }}
            </OButton>
            <OPopover
              v-else
              :open="acceptingId === row.id"
              :aria-label="t('alerts.incidents.actionList.acceptItem', { title: row.title })"
              align="end"
              @update:open="setAccepting(row, $event)"
            >
              <template #trigger>
                <OButton
                  variant="outline"
                  size="xs"
                  data-test="action-item-accept-more"
                  :aria-label="acceptLabel(row)"
                  :disabled="!!pendingId"
                >
                  {{ t("alerts.incidents.actionList.acceptMore") }}
                </OButton>
              </template>
              <div class="w-72 max-w-[calc(100vw-2rem)] p-3">
                <ReviewActionItemForm
                  v-if="acceptingId === row.id"
                  mode="accept"
                  :item="row"
                  :timezone="timezone"
                  :team-options="teamOptions"
                  :submit="(value, due) => accept(row, value, due)"
                  @cancel="setAccepting(row, false)"
                >
                  <p v-if="error" role="alert" class="text-badge-error-soft-text text-xs">
                    {{ error }}
                  </p>
                </ReviewActionItemForm>
              </div>
            </OPopover>
          </template>
        </div>
      </template>
      <template #cell-tracker="{ row }">
        <OButton
          v-if="trackerUrl(row.tracker_url)"
          as="a"
          variant="link"
          size="xs"
          :href="trackerUrl(row.tracker_url)?.href"
          target="_blank"
          rel="noopener noreferrer"
          icon-right="open-in-new"
          :title="t('alerts.incidents.actionList.trackerHelp')"
        >
          {{ row.tracker_key ?? t("alerts.incidents.actionList.tracker") }}
        </OButton>
        <span v-else>{{ row.tracker_key ?? blank }}</span>
      </template>
      <template #cell-incident="{ row }">
        <RouterLink :to="incidentLink(row.incident_id)" class="hover:underline">
          {{ incidentDisplayId(details.get(row.incident_id) ?? { id: row.incident_id }) }}
        </RouterLink>
      </template>
      <template #cell-recurrence="{ row }">{{ recurrenceOf(row) }}</template>

      <template #empty>
        <OEmptyState :title="t('alerts.incidents.actionList.empty')" size="compact" />
      </template>
      <template #pagination-bar>
        <div
          class="border-border-default px-page-edge flex flex-wrap items-center gap-2 border-t py-2"
        >
          <span class="text-text-secondary text-xs" aria-live="polite">
            {{ pageLabel }}
          </span>
          <span
            v-if="view === 'overdue' && (cursor || nextCursor)"
            class="text-text-secondary text-xs"
          >
            {{ t("alerts.incidents.actionList.pageFilter") }}
          </span>
          <nav class="ms-auto flex gap-1" :aria-label="t('components.pagination.pagination')">
            <OButton
              variant="outline"
              size="icon-xs-sq"
              icon-left="chevron-left"
              :disabled="!cursor || page.isFetching.value"
              :aria-label="t('components.pagination.previousPage')"
              @click="previousPage"
            />
            <OButton
              variant="outline"
              size="icon-xs-sq"
              icon-left="chevron-right"
              :disabled="!nextCursor || page.isFetching.value"
              :aria-label="t('components.pagination.nextPage')"
              @click="nextPage"
            />
          </nav>
        </div>
      </template>
    </OTable>
    <p
      v-if="error && !acceptingId && !editing && !addOpen"
      role="alert"
      class="text-badge-error-soft-text px-page-edge text-sm"
    >
      {{ error }}
    </p>
    <span role="status" class="sr-only">{{ notice }}</span>

    <ODrawer
      v-if="editing"
      :open="true"
      :title="raw(editing.title)"
      size="sm"
      :persistent="!!pendingId"
      @update:open="closeItem"
    >
      <ReviewActionItemForm
        v-if="writable(editing.incident_id)"
        :key="editing.id"
        mode="edit"
        :item="editing"
        :timezone="timezone"
        :team-options="teamOptions"
        :submit="saveItem"
        @cancel="closeItem(false)"
      >
        <OInput
          :label="t('alerts.incidents.actionList.tracker')"
          :model-value="editing.tracker_key ?? blank"
          :help-text="t('alerts.incidents.actionList.trackerHelp')"
          readonly
        />
        <p v-if="error" role="alert" class="text-badge-error-soft-text text-xs">{{ error }}</p>
      </ReviewActionItemForm>
      <div v-else class="flex flex-col gap-2 text-sm">
        <p v-if="editing.detail">{{ editing.detail }}</p>
        <p v-if="editing.done_proof">{{ editing.done_proof }}</p>
        <RouterLink :to="incidentLink(editing.incident_id)" class="underline">
          {{ t("alerts.incidents.actionList.openIncident") }}
        </RouterLink>
      </div>
    </ODrawer>
    <ODrawer
      v-if="addOpen"
      :open="true"
      :title="t('alerts.incidents.review.actions.add')"
      size="sm"
      :persistent="!!pendingId"
      @update:open="addOpen = $event"
    >
      <div class="flex flex-col gap-4">
        <OSearchInput
          v-model="incidentSearch"
          :placeholder="t('alerts.incidents.list.search')"
          :aria-label="t('alerts.incidents.list.search')"
          :debounce="300"
        />
        <OSelect
          :model-value="createIncident"
          :options="incidentOptions"
          :label="t('alerts.incidents.actionList.incident')"
          :loading="incidentChoices.isFetching.value"
          @update:model-value="createIncident = typeof $event === 'string' ? $event : ''"
        />
        <p
          v-if="incidentChoices.isError.value"
          role="alert"
          class="text-badge-error-soft-text text-xs"
        >
          {{ t("alerts.incidents.actionList.incidentsError") }}
        </p>
        <ReviewActionItemForm
          v-if="createIncident && writable(createIncident)"
          :key="createIncident"
          mode="add"
          :timezone="timezone"
          :team-options="teamOptions"
          :submit="createItem"
          @cancel="addOpen = false"
        >
          <p v-if="error" role="alert" class="text-badge-error-soft-text text-xs">{{ error }}</p>
        </ReviewActionItemForm>
      </div>
    </ODrawer>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useMutation, useQueries, useQuery } from "@tanstack/vue-query";
import { refDebounced, useTimestamp } from "@vueuse/core";
import { isAxiosError } from "axios";
import { useStore } from "vuex";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTag from "@/lib/core/Badge/OTag.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import {
  acceptActionItemMutation,
  actionItemListQuery,
  createActionItemMutation,
  incidentListQuery,
  incidentQuery,
  patchActionItemMutation,
} from "@/services/incidents.queries";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import analytics from "@/services/product_analytics";
import type {
  ActionItem,
  ActionItemKind,
  ActionItemListParams,
} from "@/ts/interfaces/incidentReview";
import { raw, useI18nTyped } from "@/types/i18n";
import { actionItemSearchTerm } from "@/utils/incidents/actionItemSearch";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import ReviewActionItemForm from "../review/ReviewActionItemForm.vue";
import {
  actionKinds,
  trackerUrl,
  type ActionItemForm,
} from "../review/ReviewActionItemForm.schema";
import { formatReviewDate } from "../review/reviewDates";

const props = defineProps<{ org: string }>();
const addOpen = defineModel<boolean>("addOpen", { default: false });
const { t, locale } = useI18nTyped();
const store = useStore();
const timezone = computed(() => incidentZone(store.state.timezone));
const views = ["open", "overdue", "proposed", "done", "all"] as const;
const statesByView: Partial<Record<(typeof views)[number], ActionItemListParams["state"]>> = {
  open: "open,in_progress",
  proposed: "proposed",
  done: "done",
};
const view = ref<(typeof views)[number]>("all");
const search = ref("");
const debouncedSearch = refDebounced(search, 300);
const searchTerm = computed(() => actionItemSearchTerm(debouncedSearch.value));
const incidentDays = ref<"14" | "all">("14");
const incidentFrom = computed(() =>
  incidentDays.value === "14" ? (Date.now() - 14 * 86_400_000) * 1_000 : undefined,
);
const team = ref("");
const owner = ref<string | number>("");
const debouncedOwner = refDebounced(owner, 300);
const kind = ref<ActionItemKind>();
const cursor = ref<string>();
const history: (string | undefined)[] = [];
const selectedIds = ref<string[]>([]);
const acceptingId = ref<string>();
const pendingId = ref<string>();
const editing = ref<ActionItem>();
const error = ref<string>();
const notice = ref("");
const incidentSearch = ref("");
const createIncident = ref("");
const panel = ref<HTMLElement>();
const now = useTimestamp({ interval: 15_000 });
const blank = t("alerts.incidents.review.list.emptyValue");
const dateOptions = [
  { value: "all", label: t("alerts.incidents.actionList.allIncidentDates") },
  { value: "14", label: t("alerts.incidents.actionList.last14Days") },
];
const kindOptions = actionKinds.map((value) => ({
  value,
  label: t(`alerts.incidents.review.actions.kinds.${value}`),
}));
const filters = computed<ActionItemListParams>(() => ({
  limit: 20,
  owner_team: team.value || undefined,
  owner: String(debouncedOwner.value).trim() || undefined,
  kind: kind.value,
  state: statesByView[view.value],
  overdue: view.value === "overdue" ? true : undefined,
  q: searchTerm.value,
  incident_from: incidentFrom.value,
}));
const params = computed(() => ({ ...filters.value, cursor: cursor.value }));
const page = useQuery(() => actionItemListQuery(props.org, params.value));
const summary = useQuery(() => ({
  ...actionItemListQuery(props.org, { limit: 20 }),
  enabled: !cursor.value,
}));
const forbidden = computed(
  () => isAxiosError(page.error.value) && page.error.value.response?.status === 403,
);
const nextCursor = computed(() => page.data.value?.next_cursor ?? undefined);
const incidentIds = computed(() => [
  ...new Set([
    ...(page.data.value?.items.map((row) => row.incident_id) ?? []),
    ...(!cursor.value && summary.data.value && !summary.data.value.next_cursor
      ? summary.data.value.items.map((row) => row.incident_id)
      : []),
    ...(createIncident.value ? [createIncident.value] : []),
  ]),
]);
const incidentDetails = useQueries({
  queries: computed(() => incidentIds.value.map((id) => incidentQuery(props.org, id, true))),
});
const details = computed(
  () =>
    new Map(incidentDetails.value.flatMap(({ data }) => (data ? [[data.id, data] as const] : []))),
);
const teams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled: store.state.zoConfig?.oncall_enabled === true,
}));
const teamOptions = computed(() =>
  (teams.data.value ?? []).map(({ id, name }) => ({ value: id, label: raw(name) })),
);
const incidentChoices = useQuery(() => ({
  ...incidentListQuery(props.org, { limit: 50, q: incidentSearch.value.trim() || undefined }),
  enabled: addOpen.value,
}));
const incidentOptions = computed(() =>
  (incidentChoices.data.value?.incidents ?? [])
    .filter((row) => row.archived_at == null && row.phase !== "merged_away")
    .map((row) => ({ value: row.id, label: raw(row.title || incidentDisplayId(row)) })),
);
const { nameOf } = useOrgUserNames();
function inIncidentWindow(row: ActionItem) {
  const cutoff = incidentFrom.value;
  if (cutoff === undefined) return true;
  const created = details.value.get(row.incident_id)?.created_at;
  return created === undefined || created >= cutoff;
}

function isOpen(row: ActionItem) {
  return row.state === "open" || row.state === "in_progress";
}

const rows = computed(() => {
  const items = page.data.value?.items ?? [];
  return view.value === "overdue" ? items.filter(overdue) : items;
});
const viewCounts = computed(() => {
  const data = summary.data.value;
  if (!data || data.next_cursor || !data.items.every((item) => details.value.has(item.incident_id)))
    return undefined;
  const items = data.items.filter(inIncidentWindow);
  return {
    open: items.filter(isOpen).length,
    overdue: items.filter(overdue).length,
    proposed: items.filter((row) => row.state === "proposed").length,
  };
});
const pageLabel = computed(() => {
  if (page.isPending.value || page.isError.value) return "";
  if (!cursor.value && !nextCursor.value && rows.value.length) {
    return t("alerts.incidents.actionList.pageRange", { count: rows.value.length });
  }
  return t("alerts.incidents.actionList.pageRows", rows.value.length);
});
const updatedTime = computed(() =>
  new Intl.RelativeTimeFormat(locale.value, { style: "narrow" }).format(
    -Math.max(0, Math.floor((now.value - page.dataUpdatedAt.value) / 1000)),
    "second",
  ),
);
const columns: OTableColumnDef<ActionItem>[] = [
  { id: "priority", header: t("alerts.incidents.actionList.priority"), size: 65 },
  {
    id: "title",
    accessorKey: "title",
    header: t("alerts.incidents.review.actions.title"),
    minSize: 240,
    meta: { cellOverflowTooltip: false },
  },
  { id: "kind", header: t("alerts.incidents.review.actions.type"), size: 105 },
  { id: "owner", header: t("alerts.incidents.actionList.owner"), size: 170 },
  { id: "due", header: t("alerts.incidents.actionList.due"), size: 145 },
  { id: "state", header: t("alerts.incidents.review.actions.state"), size: 195 },
  { id: "tracker", header: t("alerts.incidents.actionList.tracker"), size: 105 },
  { id: "incident", header: t("alerts.incidents.actionList.incident"), size: 120 },
  { id: "recurrence", header: t("alerts.incidents.actionList.recurrence"), size: 105 },
];
const rails = { P1: "p1", P2: "p2", P3: "p3", P4: "p4" } as const;
const rowRail = (row: ActionItem) => rails[row.priority];
const acceptMutation = useMutation(() => acceptActionItemMutation(props.org));
const editMutation = useMutation(() =>
  patchActionItemMutation(props.org, editing.value?.incident_id ?? ""),
);
const createMutation = useMutation(() => createActionItemMutation(props.org, createIncident.value));

// A cursor only applies to the filter set that produced it.
watch(
  filters,
  () => {
    history.length = 0;
    cursor.value = undefined;
  },
  { flush: "sync" },
);
watch(params, () => {
  selectedIds.value = [];
  acceptingId.value = undefined;
});
watch(addOpen, () => {
  error.value = undefined;
  incidentSearch.value = "";
  createIncident.value = "";
});

function selectView(value: unknown) {
  view.value = views.find((candidate) => candidate === value) ?? "all";
}

function nextPage() {
  if (!nextCursor.value) return;
  history.push(cursor.value);
  cursor.value = nextCursor.value;
}

function previousPage() {
  cursor.value = history.pop();
}

function refresh() {
  void Promise.all([
    page.refetch(),
    ...(!cursor.value ? [summary.refetch()] : []),
    ...(store.state.zoConfig?.oncall_enabled === true ? [teams.refetch()] : []),
    ...incidentDetails.value.map((query) => query.refetch()),
  ]);
}

function incidentLink(id: string) {
  return {
    name: "incidentDetail",
    params: { id },
    query: { org_identifier: props.org, view: "review" },
  };
}

function writable(id: string) {
  const incident = details.value.get(id);
  return !!incident && incident.archived_at == null && incident.phase !== "merged_away";
}

function emailOf(row: ActionItem) {
  return (
    (row.state === "proposed" ? (row.suggested_owner_email ?? row.owner_email) : row.owner_email) ??
    undefined
  );
}

function ownerOf(row: ActionItem) {
  const email = emailOf(row);
  const teamName =
    teams.data.value?.find(({ id }) => id === row.owner_team_id)?.name ?? row.owner_team_id;
  return teamName || (email ? nameOf(email) : blank);
}

function overdue(row: ActionItem) {
  return isOpen(row) && row.due_at != null && row.due_at < now.value * 1_000;
}

function dueOf(row: ActionItem) {
  const at = row.due_at ?? (row.state === "proposed" ? row.suggested_due_at : null);
  if (at == null) return blank;
  const date = formatReviewDate(at, timezone.value, t, "d LLL");
  return overdue(row) ? t("alerts.incidents.review.actions.overdue", { date }) : date;
}

function recurrenceOf(row: ActionItem) {
  const total = row.recurrence_count;
  if (total === null || total === undefined) return blank;
  const sinceDone = row.recurrences_since_done ?? 0;
  return row.state === "done" && sinceDone > 0
    ? t("alerts.incidents.actionList.recurrenceSinceDone", { total, sinceDone })
    : String(total);
}

function vague(title: string) {
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? [];
  return (
    words.length < 4 ||
    (/^improve$/i.test(words[0] ?? "") &&
      /^(things|stuff|something|everything|anything|it|them|as|before|after|by)$/i.test(
        words[1] ?? "",
      ))
  );
}

function prefilled(row: ActionItem) {
  return !!(emailOf(row) || row.owner_team_id) && (row.suggested_due_at ?? row.due_at) != null;
}

function acceptLabel(row: ActionItem) {
  const ownerMissing = !emailOf(row) && !row.owner_team_id;
  const dueMissing = (row.suggested_due_at ?? row.due_at) == null;
  const fields = ownerMissing
    ? t(
        dueMissing
          ? "alerts.incidents.actionList.ownerAndDue"
          : "alerts.incidents.actionList.missingOwner",
      )
    : t("alerts.incidents.actionList.missingDue");
  return t("alerts.incidents.actionList.acceptMissing", { title: row.title, fields });
}

function setAccepting(row: ActionItem, open: boolean) {
  if (open) {
    error.value = undefined;
    acceptingId.value = row.id;
  } else if (acceptingId.value === row.id) {
    acceptingId.value = undefined;
  }
}

function showItem(row: ActionItem) {
  error.value = undefined;
  editing.value = row;
}

function closeItem(open: boolean) {
  if (open || pendingId.value) return;
  const id = editing.value?.id;
  editing.value = undefined;
  error.value = undefined;
  if (id) restoreFocus(id);
}

function restoreFocus(id: string) {
  void nextTick(() => {
    (document.getElementById(`action-item-title-${id}`) ?? panel.value)?.focus();
  });
}

async function perform(id: string, action: () => Promise<unknown>) {
  if (pendingId.value) return false;
  pendingId.value = id;
  error.value = undefined;
  notice.value = "";
  try {
    await action();
    return true;
  } catch {
    error.value = t("alerts.incidents.actionList.saveError");
    return false;
  } finally {
    pendingId.value = undefined;
  }
}

async function accept(row: ActionItem, value?: ActionItemForm, due?: number | null) {
  const dueAt = due ?? row.suggested_due_at ?? row.due_at;
  const email = value ? value.ownerEmail.trim() : emailOf(row);
  const ownerTeam = value ? value.ownerTeam : row.owner_team_id;
  if (dueAt == null || (!email && !ownerTeam) || !writable(row.incident_id)) return;
  if (
    await perform(row.id, () =>
      acceptMutation.mutateAsync({
        itemId: row.id,
        body: {
          owner_email: email || undefined,
          owner_team_id: ownerTeam ?? undefined,
          due_at: dueAt,
        },
      }),
    )
  ) {
    analytics.track("incident_action_item_accepted");
    notice.value = t("alerts.incidents.actionList.accepted");
    acceptingId.value = undefined;
    restoreFocus(row.id);
  }
}

async function saveItem(value: ActionItemForm, due: number | null) {
  const row = editing.value;
  if (!row || !writable(row.incident_id)) return;
  if (
    await perform(row.id, () =>
      editMutation.mutateAsync({
        itemId: row.id,
        body: {
          expected_updated_at: row.updated_at,
          title: value.title.trim(),
          detail: value.detail.trim() || null,
          kind: value.kind,
          priority: value.priority,
          owner_email: value.ownerEmail.trim() || null,
          owner_team_id: value.ownerTeam ?? null,
          due_at: due,
          state: value.state === row.state ? undefined : value.state,
          done_proof: value.proof.trim() || null,
        },
      }),
    )
  ) {
    analytics.track("incident_action_item_updated");
    closeItem(false);
  }
}

async function createItem(value: ActionItemForm, due: number | null) {
  const id = createIncident.value;
  if (!id || !writable(id)) return;
  if (
    await perform(id, () =>
      createMutation.mutateAsync({
        title: value.title.trim(),
        detail: value.detail.trim() || undefined,
        kind: value.kind,
        priority: value.priority,
        owner_email: value.ownerEmail.trim() || undefined,
        owner_team_id: value.ownerTeam ?? undefined,
        due_at: due,
      }),
    )
  ) {
    analytics.track("incident_action_item_created");
    addOpen.value = false;
  }
}
</script>
