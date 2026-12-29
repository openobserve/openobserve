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

<!--
  Blocked queries — two perspectives on one set of lock waits.

  It DEFAULTS to "who's stuck" because that is how the incident arrives: my
  query is hanging. That view is a flat list sorted by wait time, so the
  worst-hit query is row 1, and two columns do the work: `Session` carries the
  raw pid the operator needs, and `Held up by` names the DIRECT blocker plus a
  "N deep" chip when that blocker is itself waiting — the hint that the real
  culprit is further up.

  "Who's blocking" re-roots the same data at the session holding the lock,
  because that is where the fix is. It renders as indented table ROWS rather
  than a drawer or a modal: a 3-deep chain is 3 rows, wait time stays a sortable
  column, and the operator never leaves the list.

  The sticky footer states the conclusion the table cannot: all N waits lead
  back to one session, with a one-click switch to the view that shows it.

  There is deliberately NO inline kill button — see DbmTerminateSql for the
  reasoning. The destructive action is copyable SQL, never an execution.
-->
<template>
  <DbmPageChrome
    title-data-test="dbm-blocked-title"
    :tab-counts="tabCounts"
    :range="range"
    :last-run-at="lastRunAt"
    :loading="loading"
    @date-change="onDateChange"
    @refresh="onRefresh()"
  >
    <div class="flex min-h-0 flex-1 flex-col">
      <DbmFilterBar
        @clear="onClearScope"
        v-model:search="search"
        :placeholder="t('dbm.blocked.searchPlaceholder')"
        search-data-test="dbm-blocked-search"
        :filters="dimensionFilters"
        @search="load"
      >
        <!-- Which question the table answers. Defaults to "who's stuck". -->
        <OToggleGroup
          v-model="perspective"
          class="shrink-0"
          mobile-dropdown="narrow"
          data-test="dbm-blocked-perspective"
        >
          <OToggleGroupItem value="waiting" size="sm" data-test="dbm-blocked-perspective-waiting">
            {{ t("dbm.blocked.perspective.waiting") }}
            <OTooltip side="bottom" :content="t('dbm.blocked.perspective.waitingHint')" />
          </OToggleGroupItem>
          <OToggleGroupItem value="blocking" size="sm" data-test="dbm-blocked-perspective-blocking">
            {{ t("dbm.blocked.perspective.blocking") }}
            <OTooltip side="bottom" :content="t('dbm.blocked.perspective.blockingHint')" />
          </OToggleGroupItem>
        </OToggleGroup>
        <DbmRecommendationMenu
          :items="recommendationItems"
          :empty-text="t('dbm.recommendations.menuEmptyBlocked')"
        />
      </DbmFilterBar>
      <OTable
        :enable-column-resize="true"
        :data="tableRows"
        :columns="columns"
        row-key="rowKey"
        :loading="loading"
        :frame="false"
        :toolbar-bordered="false"
        :error="error"
        :forbidden="forbidden"
        sorting="client"
        :show-global-filter="false"
        table-id="dbm-blocked"
        persist-columns
        :get-row-style="rowStyle"
        :total-count-exact="!truncated"
        data-test="dbm-blocked-table"
      >
        <template #error="{ message }">
          <OEmptyState
            preset="load-error"
            :description="raw(message)"
            data-test="dbm-blocked-error"
            @action="onRefresh()"
          />
        </template>
        <template #subheader>
          <!-- The window's counts live inside the table frame, not in the page
               header: they summarise exactly the rows below. -->
          <OStatStrip
            :items="summaryStats"
            :loading="loading"
            row
            data-test="dbm-blocked-summary"
          />

          <OBanner
            v-if="samples.length && truncated"
            variant="warning"
            icon="warning-amber"
            bar
            dense
            class="shrink-0"
            data-test="dbm-blocked-coverage"
          >
            <span data-test="dbm-blocked-banner-text">{{
              t("dbm.blocked.coverage.cappedShort")
            }}</span>
            <template #actions>
              <OPopover side="bottom" align="end">
                <template #trigger>
                  <OButton variant="ghost" size="xs" data-test="dbm-blocked-banner-details">
                    {{ t("dbm.coverage.details") }}
                  </OButton>
                </template>
                <div
                  class="text-text-body flex max-w-80 flex-col gap-2 p-3 text-sm"
                  data-test="dbm-blocked-banner-detail-text"
                >
                  <p>
                    {{ coverageLine }}
                    <template v-if="checkedLabel">{{ checkedLabel }}</template>
                  </p>
                </div>
              </OPopover>
            </template>
          </OBanner>
          <DbmLockCoverageLine
            v-else-if="samples.length"
            :summary="coverageLine"
            variant="info"
            :trailing-label="checkedLabel"
            data-test="dbm-blocked-coverage"
          />

          <!-- The one blocking cause whose fix is in code: a session sitting in
               an open transaction without running anything. -->
          <div
            v-if="idleRootWarning"
            class="bg-status-warning-bg text-text-body text-2xs px-page-edge border-border-subtle flex shrink-0 items-start gap-2 border-b py-1.5"
            data-test="dbm-blocked-degraded"
          >
            <OIcon name="info-outline" class="text-status-warning-text mt-px size-3.5 shrink-0" />
            <span>{{ idleRootWarning }}</span>
          </div>
        </template>

        <!-- The stuck statement, or — in the blocking view — the session and
             what it is running, indented to its depth in the chain. -->
        <template #cell-query="{ row }">
          <div class="flex min-w-0 items-stretch gap-0">
            <!-- Depth as indent + connector elbow: the same trick OTable's tree
                 mode uses, applied here because the rows are a flattened chain
                 rather than lazily-expanded children. -->
            <template v-if="row.depth">
              <span
                v-for="(rail, index) in row.rails"
                :key="`rail-${index}`"
                class="relative w-4.5 shrink-0 self-stretch"
              >
                <span
                  v-if="rail"
                  class="bg-border-default absolute top-0 bottom-0 left-1.5 w-px"
                ></span>
              </span>
              <span class="relative w-4.5 shrink-0 self-stretch" data-test="dbm-blocked-elbow">
                <span
                  class="bg-border-default absolute top-0 left-1.5 w-px"
                  :class="row.isLast ? 'h-1/2' : 'bottom-0'"
                ></span>
                <span class="bg-border-default absolute top-1/2 left-1.5 h-px w-2.5"></span>
              </span>
            </template>

            <div class="flex min-w-0 flex-1 flex-col gap-px">
              <div v-if="row.pill" class="flex min-w-0 items-center gap-1.5">
                <span
                  class="text-3xs shrink-0 rounded-full px-1.5 py-px font-bold"
                  :class="row.pill.tone"
                  :data-test="`dbm-blocked-pill-${row.kind}`"
                >
                  {{ row.pill.label }}
                </span>
                <OTruncatedText v-if="row.pillNote" class="text-text-secondary text-xs">
                  {{ row.pillNote }}
                </OTruncatedText>
              </div>

              <OTruncatedText class="text-text-code font-mono text-xs">
                {{ raw(row.query ?? "—") }}
              </OTruncatedText>

              <div
                v-if="metaVisible(row)"
                class="text-text-secondary flex min-h-4 min-w-0 items-center gap-1 text-xs"
                data-test="dbm-blocked-meta"
              >
                <OTruncatedText v-if="!uniformInstance && row.db_instance">
                  {{ raw(row.db_instance) }}
                  <OTooltip :content="raw(engineName(row.db_system))" />
                </OTruncatedText>
                <span
                  v-if="!uniformInstance && row.db_instance && !uniformApp && row.application"
                  class="opacity-45"
                  >·</span
                >
                <OTruncatedText v-if="!uniformApp && row.application">
                  {{ raw(row.application) }}
                </OTruncatedText>
                <span
                  v-if="row.waitingOnPid != null"
                  class="shrink-0"
                  data-test="dbm-blocked-waiting-on"
                >
                  {{ t("dbm.blocked.waitingOn", { pid: row.waitingOnPid }) }}
                </span>
                <span
                  v-if="row.longestWait"
                  class="bg-status-error-bg text-status-error-text rounded-default text-3xs ms-0.5 shrink-0 px-1 py-px font-semibold"
                >
                  {{ t("dbm.blocked.longestWait") }}
                </span>
              </div>
            </div>
          </div>
        </template>

        <template #cell-session="{ row }">
          <span
            class="text-xs tabular-nums"
            :class="
              row.kind === 'root' ? 'text-status-error-text font-semibold' : 'text-text-heading'
            "
            data-test="dbm-blocked-pid"
          >
            {{ row.pid ?? raw("—") }}
          </span>
        </template>

        <!-- What THIS session is waiting on. A row lock, a table lock and a
             buffer read are three different problems with three different
             fixes, so the cell reads the row's own wait event rather than
             printing one sentence for every row. The database's own name for it
             stays underneath, for the DBA who wants to look it up. -->
        <template #cell-waitingFor="{ row }">
          <div class="flex flex-col leading-tight">
            <OTruncatedText v-if="row.waitEventLabel" class="text-text-body max-w-full text-xs">
              {{ row.waitEventLabel }}
              <OTooltip
                v-if="row.waitEventRaw"
                :content="t('dbm.blocked.lockType', { type: row.waitEventRaw })"
              />
            </OTruncatedText>
            <OTruncatedText
              v-else-if="row.waitEventRaw"
              class="text-text-body max-w-full font-mono text-xs"
              data-test="dbm-blocked-wait-event-raw"
            >
              {{ raw(row.waitEventRaw) }}
            </OTruncatedText>
            <span v-else class="text-text-muted text-xs">{{ raw("—") }}</span>
          </div>
        </template>

        <!-- The direct blocker, plus how far the real culprit is. -->
        <template #cell-heldUpBy="{ row }">
          <div class="flex flex-col leading-tight">
            <span class="flex min-w-0 items-center gap-1">
              <OTruncatedText class="text-text-body max-w-full text-xs">
                {{
                  raw(
                    blockerName(row) ??
                      (row.blockerPid != null
                        ? t("dbm.deadlocks.detail.pid", { pid: row.blockerPid })
                        : "—"),
                  )
                }}
                <OTooltip
                  v-if="blockerState(row)"
                  :content="t('dbm.blocked.blockerState', { state: blockerState(row) })"
                />
              </OTruncatedText>
              <span v-if="!blockerName(row) && row.depth > 1" :class="DEPTH_CHIP_CLASS">
                {{ t("dbm.blocked.deep", { count: row.depth }) }}
                <OTooltip :content="t('dbm.blocked.deepHint', { count: row.depth }, row.depth)" />
              </span>
            </span>
            <span
              v-if="blockerName(row) && row.blockerPid != null"
              class="text-text-muted text-3xs flex items-center gap-1"
            >
              <span>{{ t("dbm.deadlocks.detail.pid", { pid: row.blockerPid }) }}</span>
              <span v-if="row.depth > 1" :class="DEPTH_CHIP_CLASS">
                {{ t("dbm.blocked.deep", { count: row.depth }) }}
                <OTooltip :content="t('dbm.blocked.deepHint', { count: row.depth }, row.depth)" />
              </span>
            </span>
          </div>
        </template>

        <template #cell-application="{ row }">
          <span class="text-text-body font-mono text-xs">
            {{ raw(row.application ?? "—") }}
            <OTooltip
              v-if="row.applicationState"
              :content="t('dbm.blocked.blockerState', { state: row.applicationState })"
            />
          </span>
        </template>

        <template #cell-blocking="{ row }">
          <div v-if="row.blockingCount" class="flex flex-col items-end leading-tight">
            <span
              class="text-compact font-mono font-semibold tabular-nums"
              :class="row.kind === 'root' ? 'text-status-error-text' : 'text-status-warning-text'"
            >
              {{ row.blockingCount }}
            </span>
            <span class="text-text-secondary text-3xs">
              {{ t("dbm.blocked.sessionCount", { count: row.blockingCount }, row.blockingCount) }}
            </span>
          </div>
          <span v-else class="text-text-muted">{{ raw("—") }}</span>
        </template>

        <!-- Wait time with its bar: a length is comparable at a glance in a way
             a column of numbers is not. -->
        <template #cell-waiting="{ row }">
          <div v-if="row.waitSeconds != null" class="flex items-center justify-end gap-1.5">
            <DbmShareBar
              :share="row.waitShare"
              track-class="h-1.5 w-13 shrink-0"
              :fill-class="waitTone(row.waitShare)"
            />
            <span class="text-text-heading text-compact font-mono font-semibold tabular-nums">
              {{ formatSeconds(row.waitSeconds) }}
            </span>
          </div>
          <div v-else class="flex flex-col items-end leading-tight">
            <span class="text-text-muted">{{ raw("—") }}</span>
            <span class="text-text-secondary text-3xs">{{ t("dbm.blocked.notWaiting") }}</span>
          </div>
        </template>

        <!-- The end-session statement, to COPY. Never an inline execution. -->
        <template #cell-actions="{ row }">
          <div class="flex items-center justify-end gap-1">
            <!-- Root only. Every other row is a victim, and asking about a
                 victim gets advice aimed at the wrong session. -->
            <!-- Without the license the door hides, so the locked button keeps the feature in sight. -->
            <DbmSuggestFixButton
              v-if="row.kind === 'root' && aiLock.locked.value && aiAccess.visible"
              :label="t('dbm.ai.blockingFix')"
              size="xs"
              data-test="dbm-blocked-ask-ai"
            />
            <AiEntryButton v-else-if="row.kind === 'root'" v-bind="blockingDoor(row)" size="sm" />
            <DbmTerminateSql
              v-if="row.kind === 'root' || perspective === 'blocking'"
              :db-system="row.db_system"
              :pid="row.pid"
              :instance="row.db_instance"
              data-test="dbm-blocked-terminate"
            />
            <OTableRowActions
              :actions="rowActions"
              :row="row"
              more-data-test="dbm-blocked-row-more-actions"
            />
          </div>
        </template>

        <!-- The conclusion the table cannot state: everything leads back to one session, and here is the way to it. -->
        <template v-if="samples.length && footerLine" #footer-note>
          <div class="flex w-full min-w-0 items-center gap-2" data-test="dbm-blocked-footer">
            <OIcon
              :name="perspective === 'blocking' ? 'check-circle' : 'info-outline'"
              class="size-3.5 shrink-0"
              :class="
                perspective === 'blocking' ? 'text-status-success-text' : 'text-status-warning-text'
              "
            />
            <span class="text-text-body font-semibold">{{ footerLine }}</span>
            <span>{{ footerDetail }}</span>
            <div class="flex-1"></div>
            <OButton
              v-if="perspective === 'waiting' && rootPids.length === 1"
              variant="ghost-muted"
              size="sm"
              data-test="dbm-blocked-switch-perspective"
              @click="perspective = 'blocking'"
            >
              {{ t("dbm.blocked.footer.switchToBlocking") }}
            </OButton>
            <span v-else-if="perspective === 'blocking'" class="text-text-muted">
              {{ timeLostLabel }}
            </span>
          </div>
        </template>

        <template #empty>
          <!-- A search that matched nothing is not an absence of waits. -->
          <OEmptyState
            v-if="!loading && searchHidEverything"
            preset="no-search-results"
            data-test="dbm-blocked-no-matches"
            @action="clearSearch"
          />
          <DbmLockEmptyState
            v-else-if="!loading && notCollecting"
            :healthy="false"
            :title="t('dbm.blocked.notCollecting.title')"
            :description="t('dbm.blocked.notCollecting.description')"
            :checklist-title="t('dbm.blocked.notCollecting.checklistTitle')"
            :checks="notCollectingChecks"
            data-test="dbm-blocked-not-collecting"
          />
          <DbmLockEmptyState
            v-else-if="!loading"
            :healthy="true"
            :title="t('dbm.blocked.healthy.title')"
            :description="
              t(
                isLiveWindow
                  ? 'dbm.blocked.healthy.description'
                  : 'dbm.blocked.healthy.descriptionPast',
              )
            "
            :checklist-title="t('dbm.blocked.healthy.checklistTitle')"
            :checks="healthyChecks"
            :collection-healthy-label="t('dbm.blocked.healthy.collectionHealthy')"
            data-test="dbm-blocked-healthy"
          />
        </template>
      </OTable>
    </div>
  </DbmPageChrome>
</template>

<script setup lang="ts">
// Explicit name so <keep-alive :include> in DbmShell.vue matches this view.
// Without it the name is inferred from the FILENAME, so a rename would
// silently drop the page from the cache and bring back the refetch-on-return.
defineOptions({ name: "DbmBlockedQueriesPage" });

import { computed, defineAsyncComponent, ref, shallowRef } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";

import DbmLockCoverageLine from "@/components/dbm/DbmLockCoverageLine.vue";
import DbmLockEmptyState, { type DbmLockCheck } from "@/components/dbm/DbmLockEmptyState.vue";
import DbmFilterBar from "@/components/dbm/DbmFilterBar.vue";
import DbmPageChrome from "@/components/dbm/DbmPageChrome.vue";
import DbmRecommendationMenu, {
  type DbmRecommendationMenuItem,
} from "@/components/dbm/DbmRecommendationMenu.vue";
import DbmShareBar from "@/components/dbm/DbmShareBar.vue";
import DbmSuggestFixButton from "@/components/dbm/DbmSuggestFixButton.vue";
import DbmTerminateSql from "@/components/dbm/DbmTerminateSql.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTableRowActions from "@/lib/core/Table/sub-components/OTableRowActions.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef, OTableRowAction } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import dbMonitoringService, {
  type BlockingChain,
  type BlockingSample,
} from "@/services/db_monitoring";
import analytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { tabCountProps } from "@/composables/dbm/useDbmTabCounts";
import { useDbmListPage } from "@/composables/dbm/useDbmListPage";
import { useDbmScopeFilters } from "@/composables/dbm/useDbmScopeFilters";
import { createDbmContextProvider } from "@/composables/contextProviders";
import { copyToClipboard } from "@/utils/clipboard";
import { requestAlertCreation } from "@/composables/alerts/useAlertCreation";
import { buildDbmLockPrefill } from "@/utils/alerts/prefill/fromDbmLocks";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import { dbmFixDoor } from "@/components/dbm/dbmDoors";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import {
  buildWaitingRows,
  chainsFromSamples,
  DEFAULT_BLOCKING_PERSPECTIVE,
  flattenChains,
  isEngineState,
  formatSeconds,
  isIdleBlocker,
  isNotablyLongestWait,
  parseBlockingSamples,
  rootBlockerPids,
  rootIdleSeconds,
  totalWaitSeconds,
  waitEventKey,
  WAIT_TONE_RULES,
} from "@/utils/dbm/blocking";
import { countClaim, formatAge, formatClock } from "@/utils/dbm/format";
import { buildDbmNotCollectingChecks } from "@/utils/dbm/notCollecting";
import { buildRecommendations, recommendationRuleParams } from "@/utils/dbm/recommendations";
import { DBM_STATUS_TONES } from "@/utils/dbm/tones";
import { engineName, uniformValue } from "@/utils/dbm/uniformValue";

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();

const aiLock = useLicenseLock("ai_assistant");
const aiAccess = useLockedAffordance("aiAssistant");

// The shared list-page spine: scope from the URL, the request-sequence guard,
// the shell's badge snapshot, refresh/date-change handlers, the load envelope
// and the AI-context registry lifecycle. See useDbmListPage.
const {
  scope: { range, current, queryParams },
  requestSeq,
  tabCountsContext,
  loading,
  error,
  forbidden,
  search,
  lastRunAt,
  org,
  dbmEnabled,
  queryCount,
  databaseCount,
  run,
  onRefresh,
  onDateChange,
} = useDbmListPage({
  load: () => load(),
  context: () => dbmContext,
  syncUrl: () => syncUrl(),
  // The wait total this page loaded, published so the badge reads the same
  // from every tab rather than only while standing here.
  // `undefined` until this page has actually read — see DeadlocksPage.
  ownCounts: [
    {
      key: "blockedCount",
      value: () => (lastRunAt.value === null ? undefined : waitingCount.value),
    },
  ],
});

/**
 * Whether this page is describing NOW or a stretch of the past.
 *
 * Blocking is a live condition — a session is stuck, then it is not — so the
 * copy is written in the present tense. But the picker above accepts any
 * window, and on an absolute one that tense is a lie: set it to yesterday and
 * long-resolved waits get reported as sessions stuck "right now".
 *
 * A relative range always ends at now; an absolute one is a historical window
 * the reader chose deliberately. That distinction is the whole signal, and the
 * scope already carries it.
 */
const isLiveWindow = computed(() => range.value.type === "relative");

const samples = shallowRef<BlockingSample[]>([]);
const serverChains = shallowRef<BlockingChain[] | null>(null);
const waitingCount = ref(0);
/** The server capped the read, so the waits below are a subset of what is stuck. */
const truncated = ref(false);
const notCollecting = ref(false);
const sampledAt = ref<number | null>(null);
const sampleInterval = ref<number | null>(null);
/**
 * The sibling badges from the shell's shared fan-out, plus THIS tab's own
 * count in place of the shared one.
 *
 * `waitingCount` is the wait total this page loaded, passed as a bare number:
 * the shared snapshot carries a `DbmCountClaim` here so a capped read can
 * render `65+`, but this badge states the total the page loaded and
 * `truncated` is already disclosed beside the table.
 */
/** Every badge, from the shell's shared snapshot — this page's own included. */
const tabCounts = computed(() => tabCountProps(tabCountsContext.counts.value));

/** "My query is hanging" is how the incident arrives, so this is the default. */
const perspective = ref<string>(DEFAULT_BLOCKING_PERSPECTIVE);

interface BlockedRow {
  rowKey: string;
  depth: number;
  rails: boolean[];
  isLast: boolean;
  pid: number | null;
  query?: string | null;
  application?: string | null;
  db_system: string;
  db_instance?: string | null;
  waitingOnPid: number | null;
  waitSeconds: number | null;
  waitShare: number;
  blockingCount: number;
  kind: "root" | "waiting-blocking" | "waiting";
  blockerPid: number | null;
  blockerApplication?: string | null;
  /** MySQL's transaction state for the row, kept out of the app columns. */
  applicationState?: string | null;
  longestWait: boolean;
  pill: { label: I18nText; tone: string } | null;
  pillNote: I18nText | null;
  /** What this session is waiting on, translated. Null when the sample carried
   *  no wait event, or when the row is a root and waits for nothing. */
  waitEventLabel: I18nText | null;
  /** The database's own name for it, kept alongside the sentence for the DBA. */
  waitEventRaw: string | null;
}

/**
 * The database's vocabulary translated into a sentence, with the raw event kept
 * as secondary text. An event we have no sentence for shows the raw name alone
 * rather than a guess.
 */
const waitEventText = (
  waitEvent: string | null | undefined,
  waitEventType: string | null | undefined,
): { label: I18nText | null; raw: string | null } => {
  const key = waitEventKey(waitEvent, waitEventType);
  return { label: key ? t(key) : null, raw: waitEvent?.trim() || null };
};

/**
 * The server assembles chains when it can — it sees the whole sample set, so it
 * can climb past a blocker that fell outside the row limit. This falls back to
 * rebuilding them locally so the tree works before that lands.
 */
const chains = computed<BlockingChain[]>(
  () => serverChains.value ?? chainsFromSamples(samples.value),
);

const rootPids = computed(() => rootBlockerPids(samples.value));

/** Flat, longest wait first — the worst-hit query is row 1. */
const waitingRows = computed<BlockedRow[]>(() => {
  const built = buildWaitingRows(samples.value);
  return built.map((row, index) => {
    const wait = waitEventText(row.wait_event, row.wait_event_type);
    return {
      rowKey: row.rowKey,
      depth: row.depth,
      rails: [],
      isLast: true,
      pid: row.blocked_pid,
      query: row.blocked_query,
      application: isEngineState(row.blocked_application) ? null : row.blocked_application,
      db_system: row.db_system,
      db_instance: row.db_instance,
      waitingOnPid: null,
      waitSeconds: row.wait_seconds ?? null,
      waitShare: row.waitShare,
      blockingCount: 0,
      kind: "waiting" as const,
      blockerPid: row.blocking_pid,
      blockerApplication: row.blocking_application,
      // Row 1 is always the longest by sort order, so saying so is only worth a
      // badge when the wait is notable in its own right and clearly worse than
      // the next one down.
      longestWait:
        index === 0 && isNotablyLongestWait(row.wait_seconds, built[1]?.wait_seconds ?? null),
      pill: null,
      pillNote: null,
      waitEventLabel: wait.label,
      waitEventRaw: wait.raw,
    };
  });
});

const PILL_TONES: Record<BlockedRow["kind"], string> = {
  root: DBM_STATUS_TONES.error,
  "waiting-blocking": DBM_STATUS_TONES.warning,
  waiting: DBM_STATUS_TONES.neutral,
};

/** Root first, waiters indented beneath — the chain as rows, never a drawer. */
const blockingRows = computed<BlockedRow[]>(() =>
  flattenChains(chains.value, samples.value).map((row) => {
    const wait = waitEventText(row.waitEvent, row.waitEventType);
    return {
      rowKey: row.rowKey,
      depth: row.depth,
      rails: row.rails,
      isLast: row.isLast,
      pid: row.pid,
      query: row.query,
      application: isEngineState(row.application) ? null : row.application,
      applicationState: isEngineState(row.application) ? row.application : null,
      db_system: row.db_system,
      db_instance: row.db_instance,
      waitingOnPid: row.waitingOnPid,
      waitSeconds: row.waitSeconds,
      waitShare: row.waitShare,
      blockingCount: row.blockingCount,
      kind: row.kind,
      blockerPid: row.waitingOnPid,
      blockerApplication: null,
      longestWait: false,
      pill: {
        label:
          row.kind === "root"
            ? t("dbm.blocked.pills.root")
            : row.kind === "waiting-blocking"
              ? t("dbm.blocked.pills.waitingBlocking", { count: row.blockingCount })
              : t("dbm.blocked.pills.waiting"),
        tone: PILL_TONES[row.kind],
      },
      // Only the root earns an explanatory note: it is the row whose state
      // ("holding a lock, waiting for nothing") is not obvious from the columns.
      pillNote:
        row.kind === "root" && isIdleBlocker(row.idleSeconds)
          ? t("dbm.blocked.idleInTransaction")
          : null,
      waitEventLabel: wait.label,
      waitEventRaw: wait.raw,
    };
  }),
);

const tableRows = computed<BlockedRow[]>(() =>
  perspective.value === "blocking" ? blockingRows.value : waitingRows.value,
);

/** A value shared by every visible row is said once in the header tooltip instead. */
const uniformInstance = computed(() => uniformValue(tableRows.value, (r) => r.db_instance));
const uniformApp = computed(() => uniformValue(tableRows.value, (r) => r.application));

const metaVisible = (row: BlockedRow) =>
  Boolean(
    (!uniformInstance.value && row.db_instance) ||
    (!uniformApp.value && row.application) ||
    row.waitingOnPid != null ||
    row.longestWait,
  );

const blockerName = (row: BlockedRow) =>
  isEngineState(row.blockerApplication) ? null : (row.blockerApplication ?? null);
const DEPTH_CHIP_CLASS =
  "bg-surface-subtle text-text-secondary rounded-default text-3xs shrink-0 px-1 py-px font-semibold";

const blockerState = (row: BlockedRow) =>
  isEngineState(row.blockerApplication) ? row.blockerApplication : null;

const queryHeaderTip = computed(() =>
  [
    uniformInstance.value &&
      t("dbm.blocked.columns.allOnInstance", { instance: uniformInstance.value }),
    uniformApp.value && t("dbm.blocked.columns.allInApp", { app: uniformApp.value }),
  ]
    .filter(Boolean)
    .join(" "),
);

/** The bar turns amber and red at fixed shares of the longest wait shown. */
const waitingHeaderTip = computed(() =>
  raw(
    t("dbm.blocked.columns.waitingHint", {
      red: formatSeconds(longestWait.value * WAIT_TONE_RULES.critical),
      amber: formatSeconds(longestWait.value * WAIT_TONE_RULES.warning),
    }),
  ),
);

const columns = computed<OTableColumnDef<BlockedRow>[]>(() =>
  perspective.value === "blocking"
    ? [
        {
          id: "query",
          accessorKey: "query",
          header: t("dbm.blocked.columns.sessionQuery"),
          meta: { headerTooltip: queryHeaderTip.value ? raw(queryHeaderTip.value) : undefined },
          // Unsized, it took an even share and cut the statement after a few words.
          size: 420,
          enableSorting: false,
        },
        {
          id: "session",
          hideable: true,
          accessorKey: "pid",
          header: t("dbm.blocked.columns.session"),
          size: 80,
          meta: { align: "right" },
        },
        {
          id: "application",
          hideable: true,
          accessorKey: "application",
          header: t("dbm.blocked.columns.application"),
          size: 140,
          meta: { align: "right" },
        },
        {
          id: "blocking",
          hideable: true,
          accessorKey: "blockingCount",
          header: t("dbm.blocked.columns.blocking"),
          size: 96,
          meta: { align: "right" },
        },
        {
          id: "waiting",
          hideable: true,
          accessorKey: "waitSeconds",
          header: t("dbm.blocked.columns.waiting"),
          size: 120,
          meta: { align: "right", headerTooltip: waitingHeaderTip.value },
        },
        {
          id: "actions",
          header: t("dbm.common.actions"),
          isAction: true,
          // Ask-AI button + the copyable statement + the row menu, not three icons.
          size: 440,
          enableSorting: false,
          meta: { align: "center", cellClass: "actions-column", actionCount: 3 },
        },
      ]
    : [
        {
          id: "query",
          accessorKey: "query",
          header: t("dbm.blocked.columns.stuckQuery"),
          meta: { headerTooltip: queryHeaderTip.value ? raw(queryHeaderTip.value) : undefined },
          size: 420,
          enableSorting: false,
        },
        {
          id: "session",
          hideable: true,
          accessorKey: "pid",
          header: t("dbm.blocked.columns.session"),
          size: 80,
          meta: { align: "right" },
        },
        {
          id: "waitingFor",
          hideable: true,
          header: t("dbm.blocked.columns.waitingFor"),
          size: 144,
          enableSorting: false,
          meta: { align: "left" },
        },
        {
          id: "heldUpBy",
          hideable: true,
          accessorKey: "blockerApplication",
          header: t("dbm.blocked.columns.heldUpBy"),
          size: 176,
          meta: { align: "left" },
        },
        {
          id: "waiting",
          hideable: true,
          accessorKey: "waitSeconds",
          header: t("dbm.blocked.columns.waiting"),
          size: 120,
          meta: { align: "right", headerTooltip: waitingHeaderTip.value },
        },
        {
          id: "actions",
          header: t("dbm.common.actions"),
          isAction: true,
          size: 92,
          enableSorting: false,
          meta: { align: "center", cellClass: "actions-column", actionCount: 2 },
        },
      ],
);

/** Only what the handler actually implements — a control that does nothing is
 *  worse than no control. */
const rowActions = computed<OTableRowAction[]>(() => [
  {
    id: "copy",
    icon: "content-copy",
    label: t("dbm.blocked.rowActions.copy"),
    onSelect: (row) => onRowAction("copy", row),
    dataTest: () => "dbm-blocked-row-actions-copy",
  },
  {
    id: "alert",
    icon: "notifications-active",
    label: t("dbm.common.createAlert"),
    onSelect: (row) => onRowAction("alert", row),
    dataTest: () => "dbm-blocked-row-actions-alert",
  },
]);

// The search runs on the server, so no rows plus a typed term means the term hid them.
const searchHidEverything = computed(() => !!search.value.trim() && !tableRows.value.length);
const clearSearch = () => {
  search.value = "";
  void load();
};

const recommendationItems = computed<DbmRecommendationMenuItem[]>(() =>
  buildRecommendations({ blocking: samples.value, sessions: [], indexes: [], serverMetrics: null })
    .filter((rec) => rec.id === "high-impact-blocker")
    .map((rec, i) => {
      const { key, params } = recommendationRuleParams(rec.id);
      return {
        key: `${rec.id}-${i}`,
        id: rec.id,
        tone: rec.tone,
        title: t("dbm.recommendations.high-impact-blocker.title"),
        body: t("dbm.recommendations.high-impact-blocker.body", {
          pid: rec.evidence.pid ?? "—",
          count: rec.evidence.blockedCount ?? 0,
        }),
        rule: t(key as Parameters<typeof t>[0], params),
      };
    }),
);

const longestWait = computed(() =>
  samples.value.reduce((max, s) => Math.max(max, s.wait_seconds ?? 0), 0),
);

/**
 * The live picture, over the rows below. "Not collecting" is an em dash rather
 * than a zero: nothing sampling the lock tables is not the same claim as
 * nothing waiting, and the empty state below says which.
 */
const summaryStats = computed<StatItem[]>(() => [
  {
    key: "waiting",
    label: t("dbm.blocked.summary.waiting"),
    value: notCollecting.value ? raw("—") : waitingCount.value,
    icon: "lock",
    tone: waitingCount.value > 0 ? "warning" : "neutral",
    dataTest: "dbm-blocked-summary-waiting",
  },
  {
    key: "longest",
    label: t("dbm.blocked.summary.longest"),
    value: notCollecting.value || !longestWait.value ? raw("—") : formatSeconds(longestWait.value),
    icon: "timer",
    tone: "neutral",
    dataTest: "dbm-blocked-summary-longest",
  },
  {
    key: "chains",
    label: t("dbm.blocked.summary.chains"),
    value: notCollecting.value ? raw("—") : chains.value.length,
    icon: "account-tree",
    tone: "neutral",
    dataTest: "dbm-blocked-summary-chains",
  },
]);

// The waiting count is the first stat tile directly above this line, so the
// sentence does not restate it — it adds what the tiles cannot say. "Every wait
// traces back to…" is a claim over the WHOLE set, so at the cap it becomes a
// claim about the subset we managed to read.
const coverageLine = computed<I18nText>(() => {
  const params = {
    longest: formatSeconds(longestWait.value),
    roots:
      rootPids.value.length === 1
        ? t("dbm.blocked.coverage.summaryOneRoot")
        : t("dbm.blocked.coverage.summaryManyRoots", { count: rootPids.value.length }),
  };
  return countClaim(waitingCount.value, truncated.value).complete
    ? t("dbm.blocked.coverage.summary", params)
    : t("dbm.blocked.coverage.summaryCapped", params);
});

const checkedLabel = computed<I18nText | null>(() =>
  sampleInterval.value && sampledAt.value
    ? t("dbm.blocked.coverage.checked", {
        interval: sampleInterval.value,
        time: formatClock(sampledAt.value),
      })
    : null,
);

/**
 * Only when the root really is idle. Idle time lives on the SAMPLES rather than
 * on the chain, so a chain alone cannot answer this — and without the number
 * the warning would be a guess.
 */
const idleRootWarning = computed<I18nText | null>(() => {
  for (const chain of chains.value) {
    const idle = rootIdleSeconds(chain, samples.value);
    if (!isIdleBlocker(idle)) continue;
    return t("dbm.blocked.degraded", {
      count: t("dbm.blocked.sessionCount", { count: chain.blocked_count }, chain.blocked_count),
      age: formatSeconds(idle ?? 0),
    });
  }
  return null;
});

const footerLine = computed<I18nText | null>(() => {
  if (!samples.value.length) return null;
  if (perspective.value === "blocking") {
    const root = chains.value[0];
    if (!root) return null;
    return t("dbm.blocked.footer.releaseAll", {
      pid: root.root_pid,
      count: root.blocked_count,
    });
  }
  // "All N waits lead back to one session" cannot be said over a capped read —
  // the waits we could not read may well lead somewhere else.
  if (rootPids.value.length !== 1 || truncated.value) return null;
  return t(
    "dbm.blocked.footer.allLeadBack",
    {
      waits: t(
        isLiveWindow.value ? "dbm.blocked.waitingCount" : "dbm.blocked.waitingCountPast",
        { count: waitingCount.value },
        waitingCount.value,
      ),
      pid: rootPids.value[0],
    },
    waitingCount.value,
  );
});

const footerDetail = computed<I18nText>(() => {
  if (perspective.value === "blocking") return t("dbm.blocked.footer.releaseAllDetail");
  const object = samples.value.find((s) => s.object)?.object;
  return object ? t("dbm.blocked.footer.allLeadBackDetail", { object }) : raw("");
});

const timeLostLabel = computed<I18nText>(() =>
  t("dbm.blocked.footer.timeLost", {
    seconds: formatSeconds(totalWaitSeconds(samples.value)),
    sessions: t("dbm.blocked.sessionCount", { count: samples.value.length }, samples.value.length),
  }),
);

// ── the two empty states ────────────────────────────────────────────────────

const healthyChecks = computed<DbmLockCheck[]>(() => [
  {
    id: "sampling",
    status: "ok",
    title: t("dbm.blocked.healthy.checks.sampling.title"),
    detail:
      sampleInterval.value && sampledAt.value
        ? t("dbm.blocked.healthy.checks.sampling.detail", {
            interval: sampleInterval.value,
            age: formatAge(sampledAt.value),
          })
        : t("dbm.blocked.healthy.checks.sampling.detailUnknown"),
  },
  {
    id: "sessions",
    status: "ok",
    title: t("dbm.blocked.healthy.checks.sessions.title"),
    detail: t("dbm.blocked.healthy.checks.sessions.detail"),
  },
  {
    id: "meaning",
    status: "note",
    title: t("dbm.blocked.healthy.checks.meaning.title"),
    detail: t("dbm.blocked.healthy.checks.meaning.detail"),
  },
]);

// The shared queries/enabled diagnostics in this page's namespace, plus its
// own missing prerequisite (the lock sampler) and the settings note.
const notCollectingChecks = computed<DbmLockCheck[]>(() =>
  buildDbmNotCollectingChecks(
    "blocked",
    {
      queryCount: queryCount.value,
      databaseCount: databaseCount.value,
      dbmEnabled: dbmEnabled.value,
    },
    t,
    [
      {
        id: "sampling",
        status: "fail",
        title: t("dbm.blocked.notCollecting.checks.sampling.no"),
        detail: t("dbm.blocked.notCollecting.checks.sampling.noDetail"),
      },
      {
        id: "settings",
        status: "note",
        title: t("dbm.blocked.notCollecting.checks.settings.title"),
        detail: t("dbm.blocked.notCollecting.checks.settings.detail"),
      },
    ],
  ),
);

// ── formatting ──────────────────────────────────────────────────────────────

const waitTone = (share: number) =>
  share >= WAIT_TONE_RULES.critical
    ? "bg-status-error-text"
    : share >= WAIT_TONE_RULES.warning
      ? "bg-status-warning-text"
      : "bg-accent";

/**
 * The blocking-root rail, as design-token geometry rather than an arbitrary
 * shadow — the same `:get-row-style` split the other list pages (Alerts,
 * Incidents, Pipelines, Nodes, LogStream) already use.
 */
const rowStyle = (row: BlockedRow) => {
  if (row.kind !== "root") return {};
  const color = "var(--color-status-error-text)";
  return { boxShadow: `var(--shadow-rail-thin-geom) ${color}` };
};

// ── behaviour ───────────────────────────────────────────────────────────────

/** The window on screen, in whole minutes, so the alert evaluates the same span. */
const windowMinutes = computed(() =>
  Math.max(1, Math.round((current.value.endTime - current.value.startTime) / 60_000_000)),
);

const onRowAction = (id: string, row: BlockedRow) => {
  analytics.track("dbm_row_action_clicked", { page: "blocked", action: id });
  if (id === "copy") {
    copyToClipboard(row.query ?? "", t);
    return;
  }
  if (id === "alert") {
    // Instance scope, not session scope. A pid is the identity of one stuck
    // session that will be gone by the time the alert next evaluates, so an
    // alert pinned to it could never fire twice. What is worth being woken for
    // is "this database is blocking again", which is the instance.
    //
    // The threshold comes from the wait on THIS row rather than the page's
    // longest: the operator picked this row, so this is the wait they judged
    // to be too long.
    requestAlertCreation(
      buildDbmLockPrefill({
        kind: "blocking",
        dbSystem: row.db_system,
        dbInstance: row.db_instance,
        observedWaitSeconds: row.waitSeconds,
        periodMinutes: windowMinutes.value,
      }),
    );
  }
};

// ─── Filters ─────────────────────────────────────────────────────────────────

// The three dimensions `/blocking` accepts, seeded from the URL so scope
// carried in from a sibling tab actually applies here.
const {
  filters: dimensionFilters,
  requestParams: scopeParams,
  queryParams: scopeQuery,
  clear: clearScopeModels,
} = useDbmScopeFilters({
  query: route.query,
  // Re-read on activation: this page is kept alive, so its setup-time seed
  // above goes stale the moment a sibling tab changes the scope.
  liveQuery: () => route.query,
  // Adopting a sibling tab's scope changes the chip; only this changes the rows.
  onScopeAdopted: () => void load(),
  // Options come from the raw SAMPLES: `BlockedRow` drops `db_namespace` in
  // both perspectives, and `BlockingChain` names its fields differently, so
  // the samples are the only ref carrying all three dimensions — and they are
  // the union source both perspectives are built from.
  // The identity picker describes the ORG's fleet over this window, not this
  // tab's rows — see `useDbmFleetInstances` for the three ways the rows-derived
  // list failed.
  fleetWindow: () => ({
    org: org.value,
    startTime: current.value.startTime,
    endTime: current.value.endTime,
  }),
  options: () => ({
    system: samples.value.map((s) => s.db_system),
    instance: samples.value.map((s) => s.db_instance),
    namespace: samples.value.map((s) => s.db_namespace),
  }),
  apply: () => {
    syncUrl();
    load();
  },
});

/**
 * Mirror the scope into the URL so it survives a tab switch, a reload and a
 * paste into someone else's chat window. Replace rather than push: a filter
 * change is not a navigation the back button should have to walk through.
 */
const syncUrl = () => {
  router
    .replace({
      name: route.name as string,
      query: {
        ...route.query,
        ...queryParams.value,
        ...scopeQuery.value,
        search: search.value || undefined,
      },
    })
    .catch(() => {});
};

const onClearScope = () => {
  clearScopeModels();
  syncUrl();
  load();
};

const load = () =>
  run(
    async (token) => {
      const { data } = await dbMonitoringService.getBlocking(org.value, {
        startTime: current.value.startTime,
        endTime: current.value.endTime,
        search: search.value || undefined,
        ...scopeParams.value,
      });

      // A newer search or window already owns the page.
      if (requestSeq.isStale(token)) return;

      samples.value = parseBlockingSamples(data.hits ?? []);
      serverChains.value = data.chains ?? null;
      waitingCount.value = data.total ?? samples.value.length;
      truncated.value = Boolean(data.truncated);
      notCollecting.value = Boolean(data.not_collecting);
      sampledAt.value = data.sampled_at ?? null;
      sampleInterval.value = data.sample_interval_seconds ?? null;
    },
    {
      reset: () => {
        samples.value = [];
        serverChains.value = null;
        waitingCount.value = 0;
        truncated.value = false;
      },
      onNotCollecting: () => {
        notCollecting.value = true;
      },
    },
  );

// ─── AI ──────────────────────────────────────────────────────────────────────

/** The root's idle time lives on the SAMPLES, not on the row — see `idleRootWarning`. */
const idleSecondsForRoot = (pid: number | null): number | null => {
  if (pid == null) return null;
  const chain = chains.value.find((entry) => entry.root_pid === pid);
  return chain ? rootIdleSeconds(chain, samples.value) : null;
};

/** The longest wait behind this root — the cost of leaving it alone. */
const longestWaitBehind = (pid: number | null): number | null => {
  if (pid == null) return null;
  const behind = samples.value
    .filter((sample) => sample.blocking_pid === pid)
    .map((sample) => sample.wait_seconds ?? 0);
  return behind.length ? Math.max(...behind) : null;
};

const blockingInput = (row: BlockedRow) => ({
  query: row.query,
  dbSystem: row.db_system,
  dbInstance: row.db_instance,
  pid: row.pid,
  application: row.application,
  idleSeconds: idleSecondsForRoot(row.pid),
  blockingCount: row.blockingCount,
  longestWaitSeconds: longestWaitBehind(row.pid),
});

const AiEntryButton = defineAsyncComponent(
  () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
);
// The org the rows were loaded under, so a door left on screen after an org switch is refused.
const loadedOrg = useLoadedOrg(
  () => tableRows.value,
  () => store.state.selectedOrganization?.identifier ?? "",
);
const blockingDoor = (row: BlockedRow) =>
  dbmFixDoor(
    { label: t("dbm.ai.blockingFix"), tooltip: t("dbm.ai.blockingFixHint") },
    () => ({ kind: "blocking", input: blockingInput(row) }),
    store.state,
    loadedOrg.value,
  );

// Registered/unregistered by useDbmListPage around this page's lifecycle.
const dbmContext = createDbmContextProvider(() => {
  const root = tableRows.value.find((row) => row.kind === "root");
  return {
    currentPage: "blocked_queries" as const,
    scope: {
      startTime: current.value.startTime,
      endTime: current.value.endTime,
      period: range.value.relativeTimePeriod,
      system: root?.db_system,
      instance: root?.db_instance,
    },
    focus: { blockingRootPid: root?.pid, blockingRootQuery: root?.query },
  };
}, store);
</script>
