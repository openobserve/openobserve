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
  <div
    ref="root"
    :class="[
      'group/list @container flex h-full min-h-0 min-w-0 flex-col gap-2 py-2',
      mode === 'rail' && 'pt-0',
      mode === 'rail' && !bare && 'bg-surface-panel',
    ]"
    :role="mode === 'panel' ? 'region' : undefined"
    :aria-label="mode === 'panel' ? t('assistant.history.view.title') : undefined"
    :data-mode="mode"
    :data-narrow="narrow ? '' : undefined"
    :data-readonly="readonly ? '' : undefined"
    data-dd-privacy="mask"
    data-test="assistant-history"
  >
    <div
      v-if="toolsShown || mode === 'rail'"
      :class="[
        'flex h-8 min-w-0 shrink-0 items-center gap-1 ps-5 pe-3',
        mode === 'rail' && !bare && 'border-border-default h-10 border-b',
      ]"
      data-test="assistant-history-tools"
    >
      <!-- The list names itself with a hidden heading, so the visible title is not read twice -->
      <span
        v-if="mode === 'rail'"
        aria-hidden="true"
        class="text-text-heading min-w-0 flex-1 truncate text-sm font-medium"
        data-test="assistant-history-heading"
      >
        {{
          investigationsOnly
            ? t("assistant.history.filter.investigations")
            : t("assistant.history.title")
        }}
      </span>
      <span v-else class="flex-1" aria-hidden="true" />
      <template v-if="toolsShown">
        <ODropdown
          v-if="menuViews.length"
          align="end"
          @update:open="(open) => onMenuOpen(open, 'filter')"
        >
          <template #trigger>
            <AssistantIconButton
              :label="t('assistant.history.filter.button')"
              :icon="assistantGlyph.filter"
              :no-tooltip="menuTipOff"
              :class="[
                REVEAL_CLASS,
                (activeMenuView || openMenu === 'filter') && 'opacity-100',
                activeMenuView && 'text-assistant-primary!',
              ]"
              data-test="assistant-history-filter"
            />
          </template>
          <OText variant="meta" as="p" class="px-2 py-1">{{
            t("assistant.history.filter.show")
          }}</OText>
          <ODropdownItem
            v-for="item in filterItems"
            :key="item.id"
            :icon-left="item.icon"
            role="menuitemradio"
            :aria-checked="view === item.id"
            :data-test="`assistant-history-view-menu-${item.id}`"
            @select="setView(item.id)"
          >
            {{ item.label }}
            <template v-if="view === item.id" #icon-right>
              <OIcon
                :name="assistantGlyph.copied"
                size="xs"
                class="ms-auto"
                data-test="assistant-history-view-menu-checked"
              />
            </template>
          </ODropdownItem>
        </ODropdown>
        <ODropdown
          v-if="manageShown"
          align="end"
          @update:open="(open) => onMenuOpen(open, 'manage')"
        >
          <template #trigger>
            <AssistantIconButton
              :label="t('assistant.history.listMenu')"
              no-tooltip
              :icon="assistantGlyph.moreHoriz"
              :class="[REVEAL_CLASS, openMenu === 'manage' && 'opacity-100']"
              data-test="assistant-history-list-menu"
            />
          </template>
          <ODropdownItem
            v-if="sharesOffered"
            :icon-left="assistantGlyph.share"
            data-test="assistant-history-shared-links"
            @select="emit('shared-links')"
          >
            {{ t("assistant.history.sharedLinks") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="history.rows.value.length"
            :icon-left="assistantGlyph.download"
            data-test="assistant-history-download-all"
            @select="exporter.exportAll('json')"
          >
            {{ t("assistant.history.downloadAll") }}
          </ODropdownItem>
          <ODropdownSub
            v-if="narrow && $slots['menu-layout']"
            :text-value="t('assistant.shell.openAs')"
          >
            <template #icon-left><OIcon :name="assistantGlyph.fullPage" size="sm" /></template>
            <template #trigger>{{ t("assistant.shell.openAs") }}</template>
            <slot name="menu-layout" />
          </ODropdownSub>
          <template v-if="history.rows.value.length && !readonly">
            <ODropdownSeparator />
            <ODropdownItem
              variant="destructive"
              :icon-left="assistantGlyph.remove"
              data-test="assistant-history-clear-all"
              @select="clearAllOpen = true"
            >
              {{ t("assistant.history.clearAll.action") }}
            </ODropdownItem>
          </template>
        </ODropdown>
      </template>
      <slot name="actions" />
    </div>
    <div v-if="searchShown" ref="searchBar" class="min-w-0 shrink-0 px-2">
      <OSearchInput
        :model-value="searchText"
        size="sm"
        :placeholder="searchLabel"
        :debounce="SEARCH_DEBOUNCE_MS"
        role="combobox"
        aria-autocomplete="list"
        :aria-expanded="!!searchResults?.expanded"
        :aria-controls="searching ? searchResults?.listId : listId"
        :aria-activedescendant="searchResults?.activeId"
        class="w-full"
        data-test="assistant-history-search"
        @update:model-value="setSearch"
        @clear="setSearch('')"
        @keydown="onSearchKey"
      />
    </div>
    <div
      v-if="toolsShown && activeMenuView"
      class="flex min-w-0 shrink-0 flex-wrap items-center gap-1 px-2"
      data-test="assistant-history-views"
    >
      <OButton
        v-if="activeMenuView"
        variant="outline"
        size="xs"
        icon-right="close"
        class="h-6!"
        :aria-label="
          t('assistant.history.filter.remove', { filter: raw(String(activeMenuView.label)) })
        "
        data-test="assistant-history-filter-active"
        @click="setView('all')"
      >
        {{ activeMenuView.label }}
      </OButton>
    </div>

    <div ref="scroller" class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2">
      <h2 v-if="mode === 'rail'" class="sr-only">
        {{
          investigationsOnly
            ? t("assistant.history.filter.investigations")
            : t("assistant.history.title")
        }}
      </h2>
      <OText
        v-if="keptNotice"
        variant="meta"
        as="p"
        class="px-3"
        data-test="assistant-history-kept"
      >
        {{ t("assistant.history.localOnly.keptOnSignOut") }}
      </OText>

      <AssistantImportCard
        v-if="history.importView.value && !readonly"
        :view="history.importView.value"
        :org="org"
        :downloading="exporter.busy.value.has('all')"
        @move="history.runImport()"
        @retry="history.runImport()"
        @dismiss="(kind) => history.dismissImport(kind)"
        @download="(sid) => exporter.exportChat(sid, 'json')"
        @download-all="exporter.exportAll('json', { scope: 'browser' })"
      />
      <OBanner
        v-if="history.storageBlocked.value"
        variant="warning"
        dense
        role="presentation"
        :content="t('assistant.history.storageBlocked')"
        data-test="assistant-history-storage-banner"
      />
      <AssistantErrorRow
        v-if="errorWithRows"
        :message="
          listState.offline
            ? t('assistant.history.offline')
            : t('assistant.history.serverErrorCached')
        "
        retryable
        :retry-label="t('common.retry')"
        data-test="assistant-history-error-banner"
        @retry="history.retry()"
      />

      <AssistantChatSearchResults
        v-if="searching"
        ref="searchResults"
        :text="searchText"
        open
        dense
        :mode="mode"
        :window-sid="windowSid ?? null"
        :investigations-only="investigationsOnly"
        class="shrink-0"
        data-test="assistant-history-search-results"
        @update:text="setSearch"
        @opened="(sid) => emit('opened', sid)"
      />
      <div
        v-else-if="view === 'auto_runs'"
        class="shrink-0"
        data-test="assistant-history-auto-runs"
      >
        <div v-if="autoRuns.isPending.value" class="flex flex-col gap-2">
          <OSkeleton v-for="n in 3" :key="n" type="rect" class="h-8 w-full" />
        </div>
        <AssistantErrorRow
          v-else-if="autoRuns.isError.value"
          :message="t('assistant.history.serverError')"
          retryable
          :retry-label="t('common.retry')"
          data-test="assistant-history-auto-runs-error"
          @retry="autoRuns.refetch()"
        />
        <OEmptyState
          v-else-if="!autoRunRows.length"
          size="inline"
          :backdrop="false"
          :title="t('assistant.history.autoRuns.empty')"
          data-test="assistant-history-auto-runs-empty"
        />
        <ul v-else :aria-label="t('assistant.history.filter.autoRuns')" class="flex flex-col">
          <AssistantAutoRunRow
            v-for="run in autoRunRows"
            :key="run.run_id"
            :run="run"
            @open="openRun"
          />
        </ul>
      </div>
      <div v-else class="shrink-0">
        <div
          v-if="
            (listState.status === 'loading' || listState.status === 'idle') &&
            !history.rows.value.length
          "
          class="flex flex-col gap-px"
          aria-hidden="true"
          data-test="assistant-history-skeleton"
        >
          <div :class="GROUP_HEADING_CLASS">
            <OSkeleton type="text" class="w-16" />
          </div>
          <div
            v-for="(width, n) in SKELETON_WIDTHS"
            :key="n"
            class="flex h-8 items-center ps-3 pe-2"
          >
            <OSkeleton type="text" :class="width" />
          </div>
        </div>
        <AssistantErrorRow
          v-else-if="listState.status === 'error' && !history.rows.value.length"
          retryable
          :retry-label="t('common.retry')"
          data-test="assistant-history-error"
          @retry="retryList"
        >
          <span class="block" data-test="assistant-history-error-title">
            {{
              triedAt ? t("assistant.history.serverErrorAgain") : t("assistant.history.serverError")
            }}
          </span>
          <span
            v-if="triedAt"
            class="text-text-secondary block text-xs"
            data-test="assistant-history-error-tried"
          >
            {{ t("assistant.history.lastTried", { time: triedTime }) }}
          </span>
          <template v-if="listState.error && !triedAt" #actions>
            <AssistantErrorDetails
              variant="popover"
              :error="listState.error"
              :at="errorAt"
              :is-admin="capability.isAdmin"
            />
          </template>
        </AssistantErrorRow>
        <OEmptyState
          v-else-if="investigationsOnly && !drawn.length && !history.hasMore.value"
          size="inline"
          :backdrop="false"
          :title="t('assistant.history.investigationsEmpty')"
          data-test="assistant-history-investigations-empty"
        />
        <OEmptyState
          v-else-if="!history.rows.value.length && !drawn.length"
          size="inline"
          :backdrop="false"
          icon="chat"
          :title="t('assistant.history.empty.title')"
          data-test="assistant-history-empty"
        />
        <OEmptyState
          v-else-if="!drawn.length"
          size="inline"
          :backdrop="false"
          :title="t('assistant.history.filterEmpty')"
          :action-label="investigationsOnly ? undefined : t('assistant.history.filter.clear')"
          data-test="assistant-history-filter-empty"
          @action="clearFilters"
        />
        <div
          v-else-if="virtual"
          :id="listId"
          role="list"
          :aria-label="t('assistant.history.title')"
          :aria-describedby="modeLineId"
          data-virtual=""
          data-test="assistant-history-list"
        >
          <OVirtualScroll
            ref="virtualList"
            :items="flat"
            :estimate-size="ROW_ESTIMATE_PX"
            :scroll-target="scroller"
            dynamic-row-height
          >
            <template #default="{ item }">
              <div
                v-if="item.kind === 'group'"
                role="listitem"
                :data-group="item.id"
                data-test="assistant-history-group"
              >
                <h3 :class="GROUP_HEADING_CLASS">
                  <OIcon
                    v-if="item.id === 'pinned'"
                    :name="assistantGlyph.pinned"
                    size="xs"
                    aria-hidden="true"
                  />
                  {{ groupLabel(item.id) }}
                  <OTag
                    v-if="COUNTED_GROUPS.has(item.id)"
                    variant="default"
                    size="sm"
                    shape="rounded"
                    :label="raw(String(groupCount(item.id)))"
                    class="ms-auto"
                    :data-test="`assistant-history-${item.id}-count`"
                  />
                </h3>
              </div>
              <AssistantHistoryRow
                v-else
                :ref="(el) => setRow(item.row.sid, el)"
                tag="div"
                v-bind="rowProps(item.row)"
                @open="openRow"
                @navigate="(event) => keys.onKeydown(event, item.row.sid)"
                @rename="(sid, title) => history.rename(sid, title)"
                @pin="(sid, pinned) => history.pin(sid, pinned)"
                @stop="stopRow"
                @share="shareRow"
                @download="(sid, format) => exporter.exportChat(sid, format)"
                @delete="askDelete"
                @delete-draft="deleteDraft"
              />
            </template>
          </OVirtualScroll>
        </div>
        <ul
          v-else
          :id="listId"
          :aria-label="t('assistant.history.title')"
          :aria-describedby="modeLineId"
          class="flex flex-col gap-4"
          data-test="assistant-history-list"
        >
          <li v-for="group in groups" :key="group.id" class="min-w-0">
            <div
              role="group"
              :aria-labelledby="`${listId}-${group.id}`"
              :data-group="group.id"
              data-test="assistant-history-group"
            >
              <h3 :id="`${listId}-${group.id}`" :class="GROUP_HEADING_CLASS">
                <OIcon
                  v-if="group.id === 'pinned'"
                  :name="assistantGlyph.pinned"
                  size="xs"
                  aria-hidden="true"
                />
                {{ groupLabel(group.id) }}
                <OTag
                  v-if="COUNTED_GROUPS.has(group.id)"
                  variant="default"
                  size="sm"
                  shape="rounded"
                  :label="raw(String(group.rows.length))"
                  class="ms-auto"
                  :data-test="`assistant-history-${group.id}-count`"
                />
              </h3>
              <ul class="flex flex-col gap-px">
                <AssistantHistoryRow
                  v-for="row in group.rows"
                  :key="row.sid"
                  :ref="(el) => setRow(row.sid, el)"
                  v-bind="rowProps(row)"
                  @open="openRow"
                  @navigate="(event) => keys.onKeydown(event, row.sid)"
                  @rename="(sid, title) => history.rename(sid, title)"
                  @pin="(sid, pinned) => history.pin(sid, pinned)"
                  @stop="stopRow"
                  @share="shareRow"
                  @download="(sid, format) => exporter.exportChat(sid, format)"
                  @delete="askDelete"
                  @delete-draft="deleteDraft"
                />
              </ul>
            </div>
          </li>
        </ul>
        <OButton
          v-if="history.hasMore.value && (drawn.length || investigationsOnly)"
          variant="ghost-primary"
          size="xs"
          class="ms-1 mt-2 max-md:min-h-11 pointer-coarse:min-h-11"
          data-test="assistant-history-load-older"
          @click="loadOlder()"
        >
          {{ t("assistant.history.loadOlder") }}
        </OButton>
      </div>

      <AssistantLocalOnlyHeader
        v-if="history.mode.value === 'local'"
        :count="history.localCount.value"
        :cap="LOCAL_CAP"
        :is-admin="capability.isAdmin"
        :clear-on-sign-out="clearOnSignOut"
        :description-id="modeLineId"
        :compact="bare"
        class="px-3"
        @update:clear-on-sign-out="setClearOnSignOut"
      />
      <OText
        v-else-if="retentionLine"
        :id="modeLineId"
        variant="meta"
        as="p"
        class="px-3"
        data-test="assistant-history-retention"
      >
        {{ retentionLine }}
      </OText>
    </div>

    <AssistantHistoryConfirm
      kind="delete"
      :open="!!deleting"
      :mode="history.mode.value"
      :org="org"
      :org-name="orgName"
      :sid="deleting?.sid ?? null"
      :chat-title="deleting ? String(deleting.title) : ''"
      :running="!!deleting?.activeTurn"
      @update:open="(open) => !open && cancelDelete()"
      @confirm="confirmDelete"
    />
    <AssistantHistoryConfirm
      kind="clear_all"
      :open="clearAllOpen"
      :mode="history.mode.value"
      :org="org"
      :org-name="orgName"
      :count="history.total.value"
      :busy="clearing"
      @update:open="(open) => (clearAllOpen = open)"
      @confirm="confirmClearAll"
    />
    <AssistantShareControl
      v-if="sharing"
      v-model:open="sharingOpen"
      :sid="sharing"
      variant="drawer"
      @manage="emit('shared-links')"
    />
  </div>
</template>

<script lang="ts">
import type { Container, HistoryRow, Sid } from "@/composables/assistant";

export interface AssistantHistoryListProps {
  /** `panel` replaces a container's chat (D5 §3.2); `rail` sits beside the full view's chat. */
  mode: "panel" | "rail";
  currentSid: Sid | null;
  /** The window this list sits in: a row opens there, never in the primary container. */
  windowSid?: Sid | null;
  /** Where a row opens: the rail routes to the full view, the others open in their container. */
  container: Container;
  narrow?: boolean;
  /** On the page's own backdrop (Home): no panel surface or band, pill search and filters, one-line rows and footer. */
  bare?: boolean;
  /** Only investigations, with no filter controls; its search stays local so the shared stored filter is untouched. */
  investigationsOnly?: boolean;
}

/** Filter joins the tools from this many chats, or while one is active. */
export const FILTER_FROM = 8;

/** Investigations are filtered here; opening the list reads at most this many pages before Load older takes over. */
export const INVESTIGATION_AUTO_PAGES = 5;

/** From this many rows the list mounts only what is on screen. */
export const VIRTUAL_FROM = 150;

const GROUP_ORDER = [
  "needs_you",
  "pinned",
  "today",
  "yesterday",
  "week",
  "older",
  "browser",
] as const;

const ROW_ESTIMATE_PX = 32;

const NARROW_REM = 24;

const REM_PX = 16;

const COUNTDOWN_TICK_MS = 1_000;

const GROUP_HEADING_CLASS =
  "text-text-secondary flex h-6 items-center gap-1.5 ps-3 pe-2 text-xs font-medium";

// Uneven bars read as titles, so the skeleton looks like the rows it stands in for.
const SKELETON_WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-5/6", "w-3/5"];

// Filter and list actions wait for the pointer or focus; touch shows them always.
const REVEAL_CLASS = [
  "transition-opacity motion-reduce:transition-none data-[state=open]:opacity-100",
  "opacity-0 group-hover/list:opacity-100 group-focus-within/list:opacity-100",
  "max-md:opacity-100 pointer-coarse:opacity-100",
];

type GroupId = (typeof GROUP_ORDER)[number];

/** The list's one filter row: everything, waiting chats, investigations, the org's auto-runs, or shared chats. */
export type HistoryView = "all" | "needs_you" | "investigations" | "auto_runs" | "shared";

/** Auto-runs the Auto-runs view reads in one page. */
export const AUTO_RUNS_PAGE = 50;

type FlatEntry = { kind: "group"; id: GroupId } | { kind: "row"; id: string; row: HistoryRow };
</script>

<script setup lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";

import AssistantErrorDetails from "@/components/ai-assistant/common/AssistantErrorDetails.vue";
import AssistantErrorRow from "@/components/ai-assistant/common/AssistantErrorRow.vue";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import AssistantShareControl from "@/components/ai-assistant/share/AssistantShareControl.vue";
import {
  groupOf,
  LOCAL_CAP,
  registerHistoryTarget,
  runAgentKey,
  useAssistantCapability,
  useAssistantHistory,
  useAssistantRuns,
  useAssistantStore,
  useChatExport,
  type RunRow,
} from "@/composables/assistant";
import { rosterOffersChoice } from "@/composables/assistant/pure";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import OVirtualScroll from "@/lib/core/VirtualScroll/OVirtualScroll.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import ODropdownSub from "@/lib/overlay/Dropdown/ODropdownSub.vue";
import { queryClient } from "@/composables/query/queryClient";
import { mySharesQuery } from "@/services/ai_chat_share.queries";
import type { OrgRcaRun } from "@/services/rca_runs_org";
import { orgRcaRunsQuery } from "@/services/rca_runs_org.queries";
import { trackAssistant } from "@/services/assistantAnalytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatOrgTime, orgDayDistance, orgTimeZone } from "@/utils/formatters";

import AssistantAutoRunRow from "./AssistantAutoRunRow.vue";
import AssistantChatSearchResults from "./AssistantChatSearchResults.vue";
import AssistantHistoryConfirm from "./AssistantHistoryConfirm.vue";
import AssistantHistoryRow from "./AssistantHistoryRow.vue";
import AssistantImportCard from "./AssistantImportCard.vue";
import AssistantLocalOnlyHeader from "./AssistantLocalOnlyHeader.vue";
import { useRcaFollow } from "@/components/ai-assistant/shell/rcaFollow";

import { type ChatStatus } from "./chatStatus";
import { useAssistantHistoryKeys } from "./useAssistantHistoryKeys";
import { SEARCH_DEBOUNCE_MS, searchLengthBucket, serverSearch } from "./useChatSearch";
import { useLiveChatStatus } from "./useLiveChatStatus";
import { useOpenChat } from "./useOpenChat";

const props = defineProps<AssistantHistoryListProps>();

const emit = defineEmits<{ opened: [sid: Sid]; close: []; "shared-links": [] }>();

const slots = defineSlots<{ "menu-layout"?: () => unknown; actions?: () => unknown }>();

const { t } = useI18nTyped();
const history = useAssistantHistory();
const capability = useAssistantCapability();
const store = useAssistantStore();
const runs = useAssistantRuns();
const exporter = useChatExport();
const router = useRouter();
const vuex = useStore();
const root = ref<HTMLElement | null>(null);
const scroller = ref<HTMLElement | null>(null);
const virtualList = ref<{ scrollToIndex(index: number): void } | null>(null);
const listId = `assistant-history-${useId()}`;
const modeLineId = `${listId}-mode`;
const rowRefs = new Map<Sid, InstanceType<typeof AssistantHistoryRow>>();
const deleting = ref<HistoryRow | null>(null);
const clearAllOpen = ref(false);
const clearing = ref(false);
const clearOnSignOut = ref(history.clearOnSignOut());
const keptNotice = ref(history.mode.value === "local" && history.takeKeptNotice());
const now = ref(Date.now());
const widthRem = ref(Number.POSITIVE_INFINITY);
const sharing = ref<Sid | null>(null);
const sharingOpen = ref(false);
const triedAt = ref<number | null>(null);

const org = computed<string>(() => vuex.state.selectedOrganization?.identifier ?? "");
const orgName = computed<string>(() => vuex.state.selectedOrganization?.label ?? org.value);
const timezone = computed(() => orgTimeZone());
const readonly = computed(() => capability.value.canChat === "no");
const listState = computed(() => history.listState.value);
const errorWithRows = computed(
  () => listState.value.status === "error" && history.rows.value.length > 0,
);
// Every row shows its visibility glyph (v7 IMPL-PLAN Threads), so the owner's links are read with the list.
const shares = useQuery(
  computed(() => ({
    ...mySharesQuery(org.value),
    enabled:
      history.mode.value === "server" &&
      !!org.value &&
      capability.value.sharing &&
      capability.value.canShareRead !== "no",
  })),
  queryClient,
);
// The server lists live links only, but a cached list can outlive a link's expiry (micros).
const liveShares = computed(() =>
  (shares.data.value ?? []).filter(
    (share) => share.expires_at == null || share.expires_at > Date.now() * 1_000,
  ),
);
const shareVisibility = computed(() => {
  const bySid = new Map<string, "org" | "public">();
  // A public link says more than an org one, so it wins on a chat that has both.
  for (const share of liveShares.value)
    if (bySid.get(share.session_id) !== "public") bySid.set(share.session_id, share.visibility);
  return bySid;
});
watch(liveShares, (list) => history.noteShared(list.map((share) => share.session_id as Sid)), {
  immediate: true,
});

const narrow = computed(() => {
  if (props.mode !== "panel") return false;
  return props.container === "window" ? props.narrow : widthRem.value < NARROW_REM;
});
const searchText = ref("");
const searchBar = ref<HTMLElement | null>(null);
const searchResults = ref<InstanceType<typeof AssistantChatSearchResults> | null>(null);
const searching = computed(() => !!searchText.value.trim());
const openChat = useOpenChat();
const liveStatusOf = useLiveChatStatus();
const searchLabel = computed(() =>
  props.investigationsOnly
    ? t("assistant.history.searchInvestigations")
    : t("assistant.history.search"),
);
const sharingOn = computed(() => capability.value.persistence && capability.value.sharing);
const sharesOffered = computed(() => sharingOn.value && capability.value.canShare !== "no");
const shareReason = computed(() =>
  sharingOn.value && capability.value.canShare === "no"
    ? t("assistant.gate.noShare.tooltip")
    : null,
);
const offersAgents = computed(() => rosterOffersChoice(capability.value.agents));
const triedTime = computed(() => (triedAt.value ? formatOrgTime(triedAt.value) : ""));

// Less-used filters live in the list menu; the active one shows as a chip.
const menuViews = computed(() => {
  const server = history.mode.value === "server";
  const f = "assistant.history.filter";
  const list: { id: HistoryView; label: I18nText; icon: IconName }[] = [];
  if (props.investigationsOnly) return list;
  if (offersAgents.value)
    list.push({
      id: "investigations",
      label: t(`${f}.investigations`),
      icon: assistantGlyph.agentInvestigator,
    });
  if (server)
    list.push({ id: "auto_runs", label: t(`${f}.autoRuns`), icon: assistantGlyph.history });
  if (server) list.push({ id: "shared", label: t(`${f}.shared`), icon: assistantGlyph.shared });
  return list;
});
const activeMenuView = computed(() => menuViews.value.find((item) => item.id === view.value));
const filterItems = computed(() => [
  {
    id: "all" as HistoryView,
    label: t("assistant.history.filter.all"),
    icon: assistantGlyph.thread as IconName,
  },
  ...menuViews.value,
]);
const manageShown = computed(
  () =>
    !props.investigationsOnly &&
    (sharesOffered.value ||
      history.rows.value.length > 0 ||
      (narrow.value && !!slots["menu-layout"])),
);
const localView = ref<"all" | "auto_runs">("all");
// Shared and Investigations live in the stored filter, so a reload keeps them; the rest are this list's own.
const view = computed<HistoryView>(() => {
  if (props.investigationsOnly) return "investigations";
  const { kind, agent } = history.filter.value;
  if (kind === "shared") return "shared";
  if (agent === "investigator") return "investigations";
  return localView.value;
});
const narrowed = computed(() => view.value !== "all");

const autoRuns = useQuery(
  computed(() => ({
    ...orgRcaRunsQuery(org.value, { trigger: "auto", limit: AUTO_RUNS_PAGE }),
    enabled: view.value === "auto_runs" && !!org.value,
  })),
  queryClient,
);
const autoRunRows = computed<OrgRcaRun[]>(() => autoRuns.data.value?.runs ?? []);
const rca = useRcaFollow();

// A failed read or an empty list has nothing to search; a first load keeps the box under the skeleton.
const toolsShown = computed(
  () =>
    listState.value.status === "loading" ||
    listState.value.status === "idle" ||
    history.rows.value.length > 0 ||
    history.drafts.value.length > 0,
);

const searchShown = computed(() => toolsShown.value && view.value !== "auto_runs");

const retentionLine = computed(() => {
  if (history.hasMore.value || !history.rows.value.length) return null;
  const days = history.retentionDays.value;
  return days ? t("assistant.history.kept", { days }) : null;
});

// The rail row always matches the transcript, so a live chat the pages have not reached still lists.
const runBySid = computed(() => new Map(runs.rows.value.map((row) => [row.sid, row])));
const liveRows = computed<HistoryRow[]>(() => {
  const listed = new Set(history.rows.value.map((row) => row.sid));
  return runs.rows.value.filter((row) => !listed.has(row.sid) && isCounted(row)).map(rowOfRun);
});
const investigationRows = computed<HistoryRow[]>(() =>
  history.rows.value.filter((row) => runAgentKey(row.agentType) === "investigator"),
);
const shownRows = computed<HistoryRow[]>(() => {
  if (props.investigationsOnly) return investigationRows.value;
  if (narrowed.value) return history.visible.value;
  const seen = new Set(history.visible.value.map((row) => row.sid));
  const drafts = history.drafts.value.filter((row) => !seen.has(row.sid));
  return [...liveRows.value, ...history.visible.value, ...drafts];
});
const drawn = computed(() => shownRows.value);

const groups = computed(() => {
  const server = history.mode.value === "server";
  const zone = timezone.value;
  const buckets = new Map<GroupId, HistoryRow[]>();
  for (const row of drawn.value) {
    // A waiting chat leads until answered; a streaming one keeps its place and shows a live dot.
    const id =
      statusOf(row) === "needs_you"
        ? "needs_you"
        : groupOf(row, now.value, (ts, at) => orgDayDistance(ts, at, zone), server);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(row);
    else buckets.set(id, [row]);
  }
  return GROUP_ORDER.filter((id) => buckets.has(id)).map((id) => ({ id, rows: buckets.get(id)! }));
});

const virtual = computed(() => drawn.value.length > VIRTUAL_FROM);
const flat = computed<FlatEntry[]>(() =>
  groups.value.flatMap((group) => [
    { kind: "group" as const, id: group.id },
    ...group.rows.map((row) => ({ kind: "row" as const, id: row.sid, row })),
  ]),
);
const errorAt = computed(() => (listState.value.error ? Date.now() : 0));

const ordered = computed(() =>
  groups.value.flatMap((group) =>
    group.rows.map((row) => ({ sid: row.sid, title: String(row.title) })),
  ),
);
const preferred = computed(() => props.currentSid);
const keys = useAssistantHistoryKeys(ordered, preferred, focusRow);

// Day groups move at midnight in the org zone without a reload.
let clock: ReturnType<typeof setInterval> | null = null;
let countdown: ReturnType<typeof setInterval> | null = null;
let sizes: ResizeObserver | null = null;
let unregisterHistory: (() => void) | null = null;

// A countdown moves every second; a list with none stays still.
watch(
  () => drawn.value.some((row) => typeof runBySid.value.get(row.sid)?.expiresAt === "number"),
  (counting) => {
    if (countdown) clearInterval(countdown);
    countdown = counting ? setInterval(tick, COUNTDOWN_TICK_MS) : null;
  },
  { immediate: true },
);

onMounted(() => {
  if (props.mode === "rail")
    unregisterHistory = registerHistoryTarget({
      el: () => root.value,
      priority: 2,
      run: focusSearch,
    });
  root.value?.addEventListener("keydown", onRootKey);
  history.ensureLoaded();
  // A filter stored before the filter row existed has no control left to clear it.
  const stored = history.filter.value;
  // Investigations search locally, so a server search or view left by the chat list would hide them.
  if (props.investigationsOnly && (stored.kind !== "all" || stored.started))
    history.setFilter({ kind: "all", agent: null, started: null });
  if (
    !props.investigationsOnly &&
    (stored.kind === "pinned" ||
      stored.started ||
      (stored.agent && stored.agent !== "investigator"))
  )
    setView("all");
  trackAssistant("ai_history_open", { placement: props.mode });
  clock = setInterval(tick, 60_000);
  if (props.mode !== "rail") void nextTick(() => focusEntry());
  measure();
  if (typeof ResizeObserver === "undefined" || !root.value) return;
  sizes = new ResizeObserver(measure);
  sizes.observe(root.value);
});
onBeforeUnmount(() => {
  root.value?.removeEventListener("keydown", onRootKey);
  if (clock) clearInterval(clock);
  if (menuTipTimer) clearTimeout(menuTipTimer);
  if (countdown) clearInterval(countdown);
  sizes?.disconnect();
  unregisterHistory?.();
});

function tick(): void {
  now.value = Date.now();
}

function measure(): void {
  const width = root.value?.getBoundingClientRect().width ?? 0;
  if (width > 0) widthRem.value = width / REM_PX;
}

function rowProps(row: HistoryRow) {
  const run = runBySid.value.get(row.sid);
  return {
    row,
    status: statusOf(row),
    expiresAt: run?.expiresAt ?? null,
    now: now.value,
    org: run?.otherOrg ? orgLabel(run.org) : null,
    sharedAs: row.share?.visibility ?? shareVisibility.value.get(row.sid) ?? null,
    current: row.sid === props.currentSid,
    mode: props.mode,
    pending: history.pending[row.sid] ?? null,
    tabbable: keys.active.value === row.sid,
    readonly: readonly.value,
    serverMode: history.mode.value === "server",
    serverPins: history.serverPins.value,
    timezone: timezone.value,
    compact: props.bare,
    drafted: drafted(row.sid),
    shareable: sharesOffered.value,
    shareReason: shareReason.value,
  };
}

// A chat left behind by New chat keeps its unsent text; its row says so.
function drafted(sid: Sid): boolean {
  const session = store.state.sessions[sid];
  return !!session?.messages.length && !!session.composer.text.trim();
}

function orgLabel(id: string): string {
  const orgs: { identifier: string; name?: string }[] = vuex.state.organizations ?? [];
  return orgs.find((candidate) => candidate.identifier === id)?.name ?? id;
}

function isCounted(row: RunRow): boolean {
  return (row.group === "answering" || row.group === "needs_you") && !row.consent;
}

function rowOfRun(run: RunRow): HistoryRow {
  return {
    sid: run.sid,
    chatId: null,
    title: run.title ?? t("assistant.thread.newChatTitle"),
    titleSource: "generated",
    createdAt: run.at,
    updatedAt: run.at,
    origin: "none",
    originContainer: "sidebar",
    pinned: false,
    activeTurn: run.group === "answering",
    pendingApproval: run.group === "needs_you",
    share: null,
    local: false,
    ephemeral: false,
    agentType: run.agent,
  };
}

function statusOf(row: HistoryRow): ChatStatus | null {
  if (history.drafts.value.some((draft) => draft.sid === row.sid)) return "draft";
  const run = runBySid.value.get(row.sid);
  if (run && isCounted(run)) return run.group === "needs_you" ? "needs_you" : "answering";
  if (run?.group === "failed") return "failed";
  return liveStatusOf(row);
}

function groupLabel(id: GroupId): string {
  return id === "needs_you"
    ? t("assistant.history.group.needsYou")
    : t(`assistant.history.group.${id}`);
}

const COUNTED_GROUPS = new Set<GroupId>(["needs_you"]);
function groupCount(id: GroupId): number {
  return groups.value.find((group) => group.id === id)?.rows.length ?? 0;
}

// Escape that nothing inside used (a rename, a menu) hands focus back: the panel to its chat, the rail to the page.
function onRootKey(event: KeyboardEvent): void {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  emit("close");
}

// A virtual row may be off screen: bring it in first, then focus it.
async function focusRow(sid: Sid): Promise<void> {
  const mounted = rowRefs.get(sid);
  if (mounted) return mounted.focus();
  const index = flat.value.findIndex((entry) => entry.kind === "row" && entry.id === sid);
  if (index < 0) return;
  virtualList.value?.scrollToIndex(index);
  await nextTick();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  rowRefs.get(sid)?.focus();
}

function setRow(sid: Sid, el: unknown): void {
  if (el) rowRefs.set(sid, el as InstanceType<typeof AssistantHistoryRow>);
  else rowRefs.delete(sid);
}

function focusSearch(): void {
  searchBar.value?.querySelector("input")?.focus();
}

function setSearch(value: string): void {
  if (value === searchText.value) return;
  searchText.value = value;
  const q = value.trim();
  if (q)
    trackAssistant("ai_history_search", {
      length_bucket: searchLengthBucket(q),
      server: serverSearch(capability.value, !!props.investigationsOnly),
    });
}

// The arrows walk the matches, or step into the rows; Escape clears a query before it closes the list.
function onSearchKey(event: KeyboardEvent): void {
  if (event.isComposing) return;
  if (event.key === "Escape" && searchText.value) {
    event.preventDefault();
    event.stopPropagation();
    setSearch("");
  } else if (searching.value) searchResults.value?.onKey(event);
  else if (event.key === "ArrowDown" && keys.active.value) {
    event.preventDefault();
    void focusRow(keys.active.value);
  }
}

// The panel opens on its rows: the open chat's, else the first; until they load, on its search.
function focusEntry(): void {
  const sid = keys.active.value;
  if (sid) return void focusRow(sid);
  const search = searchBar.value?.querySelector<HTMLElement>("input") ?? null;
  search?.focus();
  const stop = watch(
    keys.active,
    (first) => {
      stop();
      const resting = document.activeElement;
      if (first && (resting === search || resting === document.body)) void focusRow(first);
    },
    { flush: "post" },
  );
}

function clearFilters(): void {
  setView("all");
}

// The menu's close leaves the pointer and focus on its button, so its tooltip stays unmounted until the menu has settled.
const menuTipOff = ref(false);
const openMenu = ref<"filter" | "manage" | null>(null);
let menuTipTimer: ReturnType<typeof setTimeout> | null = null;
function onMenuOpen(open: boolean, which: "filter" | "manage"): void {
  if (menuTipTimer) clearTimeout(menuTipTimer);
  openMenu.value = open ? which : null;
  if (open) menuTipOff.value = true;
  else menuTipTimer = setTimeout(() => (menuTipOff.value = false), 600);
}

function setView(next: HistoryView): void {
  localView.value = next === "auto_runs" ? next : "all";
  const kind = next === "shared" ? "shared" : "all";
  const agent = next === "investigations" ? "investigator" : null;
  history.setFilter({ kind, agent, started: null });
}

// The panel follows the run beside the page; the full view has no side panel, so the incident's analysis opens.
function openRun(run: OrgRcaRun): void {
  if (props.mode === "panel" && !props.windowSid) {
    rca.follow({ org: org.value, incidentId: run.incident_id, runId: run.run_id });
    emit("close");
    return;
  }
  void router
    .push({
      name: "incidentDetail",
      params: { id: run.incident_id },
      query: { org_identifier: org.value, tab: "incidentAnalysis" },
    })
    .catch(() => undefined);
}

async function openRow(sid: Sid): Promise<void> {
  keys.setActive(sid);
  await openChat(sid, { mode: props.mode, windowSid: props.windowSid }, (opened) =>
    emit("opened", opened),
  );
}

async function stopRow(sid: Sid): Promise<void> {
  const run = runBySid.value.get(sid);
  if (run) await runs.stop(run);
}

function shareRow(sid: Sid): void {
  sharing.value = sid;
  sharingOpen.value = true;
}

async function retryList(): Promise<void> {
  await history.retry();
  if (listState.value.status === "error") triedAt.value = Date.now();
}

function deleteDraft(sid: Sid): void {
  store.dropSession(sid, "deleted");
}

function askDelete(sid: Sid): void {
  deleting.value = history.rows.value.find((row) => row.sid === sid) ?? null;
}

// The menu item that opened the dialog is gone, so focus returns to its row's menu once the dialog settles.
async function cancelDelete(): Promise<void> {
  const sid = deleting.value?.sid;
  deleting.value = null;
  if (!sid) return;
  await nextTick();
  requestAnimationFrame(() => void rowRefs.get(sid)?.focusMenu());
}

async function confirmDelete(): Promise<void> {
  const row = deleting.value;
  deleting.value = null;
  if (!row) return;
  const result = await history.remove(row.sid);
  if (result.ok) await nextTick(() => keys.focusFirst());
}

// The tools go with the rows, so focus returns to the chat instead of the page.
async function confirmClearAll(): Promise<void> {
  clearing.value = true;
  const result = await history.clearAll();
  clearing.value = false;
  clearAllOpen.value = false;
  if (result.ok) setTimeout(() => emit("close"), 0);
}

function setClearOnSignOut(on: boolean): void {
  clearOnSignOut.value = on;
  history.setClearOnSignOut(on);
}

// One Load older reads on until an investigation shows or history ends; the unasked run on open stops at a cap.
let pagingOlder = false;
async function loadOlder(maxPages = Number.POSITIVE_INFINITY): Promise<void> {
  if (!props.investigationsOnly) return void (await history.loadOlder());
  if (pagingOlder) return;
  pagingOlder = true;
  const before = drawn.value.length;
  try {
    // A repeated cursor reads nothing new and ends the run, so it never spins.
    for (let page = 0; page < maxPages; page++) {
      const read = await history.loadOlder();
      if (!read || !history.hasMore.value || drawn.value.length > before) break;
    }
  } finally {
    pagingOlder = false;
  }
}

watch(
  () =>
    props.investigationsOnly &&
    listState.value.status === "ready" &&
    history.hasMore.value &&
    !drawn.value.length,
  (empty) => {
    if (empty) void loadOlder(INVESTIGATION_AUTO_PAGES);
  },
  { immediate: true },
);

defineExpose({ openSearch: focusSearch, focusEntry });
</script>
