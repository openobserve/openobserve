<!-- Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>. -->

<!--
  Alert status page — replaces the row-click side panel.

  For a multi-alert (alerts_2.md §5.4) this is where the per-group state lives:
  a summary strip counting groups by level, the group table itself, and the
  per-group history that M-8 sources from the transitions table rather than the
  triggers stream.

  A note on the counts: everything in the summary strip comes from the rollup
  row's PRE-cap counters, never from the length of the group list. Past the M-6
  cap the list is truncated, so counting it would silently under-report exactly
  when the number matters most — the failure M-6 exists to forbid.
-->
<template>
  <OPageLayout
    :title="unavailableTitle ?? raw(alert?.name || '')"
    icon="notifications"
    :subtitle="unavailable ? raw('') : subtitle"
    :back="backTarget"
    title-data-test="alerts-alertdetail-title"
    trail-below
    bleed
  >
    <template #title-trail>
      <div
        v-if="!unavailable"
        class="flex items-center gap-2 max-lg:flex-wrap @max-4xl/page:flex-wrap"
      >
        <OTag
          v-if="isMultiAlert"
          variant="purple-soft"
          icon="layers"
          size="sm"
          :label="t('alerts.multiAlert.badge')"
          data-test="alerts-alertdetail-multi-badge"
        />
        <OTag
          v-if="rollupLevel"
          type="alertLevel"
          :value="rollupLevel"
          size="sm"
          data-test="alerts-alertdetail-level-badge"
        />
        <span
          v-if="firingFor"
          class="text-compact text-text-secondary"
          data-test="alerts-alertdetail-firing-for"
          >{{ firingFor }}</span
        >
        <span
          v-if="isMultiAlert && firingSummary"
          class="text-compact text-text-secondary"
          data-test="alerts-alertdetail-firing-summary"
        >
          {{ firingSummary }}
          <template v-if="acknowledgedGroups">
            {{ raw("·") }}
            {{ t("alerts.ack.groupsAcknowledged", { count: acknowledgedGroups }) }}
          </template>
        </span>
        <AckChip v-if="headerAck" :ack="headerAck" data-test="alerts-alertdetail-ack-chip" />
        <MutedChip
          v-if="headerDowntime"
          :downtime="headerDowntime"
          data-test="alerts-alertdetail-muted-chip"
        />
        <LeaseChip
          v-for="lease in listRow?.leases ?? []"
          :key="lease.id"
          :lease="lease"
          :data-test="`alerts-alertdetail-lease-${lease.kind}`"
        />
        <ODropdown v-if="isAnomalyAlert && headerDowntime && downtimesEnabled" align="start">
          <template #trigger>
            <OButton
              variant="ghost"
              size="icon-sm"
              icon-left="more-vert"
              :aria-label="t('alerts.downtimes.mute.rowActions')"
              data-test="alerts-alertdetail-anomaly-mute-menu"
            />
          </template>
          <RowMuteMenu
            :downtime="headerDowntime"
            extend-test-prefix="alerts-alertdetail-anomaly-extend"
            end-test="alerts-alertdetail-anomaly-end-mute"
            muted-by-test="alerts-alertdetail-anomaly-muted-by"
            @preset="onAnomalyExtend"
            @until="anomalyMuteActions.openExtendUntil(headerDowntime)"
            @end="onAnomalyEndMute"
          />
        </ODropdown>
        <CompositeReferencesDrawer
          v-if="(alert?.referenced_by_composite_count ?? 0) > 0"
          :open="referenceDrawerOpen"
          :reference-count="alert?.referenced_by_composite_count ?? 0"
          :references="compositeReferences"
          :hidden-reference-count="hiddenReferenceCount"
          @update:open="handleReferenceOpen"
          @navigate="navigateToReference"
        />
      </div>
    </template>

    <template #actions>
      <OButton
        v-if="!unavailable && runbookUrl"
        as="a"
        variant="outline"
        size="sm-action"
        icon-left="menu-book"
        icon-right="open-in-new"
        :href="runbookUrl"
        target="_blank"
        rel="noopener noreferrer"
        :aria-label="t('alerts.runbook')"
        :title="t('alerts.runbook')"
        data-test="alerts-alertdetail-runbook"
      >
        <!-- Icons only on a narrow page, so the header's actions leave the alert's name its room. -->
        <span class="max-lg:sr-only @max-4xl/page:sr-only">{{ t("alerts.runbook") }}</span>
      </OButton>
      <OTooltip
        v-if="!unavailable && autoResolve.shown"
        :content="triageBlocked"
        :disabled="!triageBlocked"
      >
        <span class="inline-flex">
          <OButton
            variant="outline"
            size="sm-action"
            icon-left="build"
            :disabled="!!triageBlocked"
            :aria-label="t('alerts.autoresolve.triage')"
            class="max-lg:min-w-0! max-lg:px-3! @max-4xl/page:min-w-0! @max-4xl/page:px-3!"
            data-test="alerts-alertdetail-autoresolve-triage"
            @click="autoResolve.open(autoResolveRow, 'triage')"
          >
            <span class="max-lg:sr-only @max-4xl/page:sr-only">{{
              t("alerts.autoresolve.triage")
            }}</span>
          </OButton>
        </span>
      </OTooltip>
      <AlertHeaderActions
        v-if="showHeaderActions"
        :alert-id="alertId"
        :name="alert?.name || alertId"
        :folder-id="folderId"
        :firing="isFiringNow"
        :unacked-groups="unackedGroups"
        :ack="headerAck"
        :downtime="alertWideMute"
        :mute-enabled="downtimesEnabled"
        :groups="firingGroups"
        @changed="onAckMuteChanged"
      />
      <OTooltip v-if="!unavailable && editAnomalyLocked" :content="anomalyLockedReason">
        <span class="inline-flex">
          <OButton variant="outline" size="sm-action" disabled data-test="alerts-alertdetail-edit">
            <template #icon-left>
              <OIcon
                name="lock"
                class="lock-chip"
                size="sm"
                data-test="alerts-alertdetail-edit-lock"
              />
            </template>
            {{ t("alerts.edit") }}
          </OButton>
        </span>
      </OTooltip>
      <OButton
        v-else-if="!unavailable"
        variant="outline"
        size="sm-action"
        icon-left="edit"
        data-test="alerts-alertdetail-edit"
        @click="editAlert"
      >
        {{ t("alerts.edit") }}
      </OButton>
    </template>

    <OContent v-if="unavailable" class="py-6">
      <OEmptyState
        v-if="loadFailure === 'forbidden'"
        size="hero"
        preset="no-access"
        :title="t('alerts.groups.noAccessTitle')"
        :description="t('alerts.groups.noAccessDescription')"
        data-test="alerts-alertdetail-no-access"
      />
      <OEmptyState
        v-else-if="loadFailure === 'failed'"
        size="hero"
        preset="load-error"
        :title="t('alerts.groups.loadFailedTitle')"
        data-test="alerts-alertdetail-load-error"
        @action="loadPage"
      />
      <OEmptyState
        v-else
        size="hero"
        :title="t('alerts.groups.notFoundTitle')"
        :description="t('alerts.groups.notFoundDescription')"
        data-test="alerts-alertdetail-not-found"
      />
    </OContent>

    <!-- The one scroller: the chart scrolls away, the tabs and history range stick, the tables grow. -->
    <div
      v-else
      data-page-scroller
      class="flex h-full min-h-0 flex-col overflow-y-auto"
      :style="{ '--page-sticky-top': `${stickyBarHeight}px` }"
    >
      <template v-if="isCompositeAlert">
        <OContent class="shrink-0 py-4">
          <CompositeAlertDetail v-if="alert" :alert="alert" />
        </OContent>

        <div ref="stickyBar" class="bg-surface-base sticky top-0 z-30 shrink-0">
          <OTabs v-model="activeTab" dense bordered data-test="alerts-alertdetail-tabs">
            <OTab name="history" :label="t('alerts.history')" icon="history" />
            <OTab name="configuration" :label="t('alerts.configuration')" icon="settings" />
          </OTabs>
          <OContent v-if="activeTab === 'history'" class="flex flex-wrap items-center gap-2 py-2">
            <AlertHistoryRange
              :model-value="historyRange"
              data-test="alerts-alertevaluationhistory-range"
              :loading="historyLoading"
              :last-updated-at="historyUpdatedAt"
              :table="historyTable"
              @update:model-value="onHistoryRangeChange"
              @refresh="refreshHistory"
            />
          </OContent>
        </div>
        <OTabPanels v-model="activeTab" :class="[STICKY_PAGER, 'min-h-80 shrink-0 grow']">
          <OTabPanel name="history">
            <AlertEvaluationHistory
              ref="evaluationHistory"
              :alert-id="alertId"
              :is-composite="isCompositeAlert"
              :range="historyRange"
            />
          </OTabPanel>
          <OTabPanel name="configuration">
            <OContent class="py-4">
              <AlertConfigSummary v-if="alert" :alert="alert" />
            </OContent>
          </OTabPanel>
        </OTabPanels>
      </template>

      <template v-else>
        <!-- M-6 forbids silent truncation: when the last evaluation observed more
           groups than the cap tracks, say so rather than quietly showing a
           partial table. -->
        <OBanner
          v-if="groupData?.capped"
          variant="warning"
          class="shrink-0"
          data-test="alerts-alertdetail-cap-banner"
        >
          {{
            t("alerts.groups.capBanner", {
              observed: groupData.groups_observed,
              cap: groupData.group_cap,
            })
          }}
        </OBanner>

        <OContent v-if="isMultiAlert" class="shrink-0 pt-3">
          <OStatStrip :items="groupStats" data-test="alerts-alertdetail-group-stats" />
        </OContent>
        <OContent v-else-if="firingTiles.length" class="shrink-0 pt-3">
          <OStatStrip
            :items="firingTiles"
            selectable
            :tray="false"
            data-test="alerts-alertdetail-tiles"
            @select="openIncident"
          />
        </OContent>

        <!-- Above the tabs, not inside the Groups tab: the evaluation chart
           answers "what is this alert watching, and how close is it to the
           thresholds" for EVERY scheduled alert. A grouped alert that never
           opted in to per-group evaluation has no Groups tab, and burying the
           chart there left it with no chart at all. -->
        <!-- Hidden for SLO alerts: the chart plots a stream query, and this
           family has neither. It bails safely without a stream, but what it
           renders then is an empty frame that reads as "no data" — a lie about
           an alert that is evaluating perfectly well. -->
        <!-- An anomaly config has no query_condition for generate_sql to build from. -->
        <!-- Mounted before the GET lands so its placeholder holds the chart's height and the tabs never move. -->
        <OContent v-if="!alert || (!isSloAlertView && !isAnomalyAlert)" class="shrink-0 py-3">
          <AlertGroupChart :alert="alert" />
        </OContent>

        <!-- The tabs live HERE, below the stat strip and the chart, not in the
           page header: everything above is shared context visible on every
           tab — only the region below actually switches. A header tab strip
           would promise the whole page changes. Per the tab-strip house rule
           the strip takes no horizontal wrapper padding (the first label
           self-aligns to the px-page-edge grid) and carries its own bottom
           divider via `bordered`. -->
        <!-- Waits for the alert: an SLO or anomaly alert has no chart, and tabs painted under the placeholder would jump up. -->
        <div v-if="alert" ref="stickyBar" class="bg-surface-base sticky top-0 z-30 shrink-0">
          <OTabs v-model="activeTab" dense bordered data-test="alerts-alertdetail-tabs">
            <!-- Custom trigger content: OTab's default slot exists for exactly
               this (badges) — prop-driven label/icon cannot carry the firing
               count the mock shows on the Groups tab. -->
            <OTab v-if="isMultiAlert" name="groups" data-test="alerts-alertdetail-tab-groups">
              <OIcon name="layers" size="sm" class="o-tab__icon shrink-0" />
              <span class="o-tab__label truncate">{{ t("alerts.groups.tab") }}</span>
              <OTag
                v-if="firingBadge"
                variant="error-soft"
                size="sm"
                :label="firingBadge"
                data-test="alerts-alertdetail-tab-groups-count"
              />
            </OTab>
            <!-- An anomaly config has no query_condition, so the evaluation chart
               above the tabs is excluded for this family. Its charts read the
               _anomalies stream instead, and there are three of them — too tall
               for the shared strip, so they get the tab region's full height. -->
            <OTab
              v-if="isAnomalyAlert"
              name="charts"
              :label="t('alerts.anomaly.chartsTab')"
              icon="bar-chart"
              :suffix-icon="anomalyLocked ? 'lock' : undefined"
              :tooltip="anomalyLocked ? anomalyLockedReason : undefined"
              data-test="alerts-alertdetail-tab-charts"
            />
            <OTab name="history" :label="t('alerts.history')" icon="history" />
            <OTab name="configuration" :label="t('alerts.configuration')" icon="settings" />
          </OTabs>
          <OContent v-if="activeTab === 'history'" class="flex flex-wrap items-center gap-2 py-2">
            <OToggleGroup
              v-if="!isMultiAlert && !isAnomalyAlert"
              :model-value="historyView"
              data-test="alerts-alertdetail-history-view"
              @update:model-value="onHistoryViewChange"
            >
              <OToggleGroupItem
                value="evaluations"
                size="sm"
                data-test="alerts-alertdetail-history-view-evaluations"
              >
                {{ t("alerts.groups.evaluationsView") }}
              </OToggleGroupItem>
              <OToggleGroupItem
                value="transitions"
                size="sm"
                data-test="alerts-alertdetail-history-view-transitions"
              >
                {{ t("alerts.groups.levelChangesView") }}
              </OToggleGroupItem>
            </OToggleGroup>
            <AlertHistoryRange
              v-if="showHistoryRange"
              :model-value="historyRange"
              data-test="alerts-alertevaluationhistory-range"
              :loading="historyLoading"
              :last-updated-at="historyUpdatedAt"
              :table="historyTable"
              @update:model-value="onHistoryRangeChange"
              @refresh="refreshHistory"
            />
          </OContent>
        </div>

        <!-- Without a Groups tab a line per group reads as a bug (M-9); it lands with the alert, so nothing painted moves. -->
        <OContent v-if="isGroupedButSimple" class="shrink-0 pt-3">
          <OBanner variant="info" data-test="alerts-alertdetail-simple-grouped-banner">
            {{
              t("alerts.multiAlert.groupedButSimple", {
                columns: (aggregation?.group_by || []).join(", "),
              })
            }}
            <template #actions>
              <OButton
                variant="outline"
                size="sm"
                data-test="alerts-alertdetail-enable-multi"
                @click="editAlert"
              >
                {{ t("alerts.multiAlert.enableCta") }}
              </OButton>
            </template>
          </OBanner>
        </OContent>

        <!-- Every panel waits for the alert, so an empty box placed early would only be pushed down by the banner. -->
        <OTabPanels
          v-if="alert"
          v-model="activeTab"
          :class="[STICKY_PAGER, 'min-h-80 shrink-0 grow']"
        >
          <OTabPanel v-if="isMultiAlert" name="groups">
            <AlertGroupsTable
              :groups="groupData?.list || []"
              :alert="alert ?? undefined"
              :loading="loadingGroups"
              :load-error="groupsLoadError"
              :alert-id="alertId"
              :alert-name="alert?.name || alertId"
              :folder-id="folderId"
              :downtime="headerDowntime"
              :mute-enabled="downtimesEnabled"
              @refresh="fetchGroups"
              @show-history="openGroupHistory"
              @changed="onAckMuteChanged"
            />
          </OTabPanel>

          <!-- Multi-alerts keep the per-group transitions view untouched.

             Simple alerts get TWO readings of "history", because the
             transitions table is write-on-change: an alert that has been
             Critical for an hour has one transition but sixty evaluations.
             "Evaluations" (default — it answers "is it running, what did it
             measure?") reads the per-run record from the triggers stream;
             "Level changes" reads the rollup row's transitions
             (group_key ""), without the Group column/filter that would
             repeat the same non-answer on every line. -->
          <OTabPanel v-if="isAnomalyAlert" name="charts">
            <OContent class="py-4">
              <LicenseDeniedState
                v-if="anomalyLocked"
                :features="['anomaly_detection']"
                data-test="alerts-alertdetail-anomaly-license-denied"
              />
              <template v-else-if="alert">
                <!-- The notice text is the server's own message: it carries the dropped row count. -->
                <OBanner
                  v-if="duplicateRowsNotice"
                  variant="warning"
                  icon="warning"
                  class="mb-3"
                  :content="raw(duplicateRowsNotice)"
                  data-test="alerts-alertdetail-anomaly-duplicate-rows"
                />
                <AnomalyDetectionChart
                  :key="alertId"
                  :alert="alert"
                  :anomaly-id="alertId"
                  @reload="fetchAlert"
                  @refreshed="noticeQuery.refetch()"
                />
              </template>
            </OContent>
          </OTabPanel>

          <OTabPanel name="history">
            <AlertGroupHistory
              v-if="isMultiAlert"
              ref="groupHistory"
              :transitions="transitions"
              :loading="loadingTransitions"
              :group-filter="historyGroupFilter"
              :capped="transitionsCapped"
              @clear-filter="clearGroupFilter"
            />
            <!-- `v-else-if="alert"`, not a bare else: until the GET resolves the
               page cannot know which mode it is in, and mounting the
               evaluations view speculatively fires its fetch even for alerts
               that turn out to be multi. -->
            <!-- An anomaly config writes no transitions row for the toggle to show. -->
            <AlertEvaluationHistory
              v-else-if="isAnomalyAlert"
              ref="evaluationHistory"
              :alert-id="alertId"
              is-anomaly
              :range="historyRange"
            />
            <template v-else-if="alert">
              <AlertEvaluationHistory
                v-if="historyView === 'evaluations'"
                ref="evaluationHistory"
                :alert-id="alertId"
                :is-siem="isSiemAlert"
                :range="historyRange"
              />
              <AlertGroupHistory
                v-else
                ref="groupHistory"
                :transitions="transitions"
                :loading="loadingTransitions"
                :show-group-column="false"
                :capped="transitionsCapped"
              />
            </template>
          </OTabPanel>

          <OTabPanel name="configuration">
            <OContent class="py-4">
              <AlertConfigSummary v-if="alert" :alert="alert" :slo-name="sloName" />
              <AlertCalibrationHeadroomCard v-if="alert && !isAnomalyAlert" :alert-id="alertId" />
            </OContent>
          </OTabPanel>
        </OTabPanels>
      </template>
    </div>
    <ExtendDowntimeDialog
      v-if="isAnomalyAlert && downtimesEnabled"
      v-model:open="anomalyMuteActions.extendUntilOpen.value"
      :downtime="anomalyMuteActions.extendUntilRow.value"
      :submit="anomalyMuteActions.extendUntil"
      @settled="onAckMuteChanged"
    />
    <AlertAutoResolveDrawer
      v-if="autoResolve.drawer"
      v-bind="autoResolve.drawer"
      @update:open="autoResolve.setOpen"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import {
  captureRecentVisitScope,
  recordResourceVisit,
  removeFailedRecentVisit,
  resourceFailureStatus,
} from "@/components/commandPalette/useRecentlyViewed";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useElementSize } from "@vueuse/core";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";

import AlertConfigSummary from "@/components/alerts/AlertConfigSummary.vue";
import AlertCalibrationHeadroomCard from "@/components/alert_calibration/AlertCalibrationHeadroomCard.vue";
import AlertEvaluationHistory from "@/components/alerts/AlertEvaluationHistory.vue";
import AlertGroupChart from "@/components/alerts/AlertGroupChart.vue";
import AlertGroupHistory from "@/components/alerts/AlertGroupHistory.vue";
import AlertGroupsTable from "@/components/alerts/AlertGroupsTable.vue";
import AlertHistoryRange from "@/components/alerts/AlertHistoryRange.vue";
import { useSiemRuns } from "@/composables/alerts/useSiemRuns";
import AlertHeaderActions from "@/components/alerts/AlertHeaderActions.vue";
import AlertAutoResolveDrawer from "@/components/alerts/AlertAutoResolveDrawer.vue";
import {
  useAlertListAutoResolve,
  type AlertListAutoResolveRow,
} from "@/components/alerts/useAlertListAutoResolve";
import AckChip from "@/components/alerts/AckChip.vue";
import MutedChip from "@/components/alerts/downtimes/MutedChip.vue";
import LeaseChip from "@/components/alerts/LeaseChip.vue";
import RowMuteMenu from "@/components/alerts/downtimes/RowMuteMenu.vue";
import ExtendDowntimeDialog from "@/components/alerts/downtimes/ExtendDowntimeDialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import { useDowntimeRowActions } from "@/composables/downtimes/useDowntimeRowActions";
import type { MuteActionResult } from "@/utils/downtimes/muteResult";
import AnomalyDetectionChart from "@/components/alerts/AnomalyDetectionChart.vue";
import CompositeAlertDetail from "@/components/alerts/composite/CompositeAlertDetail.vue";
import CompositeReferencesDrawer from "@/components/alerts/composite/CompositeReferencesDrawer.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabPanel from "@/lib/navigation/Tabs/OTabPanel.vue";
import OTabPanels from "@/lib/navigation/Tabs/OTabPanels.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import alertsService from "@/services/alerts";
import { alertAcksQuery, alertsListQuery } from "@/services/alerts.queries";
import { detectionMetaOf } from "@/utils/security/detection";
import { anomalyConfigQuery } from "@/services/anomaly_detection.queries";
import type { ActiveDowntime } from "@/services/downtimes";
import { useDowntimesEnabled } from "@/composables/downtimes/useDowntimesEnabled";
import { useNowMicros } from "@/composables/downtimes/useNowMicros";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { formatDuration } from "@/utils/downtimes/schedule";
import { formatInZone } from "@/utils/oncall";
import { isFiringOutcome, shouldShowRunOutcome } from "@/utils/alerts/runOutcome";
import { isFiringNow as isOpenFiring } from "@/utils/alerts/firingAlerts";
import { ackedCount, unackedFiringCount } from "@/utils/alerts/ackState";
import sloService from "@/services/slos";
import {
  DEFAULT_HISTORY_RANGE,
  TRANSITIONS_LIMIT,
  historyRangeBounds,
  type HistoryRange,
} from "@/utils/alerts/historyRange";
import {
  isSloAlert,
  isUnplaceableSloAlert,
  sloAlertEditRoute,
  sloIdOf,
} from "@/utils/alerts/sloAlertRouting";
import { toast } from "@/lib/feedback/Toast/useToast";
import { contextRegistry } from "@/composables/contextProviders/registry";
import { useActiveFolderContext } from "@/composables/contextProviders/activeFolder";
import {
  ALERT_DETAIL_CONTEXT_KEY,
  createAlertDetailContextProvider,
} from "@/composables/contextProviders/alertDetailContextProvider";
import type {
  AckView,
  AlertGroup,
  AlertGroupsResponse,
  AlertLeaseView,
  AlertListAck,
  AlertGroupTransition,
  CompositeAlertReference,
} from "@/ts/interfaces/alert";

const { t } = useI18nTyped();

const route = useRoute();
const router = useRouter();
const store = useStore();
const { locked: anomalyLocked, lockedReason: anomalyLockedReason } =
  useLicenseLock("anomaly_detection");

const alertId = computed(() => String(route.params.alert_id || ""));
const orgId = computed(() => store.state.selectedOrganization?.identifier);
// The alert GET sends this folder so folder-scoped grants match; entries navigate here with it.
const routeFolderId = computed(() => String(route.query.folder || ""));
const downtimesEnabled = useDowntimesEnabled();

const alert = ref<any>(null);
const groupData = ref<AlertGroupsResponse | null>(null);
const groupsLoadError = ref(false);
const transitions = ref<AlertGroupTransition[]>([]);
const loadingGroups = ref(false);
const loadingTransitions = ref(false);
const historyGroupFilter = ref<AlertGroup | null>(null);
// Why the alert could not be loaded; without it the page showed a phantom alert with a live Edit.
const loadFailure = ref<"not-found" | "forbidden" | "failed" | null>(null);
const unavailable = computed(() => loadFailure.value !== null);
const unavailableTitle = computed<I18nText | null>(() => {
  switch (loadFailure.value) {
    case "forbidden":
      return t("alerts.groups.noAccessTitle");
    case "failed":
      return t("alerts.groups.loadFailedTitle");
    case "not-found":
      return t("alerts.groups.notFoundTitle");
    default:
      return null;
  }
});
// `clip` hides overflow without becoming a scroll box, which would stop the pager sticking to the page.
const STICKY_PAGER =
  "overflow-clip! [&_:has(>*>[data-test=o2-table-pagination-bottom])]:overflow-clip! [&_[data-test=o2-table-pagination-bottom]]:bg-surface-base [&_[data-test=o2-table-pagination-bottom]]:sticky [&_[data-test=o2-table-pagination-bottom]]:bottom-0 [&_[data-test=o2-table-pagination-bottom]]:z-10";
// The table column names stick right below this bar, which wraps to two rows on a phone.
const stickyBar = ref<HTMLElement | null>(null);
const { height: stickyBarHeight } = useElementSize(stickyBar, undefined, { box: "border-box" });
const activeTab = ref<string | number>("history");
// Simple alerts only: which reading of "history" the tab shows. Evaluations
// is the default — the transitions log is write-on-change, so it answers
// "when did it change?" but not "has it been running, and what did it see?".
const historyView = ref<"evaluations" | "transitions">("evaluations");
const historyRange = ref<HistoryRange>(DEFAULT_HISTORY_RANGE);
let historyRangePicked = false;
const transitionsCapped = ref(false);
const transitionsUpdatedAt = ref<number | null>(null);
const evaluationHistory = ref<InstanceType<typeof AlertEvaluationHistory> | null>(null);
const groupHistory = ref<InstanceType<typeof AlertGroupHistory> | null>(null);
const referenceDrawerOpen = ref(false);
const compositeReferences = ref<CompositeAlertReference[]>([]);
const hiddenReferenceCount = ref(0);

const onHistoryViewChange = (value: unknown) => {
  if (value !== "evaluations" && value !== "transitions") return;
  historyView.value = value;
};

// Evaluations fetch in their own table; level changes are read by this page.
const historyTable = computed(() => evaluationHistory.value ?? groupHistory.value);
const historyLoading = computed(() => evaluationHistory.value?.loading ?? loadingTransitions.value);
const historyUpdatedAt = computed(() =>
  evaluationHistory.value ? evaluationHistory.value.lastUpdatedAt : transitionsUpdatedAt.value,
);
const refreshHistory = () =>
  evaluationHistory.value ? evaluationHistory.value.refresh() : fetchTransitions();

const onHistoryRangeChange = (range: HistoryRange) => {
  historyRange.value = range;
  historyRangePicked = true;
  // Composite and anomaly alerts write no transitions to re-read.
  if (!isCompositeAlert.value && !isAnomalyAlert.value) fetchTransitions();
};

// The single-alert GET returns `query_condition`; the list endpoint calls the
// same object `condition`. Accept either so this page works from both shapes.
const aggregation = computed(
  () => alert.value?.query_condition?.aggregation || alert.value?.condition?.aggregation,
);

// Mirror the backend `QueryCondition::multi_alert_enabled()`: the evaluation
// mode is chosen by query TYPE, never OR-ed. A PromQL alert reads
// `promql_multi_alert`; every other type reads `aggregation.multi_alert`. ORing
// them would show a Groups tab for an alert the scheduler evaluates as simple
// — e.g. a stale `promql_multi_alert` left behind after switching PromQL → SQL.
const isMultiAlert = computed(() => {
  const qc = alert.value?.query_condition ?? alert.value?.condition;
  return qc?.type === "promql" ? !!qc?.promql_multi_alert : !!qc?.aggregation?.multi_alert;
});
const isCompositeAlert = computed(() => alert.value?.alert_type === "composite");
// The GET falls back to the flat anomaly config row and stamps this on it.
const isAnomalyAlert = computed(() => alert.value?.alert_type === "anomaly_detection");
const isSiemAlert = computed(() => detectionMetaOf(alert.value).isSiem);
const { mode: siemMode } = useSiemRuns(() => isSiemAlert.value);
// The SIEM note replaces the evaluations table, leaving a range nothing to filter.
const showHistoryRange = computed(
  () => siemMode.value !== "inSecurity" || historyView.value !== "evaluations",
);
// Only a web address is a safe link; anything stored before validation existed stays in Configuration.
const runbookUrl = computed(() => {
  const url = String(alert.value?.runbook_url ?? "").trim();
  return /^https?:\/\//i.test(url) ? url : "";
});

const handleReferenceOpen = async (open: boolean) => {
  referenceDrawerOpen.value = open;
  if (!open || !orgId.value || !alertId.value) return;
  const request = captureDetailRequest();
  try {
    const response = await alertsService.getCompositeReferences(request.org, request.id);
    if (!isCurrentDetailRequest(request)) return;
    compositeReferences.value = response.data.references ?? [];
    hiddenReferenceCount.value = response.data.hidden_reference_count ?? 0;
  } catch {
    if (!isCurrentDetailRequest(request)) return;
    compositeReferences.value = [];
    hiddenReferenceCount.value = 0;
  }
};

const navigateToReference = (reference: CompositeAlertReference) => {
  referenceDrawerOpen.value = false;
  router.push({
    name: "alertDetail",
    params: { alert_id: reference.alert_id },
    query: {
      org_identifier: orgId.value,
      folder: reference.folder_id || undefined,
    },
  });
};

// Grouped, but still evaluating as one collapsed result. The distinction the
// banner exists to explain: grouping produces the SERIES on the chart,
// `multi_alert` decides whether each group gets its own state and page.
const isGroupedButSimple = computed(
  () =>
    !isMultiAlert.value && (aggregation.value?.group_by || []).some((c: string) => c && c.trim()),
);

// The GET response carries no rollup level, and M-2 defines the rollup as the
// most severe group — which is exactly the first row of the worst-first group
// list. Deriving it here beats showing nothing or re-fetching the list page.
const rollupLevel = computed(
  () => groupData.value?.list?.[0]?.level ?? (firingSince.value ? listRow.value?.level : null),
);

const backTarget = computed(() => ({
  label: t("alerts.header"),
  to: {
    name: "alertList",
    query: {
      // Spread first so the tab the list pushed survives; the list opens "default" when the folder is unknown.
      ...route.query,
      org_identifier: orgId.value,
      folder: folderId.value || "default",
    },
  },
}));

// ── SLO alerts (Feature 5, Phase 3.3) ───────────────────────────────────────
// Plain row-click still lands here — only the EDIT action diverts to the SLO
// page — so this page has to describe an alert with no stream and no query.
const isSloAlertView = computed(() => isSloAlert(alert.value));
// Anomaly configs and SLO alerts are edited on anomaly-detection pages.
const editAnomalyLocked = computed(
  () => anomalyLocked.value && (isAnomalyAlert.value || isSloAlertView.value),
);
// The alert list's gate and lock, so Triage shows and locks here as the list's wrench does.
const autoResolve = useAlertListAutoResolve(() => editAnomalyLocked.value, anomalyLockedReason);
const autoResolveRow = computed<AlertListAutoResolveRow>(() => ({
  alert_id: alertId.value,
  name: alert.value?.name || alertId.value,
  // The list marks every alert that is not scheduled through this one field.
  is_real_time:
    alert.value?.is_real_time === true || isCompositeAlert.value || isAnomalyAlert.value,
  folder_name: { id: folderId.value },
}));
const triageBlocked = computed<I18nText | undefined>(() => {
  const { lockedReason, unsupported } = autoResolve.action(autoResolveRow.value);
  return lockedReason ?? (unsupported ? t("alerts.autoresolve.scheduledOnly") : undefined);
});
const sloId = computed(() => sloIdOf(alert.value));
// The alert GET carries `slo_condition` but not the SLO's NAME, which is the
// one thing a human recognises. One extra fetch; failure degrades to the id.
const sloName = ref("");

const fetchSloName = async () => {
  if (!orgId.value || !sloId.value || anomalyLocked.value) return;
  const request = captureDetailRequest();
  try {
    const res = await sloService.get(request.org, sloId.value);
    if (!isCurrentDetailRequest(request)) return;
    sloName.value = res.data?.name || "";
  } catch {
    if (!isCurrentDetailRequest(request)) return;
    // Contained deliberately: this runs inside the mount chain, and letting it
    // reject would abandon everything sequenced after it — the history fetch
    // included — leaving a page that looks empty rather than one missing a name.
    sloName.value = "";
  }
};

const subtitle = computed(() => {
  if (!alert.value) return raw("");
  // An SLO alert's stream_name is empty and its group_by does not exist, so the
  // generic subtitle renders as nothing at all. Say what it actually watches.
  if (isSloAlertView.value) {
    return raw(sloName.value || sloId.value || "");
  }
  const groupBy = aggregation.value?.group_by || [];
  const parts = [alert.value.stream_name].filter(Boolean);
  if (groupBy.length) {
    parts.push(t("alerts.groups.groupedBy", { columns: groupBy.join(", ") }));
  }
  return raw(parts.join(" · "));
});

/** Render a count that may be a lower bound with the `≥` the marker demands. */
const withBound = (value?: number, isLowerBound?: boolean) => {
  if (value === undefined || value === null) return raw("—");
  return raw(isLowerBound ? `≥${value}` : String(value));
};

// The Groups tab carries the firing count as a badge (per the mock). Colour
// is information: zero firing is calm, so the badge only appears when
// something is actually firing. Uses the pre-cap counter with its `≥`
// lower-bound marker, same as the stat strip — never the list length.
const firingBadge = computed(() => {
  const firing = groupData.value?.groups_firing;
  if (firing === undefined || firing === null || firing <= 0) return "";
  return withBound(firing, groupData.value?.groups_firing_is_lower_bound);
});

const firingSummary = computed(() => {
  const d = groupData.value;
  if (!d || d.groups_observed === undefined) return "";
  return t("alerts.groups.nOfMFiring", {
    firing: withBound(d.groups_firing, d.groups_firing_is_lower_bound),
    observed: withBound(d.groups_observed, d.groups_observed_is_lower_bound),
  });
});

// Level counts come from the retained rows, which is honest for a per-level
// breakdown: the pre-cap totals are not broken down by level, so the strip
// labels the total separately rather than implying the breakdown is complete.
const groupStats = computed<StatItem[]>(() => {
  const rows = groupData.value?.list || [];
  const countOf = (level: string) =>
    rows.filter((g) => (g.level || "").toLowerCase() === level).length;
  const d = groupData.value;
  return [
    {
      key: "critical",
      label: t("alerts.groups.critical"),
      value: countOf("critical"),
      icon: "error",
      tone: "error",
      dataTest: "alerts-alertdetail-stat-critical",
    },
    {
      key: "warning",
      label: t("alerts.groups.warning"),
      value: countOf("warning"),
      icon: "warning",
      tone: "warning",
      dataTest: "alerts-alertdetail-stat-warning",
    },
    {
      key: "ok",
      label: t("alerts.groups.ok"),
      value: countOf("ok"),
      icon: "check-circle",
      tone: "success",
      dataTest: "alerts-alertdetail-stat-ok",
    },
    {
      key: "firing",
      label: t("alerts.groups.firingTotal"),
      value: withBound(d?.groups_firing, d?.groups_firing_is_lower_bound),
      icon: "notifications-active",
      tone: "orange",
      dataTest: "alerts-alertdetail-stat-firing",
    },
    {
      key: "observed",
      label: t("alerts.groups.observedTotal"),
      value: withBound(d?.groups_observed, d?.groups_observed_is_lower_bound),
      icon: "layers",
      tone: "neutral",
      dataTest: "alerts-alertdetail-stat-observed",
    },
  ];
});

// The alert GET has no run state, so the header reads this alert's row: the list of its folder,
// or of every folder when the URL names none, filtered to the alerts named like it.
const listQuery = useQuery(() =>
  Object.assign(alertsListQuery(orgId.value, routeFolderId.value, alert.value?.name), {
    enabled: !!orgId.value && !!alertId.value && !!alert.value?.name,
  }),
);

interface AlertListRow {
  alert_id?: string;
  id?: string;
  folder_id?: string;
  enabled?: boolean;
  last_outcome?: string | null;
  last_outcome_since?: number | null;
  firing_started_at?: number | null;
  groups_firing?: number | null;
  level?: string | null;
  ack?: AlertListAck | null;
  active_downtime?: (ActiveDowntime & { version?: number }) | null;
  incident?: { id: string; title?: string | null; status: string } | null;
  leases?: AlertLeaseView[];
}

const listRow = computed<AlertListRow | null>(
  () =>
    (listQuery.data.value as AlertListRow[] | undefined)?.find(
      (row) => (row.alert_id ?? row.id) === alertId.value,
    ) ?? null,
);

const folderId = computed(() => routeFolderId.value || listRow.value?.folder_id || "");
useActiveFolderContext("alerts", () => folderId.value);
// The notice is rewritten by each run, so the summary's scheduled refresh re-reads it here.
const noticeQuery = useQuery(() =>
  Object.assign(anomalyConfigQuery(orgId.value, alertId.value), {
    enabled: !!orgId.value && !!alertId.value && isAnomalyAlert.value && !anomalyLocked.value,
  }),
);
const duplicateRowsNotice = computed<string | null>(() => {
  const config = noticeQuery.data.value ?? alert.value;
  return config?.notice_class === "duplicate_rows" ? config.last_error || null : null;
});

const acksQuery = useQuery(() =>
  Object.assign(alertAcksQuery(orgId.value, alertId.value, folderId.value), {
    enabled: !!orgId.value && !!alertId.value && !!folderId.value,
  }),
);

const showHeaderActions = computed(
  () => !!alert.value && !unavailable.value && !isAnomalyAlert.value,
);

const isFiringNow = computed(() => {
  const row = listRow.value;
  // Same rule as the list's Firing tile: an errored run during an open firing saw no recovery.
  const runFiring =
    !!row &&
    ((shouldShowRunOutcome(row.enabled, row.last_outcome) && isFiringOutcome(row.last_outcome)) ||
      (!!row.enabled && isOpenFiring(row)));
  return runFiring || (isCompositeAlert.value && alert.value?.evaluation?.result === true);
});

const headerAck = computed<Pick<AckView, "acked_by" | "acked_at" | "ack_source"> | null>(() => {
  if (isMultiAlert.value) return null;
  const acks = acksQuery.data.value ?? [];
  return acks.find((ack) => ack.group_key === "") ?? listRow.value?.ack ?? null;
});

const headerDowntime = computed(() => listRow.value?.active_downtime ?? null);

// A group mute is extended and ended from its group's row, so the header keeps offering Mute.
const alertWideMute = computed(() =>
  headerDowntime.value && !headerDowntime.value.alert_groups?.length ? headerDowntime.value : null,
);

const firingGroups = computed<AlertGroup[]>(() =>
  isMultiAlert.value
    ? (groupData.value?.list || []).filter((g) => isFiringOutcome(g.last_outcome))
    : [],
);

// The tiles describe one firing: a multi-alert has its group strip, a composite its own panel.
const isSingleRow = computed(
  () => !isMultiAlert.value && !isCompositeAlert.value && !isAnomalyAlert.value,
);

const nowMicros = useNowMicros();
const viewerZone = useViewerTimezone();

const firingSince = computed<number | null>(() => {
  // A failed send moves the outcome, and with it last_outcome_since, but not the firing's start.
  const since = listRow.value?.firing_started_at ?? listRow.value?.last_outcome_since;
  return isSingleRow.value && isFiringNow.value && since ? since : null;
});

const firingFor = computed(() => {
  if (firingSince.value === null) return null;
  const secs = Math.max(0, Math.floor((nowMicros.value - firingSince.value) / 1_000_000));
  return t("alerts.firingState.firingFor", { duration: formatDuration(secs, t) });
});

const LEVEL_TILES: Record<string, { label: I18nKey; tone: StatItem["tone"] }> = {
  critical: { label: "alerts.groups.critical", tone: "error" },
  warning: { label: "alerts.groups.warning", tone: "warning" },
  ok: { label: "alerts.groups.ok", tone: "success" },
};

const firingTiles = computed<StatItem[]>(() => {
  if (firingSince.value === null) return [];
  const level = LEVEL_TILES[(listRow.value?.level || "").toLowerCase()];
  const tiles: StatItem[] = [];
  if (level) {
    tiles.push({
      key: "level",
      label: t("alerts.firingState.level"),
      value: t(level.label),
      tone: level.tone,
      selectable: false,
      dataTest: "alerts-alertdetail-tile-level",
    });
  }
  tiles.push({
    key: "firing-since",
    label: t("alerts.firingState.firingSince"),
    value: formatInZone(firingSince.value, viewerZone.value, { timeStyle: "short" }),
    selectable: false,
    dataTest: "alerts-alertdetail-tile-firing-since",
  });
  const incident = listRow.value?.incident;
  if (incident) {
    tiles.push({
      key: "incident",
      label: t("alerts.firingState.incident"),
      value: incident.title || incident.id,
      dataTest: "alerts-alertdetail-tile-incident",
    });
  }
  return tiles;
});

const openIncident = (key: string) => {
  const incident = listRow.value?.incident;
  if (key !== "incident" || !incident) return;
  router.push({
    name: "incidentDetail",
    params: { id: incident.id },
    query: { org_identifier: orgId.value },
  });
};

const unackedGroups = computed(() =>
  isMultiAlert.value ? unackedFiringCount(groupData.value?.list || []) : null,
);

const acknowledgedGroups = computed(() =>
  isMultiAlert.value ? ackedCount(groupData.value?.list || []) : 0,
);

// The mutations invalidate the cached reads; the group table is a plain fetch, so it reloads here.
const onAckMuteChanged = async () => {
  await Promise.all([listQuery.refetch(), acksQuery.refetch()]);
  if (isMultiAlert.value) await fetchGroups();
};

// An anomaly config has no alert-scoped mute routes, so its own mute ends through the downtime.
const anomalyMuteActions = useDowntimeRowActions();

const afterAnomalyMute = async (result: MuteActionResult) => {
  if (result !== "failed") await onAckMuteChanged();
};

const onAnomalyExtend = async (seconds: number) => {
  if (headerDowntime.value) {
    await afterAnomalyMute(await anomalyMuteActions.extendBy(headerDowntime.value, seconds));
  }
};

const onAnomalyEndMute = async () => {
  if (headerDowntime.value) {
    await afterAnomalyMute(await anomalyMuteActions.end(headerDowntime.value));
  }
};

let detailGeneration = 0;
const captureDetailRequest = () => ({
  generation: detailGeneration,
  org: orgId.value,
  id: alertId.value,
  folder: routeFolderId.value,
  subject: store.state.userInfo?.email,
});
const isCurrentDetailRequest = (request: ReturnType<typeof captureDetailRequest>) =>
  request.generation === detailGeneration &&
  request.org === orgId.value &&
  request.id === alertId.value &&
  request.folder === routeFolderId.value &&
  request.subject === store.state.userInfo?.email;
onBeforeUnmount(() => {
  detailGeneration++;
  anomalyMuteActions.resetExtendUntil();
});

const fetchAlert = async () => {
  if (!orgId.value || !alertId.value) return;
  const request = captureDetailRequest();
  const recentScope = captureRecentVisitScope();
  const recentId = request.id;
  const recentFolder = String(route.query.folder ?? "default");
  try {
    const res = await alertsService.get_by_alert_id(
      request.org,
      request.id,
      request.folder || undefined,
    );
    if (!isCurrentDetailRequest(request)) return;
    alert.value = res.data;
    loadFailure.value = res.data ? null : "not-found";
    if (res.data)
      recordResourceVisit(recentScope, {
        type: "alert",
        id: recentId,
        name: res.data.name,
        route_ref: {
          alert_id: recentId,
          folder_id: recentFolder,
          alert_type: res.data.alert_type ?? (res.data.is_real_time ? "realtime" : "scheduled"),
        },
      });
    // Same tick as the assignment, not down in onMounted: setting alert.value
    // queues the render, so any await before this one lets the default History
    // tab mount and fire a fetch for a page that is about to switch away.
    if (isAnomalyAlert.value) activeTab.value = "charts";
  } catch (e: unknown) {
    if (!isCurrentDetailRequest(request)) return;
    removeFailedRecentVisit(recentScope, "alert", recentId, resourceFailureStatus(e));
    alert.value = null;
    const status = (e as { response?: { status?: number } })?.response?.status;
    loadFailure.value = status === 403 ? "forbidden" : status === 404 ? "not-found" : "failed";
  }
};

const fetchGroups = async () => {
  if (!orgId.value || !alertId.value) return;
  const request = captureDetailRequest();
  loadingGroups.value = true;
  try {
    const res = await alertsService.list_groups(request.org, request.id);
    if (!isCurrentDetailRequest(request)) return;
    groupData.value = res.data;
    groupsLoadError.value = false;
  } catch {
    if (!isCurrentDetailRequest(request)) return;
    groupData.value = null;
    groupsLoadError.value = true;
  } finally {
    if (isCurrentDetailRequest(request)) loadingGroups.value = false;
  }
};

// A fast range change can be answered out of order, which the org and alert check cannot see.
let latestTransitionsRequest = 0;

const fetchTransitions = async () => {
  if (!orgId.value || !alertId.value) return;
  const request = captureDetailRequest();
  const sequence = ++latestTransitionsRequest;
  const isLatest = () => sequence === latestTransitionsRequest && isCurrentDetailRequest(request);
  loadingTransitions.value = true;
  try {
    const { startTime, endTime } = historyRangeBounds(historyRange.value);
    const res = await alertsService.list_group_transitions(
      request.org,
      request.id,
      historyGroupFilter.value?.group_key,
      TRANSITIONS_LIMIT,
      startTime,
      endTime,
    );
    if (!isLatest()) return;
    const list: AlertGroupTransition[] = res.data?.list || [];
    // A simple alert's history is the rollup row, whose group_key is "".
    // The backend cannot be asked for it directly — an empty group_key query
    // param deliberately means "unfiltered" — so scope it here. This also
    // hides stale per-group rows left behind if the alert was once a
    // multi-alert; without a Group column they would be unreadable.
    transitions.value = isMultiAlert.value ? list : list.filter((tr) => tr.group_key === "");
    // Counted before the rollup filter: the server's limit applies to the raw rows.
    transitionsCapped.value = list.length >= TRANSITIONS_LIMIT;
    transitionsUpdatedAt.value = Date.now();
  } catch {
    if (!isLatest()) return;
    transitions.value = [];
    transitionsCapped.value = false;
  } finally {
    if (isLatest()) loadingTransitions.value = false;
  }
};

const openGroupHistory = (group: AlertGroup) => {
  historyGroupFilter.value = group;
  // One group rarely changes level within an hour; a range the user picked stays.
  if (!historyRangePicked) historyRange.value = { relative: "24h", start: 0, end: 0 };
  activeTab.value = "history";
  fetchTransitions();
};

const clearGroupFilter = () => {
  historyGroupFilter.value = null;
  fetchTransitions();
};

// Straight to the editor. This used to push the LIST route with
// `action=update`, which mounted the list, fetched every alert, then fetched
// this one — so pressing Edit visibly bounced through the list on the way to
// the form.
const editAlert = () => {
  // Straight to the SLO page for an SLO alert. Routing through
  // `alertList?action=update` would bounce off that page's own diversion,
  // leaving the alerts-list URL in history so Back re-diverts — an
  // inescapable loop.
  const sloRoute = sloAlertEditRoute(alert.value, orgId.value);
  if (sloRoute) {
    router.push(sloRoute);
    return;
  }
  // `sloAlertEditRoute` returns null for TWO unrelated things, and only one of
  // them may fall through: "not an SLO alert" (carry on) and "an SLO alert
  // whose SLO cannot be resolved". The generic editor cannot represent the
  // second — saving from it fails forever or strips the SLO wiring — and the
  // fallthrough would also leave this page's URL in history, so Back re-opens
  // the loop the diversion above exists to avoid. Same guard `AlertList` uses.
  if (isUnplaceableSloAlert(alert.value)) {
    toast({ variant: "error", message: t("alerts.sloAlertUnplaceable") });
    return;
  }
  // Anomaly configs are edited on their own page. The generic editor takes its
  // anomaly prefill from the `anomaly_id` route param, so without this it opens
  // blank — no stream, no schedule — and saving would write a different alert.
  // Same discriminator the GET handler stamps on the config it falls back to.
  if (alert.value?.alert_type === "anomaly_detection") {
    router.push({
      name: "editAnomalyDetection",
      params: { anomaly_id: alertId.value },
      query: {
        org_identifier: orgId.value,
        folder: folderId.value || "default",
        tab: route.query.tab,
      },
    });
    return;
  }
  router.push({
    name: "editAlert",
    params: { alert_id: alertId.value },
    query: {
      org_identifier: orgId.value,
      // The editor needs the alert's folder to send the user back to it on save;
      // "default" is the folder every org is created with.
      folder: folderId.value || "default",
      tab: route.query.tab,
    },
  });
};

const assistantAlertState = computed(() => {
  if (!listRow.value) return "";
  if (listRow.value.enabled === false) return "disabled";
  return isFiringNow.value ? "firing" : "ok";
});

contextRegistry.register(
  ALERT_DETAIL_CONTEXT_KEY,
  createAlertDetailContextProvider(
    () => ({
      alertId: alertId.value,
      alert: unavailable.value ? null : alert.value,
      state: assistantAlertState.value,
    }),
    store,
  ),
);
contextRegistry.setActive(ALERT_DETAIL_CONTEXT_KEY);

onBeforeUnmount(() => {
  contextRegistry.unregister(ALERT_DETAIL_CONTEXT_KEY);
  contextRegistry.setActive("");
});

// Mount, route changes and Retry share it, so a recovered page loads what the first load skipped.
const loadPage = async () => {
  const request = captureDetailRequest();
  await fetchAlert();
  if (!isCurrentDetailRequest(request) || unavailable.value) return;
  await fetchSloName();
  if (!isCurrentDetailRequest(request) || isCompositeAlert.value) return;
  // Multi-alerts land on Groups, the reason the page exists for them; other alerts have no groups tab.
  if (isMultiAlert.value) {
    activeTab.value = "groups";
    await fetchGroups();
  }
  // Anomaly configs never write to the transitions table.
  if (!isCurrentDetailRequest(request) || isAnomalyAlert.value) return;
  await fetchTransitions();
};

watch(
  // Separate sources, not one array getter: a token refresh swaps userInfo for an equal copy.
  [orgId, alertId, routeFolderId, () => store.state.userInfo?.email],
  () => {
    detailGeneration++;
    anomalyMuteActions.resetExtendUntil();
    alert.value = null;
    loadFailure.value = null;
    groupData.value = null;
    transitions.value = [];
    historyGroupFilter.value = null;
    historyRange.value = DEFAULT_HISTORY_RANGE;
    historyRangePicked = false;
    transitionsCapped.value = false;
    transitionsUpdatedAt.value = null;
    referenceDrawerOpen.value = false;
    compositeReferences.value = [];
    hiddenReferenceCount.value = 0;
    loadingGroups.value = false;
    loadingTransitions.value = false;
    sloName.value = "";
    activeTab.value = "history";
    return loadPage();
  },
  { immediate: true },
);
</script>
