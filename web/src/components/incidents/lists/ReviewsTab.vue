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
  <section
    id="incident-reviews-panel"
    class="flex min-h-0 flex-1 flex-col"
    role="tabpanel"
    aria-labelledby="incident-reviews-tab"
    :aria-busy="fetching"
    tabindex="0"
  >
    <div v-if="stats.length" class="px-page-edge pt-3">
      <OStatStrip :items="stats" />
    </div>
    <OTable
      v-model:selected-ids="selectedIds"
      :data="rows"
      :columns="columns"
      :loading="loading"
      :loading-reset-key="params"
      :forbidden="forbidden"
      :error="loadError"
      :scroll-label="t('alerts.incidents.review.list.tab')"
      :frame="false"
      :default-columns="false"
      data-test="incident-reviews-table"
      row-key="id"
      selection="multiple"
      pagination="none"
      sorting="none"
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
            {{ t(`alerts.incidents.review.list.views.${value}`) }}
            <span v-if="viewCounts && (value === 'open' || value === 'overdue')">
              {{ viewCounts[value] }}
            </span>
          </OToggleGroupItem>
        </OToggleGroup>
        <OSearchInput
          :model-value="search"
          :placeholder="t('alerts.incidents.review.list.search')"
          :aria-label="t('alerts.incidents.review.list.search')"
          :debounce="300"
          size="sm"
          class="w-56 max-w-full"
          @update:model-value="updateLocation({ reviewSearch: $event || undefined })"
        />
        <OSelect
          v-if="teamOptions.length || team"
          :model-value="team"
          :options="teamOptions"
          :placeholder="t('alerts.incidents.owner.team')"
          :aria-label="t('alerts.incidents.owner.team')"
          size="sm"
          class="w-auto! max-w-40"
          clearable
          @update:model-value="
            updateFilters({ reviewTeam: typeof $event === 'string' ? $event : undefined })
          "
        />
        <OPopover
          v-model:open="dueOpen"
          :aria-label="t('alerts.incidents.review.list.dueBefore')"
          align="start"
        >
          <template #trigger>
            <OButton variant="outline" size="sm" icon-right="expand-more">
              {{
                dueBefore === undefined
                  ? t("alerts.incidents.review.list.dueBefore")
                  : t("alerts.incidents.review.list.dueBeforeDate", {
                      date: formatReviewDate(dueBefore, timezone, t),
                    })
              }}
            </OButton>
          </template>
          <form class="flex flex-wrap items-end gap-2 p-3" @submit.prevent="applyDue">
            <OInput
              :model-value="dueInput"
              :label="t('alerts.incidents.review.list.dueBefore')"
              type="date"
              size="sm"
              @update:model-value="dueInput = String($event)"
            />
            <OButton type="submit" size="sm">{{ t("common.apply") }}</OButton>
            <OButton v-if="due" variant="ghost" size="sm" @click="clearDue">
              {{ t("alerts.incidents.review.list.clearDue") }}
            </OButton>
          </form>
        </OPopover>
      </template>

      <template #toolbar-trailing>
        <ORefreshButton
          :last-run-at="updatedAt"
          :loading="fetching"
          layout="caption"
          @click="refresh"
        />
      </template>

      <template #cell-title="{ row }">
        <div class="grid min-w-0 gap-0.5">
          <RouterLink
            :to="reviewLink(row)"
            class="text-text-heading w-fit max-w-full min-w-0 font-medium hover:underline"
          >
            <OTruncatedText>
              {{ row.title || t("alerts.incidents.v2.untitled") }}
            </OTruncatedText>
          </RouterLink>
          <OTruncatedText class="text-text-secondary text-xs">{{ row.incident_id }}</OTruncatedText>
        </div>
      </template>

      <template #cell-state="{ row }">
        <OTag type="incidentReviewState" :value="row.state" size="sm" />
        <p
          v-if="row.state === 'skipped' && row.skip_reason"
          class="text-text-secondary mt-1 text-xs"
        >
          {{ row.skip_reason }}
        </p>
      </template>

      <template #cell-author="{ row }">
        <div v-if="row.author_email" class="flex min-w-0 items-center gap-1.5">
          <OAvatar
            :value="row.author_email"
            :name="nameOf(row.author_email)"
            size="sm"
            aria-hidden="true"
          />
          <OUserCell :value="row.author_email" :name="nameOf(row.author_email)" />
        </div>
        <span v-else class="text-text-muted">{{
          t("alerts.incidents.review.list.emptyValue")
        }}</span>
      </template>

      <template #cell-due="{ row }">
        <template v-if="row.due_at !== null">
          <time
            :datetime="toIso(row.due_at)"
            :class="{ 'text-badge-error-soft-text font-medium': isOverdue(row) }"
          >
            {{ formatReviewDate(row.due_at, timezone, t) }}
          </time>
          <p v-if="isOverdue(row)" class="text-badge-error-soft-text text-xs">
            {{ overdueLabel(row.due_at) }}
          </p>
        </template>
        <span v-else class="text-text-muted">{{
          t("alerts.incidents.review.list.emptyValue")
        }}</span>
      </template>

      <template #cell-actions="{ row }">
        <div
          v-if="
            row.published_body &&
            row.published_body.action_items_omitted === 0 &&
            row.published_body.action_items.length
          "
          :title="t('alerts.incidents.review.list.publishedActions')"
          class="flex items-center gap-1.5"
        >
          <OProgressBar
            :value="
              ownedActions(row.published_body.action_items) / row.published_body.action_items.length
            "
            variant="neutral"
            size="xs"
            class="w-10"
            aria-hidden="true"
          />
          {{
            t("alerts.incidents.review.list.ownedActions", {
              owned: ownedActions(row.published_body.action_items),
              total: row.published_body.action_items.length,
            })
          }}
        </div>
        <span v-else-if="row.published_body?.action_items_omitted === 0" class="text-text-muted">
          {{ t("alerts.incidents.review.list.noActions") }}
        </span>
        <span v-else class="text-text-muted">{{
          t("alerts.incidents.review.list.emptyValue")
        }}</span>
      </template>

      <template #cell-approver="{ row }">
        <OUserCell
          v-if="row.approved_by"
          :value="row.approved_by"
          :name="nameOf(row.approved_by)"
        />
        <span v-else>{{ approverLabel(row.approvers) }}</span>
      </template>

      <template #cell-updated="{ row }">
        <time :datetime="toIso(row.updated_at)" class="text-text-secondary">
          {{ formatReviewDate(row.updated_at, timezone, t) }}
        </time>
      </template>

      <template #empty>
        <OEmptyState :title="t('alerts.incidents.review.list.empty')" size="compact" />
      </template>

      <template #pagination-bar>
        <div
          class="border-border-default px-page-edge flex flex-wrap items-center gap-2 border-t py-2"
        >
          <span class="text-text-secondary text-xs" aria-live="polite">
            {{ t("alerts.incidents.review.list.pageRows", rows.length) }}
          </span>
          <span v-if="activeLocalFilter && paginated" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.review.list.pageFilter") }}
          </span>
          <nav class="ms-auto flex gap-1" :aria-label="t('components.pagination.pagination')">
            <OButton
              variant="outline"
              size="icon-xs-sq"
              icon-left="chevron-left"
              :disabled="!cursor || fetching"
              :aria-label="t('components.pagination.previousPage')"
              @click="previousPage"
            />
            <OButton
              variant="outline"
              size="icon-xs-sq"
              icon-left="chevron-right"
              :disabled="!nextCursor || fetching"
              :aria-label="t('components.pagination.nextPage')"
              @click="nextPage"
            />
          </nav>
        </div>
      </template>
    </OTable>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useTimestamp } from "@vueuse/core";
import { isAxiosError } from "axios";
import { DateTime } from "luxon";
import { useRoute, useRouter, type LocationQueryRaw } from "vue-router";
import { useStore } from "vuex";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { reviewListQuery } from "@/services/incidents.queries";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import type { PublishedReview, Review, ReviewListParams } from "@/ts/interfaces/incidentReview";
import { raw, useI18nTyped } from "@/types/i18n";
import { incidentZone } from "@/utils/incidents/incidentUnfold";
import { businessDaysBetween, formatReviewDate } from "../review/reviewDates";

const props = defineProps<{ org: string }>();
const { t, locale } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const timezone = computed(() => incidentZone(store.state.timezone));
const nowMillis = useTimestamp({ interval: 60_000 });
const now = computed(() => nowMillis.value * 1_000);
const views = ["open", "overdue", "published", "skipped", "all"] as const;
const pageLimit = 20;

const cursorHistory: (string | undefined)[] = [];
const selectedIds = ref<string[]>([]);
const dueOpen = ref(false);
const queryText = (key: string) => {
  const value = route.query[key];
  return typeof value === "string" ? value : undefined;
};
const due = computed(() => queryText("reviewDue"));
const dueInput = ref(due.value ?? "");
watch(dueOpen, (open) => {
  if (open) dueInput.value = due.value ?? "";
});
const team = computed(() => queryText("reviewTeam"));
const cursor = computed(() => queryText("reviewCursor"));
const view = computed(() => views.find((value) => value === queryText("reviewView")) ?? "all");
const search = computed(() => queryText("reviewSearch") ?? "");
const dueBefore = computed(() => {
  if (!due.value) return undefined;
  const day = DateTime.fromISO(due.value, { zone: timezone.value });
  return day.isValid ? day.startOf("day").toMillis() * 1_000 : undefined;
});
const params = computed<ReviewListParams>(() => ({
  state: view.value === "published" || view.value === "skipped" ? view.value : undefined,
  due_before: dueBefore.value,
  team: team.value,
  cursor: cursor.value,
  limit: pageLimit,
}));

const summary = useQuery(() => reviewListQuery(props.org, { limit: pageLimit }));
const page = useQuery(() => reviewListQuery(props.org, params.value));
const loading = page.isPending;
const fetching = page.isFetching;
const updatedAt = page.dataUpdatedAt;
const status = computed(() =>
  isAxiosError(page.error.value) ? page.error.value.response?.status : undefined,
);
const forbidden = computed(() => status.value === 403);
const loadError = computed(() =>
  page.isError.value && !forbidden.value ? t("alerts.incidents.review.list.loadError") : undefined,
);
const nextCursor = computed(() => page.data.value?.next_cursor ?? undefined);
const paginated = computed(() => Boolean(cursor.value || nextCursor.value));
const activeLocalFilter = computed(() =>
  Boolean(search.value.trim() || view.value === "open" || view.value === "overdue"),
);
watch([cursor, view, search, team, due], () => {
  selectedIds.value = [];
});
watch(status, (code) => {
  if (code === 400 && cursor.value) updateFilters({});
});
const rows = computed(() => {
  const text = search.value.trim().toLocaleLowerCase(locale.value);
  const matching = (page.data.value?.reviews ?? []).filter((review) => {
    if (view.value === "open" && !isOpenReview(review)) return false;
    if (view.value === "overdue" && !isOverdue(review)) return false;
    return (
      !text ||
      `${review.title} ${review.incident_id}`.toLocaleLowerCase(locale.value).includes(text)
    );
  });
  if (paginated.value) return matching;
  return [
    ...matching.filter(isOpenReview),
    ...matching
      .filter((review) => !isOpenReview(review))
      .sort((a, b) => b.updated_at - a.updated_at),
  ];
});

const teams = useQuery(() => ({
  ...oncallTeamsQuery(props.org),
  enabled: store.state.zoConfig?.oncall_enabled === true,
}));
const teamOptions = computed(() =>
  (teams.data.value ?? []).map((entry) => ({ value: entry.id, label: raw(entry.name) })),
);
const { nameOf } = useOrgUserNames(() => rows.value.length > 0);
const approverFormatter = computed(
  () => new Intl.ListFormat(locale.value, { type: "disjunction" }),
);
const columns: OTableColumnDef<Review>[] = [
  {
    id: "title",
    accessorKey: "title",
    header: t("alerts.incidents.review.list.incident"),
    minSize: 210,
  },
  {
    id: "state",
    accessorKey: "state",
    header: t("alerts.incidents.review.list.status"),
    size: 125,
  },
  { id: "author", header: t("alerts.incidents.review.list.author"), size: 170 },
  { id: "due", accessorKey: "due_at", header: t("alerts.incidents.review.list.due"), size: 155 },
  { id: "actions", header: t("alerts.incidents.review.list.actionItems"), size: 135 },
  { id: "approver", header: t("alerts.incidents.review.list.approver"), size: 150 },
  {
    id: "updated",
    accessorKey: "updated_at",
    header: t("alerts.incidents.review.list.updated"),
    size: 130,
  },
];

const completeReviews = computed(() => {
  const data = summary.data.value;
  return data?.next_cursor === null ? data.reviews : undefined;
});
const viewCounts = computed(() => {
  const reviews = completeReviews.value;
  if (!reviews) return undefined;
  return { open: reviews.filter(isOpenReview).length, overdue: reviews.filter(isOverdue).length };
});
const stats = computed<StatItem[]>(() => {
  const reviews = completeReviews.value;
  if (!reviews?.length || !viewCounts.value) return [];
  const friday = DateTime.fromMillis(nowMillis.value, { zone: timezone.value })
    .startOf("week")
    .plus({ days: 4 });
  const cutoff = friday.endOf("day").toMillis() * 1_000;
  const dueSoon = reviews.filter(
    (review) =>
      isOpenReview(review) &&
      review.due_at !== null &&
      review.due_at >= now.value &&
      review.due_at <= cutoff,
  );
  const published = reviews.filter((review) => review.state === "published");
  const durations = published
    .flatMap((review) =>
      review.published_at === null
        ? []
        : [businessDaysBetween(review.created_at, review.published_at, timezone.value)],
    )
    .sort((left, right) => left - right);
  const middle = Math.floor(durations.length / 2);
  const median = durations.length
    ? (durations[middle] + durations[Math.floor((durations.length - 1) / 2)]) / 2
    : t("alerts.incidents.review.list.emptyValue");
  return [
    {
      key: "due",
      label: t("alerts.incidents.review.list.dueWeek"),
      value: dueSoon.length,
      sub: t("alerts.incidents.review.list.dueBy", {
        date: formatReviewDate(friday.toMillis() * 1_000, timezone.value, t, "ccc d LLL"),
      }),
    },
    {
      key: "overdue",
      label: t("alerts.incidents.review.list.overdue"),
      value: viewCounts.value.overdue,
      tone: viewCounts.value.overdue ? "error" : "neutral",
    },
    {
      key: "published",
      label: t("alerts.incidents.review.state.published"),
      value: published.length,
    },
    { key: "median", label: t("alerts.incidents.review.list.median"), value: median },
  ];
});

function isOpenReview(review: Review) {
  return review.state === "draft" || review.state === "in_review";
}

function isOverdue(review: Review) {
  return (
    review.required && isOpenReview(review) && review.due_at !== null && review.due_at < now.value
  );
}

function overdueLabel(at: number) {
  const count = businessDaysBetween(at, now.value, timezone.value);
  return count > 0
    ? t("alerts.incidents.review.list.daysOverdue", count)
    : t("alerts.incidents.review.list.overdue");
}

function approverLabel(approvers: string[]) {
  return approvers.length
    ? approverFormatter.value.format(approvers.map(nameOf))
    : t("alerts.incidents.review.list.emptyValue");
}

function ownedActions(items: PublishedReview["action_items"]) {
  return items.filter((item) => Boolean(item.owner)).length;
}

function toIso(micros: number) {
  return new Date(micros / 1_000).toISOString();
}

function reviewLink(review: Review) {
  return {
    name: "incidentDetail",
    params: { id: review.incident_id },
    query: { ...route.query, org_identifier: props.org, view: "review" },
  };
}

function updateFilters(changes: LocationQueryRaw) {
  cursorHistory.length = 0;
  updateLocation({ ...changes, reviewCursor: undefined });
}

function selectView(value: unknown) {
  const next = views.find((item) => item === value);
  if (next && next !== view.value) {
    updateFilters({ reviewView: next === "all" ? undefined : next });
  }
}

function applyDue() {
  updateFilters({ reviewDue: dueInput.value || undefined });
  dueOpen.value = false;
}

function clearDue() {
  dueInput.value = "";
  applyDue();
}

function updateLocation(changes: LocationQueryRaw) {
  void router.replace({ query: { ...route.query, ...changes } });
}

function nextPage() {
  if (!nextCursor.value || nextCursor.value === cursor.value) return;
  cursorHistory.push(cursor.value);
  updateLocation({ reviewCursor: nextCursor.value });
}

function previousPage() {
  updateLocation({ reviewCursor: cursorHistory.pop() });
}

function refresh() {
  void page.refetch();
  if (cursor.value || due.value || team.value || params.value.state) void summary.refetch();
}
</script>
