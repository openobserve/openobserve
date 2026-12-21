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

<!-- eslint-disable vue/v-on-event-hyphenation -->
<!-- eslint-disable vue/attribute-hyphenation -->
<template>
  <div data-test="alert-list-page" class="flex h-full flex-col">
    <OPageLayout
      overflow-first
      bleed
      v-if="!showAddAlertDialog && !showImportAlertDialog"
      :title="t('alerts.header')"
      icon="shield-alert-outline"
      :subtitle="t('alerts.subtitle')"
      tabs-below
    >
      <!-- The header names the GROUP the four tabs form — "Alerts" — not the
           page; the active tab says which sibling you are on. Same title,
           subtitle and icon on all four (PipelineSectionTabs makes the same
           trade). -->
      <template #header-tabs>
        <AlertSectionTabs />
      </template>

      <template #actions>
        <!-- The provider behind the Terraform export tab, which is otherwise
             only discoverable once the export dialog is already open. -->
        <OTooltip v-if="anomalyTabLicenseLocked" :content="anomalyLockedReason">
          <span class="inline-flex">
            <OButton data-test="alert-list-add-alert-btn" variant="primary" size="sm" disabled>
              <template #icon-left>
                <OIcon
                  name="lock"
                  class="lock-chip"
                  size="sm"
                  data-test="alert-list-add-anomaly-lock"
                />
              </template>
              {{ t(`alerts.add`) }}
            </OButton>
          </span>
        </OTooltip>
        <AlertStarter
          v-else
          ref="alertStarterRef"
          :alert-type="activeTab === 'anomalyDetection' ? 'anomaly_detection' : 'scheduled'"
          :disabled="!templates.length || createDenied"
          :unavailable-reason="newAlertUnavailableReason"
          :has-draft="hasNewDraft"
          :draft-saved-at="newDraftSavedAt"
          @open-form="openNewAlertForm"
        />
      </template>

      <template #actions-overflow>
        <IacRegistryLinks data-test="alert-list-iac-registries" :compact="isCompactToolbar" />
        <!-- Import button -->
        <AccessGatedButton
          :class="isCompactToolbar ? 'min-w-0! px-2! py-0!' : ''"
          variant="outline"
          size="sm"
          resource="alerts"
          read-resource="alertFolders"
          :forbidden="foldersForbidden"
          :aria-label="isCompactToolbar ? t('dashboard.import') : undefined"
          @click="importAlert"
          data-test="alert-import"
          icon-left="file-import"
        >
          <template v-if="!isCompactToolbar">{{ t(`dashboard.import`) }}</template>
          <OTooltip
            v-if="isCompactToolbar && !createDenied"
            :content="t('dashboard.import')"
            side="bottom"
            shortcut-id="alertsImport"
          />
        </AccessGatedButton>
      </template>

      <div data-test="alert-list-splitter" class="flex min-h-0 flex-1 max-md:flex-col">
        <!-- Left: FolderList -->
        <div
          class="w-rail max-md:border-border-default h-full shrink-0 max-md:h-auto max-md:w-full max-md:border-b"
        >
          <div class="h-full">
            <FolderList
              type="alerts"
              :hide-active="!!searchAcrossFolders"
              @update:activeFolderId="updateActiveFolderId"
              @folders-loaded="foldersForbidden = false"
              @folders-refused="foldersForbidden = $event"
            />
          </div>
        </div>
        <!-- Right: Table -->
        <div class="h-full min-w-0 flex-1 max-md:h-auto max-md:min-h-0">
          <div class="bg-card-glass-bg @container/alert-toolbar flex h-full flex-col">
            <!-- Alert List Table (shows all alert types including anomaly detection rows) -->
            <OTable
              class="min-h-0 flex-1"
              ref="oTableRef"
              :frame="false"
              v-model:selected-ids="selectedAlertIds"
              :is-row-selectable="(row: any) => !anomalyRowLocked(row)"
              selection="multiple"
              data-test="alert-list-table"
              :data="displayedAlerts"
              :columns="columns"
              show-index
              row-key="alert_id"
              :loading="loading || refreshing"
              :loading-reset-key="`${activeFolderId}:${activeTab}`"
              keep-page-on-data-change
              :forbidden="anomalyTabLicenseLocked ? ['anomaly_detection'] : forbidden"
              forbidden-resource="alert_folders"
              pagination="client"
              :page-size="pageSize"
              :page-size-options="pageSizeOptions"
              :current-page="currentPage"
              @update:current-page="onPageChange"
              @update:page-size="pageSize = $event"
              :sort-by="sortBy"
              :sort-order="sortOrder"
              @update:sort-by="sortBy = $event"
              @update:sort-order="sortOrder = $event"
              width="100%"
              :show-global-filter="false"
              :default-columns="false"
              :enable-column-resize="true"
              :persist-columns="true"
              table-id="alerts-alert-list"
              :row-class="alertRowClass"
              :get-row-style="alertRowStyle"
              :active-row-index="landedRowIndex"
              @row-click="triggerExpand"
            >
              <!-- A level from an Overview link has no chip, so it shows as a removable filter here. -->
              <template v-if="levelFilter" #subheader>
                <div class="px-3 pt-2" data-test="alert-list-level-filter">
                  <OButton
                    variant="outline"
                    size="xs"
                    icon-right="close"
                    data-test="alert-list-level-filter-clear"
                    :aria-label="t('alerts.levelFilterRemove', { label: levelFilterLabel })"
                    @click="clearLevelFilter"
                  >
                    {{ levelFilterLabel }}
                  </OButton>
                </div>
              </template>

              <!-- Toolbar: alert-type filter + search (inline folder scope) + refresh. -->
              <template #toolbar>
                <!-- Children of the toolbar row, so the chips can wrap below them; label queries read the table column. -->
                <div class="contents">
                  <OToggleGroup
                    mobile-dropdown
                    :model-value="activeTab"
                    data-test="alert-list-tabs"
                    @update:model-value="(v) => onAlertTabChange(v as string)"
                  >
                    <template v-for="tab in alertTabs" :key="tab.value">
                      <OToggleGroupItem
                        :value="tab.value"
                        size="sm"
                        :icon-left="tab.icon"
                        :icon-right="tab.locked ? 'lock' : undefined"
                        :tooltip="tab.locked ? anomalyLockedReason : undefined"
                        :title="lgUp || tab.locked ? undefined : tab.label"
                        :data-test="`alert-list-tab-${tab.value}`"
                      >
                        <span class="@max-[52rem]/alert-toolbar:hidden">{{ tab.label }}</span>
                      </OToggleGroupItem>
                    </template>
                  </OToggleGroup>
                  <!-- flex-1 is basis-0, so below lg the full-width basis is what wraps the input before its scope chips spill. -->
                  <div class="min-w-0 flex-1 md:min-w-48 md:max-lg:basis-full">
                    <OInput
                      v-model="dynamicQueryModel"
                      :placeholder="
                        searchAcrossFolders ? t('dashboard.searchAcross') : t('alerts.search')
                      "
                      :clearable="searchAcrossFolders"
                      @clear="clearSearchHistory"
                      data-test="alert-list-search-input"
                      class="w-full"
                    >
                      <template #icon-left>
                        <OIcon name="search" size="sm" />
                      </template>
                      <template #icon-right>
                        <OToggleGroup
                          :model-value="searchAcrossFolders ? 'all' : 'this'"
                          type="single"
                          class="me-1 self-center"
                          @update:model-value="(v) => (searchAcrossFolders = v === 'all')"
                        >
                          <OToggleGroupItem
                            value="this"
                            size="xs"
                            icon-left="folder-outline"
                            data-test="alert-list-search-scope-current"
                            :title="t('alerts.searchThisFolderTooltip')"
                            ><span class="max-md:hidden @max-[52rem]/alert-toolbar:hidden">{{
                              t("alerts.searchThisFolder")
                            }}</span></OToggleGroupItem
                          >
                          <OToggleGroupItem
                            value="all"
                            size="xs"
                            icon-left="search"
                            data-test="alert-list-search-across-folders-toggle"
                            :title="t('alerts.searchAllFoldersTooltip')"
                            ><span class="max-md:hidden @max-[52rem]/alert-toolbar:hidden">{{
                              t("alerts.searchAllFolders")
                            }}</span></OToggleGroupItem
                          >
                        </OToggleGroup>
                      </template>
                    </OInput>
                  </div>
                  <OSelect
                    v-if="availableTags.length"
                    v-model="tagFilter"
                    multiple
                    searchable
                    :options="availableTags"
                    :placeholder="t('alerts.tagFilter')"
                    data-test="alert-list-tag-filter"
                    class="min-w-0 md:w-52"
                  />
                  <OStatStrip
                    :items="summaryStats"
                    :loading="loading"
                    compact
                    selectable
                    :row="false"
                    multiple
                    :selected-keys="stateFilters"
                    default-key="total"
                    class="max-md:order-last"
                    data-test="alert-list-summary"
                    @update:selected-keys="onStateFiltersUpdate"
                    @pointerover="showDashReason"
                    @focusin="showDashReason"
                    @pointerleave="dashTip = null"
                    @focusout="dashTip = null"
                  />
                  <OTooltip
                    :anchor="dashTip?.el ?? null"
                    :open="!!dashTip"
                    :content="dashTip?.reason"
                    side="bottom"
                    data-test="alert-list-summary-dash-reason"
                  />
                </div>
              </template>
              <template #toolbar-trailing>
                <ORefreshButton
                  layout="inline"
                  variant="outline"
                  :last-run-at="lastUpdatedAt"
                  :loading="fetching"
                  :spinner="!tableKeepsRows"
                  shortcut-id="alertsRefresh"
                  data-test="alert-list-refresh-btn"
                  @click="retryAlerts"
                />
              </template>

              <template #cell-name="{ row }">
                <div
                  class="flex min-w-0 items-center gap-2 overflow-hidden"
                  :data-test="`alert-list-${row.name}-name-cell`"
                >
                  <!-- Type chip: glyph + colour by alert type -->
                  <span
                    class="rounded-default bg-surface-subtle grid h-6 w-6 shrink-0 place-items-center"
                  >
                    <OIcon :name="typeIconName(row)" size="sm" :class="typeIconClass(row)" />
                  </span>
                  <OTruncatedText>{{ row.name || "--" }}</OTruncatedText>
                  <OTag
                    v-if="leftFilterIds.has(String(row.alert_id))"
                    variant="default-outline"
                    size="sm"
                    class="shrink-0"
                    :label="t('alerts.rowAction.leftFilter')"
                    :data-test="`alert-list-${row.name}-left-filter`"
                  />
                  <EditorDraftDot
                    v-if="alertDrafts.ids.has(row.alert_id)"
                    :saved-at="alertDrafts.savedAt(row.alert_id)"
                    :data-test="`alert-list-${row.name}-draft-dot`"
                  />
                  <AckChip
                    v-if="row.ack"
                    :ack="row.ack"
                    :data-test="`alert-list-${row.name}-acked`"
                  />
                  <MutedChip
                    v-if="row.active_downtime"
                    :downtime="row.active_downtime"
                    :data-test="`alert-list-${row.name}-muted`"
                  />
                  <LeaseChip
                    v-for="lease in row.leases ?? []"
                    :key="lease.id"
                    :lease="lease"
                    :data-test="`alert-list-${row.name}-lease-${lease.kind}`"
                  />
                  <AlertListAutoResolveChip
                    :saved="alertAutoResolve.savedFor(row.alert_id)"
                    :data-test="`alert-list-${row.name}-autoresolve-chip`"
                    @open="alertAutoResolve.open(row)"
                  />
                  <template v-if="row.alert_type === 'Composite'">
                    <OTag
                      variant="warning-soft"
                      size="sm"
                      :label="t('alerts.compositeAlert')"
                      :data-test="`alert-list-composite-badge-${row.alert_id}`"
                    />
                    <span
                      class="text-text-secondary text-xs whitespace-nowrap"
                      :data-test="`alert-list-child-count-${row.alert_id}`"
                    >
                      {{ t("alerts.composite.subAlertCount", { count: row.child_count }) }}
                    </span>
                  </template>
                  <span
                    v-if="
                      row.referenced_by_composite_count > 0 ||
                      (referenceDrawerOpen &&
                        !referenceConflictCode &&
                        referenceAlertId === row.alert_id)
                    "
                    :data-test="`alert-list-reference-count-${row.alert_id}`"
                  >
                    <CompositeReferencesDrawer
                      :open="
                        referenceDrawerOpen &&
                        !referenceConflictCode &&
                        referenceAlertId === row.alert_id
                      "
                      :reference-count="row.referenced_by_composite_count ?? 0"
                      :references="referenceRows"
                      :hidden-reference-count="hiddenReferenceCount"
                      @update:open="handleReferenceOpen($event, row)"
                      @navigate="navigateToReference"
                    />
                  </span>
                  <!-- An SLO alert has no stream, so this is the only thing on
                       the row that says what it watches. The badge marks the
                       family; the label names the SLO and goes there. -->
                  <template v-if="isSloRow(row)">
                    <!-- `indigo-soft`, not teal: teal is already `scheduled` in
                         badgeGroups, and two alert families wearing the same
                         colour in one table is worse than no colour at all. -->
                    <OTag
                      variant="indigo-soft"
                      size="sm"
                      :label="t('alerts.sloBadge')"
                      :data-test="`alert-list-${row.name}-slo-badge`"
                    />
                    <!-- A real <button>, not a clickable span: this is the
                         row's second navigation target and has to be reachable
                         from the keyboard. `@click.stop` is belt-and-braces —
                         OTableBodyRow's own click handler already ignores
                         events originating in a button — but the row click
                         navigates elsewhere, and that is not a default worth
                         depending on another component to keep. -->
                    <OTruncatedText
                      v-if="row.slo_id"
                      as="button"
                      type="button"
                      class="text-text-link hover:underline"
                      :aria-label="t('alerts.sloColumn') + ': ' + sloLabel(row)"
                      :data-test="`alert-list-${row.name}-slo-link`"
                      @click.stop="goToSlo(row)"
                    >
                      {{ sloLabel(row) }}
                    </OTruncatedText>
                  </template>
                </div>
                <!-- Composite rows have no stream/query summary: show the
                     name-resolved expression the backend supplied instead. -->
                <OTruncatedText
                  v-if="row.alert_type === 'Composite' && row.conditions && row.conditions !== '--'"
                  class="text-text-secondary block text-xs"
                  :data-test="`alert-list-composite-expression-${row.alert_id}`"
                >
                  {{ row.conditions }}
                </OTruncatedText>
              </template>

              <template #cell-owner="{ row }">
                <OUserCell :value="row.owner" />
              </template>

              <template #cell-frequency="{ row }">
                {{
                  row.frequency
                    ? row.frequency_type == "cron"
                      ? row.frequency
                      : t("pipeline.frequencyMins", { count: row.frequency })
                    : "--"
                }}
              </template>

              <template #cell-last_triggered_at="{ row }">
                <OTimeCell
                  :value="row.last_triggered_at_raw"
                  unit="us"
                  mode="relative"
                  :timezone="store.state.timezone"
                  :empty-label="t('alerts.anomaly.retrainNever')"
                />
              </template>

              <template #cell-last_satisfied_at="{ row }">
                <span class="inline-flex min-w-0 items-center gap-1.5">
                  <span
                    v-if="['hot', 'warm'].includes(recencyLevel(row.last_satisfied_at_raw))"
                    class="h-1.5 w-1.5 shrink-0 rounded-full"
                    :class="
                      recencyLevel(row.last_satisfied_at_raw) === 'hot'
                        ? 'bg-warning-500 motion-safe:animate-pulse'
                        : 'bg-text-muted'
                    "
                  />
                  <OTimeCell
                    :value="row.last_satisfied_at"
                    unit="iso"
                    mode="absolute"
                    :timezone="store.state.timezone"
                    :empty-label="t('alerts.anomaly.retrainNever')"
                  />
                </span>
              </template>

              <template #cell-status="{ row }">
                <span v-if="row.status && row.status !== '--'" class="relative inline-flex">
                  <OTag type="alertStatus" :value="row.status" />
                  <OTooltip
                    v-if="
                      (row.status === 'failed' || isAnomalyDataReadinessStatus(row.status)) &&
                      row.last_error
                    "
                    :max-width="'25rem'"
                    :content="row.last_error"
                  />
                </span>
                <span v-else class="text-text-body">—</span>
              </template>

              <!-- Priority (PT-3). Unset renders an em dash, not a chip:
                   most alerts have none and a wall of grey chips is noise. -->
              <template #cell-priority="{ row }">
                <OTag
                  v-if="row.priority"
                  type="alertPriority"
                  :value="`p${row.priority}`"
                  :data-test="`alert-list-${row.name}-priority`"
                />
                <span v-else class="text-text-secondary">—</span>
              </template>

              <!-- Which team this alert pages. Only an alert that NAMES a team
                   can be answered here: every other one is routed from the
                   identity dimensions of the row that fires, which an alert
                   definition does not carry, so it is resolved at fire time and
                   says so rather than guessing. -->
              <template #cell-oncall_team="{ row }">
                <OTag
                  v-if="row.oncall_team"
                  type="exampleChip"
                  value="dim"
                  :label="oncallTeamName(row.oncall_team)"
                  :data-test="`alert-list-${row.name}-oncall-team`"
                />
                <OTooltip v-else :content="t('alerts.oncallTeamFromRules')">
                  <span class="text-text-secondary text-2xs">
                    {{ t("alerts.oncallTeamAtFireTime") }}
                  </span>
                </OTooltip>
              </template>

              <template #cell-tags="{ row }">
                <FitItems v-if="row.tags?.length" :items="row.tags">
                  <template #default="{ item }">
                    <OTag
                      type="exampleChip"
                      value="dim"
                      class="max-w-full"
                      :data-test="`alert-list-${row.name}-tag`"
                    >
                      <span class="truncate">{{ item }}</span>
                    </OTag>
                  </template>
                  <template #more="{ count }">
                    <OTooltip :content="row.tags.join(', ')">
                      <span class="text-text-secondary text-2xs">+{{ count }}</span>
                    </OTooltip>
                  </template>
                </FitItems>
                <span v-else class="text-text-secondary">—</span>
              </template>

              <!--
                Multi-alert fan-out summary (§5.4). Both counts come from the
                rollup row and are PRE-cap, so they keep telling the truth when
                the M-6 cap truncates what is actually tracked. Each is rendered
                with a `≥` when its persisted lower-bound marker says the fetch
                page could not prove exactness — under-reporting silently is the
                failure M-6 forbids.
              -->
              <template #cell-groups="{ row }">
                <div
                  v-if="
                    row.multi_alert &&
                    row.groups_observed !== undefined &&
                    row.groups_observed !== null
                  "
                  class="flex items-center gap-1 whitespace-nowrap"
                  :data-test="`alert-list-${row.name}-groups`"
                >
                  <OTag
                    v-if="row.groups_firing"
                    type="alertLevel"
                    value="critical"
                    :label="
                      t('alerts.groups.firingCount', {
                        count: formatGroupCount(
                          row.groups_firing,
                          row.groups_firing_is_lower_bound,
                        ),
                      })
                    "
                    size="sm"
                  />
                  <OTag
                    v-else
                    variant="default-soft"
                    dot
                    :label="t('alerts.groups.firingCount', { count: 0 })"
                    size="sm"
                    :data-test="`alert-list-${row.name}-groups-none-firing`"
                  />
                  <span class="text-text-secondary text-2xs">
                    {{
                      t(
                        "alerts.groups.ofNGroups",
                        {
                          count: formatGroupCount(
                            row.groups_observed,
                            row.groups_observed_is_lower_bound,
                          ),
                        },
                        Number(row.groups_observed),
                      )
                    }}
                  </span>
                </div>
                <span v-else class="text-text-secondary">—</span>
              </template>

              <template #cell-last_outcome="{ row }">
                <!--
                  Only rendered for enabled alerts: a disabled alert keeps
                  whatever outcome it last recorded, so showing it would display
                  "Firing" forever on something that is not running.
                -->
                <OTooltip
                  v-if="showRunOutcome(row) && isMutedFiring(row)"
                  :content="
                    t('alerts.downtimes.mute.firingMutedTooltip', {
                      name: row.active_downtime.name,
                    })
                  "
                >
                  <router-link
                    :to="downtimeLinkOf(row)"
                    class="focus-visible:outline-focus-ring-accent rounded-default inline-flex no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid"
                    :data-test="`alert-list-${row.name}-muted-link`"
                    @click.stop
                  >
                    <OTag
                      variant="default-soft"
                      icon="notifications-paused"
                      size="sm"
                      :label="t('alerts.downtimes.mute.firingMuted')"
                      :data-test="`alert-list-${row.name}-last-outcome`"
                    />
                  </router-link>
                </OTooltip>
                <OTooltip v-else-if="isAckedFiring(row)" :content="runOutcomeTooltip(row)">
                  <OTag
                    variant="default-soft"
                    icon="person"
                    size="sm"
                    :label="t('alerts.ack.firingAcknowledged')"
                    :data-test="`alert-list-${row.name}-last-outcome`"
                  />
                </OTooltip>
                <OTooltip v-else-if="showRunOutcome(row)" :content="runOutcomeTooltip(row)">
                  <OTag
                    type="alertState"
                    :value="row.last_outcome"
                    size="sm"
                    :data-test="`alert-list-${row.name}-last-outcome`"
                  />
                </OTooltip>
                <OTooltip
                  v-else-if="row.enabled && row.is_real_time === true"
                  :content="realtimeChipOf(row).tooltip"
                >
                  <OTag
                    variant="default-soft"
                    size="sm"
                    :label="realtimeChipOf(row).label"
                    :data-test="`alert-list-${row.name}-last-outcome`"
                  />
                </OTooltip>
                <OTag
                  v-else-if="
                    !statusUnavailable &&
                    row.enabled &&
                    row.is_real_time === false &&
                    !row.last_outcome
                  "
                  variant="default-soft"
                  size="sm"
                  :label="t('alerts.editMode.state.notRun')"
                  :data-test="`alert-list-${row.name}-last-outcome`"
                />
                <span v-else class="text-text-body">—</span>
              </template>

              <template #cell-folder_name="{ row }">
                <div @click.stop="updateActiveFolderId(row.folder_name.id)">
                  {{ row.folder_name.name }}
                </div>
              </template>

              <template #cell-actions="{ row }">
                <div class="actions-container flex items-center">
                  <OTooltip
                    v-if="rowAnomalyLocked(row)"
                    side="bottom"
                    :content="anomalyLockedReason"
                  >
                    <span class="ms-1 inline-flex max-md:hidden">
                      <OButton
                        data-row-action="edit"
                        :data-test="`alert-list-${row.name}-update-alert`"
                        :aria-label="t('alerts.edit')"
                        variant="ghost"
                        size="icon-sm"
                        icon-left="lock"
                        disabled
                      />
                    </span>
                  </OTooltip>
                  <OButton
                    v-else
                    data-row-action="edit"
                    :data-test="`alert-list-${row.name}-update-alert`"
                    variant="ghost"
                    size="icon-xs-sq"
                    icon-left="edit"
                    class="ms-1 max-md:hidden"
                    @click.stop="editAlert(row)"
                  >
                    <OTooltip
                      side="bottom"
                      exclusive
                      :content="t('alerts.edit')"
                      shortcut-id="alertsRowEdit"
                    />
                  </OButton>
                  <!-- Clone is disabled for SLO alerts (D1). The explanation
                       hangs off this WRAPPER, not off the button: a disabled
                       button receives no pointer events, so a tooltip anchored
                       to it would never open — leaving a greyed-out control
                       with no way to find out why. -->
                  <span class="inline-flex max-md:hidden">
                    <OTooltip
                      v-if="anomalyRowLocked(row)"
                      side="bottom"
                      :content="anomalyLockedReason"
                    />
                    <OTooltip
                      v-else-if="isSloRow(row)"
                      side="bottom"
                      exclusive
                      :content="t('alerts.sloCloneDisabled')"
                    />
                    <OButton
                      data-row-action="duplicate"
                      variant="ghost"
                      size="icon-xs-sq"
                      :icon-left="anomalyRowLocked(row) ? 'lock' : 'content-copy'"
                      :disabled="isSloRow(row) || anomalyRowLocked(row)"
                      :aria-label="isSloRow(row) ? t('alerts.sloCloneDisabled') : t('alerts.clone')"
                      @click.stop="duplicateAlert(row)"
                      :data-test="`alert-list-${row.name}-clone-alert`"
                    >
                      <OTooltip
                        v-if="!isSloRow(row) && !anomalyRowLocked(row)"
                        side="bottom"
                        exclusive
                        :content="t('alerts.clone')"
                        shortcut-id="alertsRowDuplicate"
                      />
                    </OButton>
                  </span>
                  <OTooltip
                    v-if="anomalyRowLocked(row)"
                    side="bottom"
                    :content="anomalyLockedReason"
                  >
                    <span class="inline-flex max-md:hidden">
                      <OButton
                        :data-row-action="row.enabled ? 'pause' : 'resume'"
                        :data-test="`alert-list-${row.name}-pause-start-alert`"
                        :aria-label="row.enabled ? t('alerts.pause') : t('alerts.resume')"
                        variant="ghost"
                        size="icon-sm"
                        icon-left="lock"
                        disabled
                      />
                    </span>
                  </OTooltip>
                  <OButton
                    v-else
                    :data-row-action="row.enabled ? 'pause' : 'resume'"
                    :data-test="`alert-list-${row.name}-pause-start-alert`"
                    class="max-md:hidden"
                    variant="ghost"
                    size="icon-xs-sq"
                    :icon-left="row.enabled ? 'pause' : 'play-arrow'"
                    :aria-label="row.enabled ? t('alerts.pause') : t('alerts.resume')"
                    :loading="!!alertStateLoadingMap[row.uuid]"
                    @click.stop="toggleAlertState(row)"
                  >
                    <OTooltip
                      side="bottom"
                      exclusive
                      :content="row.enabled ? t('alerts.pause') : t('alerts.resume')"
                      :shortcut-id="row.enabled ? 'alertsRowPause' : undefined"
                    />
                  </OButton>
                  <AlertListAutoResolveAction
                    v-if="alertAutoResolve.shown"
                    v-bind="alertAutoResolve.action(row)"
                    @open="alertAutoResolve.open(row)"
                  />
                  <!-- Hidden proxies so the row-hover shortcuts work for
                         actions that live in the more-menu dropdown (which is
                         teleported out of the row DOM): x = export, Del = delete. -->
                  <button
                    type="button"
                    data-row-action="export"
                    class="hidden"
                    tabindex="-1"
                    aria-hidden="true"
                    @click.stop="exportAlert(row)"
                  />
                  <button
                    type="button"
                    data-row-action="delete"
                    class="hidden"
                    tabindex="-1"
                    aria-hidden="true"
                    @click.stop="showDeleteDialogFn({ row })"
                  />
                  <ODropdown>
                    <template #trigger>
                      <OButton
                        variant="ghost"
                        size="icon-xs-sq"
                        icon-left="more-vert"
                        :aria-label="t('alerts.moreActions')"
                        @click.stop="openMenu($event, row)"
                        :data-test="`alert-list-${row.name}-more-options`"
                      />
                    </template>
                    <AiEntryButton v-bind="alertDoor(row, 'explain')" appearance="menu-item" />
                    <!-- An open incident of this alert already has a run: follow it rather than start another. -->
                    <ODropdownItem
                      v-if="alertRca.runFor(row.alert_id)"
                      :icon-left="assistantGlyph.thread"
                      :data-test="`alert-list-${row.name}-follow-in-thread`"
                      @select="alertRca.followAlert(row.alert_id)"
                    >
                      {{ t("alerts.incidents.rcaRun.followInThread") }}
                    </ODropdownItem>
                    <AiEntryButton
                      v-else
                      v-bind="alertDoor(row, 'troubleshoot')"
                      appearance="menu-item"
                    />
                    <AlertListAutoResolveAction
                      v-if="alertAutoResolve.shown"
                      triage
                      v-bind="alertAutoResolve.action(row)"
                      @open="alertAutoResolve.open(row, 'triage')"
                    />
                    <ODropdownItem
                      class="md:hidden"
                      :disabled="rowAnomalyLocked(row)"
                      :focusable-unavailable="rowAnomalyLocked(row)"
                      :description="rowAnomalyLocked(row) ? anomalyLockedReason : undefined"
                      :data-test="`alert-list-${row.name}-update-alert-menu`"
                      @select="editAlert(row)"
                    >
                      <template #icon-left>
                        <OIcon
                          :class="rowAnomalyLocked(row) ? 'lock-chip' : undefined"
                          :name="rowAnomalyLocked(row) ? 'lock' : 'edit'"
                          size="sm"
                        />
                      </template>
                      {{ t("alerts.edit") }}
                    </ODropdownItem>
                    <ODropdownItem
                      class="md:hidden"
                      :disabled="isSloRow(row) || anomalyRowLocked(row)"
                      :focusable-unavailable="anomalyRowLocked(row)"
                      :description="anomalyRowLocked(row) ? anomalyLockedReason : undefined"
                      :data-test="`alert-list-${row.name}-clone-alert-menu`"
                      @select="duplicateAlert(row)"
                    >
                      <template #icon-left>
                        <OIcon
                          :class="anomalyRowLocked(row) ? 'lock-chip' : undefined"
                          :name="anomalyRowLocked(row) ? 'lock' : 'content-copy'"
                          size="sm"
                        />
                      </template>
                      {{ t("alerts.clone") }}
                    </ODropdownItem>
                    <ODropdownItem
                      class="md:hidden"
                      :disabled="!!alertStateLoadingMap[row.uuid] || anomalyRowLocked(row)"
                      :focusable-unavailable="anomalyRowLocked(row)"
                      :description="anomalyRowLocked(row) ? anomalyLockedReason : undefined"
                      :data-test="`alert-list-${row.name}-pause-start-alert-menu`"
                      @select="toggleAlertState(row)"
                    >
                      <template #icon-left>
                        <OIcon
                          :class="anomalyRowLocked(row) ? 'lock-chip' : undefined"
                          :name="
                            anomalyRowLocked(row) ? 'lock' : row.enabled ? 'pause' : 'play-arrow'
                          "
                          size="sm"
                        />
                      </template>
                      {{ row.enabled ? t("alerts.pause") : t("alerts.resume") }}
                    </ODropdownItem>
                    <AlertListAutoResolveAction
                      v-if="alertAutoResolve.shown"
                      menu
                      v-bind="alertAutoResolve.action(row)"
                      @open="alertAutoResolve.open(row)"
                    />
                    <ODropdownSeparator class="md:hidden" />
                    <ODropdownItem
                      :disabled="anomalyRowLocked(row)"
                      :focusable-unavailable="anomalyRowLocked(row)"
                      :description="anomalyRowLocked(row) ? anomalyLockedReason : undefined"
                      :data-test="`alert-list-${row.name}-move-alert`"
                      @select="moveAlertToAnotherFolder(row)"
                    >
                      <template #icon-left>
                        <OIcon
                          :class="anomalyRowLocked(row) ? 'lock-chip' : undefined"
                          :name="anomalyRowLocked(row) ? 'lock' : 'drive-file-move'"
                          size="sm"
                        />
                      </template>
                      {{ t("common.move") }}
                    </ODropdownItem>
                    <template v-if="canAcknowledgeRow(row)">
                      <ODropdownSeparator />
                      <ODropdownItem
                        :data-test="`alert-list-${row.name}-acknowledge`"
                        @select="acknowledgeRow(row)"
                      >
                        <template #icon-left>
                          <OIcon name="check" size="sm" />
                        </template>
                        {{ t("alerts.ack.acknowledge") }}
                      </ODropdownItem>
                    </template>
                    <template v-if="downtimesEnabled && !anomalyRowLocked(row)">
                      <ODropdownSeparator />
                      <RowMuteMenu
                        v-if="row.active_downtime"
                        :downtime="row.active_downtime"
                        :until-clear="isAlertScopedMute(row)"
                        :count-groups="isAlertScopedMute(row)"
                        :extend-test-prefix="`alert-list-${row.name}-extend`"
                        :end-test="`alert-list-${row.name}-end-mute`"
                        :muted-by-test="`alert-list-${row.name}-muted-by`"
                        @preset="(secs) => extendRow(row, { minutes: secs / 60 })"
                        @until-clear="extendRow(row, { untilClear: true })"
                        @until="openExtendUntil(row)"
                        @end="endRowMute(row)"
                      />
                      <MuteMenuItems
                        v-else
                        :data-test-prefix="`alert-list-${row.name}-mute`"
                        :until-clear="isAlertScopedMute(row)"
                        @preset="(secs) => muteRowFor(row, secs)"
                        @until-clear="muteRowUntilClear(row)"
                        @until="openRowMuteDialog(row)"
                      />
                    </template>
                    <ODropdownSeparator />
                    <ODropdownItem
                      :disabled="anomalyRowLocked(row)"
                      :focusable-unavailable="anomalyRowLocked(row)"
                      :description="anomalyRowLocked(row) ? anomalyLockedReason : undefined"
                      :data-test="`alert-list-${row.name}-delete-alert`"
                      variant="destructive"
                      shortcut-id="alertsRowDelete"
                      @select="showDeleteDialogFn({ row })"
                    >
                      <template #icon-left>
                        <OIcon
                          :class="anomalyRowLocked(row) ? 'lock-chip' : undefined"
                          :name="anomalyRowLocked(row) ? 'lock' : 'delete'"
                          size="sm"
                        />
                      </template>
                      {{ t("alerts.delete") }}
                    </ODropdownItem>
                    <ODropdownSeparator />
                    <ODropdownItem
                      :disabled="anomalyRowLocked(row)"
                      :focusable-unavailable="anomalyRowLocked(row)"
                      :description="anomalyRowLocked(row) ? anomalyLockedReason : undefined"
                      :data-test="`alert-list-${row.name}-export-alert`"
                      shortcut-id="alertsRowExport"
                      @select="exportAlert(row)"
                    >
                      <template #icon-left>
                        <OIcon
                          size="sm"
                          :class="anomalyRowLocked(row) ? 'lock-chip' : undefined"
                          :name="anomalyRowLocked(row) ? 'lock' : 'download'"
                        />
                      </template>
                      {{ t("common.export") }}
                    </ODropdownItem>
                    <ODropdownSeparator />
                    <!-- Anomaly Detection: Trigger Detection + Re-train -->
                    <template v-if="row.type === 'anomaly'">
                      <ODropdownItem
                        :disabled="anomalyLicenseLocked"
                        :focusable-unavailable="anomalyLicenseLocked"
                        :description="anomalyLicenseLocked ? anomalyLockedReason : undefined"
                        :data-test="`alert-list-${row.name}-trigger-detection`"
                        @select="triggerAlert(row)"
                      >
                        <template #icon-left>
                          <OIcon
                            size="sm"
                            :class="anomalyLicenseLocked ? 'lock-chip' : undefined"
                            :name="anomalyLicenseLocked ? 'lock' : 'sound-sampler'"
                          />
                        </template>
                        {{ t("alerts.triggerDetection") }}
                      </ODropdownItem>
                      <ODropdownItem
                        :disabled="anomalyLicenseLocked"
                        :focusable-unavailable="anomalyLicenseLocked"
                        :description="anomalyLicenseLocked ? anomalyLockedReason : undefined"
                        :data-test="`alert-list-${row.name}-retrain-anomaly`"
                        @select="retrainAnomaly(row)"
                      >
                        <template #icon-left>
                          <OIcon
                            size="sm"
                            :class="anomalyLicenseLocked ? 'lock-chip' : undefined"
                            :name="anomalyLicenseLocked ? 'lock' : 'replay'"
                          />
                        </template>
                        {{ t("alerts.retrain") }}
                      </ODropdownItem>
                    </template>
                    <!-- Regular alerts: Trigger Alert item -->
                    <ODropdownItem
                      v-else
                      :data-test="`alert-list-${row.name}-trigger-alert`"
                      @select="triggerAlert(row)"
                    >
                      <template #icon-left>
                        <OIcon size="sm" name="sound-sampler" />
                      </template>
                      {{ t("alerts.triggerAlert") }}
                    </ODropdownItem>
                  </ODropdown>
                </div>
              </template>

              <template #empty>
                <OEmptyState
                  v-if="statusErrorEmpty"
                  size="inline"
                  variant="warning"
                  icon="warning"
                  tone-icon
                  role="alert"
                  :title="t('alerts.statusUnavailableTitle')"
                  :description="t('alerts.statusUnavailableDescription')"
                  data-test="alert-list-empty-status-error"
                >
                  <template #actions>
                    <OButton
                      variant="primary"
                      size="sm"
                      icon-left="refresh"
                      :loading="fetching"
                      data-test="alert-list-empty-status-retry"
                      @click="retryAlerts"
                    >
                      {{ t("common.retry") }}
                    </OButton>
                    <OButton
                      v-if="stateFilters.length"
                      variant="outline"
                      size="sm"
                      icon-left="format-list-bulleted"
                      data-test="alert-list-empty-show-all"
                      @click="stateFilters = []"
                    >
                      {{ t("alerts.showAllAlerts") }}
                    </OButton>
                  </template>
                </OEmptyState>
                <OEmptyState
                  v-else-if="emptyFolderElsewhere"
                  size="block"
                  preset="no-alerts"
                  variant="neutral"
                  :title="t('alerts.noAlertsThisFolder')"
                  :description="
                    t(
                      stateFilters.length
                        ? 'alerts.noAlertsThisFolderDescription'
                        : 'alerts.noAlertsThisFolderAddDescription',
                    )
                  "
                >
                  <template #actions>
                    <OButton
                      v-if="stateFilters.length"
                      variant="outline"
                      size="md"
                      icon-left="format-list-bulleted"
                      data-test="alert-list-empty-show-all"
                      @click="stateFilters = []"
                    >
                      {{ t("alerts.showAllAlerts") }}
                    </OButton>
                    <OButton
                      variant="outline"
                      size="md"
                      icon-left="search"
                      data-test="alert-list-empty-search-all-folders"
                      @click="searchAcrossFolders = true"
                    >
                      {{ t("alerts.searchAllFoldersAction") }}
                    </OButton>
                    <OButton
                      v-if="!stateFilters.length && alertStarterRef?.aiReady"
                      variant="outline"
                      size="md"
                      icon-left="assistant-spark"
                      data-test="alert-list-empty-create-with-ai"
                      @click="alertStarterRef.askAssistant($event.currentTarget as HTMLElement)"
                    >
                      {{ t("alertStarter.shell.createWithAi") }}
                    </OButton>
                    <OButton
                      v-if="!stateFilters.length"
                      variant="outline"
                      size="md"
                      icon-left="add"
                      data-test="alert-list-empty-new-alert"
                      @click="startFromEmptyState"
                    >
                      {{ t("emptyState.noAlerts.action") }}
                    </OButton>
                  </template>
                </OEmptyState>
                <OEmptyState
                  v-else-if="noTemplatesEmpty"
                  size="hero"
                  preset="no-alert-templates"
                  :description="t('alerts.noTemplatesMsg')"
                  data-test="alert-list-create-template-text"
                  @action="routeTo('alertTemplates')"
                />
                <OEmptyState
                  v-else-if="noFiringCopy"
                  size="block"
                  preset="no-alerts"
                  variant="neutral"
                  illustration="check"
                  :title="t(noFiringCopy.title, noFiringCopy.params)"
                  :description="t(noFiringCopy.description, noFiringCopy.params)"
                  data-test="alert-list-empty-no-firing"
                >
                  <template #actions>
                    <OButton
                      variant="outline"
                      size="md"
                      icon-left="format-list-bulleted"
                      data-test="alert-list-empty-show-all"
                      @click="stateFilters = []"
                    >
                      {{ t("alerts.showAllAlerts") }}
                    </OButton>
                  </template>
                </OEmptyState>
                <OEmptyState
                  v-else
                  size="block"
                  preset="no-alerts"
                  :filtered="listFiltered"
                  @action="
                    (id) =>
                      id === 'clear-filters' &&
                      ((filterQuery = ''),
                      (searchQuery = ''),
                      (stateFilters = []),
                      (tagFilter = []),
                      (levelFilter = null))
                  "
                >
                  <template v-if="stateFilterEmptied" #actions>
                    <OButton
                      variant="outline"
                      size="md"
                      icon-left="format-list-bulleted"
                      data-test="alert-list-empty-show-all"
                      @click="stateFilters = []"
                    >
                      {{ t("alerts.showAllAlerts") }}
                    </OButton>
                  </template>
                  <!-- First run only: the filtered state keeps its single Clear filters action. -->
                  <template v-else-if="!listFiltered" #actions>
                    <OButton
                      v-if="showAlertLibrary"
                      variant="outline"
                      size="lg"
                      icon-left="menu-book"
                      data-test="alert-list-empty-alert-library"
                      @click="goToAlertLibrary"
                    >
                      {{ t("alerts.alertLibrary") }}
                    </OButton>
                    <OButton
                      v-if="alertStarterRef?.aiReady"
                      variant="outline"
                      size="lg"
                      icon-left="assistant-spark"
                      data-test="alert-list-empty-create-with-ai"
                      @click="alertStarterRef.askAssistant($event.currentTarget as HTMLElement)"
                    >
                      {{ t("alertStarter.shell.createWithAi") }}
                    </OButton>
                    <OButton
                      :variant="showAlertLibrary ? 'outline' : 'primary'"
                      size="lg"
                      icon-left="add"
                      data-test="alert-list-empty-new-alert"
                      @click="startFromEmptyState"
                    >
                      {{ t("emptyState.noAlerts.action") }}
                    </OButton>
                    <OButton
                      variant="outline"
                      size="lg"
                      icon-left="file-import"
                      data-test="alert-list-empty-import"
                      @click="importAlert"
                    >
                      {{ t("alerts.importAlert") }}
                    </OButton>
                  </template>
                  <template v-if="showSetupSteps" #extra>
                    <OStepper
                      :model-value="setupStep"
                      class="w-full max-w-xl"
                      data-test="alert-list-setup-steps"
                    >
                      <OStep :name="1" :title="t('alerts.setupSteps.template')" done />
                      <OStep
                        :name="2"
                        :title="t('alerts.setupSteps.destination')"
                        :done="destinations.length > 0"
                      >
                        <div class="flex flex-col items-center gap-2 pt-1">
                          <p class="text-text-secondary m-0 text-xs">
                            {{ t("alerts.alertSettings.noDestinationNote") }}
                          </p>
                          <OButton
                            variant="outline"
                            size="sm"
                            icon-left="add"
                            data-test="alert-list-setup-new-destination"
                            @click="routeTo('alertDestinations')"
                          >
                            {{ t("alert_destinations.add") }}
                          </OButton>
                        </div>
                      </OStep>
                      <OStep :name="3" :title="t('alerts.setupSteps.alert')" />
                    </OStepper>
                  </template>
                </OEmptyState>
              </template>

              <template
                v-if="(statusUnavailable || listLoadFailed) && !statusErrorEmpty"
                #footer-note
              >
                <span
                  class="text-status-warning-text inline-flex flex-wrap items-center gap-x-2"
                  role="alert"
                  data-test="alert-list-status-unavailable"
                >
                  <OIcon name="warning" size="xs" />
                  {{ t("alerts.statusUnavailableTitle") }}
                  <OButton
                    variant="ghost-warning"
                    size="xs"
                    :loading="fetching"
                    data-test="alert-list-status-unavailable-retry"
                    @click="retryAlerts"
                  >
                    {{ t("common.retry") }}
                  </OButton>
                </span>
              </template>

              <template #selection-actions>
                <OButton
                  data-test="alert-list-move-across-folders-btn"
                  variant="outline"
                  size="sm"
                  icon-left="drive-file-move"
                  focusable-unavailable
                  :disabled="bulkWriteBusy"
                  @click="moveMultipleAlerts"
                  >{{ t("common.move") }}</OButton
                >
                <OButton
                  data-test="alert-list-export-alerts-btn"
                  variant="outline"
                  size="sm"
                  icon-left="download"
                  focusable-unavailable
                  :disabled="bulkWriteBusy"
                  @click="multipleExportAlert"
                  >{{ t("common.export") }}</OButton
                >
                <OButton
                  data-test="alert-list-pause-alerts-btn"
                  variant="outline"
                  size="sm"
                  icon-left="pause"
                  focusable-unavailable
                  :disabled="bulkWriteBusy && bulkToggleBusy !== 'pause'"
                  :loading="bulkToggleBusy === 'pause'"
                  @click="bulkToggleAlerts('pause')"
                  >{{ t("alerts.pause") }}</OButton
                >
                <OButton
                  data-test="alert-list-unpause-alerts-btn"
                  variant="outline"
                  size="sm"
                  icon-left="play-arrow"
                  focusable-unavailable
                  :disabled="bulkWriteBusy && bulkToggleBusy !== 'resume'"
                  :loading="bulkToggleBusy === 'resume'"
                  @click="bulkToggleAlerts('resume')"
                  >{{ t("alerts.resume") }}</OButton
                >
                <span
                  v-if="downtimesEnabled"
                  class="contents"
                  @pointerdown.capture="swallowWhileBulkBusy"
                  @keydown.capture="swallowWhileBulkBusy"
                >
                  <ODropdown side="top">
                    <template #trigger>
                      <OButton
                        variant="outline"
                        size="sm"
                        icon-left="notifications-paused"
                        data-test="alert-list-mute-alerts-btn"
                        focusable-unavailable
                        :disabled="bulkWriteBusy"
                      >
                        {{ t("alerts.downtimes.mute.bulk") }}
                      </OButton>
                    </template>
                    <MuteMenuItems
                      data-test-prefix="alert-list-bulk-mute"
                      :until-clear="!!bulkMuteAlert"
                      @preset="(secs) => muteAndRefresh(selectedAlerts, secs)"
                      @until-clear="bulkMuteAlert && muteRowUntilClear(bulkMuteAlert)"
                      @until="openBulkMuteDialog"
                    />
                  </ODropdown>
                </span>
                <OButton
                  data-test="alert-list-delete-alerts-btn"
                  variant="outline-destructive"
                  size="sm"
                  icon-left="delete"
                  focusable-unavailable
                  :disabled="bulkWriteBusy && !bulkDeleteLoading"
                  :loading="bulkDeleteLoading"
                  @click="openBulkDeleteDialog"
                  >{{ t("common.delete") }}</OButton
                >
              </template>
            </OTable>
          </div>
        </div>
      </div>
    </OPageLayout>
    <template v-else-if="showAddAlertDialog && !showImportAlertDialog">
      <AddAlert
        :key="editorKey"
        v-model="formData"
        :isUpdated="isUpdated"
        :destinations="destinations"
        :templates="templates"
        :folderId="isUpdated && editFolderId ? editFolderId : activeFolderId"
        @update:list="refreshList"
        @cancel:hideform="hideForm"
        @refresh:destinations="refreshDestination"
        @refresh:templates="refreshTemplates"
      />
    </template>
    <template v-else>
      <ImportAlert
        :destinations="destinations"
        :templates="templates"
        :alerts="store?.state?.organizationData?.allAlertsListByFolderId[activeFolderId]"
        :folderId="activeFolderId"
        @update:alerts="refreshImportedAlerts"
        @update:destinations="refreshDestination"
        @update:templates="getTemplates"
      />
    </template>

    <ConfirmDialog
      :title="t('alerts.deleteAlertTitle')"
      message-keypath="alerts.deleteAlertMessage"
      :message-name="selectedDelete?.name"
      :warning-message="alertAutoResolve.deleteWarning(selectedDelete)"
      ok-variant="destructive"
      @update:ok="deleteAlertByAlertId"
      @update:cancel="confirmDelete = false"
      v-model="confirmDelete"
    />

    <ConfirmDialog
      :title="t('alerts.deleteAlertsTitle')"
      :message="t('alerts.confirmDeleteAlerts', { count: selectedAlerts.length })"
      ok-variant="destructive"
      @update:ok="bulkDeleteAlerts"
      @update:cancel="confirmBulkDelete = false"
      v-model="confirmBulkDelete"
    />

    <CompositeReferencesDrawer
      v-if="referenceConflictCode"
      :open="referenceDrawerOpen"
      :show-trigger="false"
      :references="referenceRows"
      :hidden-reference-count="hiddenReferenceCount"
      :conflict-code="referenceConflictCode"
      @update:open="referenceDrawerOpen = $event"
      @navigate="navigateToReference"
    />

    <AlertAutoResolveDrawer
      v-if="alertAutoResolve.drawer"
      v-bind="alertAutoResolve.drawer"
      @update:open="alertAutoResolve.setOpen"
    />

    <template>
      <ODialog
        data-test="alert-list-form-dialog"
        v-model:open="showForm"
        persistent
        size="sm"
        :title="t('alerts.cloneTitle')"
        :secondary-button-label="t('alerts.cancel')"
        :primary-button-label="t('alerts.save')"
        :primary-button-disabled="
          isSubmitting || isCloneSourceLoading || !toBeCloneAlertName.trim()
        "
        @click:secondary="showForm = false"
        @click:primary="submitForm"
      >
        <div class="flex flex-col gap-4">
          <OInput
            data-test="to-be-clone-alert-name"
            v-model="toBeCloneAlertName"
            :label="t('alerts.alertName')"
          />
          <template v-if="!toBeClonedIsComposite">
            <OSelect
              data-test="to-be-clone-stream-type"
              v-model="toBeClonestreamType"
              :label="t('alerts.streamType')"
              :options="streamTypes"
              @update:model-value="updateStreams()"
            />
            <OSelect
              data-test="to-be-clone-stream-name"
              v-model="toBeClonestreamName"
              :disabled="!toBeClonestreamType"
              :label="t('alerts.stream_name')"
              :options="indexOptions"
              searchable
              @update:model-value="updateStreamName"
            />
          </template>
          <SelectFolderDropDown
            :type="'alerts'"
            @folder-selected="updateFolderIdToBeCloned"
            :activeFolderId="folderIdToBeCloned"
          />
          <p
            v-if="alertAutoResolve.savedFor(toBeClonedID).length"
            class="text-text-secondary m-0 text-xs"
            data-test="to-be-clone-autoresolve-note"
          >
            {{ t("alerts.autoresolve.cloneNote") }}
          </p>
        </div>
      </ODialog>
      <MoveAcrossFolders
        v-model:open="showMoveAlertDialog"
        :activeFolderId="activeFolderToMove"
        :moduleId="selectedAlertToMove"
        :anomalyConfigIds="selectedAnomalyConfigsToMove"
        type="alerts"
        @updated="updateAcrossFolders"
        data-test="dashboard-move-to-another-folder-dialog"
      />
    </template>
    <QuickMuteDialog
      v-if="downtimesEnabled"
      v-model:open="muteDialogOpen"
      :selection="muteSelection"
      :alert="muteAlertContext"
      @muted="refreshAlerts"
    />
    <AlertMuteUntilDialog
      v-if="downtimesEnabled"
      v-model:open="extendUntilOpen"
      :target="extendUntilRow ? rowActionTarget(extendUntilRow) : null"
      :downtime="extendUntilRow ? rowMuteRef(extendUntilRow) : null"
      @done="refreshAlerts"
      @settled="refreshAlerts"
    />
    <ExtendDowntimeDialog
      v-if="downtimesEnabled"
      v-model:open="downtimeRowActions.extendUntilOpen.value"
      :downtime="downtimeRowActions.extendUntilRow.value"
      :submit="downtimeRowActions.extendUntil"
      @settled="refreshAlerts"
    />
    <ExportResourceDialog
      v-model:open="showExportDialog"
      :items="alertsJsonExport"
      :terraform="alertsTerraform"
      :title="
        t('alerts.exportDialogTitle', { count: alertsToExport.length }, alertsToExport.length)
      "
      :sub-title="t('alerts.exportDialogSubtitle')"
      file-prefix="alerts"
      data-test="alert-export-dialog"
      @download="onExportDownloaded"
    />
  </div>
</template>

<script lang="ts">
import { alertDetailQuery } from "@/services/alerts.queries";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import { alertBuild } from "@/components/alerts/alertDoors";
import { alertsListQuery } from "@/services/alerts.queries";
import { fetchAlertRead } from "@/services/alerts.readFence";
import { alertKeys } from "@/services/alerts.querykeys";
import { anomalyKeys } from "@/services/anomaly_detection.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import {
  cloneAnomalyAlertMutation,
  retrainAnomalyMutation,
  toggleAlertStateMutation,
  toggleAnomalyAlertStateMutation,
} from "@/services/alerts.queries";
import { hashKey, useMutation } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import { destinationsQuery } from "@/services/alert_destination.queries";
import {
  defineComponent,
  ref,
  onBeforeMount,
  onActivated,
  onBeforeUnmount,
  watch,
  defineAsyncComponent,
  onMounted,
  computed,
  reactive,
  nextTick,
  toRaw,
} from "vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import type { Ref } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import useStreams from "@/composables/useStreams";

import {
  convertUnixToDateFormat as convertUnixToFormat,
  formatTimestampInTimezoneOrLocal,
} from "@/utils/date";
import { realtimeRunChip, runClock } from "@/utils/alerts/recentRuns";
import { useViewerTimezone } from "@/composables/downtimes/useViewerTimezone";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import {
  isErrorOutcome,
  isFiringOutcome,
  isNotifyFailedOutcome,
  outcomeLabel,
  shouldShowRunOutcome,
} from "@/utils/alerts/runOutcome";
import {
  ackCanChange,
  alertOperationalState,
  alertRailState,
  isFiringListRow,
  type AlertRailState,
} from "@/utils/alerts/firingAlerts";
import { debounce } from "lodash-es";
import alertsService from "@/services/alerts";
import { oncallTeamsQuery } from "@/services/oncall.queries";
import {
  isSloAlert,
  isUnplaceableSloAlert,
  sloAlertEditRoute,
  sloDetailRoute,
  sloIdOf,
} from "@/utils/alerts/sloAlertRouting";
import sloService from "@/services/slos";
import { templatesQuery } from "@/services/alert_templates.queries";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OStepper from "@/lib/navigation/Stepper/OStepper.vue";
import OStep from "@/lib/navigation/Stepper/OStep.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import analytics from "@/services/product_analytics";
import config from "@/aws-exports";
import ImportAlert from "@/components/alerts/ImportAlert.vue";
import { getImageURL, getUUID, verifyOrganizationStatus } from "@/utils/zincutils";
import { copyToClipboard } from "@/utils/clipboard";
import { useReo } from "@/services/reodotdev_analytics";
import type { Alert } from "@/ts/interfaces/index";
import type { OnCallTeam } from "@/ts/interfaces/oncall";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import FolderList from "../common/sidebar/FolderList.vue";

import MoveAcrossFolders from "../common/sidebar/MoveAcrossFolders.vue";
import MutedChip from "./downtimes/MutedChip.vue";
import LeaseChip from "./LeaseChip.vue";
import AckChip from "./AckChip.vue";
import AlertAutoResolveDrawer from "./AlertAutoResolveDrawer.vue";
import AlertListAutoResolveAction from "./AlertListAutoResolveAction.vue";
import AlertListAutoResolveChip from "./AlertListAutoResolveChip.vue";
import { useAlertListAutoResolve } from "./useAlertListAutoResolve";
import AlertMuteUntilDialog from "./AlertMuteUntilDialog.vue";
import {
  useAlertActions,
  type AlertActionTarget,
  type AlertMuteRef,
} from "@/composables/alerts/useAlertActions";
import type { AlertMuteEnd, QuickMuteAlertContext } from "@/utils/downtimes/quickMute";
import MuteMenuItems from "./downtimes/MuteMenuItems.vue";
import RowMuteMenu from "./downtimes/RowMuteMenu.vue";
import ExtendDowntimeDialog from "./downtimes/ExtendDowntimeDialog.vue";
import QuickMuteDialog from "./downtimes/QuickMuteDialog.vue";
import { useRowMute } from "@/composables/downtimes/useRowMute";
import { useDowntimeRowActions } from "@/composables/downtimes/useDowntimeRowActions";
import { downtimeLink } from "@/utils/downtimes/link";
import type { MuteActionResult } from "@/utils/downtimes/muteResult";
import { invalidateDependencyGraphCache } from "@/composables/alerts/useDependencyGraph";
import useBreakpoint from "@/composables/useBreakpoint";
import { useListViewState } from "@/composables/useListViewState";
import SelectFolderDropDown from "../common/sidebar/SelectFolderDropDown.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import AccessGatedButton from "@/components/access/AccessGatedButton.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { useAlertRcaFollow } from "@/components/alerts/rca/useAlertRcaFollow";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import FitItems from "@/components/common/FitItems.vue";
import { activates } from "@/lib/core/Button/activation";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import IacRegistryLinks from "@/components/common/IacRegistryLinks.vue";
import AlertSectionTabs from "@/components/alerts/AlertSectionTabs.vue";
import CompositeReferencesDrawer from "@/components/alerts/composite/CompositeReferencesDrawer.vue";
import ExportResourceDialog from "@/components/common/ExportResourceDialog.vue";
import { alertsToTerraform } from "@/utils/alerts/alertTerraform";
import type { CompositeAlertReference } from "@/ts/interfaces/alert";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { forbiddenState, type ForbiddenState } from "@/utils/featureGate";
import { gatedCreateReason } from "@/components/access/gatedCreateReason";
import { clearForbiddenReads } from "@/utils/forbiddenReads";
import { isAuthzOutageError } from "@/utils/authzOutage";
import { useFeatureLock, useLicenseLock } from "@/composables/useFeatureLock";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import { announcePolite } from "@/lib/feedback/RegionStatus/announcer";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { COL } from "@/lib/core/Table/OTable.types";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { isAnomalyDataReadinessStatus } from "@/components/anomaly_detection/steps/AnomalyDetectionConfig.schema";
import { deleteEditorDraftsFor } from "@/utils/drafts/editorDraftStore";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import AlertStarter from "@/components/alerts/starter/AlertStarter.vue";
import {
  justAddedAlerts,
  takeJustAdded,
  type JustAddedAlerts,
} from "@/utils/alerts/justAddedAlerts";
import { matchesAnyKey, readFilterKeys, toggleFilterKey } from "@/utils/filterKeys";
import { ALERT_LIST_ALL_FOLDERS, ALERT_LIST_ALL_STATES } from "@/utils/alerts/alertListLink";
import { ALERT_LIST_SAVED_NEW, savedAlertId } from "@/utils/alerts/alertListLanding";
import {
  ALERT_DRAFT_KIND,
  ANOMALY_DRAFT_VARIANT,
  dropDraftOfMissingAlert,
  findDeletedAlertIds,
  isNotFoundError,
  type AlertSavedOptions,
} from "@/utils/alerts/alertEditorDraft";
import { useAssistantPanelWidth } from "@/composables/assistant/pure";
import { useAiDashboardEvents, type AiDashboardEvent } from "@/composables/useAiDashboardEvents";

// The toolbar turns icon-only once the list beside a pinned assistant is narrower than this.
const COMPACT_TOOLBAR_MAIN_REM = 68;

// import alertList from "./alerts";

const ALERT_STATE_KEYS = [
  "active",
  "paused",
  "failed",
  "firing",
  "acknowledged",
  "recent",
  "error",
  "notify_failed",
] as const;
const ALERT_LEVEL_FILTERS = ["critical", "warning"] as const;
// Long enough to find a row after the panel closes and the list reloads.
const JUST_ADDED_MARK_MS = 4000;
// Tiles counted from run state, which the server omits when `status_unavailable` is set.
const LIVE_STATE_KEYS: readonly AlertStateKey[] = [
  "firing",
  "acknowledged",
  "error",
  "notify_failed",
];

type AlertRowRef = { alert_id?: unknown; folder_name?: { id?: unknown } };
type AlertStateKey = (typeof ALERT_STATE_KEYS)[number];
type AlertLevelFilter = (typeof ALERT_LEVEL_FILTERS)[number];

const isAlertStateKey = (key: string): key is AlertStateKey =>
  (ALERT_STATE_KEYS as readonly string[]).includes(key);

// An unknown or repeated query value is ignored rather than guessed at.
function parseQueryChoice<T extends string>(value: unknown, choices: readonly T[]): T | null {
  return typeof value === "string" && (choices as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

// Natural and case-insensitive, so alert_2 sorts before alert_10.
const alertNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const compareAlertNames = (a: any, b: any): number =>
  alertNameCollator.compare(String(a?.name ?? ""), String(b?.name ?? ""));

export default defineComponent({
  name: "AlertList",
  components: {
    MutedChip,
    LeaseChip,
    AckChip,
    AlertAutoResolveDrawer,
    AlertListAutoResolveAction,
    AlertListAutoResolveChip,
    AlertMuteUntilDialog,
    MuteMenuItems,
    RowMuteMenu,
    ExtendDowntimeDialog,
    QuickMuteDialog,
    OPageLayout,
    AddAlert: defineAsyncComponent(() => import("@/components/alerts/AddAlert.vue")),
    EditorDraftDot,
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    AlertStarter,
    OEmptyState,
    OStepper,
    OStep,
    ConfirmDialog,
    ImportAlert,
    FolderList,
    MoveAcrossFolders,
    OToggleGroup,
    OToggleGroupItem,
    OInput,
    OTooltip,
    SelectFolderDropDown,
    OButton,
    AccessGatedButton,
    ORefreshButton,
    OIcon,
    ODialog,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    OSelect,
    OTable,
    OTimeCell,
    OUserCell,
    OTag,
    OTruncatedText,
    FitItems,
    OStatStrip,
    CompositeReferencesDrawer,
    ExportResourceDialog,
    IacRegistryLinks,
    AlertSectionTabs,
  },
  emits: ["update:changeRecordPerPage", "update:maxRecordToReturn"],
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();

    const alertDoor = (row: Record<string, any>, verb: "explain" | "troubleshoot") => ({
      verb,
      entryKind: "object_verb" as const,
      boundOrg: loadedOrg.value,
      objectKind: "alert" as const,
      label: t(
        verb === "explain" ? "assistant.entry.explainAlert" : "assistant.entry.troubleshootAlert",
      ),
      tooltip: t(
        verb === "explain"
          ? "assistant.entry.tooltip.explainAlert"
          : "assistant.entry.tooltip.troubleshootAlert",
      ),
      dataTest:
        verb === "explain"
          ? ("ai-entry-alert-explain" as const)
          : ("ai-entry-alert-troubleshoot" as const),
      build: alertBuild(() => ({ ...row, id: row.alert_id ?? row.id }), verb, store.state),
    });
    const alertRca = useAlertRcaFollow(() => store.state.selectedOrganization?.identifier ?? "");
    const { lgUp } = useBreakpoint();

    // On-call is separately gated, so the column and its lookup vanish with it
    // rather than showing a header nothing can ever fill.
    const oncallEnabled = computed(() => store.state.zoConfig?.oncall_enabled === true);
    const { downtimesEnabled, muteDialogOpen, muteSelection, muteRows, openMuteDialog } =
      useRowMute<any>(
        (row) => (row.type === "anomaly" ? "anomaly_detections" : "alerts"),
        (row) => String(row.type === "anomaly" ? row.anomaly_id : row.alert_id),
      );
    const oncallTeams = ref<OnCallTeam[]>([]);

    /// The alert stores a team id; a woken engineer needs the name. Falls back
    /// to the id when the team list could not be read, because an opaque id is
    /// still better than an empty cell that reads as "routed from rules".
    const oncallTeamName = (teamId: string): I18nText =>
      raw(oncallTeams.value.find((team) => team.id === teamId)?.name ?? teamId);

    async function fetchOnCallTeams() {
      if (!oncallEnabled.value) return;
      try {
        oncallTeams.value = await queryClient.fetchQuery(
          oncallTeamsQuery(store.state.selectedOrganization.identifier),
        );
      } catch {
        oncallTeams.value = [];
      }
    }
    const router = useRouter();
    const { track } = useReo();
    const formData: Ref<Alert | {}> = ref({});
    const toBeClonedAlert: Ref<any> = ref(null);
    // Save waits on this: an alert cloned before it loads is posted without destinations or conditions.
    const isCloneSourceLoading = ref(false);
    let cloneSourceRequest = 0;
    // Flag to skip clearing search state on the first folder emission after mount.
    // When returning from add/edit screens, the FolderList emits the active folder
    // which would normally clear restored search filters. This flag prevents that.
    const savedAlertListFilters = useListViewState("alerts", {
      searchQuery: "",
      filterQuery: "",
      searchAcrossFolders: false,
      sortBy: "",
      sortOrder: "asc" as "asc" | "desc",
      perPage: 20,
      currentPage: 1,
    });
    const isRestoringState = ref(
      !!savedAlertListFilters.searchQuery ||
        !!savedAlertListFilters.filterQuery ||
        !!savedAlertListFilters.searchAcrossFolders,
    );
    const showAddAlertDialog: any = ref(false);
    const selectedDelete: any = ref(null);
    const alertDrafts = useEditorDraftIds(ALERT_DRAFT_KIND);
    const dropAlertDrafts = (alertIds: string[]) => {
      const org = String(store.state.selectedOrganization?.identifier ?? "");
      alertIds.forEach((entityId) =>
        deleteEditorDraftsFor({ kind: ALERT_DRAFT_KIND, org, entityId }),
      );
    };
    const isUpdated: any = ref(false);
    /**
     * Render a multi-alert group count, marking it as a lower bound when the
     * evaluation could not prove exactness (§5.4).
     *
     * The `≥` is not decoration: past the M-6 cap, or when the whole fetch page
     * was still firing, the stored number is the most the evaluation could see,
     * not the real total. Printing it bare would understate an incident.
     */
    const formatGroupCount = (count: number, isLowerBound?: boolean) =>
      isLowerBound ? `≥${count}` : String(count);

    const confirmDelete = ref<boolean>(false);
    const splitterModel = ref(200);
    const showForm = ref(false);
    const indexOptions = ref([]);
    const schemaList = ref([]);
    const streams: any = ref({});
    const isFetchingStreams = ref(false);
    // Start in the loading state so the table shows the skeleton on first
    // render instead of briefly flashing the empty state before the fetch.
    const loading = ref(true);
    // A request in flight while rows stay on screen — the refresh button's
    // spinner. `loading` is the skeleton, which only a cold read wants.
    const fetching = ref(false);
    // A user refresh, which keeps the rows dimmed rather than painting the cache over them.
    const refreshing = ref(false);
    const lastUpdatedAt = ref<number | null>(null);
    const forbidden = ref<ForbiddenState>(false);
    // The folder list is the page's top-level read: one refused folder must not lock New and Import for a role that can create elsewhere.
    const foldersForbidden = ref<ForbiddenState>(false);
    // The server could not read run state, so blank live fields are unknown, not quiet.
    const statusUnavailable = ref(false);
    // The current scope's read failed: its rows and counts are unknown, so nothing may claim it is quiet.
    const listLoadFailed = ref(false);
    const oTableRef: any = ref(null);
    // A save hands its alert here (`?saved=` from the route editor); the list opens on that row's page.
    const pendingLanding = ref<string | null>(
      typeof router.currentRoute.value.query.saved === "string"
        ? router.currentRoute.value.query.saved
        : null,
    );
    const landedRowIndex = ref<number | null>(null);
    // The table's own progress line is the region's one loader while it keeps rows, so the refresh button keeps its age.
    const tableKeepsRows = computed(() => !!oTableRef.value?.keepingRows);
    // The first real load lands after mount and races TanStack's own auto-reset-on-data-change, which resolves through its own deferred microtask queue — setTimeout(0) runs strictly after that queue drains, so the restored page reliably wins.
    watch(
      loading,
      (isLoading) => {
        if (isLoading) return;
        setTimeout(() => {
          oTableRef.value?.restorePage?.(currentPage.value);
        }, 0);
      },
      { once: true },
    );
    const isSubmitting = ref(false);

    // Compact toolbar: icon-only buttons when AI sidebar is open at narrow widths
    // Pinned beside the list, the panel takes width; measure `<main>`, not the window.
    const { panelWidthRem, mainWidthPx } = useAssistantPanelWidth();
    const isCompactToolbar = computed(
      () => panelWidthRem.value > 0 && mainWidthPx.value / 16 <= COMPACT_TOOLBAR_MAIN_REM,
    );

    const showImportAlertDialog = ref(false);
    const showHistoryDrawer = ref(false);
    const selectedHistoryAlertId = ref("");
    const selectedHistoryAlertName = ref("");
    const referenceDrawerOpen = ref(false);
    const referenceAlertId = ref("");
    const referenceRows = ref<CompositeAlertReference[]>([]);
    const hiddenReferenceCount = ref(0);
    const referenceConflictCode = ref<string | undefined>();

    const navigateToReference = (reference: CompositeAlertReference) => {
      referenceDrawerOpen.value = false;
      router.push({
        name: "alertDetail",
        params: { alert_id: reference.alert_id },
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          folder: reference.folder_id || "default",
        },
      });
    };

    const handleReferenceOpen = async (open: boolean, row: any) => {
      referenceAlertId.value = row.alert_id;
      referenceDrawerOpen.value = open;
      referenceConflictCode.value = undefined;
      hiddenReferenceCount.value = 0;
      if (!open) return;
      try {
        const response = await alertsService.getCompositeReferences(
          store.state.selectedOrganization.identifier,
          row.alert_id,
        );
        referenceRows.value = response.data.references ?? [];
      } catch {
        referenceRows.value = [];
      }
    };

    const openReferenceConflict = (failure: any) => {
      referenceAlertId.value = failure.alert_id;
      referenceRows.value = failure.references ?? [];
      hiddenReferenceCount.value = failure.hidden_reference_count ?? 0;
      referenceConflictCode.value = "child_referenced";
      referenceDrawerOpen.value = true;
    };

    const { getStreams } = useStreams(t);

    const toBeCloneAlertName = ref("");
    const toBeClonedID = ref("");
    const toBeClonedIsAnomaly = ref(false);
    const toBeClonedIsComposite = ref(false);
    const toBeClonestreamType = ref("");
    const toBeClonestreamName = ref("");
    const streamTypes = ref(["logs", "metrics", "traces"]);
    const streamNames: Ref<string[]> = ref([]);
    const alertStateLoadingMap: Ref<{ [key: string]: boolean }> = ref({});
    const folders = ref([
      {
        name: "folder1",
      },
      {
        name: "folder2",
      },
    ]);
    const activeFolderId = ref<any>(router.currentRoute.value.query.folder ?? "default");
    // An alert found by a search across folders lives in its own folder, not the open tab's.
    const editFolderId = ref("");
    // Add and edit share the form, which reads its alert only on mount.
    const editorKey = computed(() =>
      isUpdated.value ? String((formData.value as { id?: string } | undefined)?.id ?? "") : "new",
    );
    const showMoveAlertDialog = ref(false);
    // Clicking a row opens the alert's own status page. It replaced a side
    // drawer: a multi-alert's per-group table, group history and cap banner
    // do not fit a panel, and a routed page is linkable and back-navigable.
    const triggerExpand = (row: any) => {
      if (!row?.alert_id) return;
      router.push({
        name: "alertDetail",
        params: { alert_id: row.alert_id },
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          // The row's own folder: a cross-folder search lists alerts of other folders.
          folder: row.folder_name?.id,
          tab: activeTab.value,
        },
      });
    };

    onMounted(() => {
      void fetchOnCallTeams();
    });

    // Anomaly detection needs BOTH an entitled build (backend compiled with
    // the feature AND a frontend that shows it: the frontend build flag alone
    // is not sufficient — an enterprise UI can be pointed at an OSS backend)
    // AND the runtime toggle the backend also exposes
    // (O2_ANOMALY_DETECTION_DISABLED, surfaced as anomaly_detection_enabled).
    // Only the entitlement half is a lockable upsell; an entitled build whose
    // admin has turned the runtime toggle off still never sees the tab at all
    // — same reasoning as RBAC's own enabled/disabled split.
    const anomalyDetectionEntitled = computed(
      () => store.state.zoConfig.build_type !== "opensource" && config.isEnterprise === "true",
    );
    const { locked: anomalyLicenseLocked, lockedReason: anomalyLockedReason } =
      useLicenseLock("anomaly_detection");
    const anomalyEditionAccess = useLockedAffordance("anomalyDetection");
    const anomalyDetectionTabVisible = computed(
      () =>
        anomalyEditionAccess.value.visible &&
        (!anomalyDetectionEntitled.value ||
          store.state.zoConfig.anomaly_detection_enabled === true ||
          anomalyLicenseLocked.value),
    );
    const isAnomalyDetectionEnabled = computed(
      () =>
        anomalyDetectionEntitled.value && store.state.zoConfig.anomaly_detection_enabled === true,
    );
    const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();

    // Initialize activeTab from URL query parameter, default to "all".
    // Prevent forcing anomalyDetection tab when the feature is not available.
    const rawTab = (router.currentRoute.value.query.tab as string) || "all";
    const activeTab = ref(
      rawTab === "anomalyDetection" &&
        !isAnomalyDetectionEnabled.value &&
        !anomalyLicenseLocked.value
        ? "all"
        : rawTab,
    );

    const filteredResults: Ref<any[]> = ref([]);
    // The Add button opens a new anomaly detection on the anomaly tab, which drafts in its own slot.
    const hasNewDraft = computed(() =>
      activeTab.value === "anomalyDetection"
        ? alertDrafts.hasNewVariant(ANOMALY_DRAFT_VARIANT)
        : alertDrafts.hasNew,
    );
    // The date belongs to the draft this tab's Add button opens.
    const newDraftSavedAt = computed(() =>
      activeTab.value === "anomalyDetection"
        ? alertDrafts.savedAtVariant(ANOMALY_DRAFT_VARIANT)
        : alertDrafts.savedAt(null),
    );
    const anomalyTabLicenseLocked = computed(
      () => activeTab.value === "anomalyDetection" && anomalyLicenseLocked.value,
    );

    // ── "Calm Signal" table helpers ─────────────────────────────────────────
    // Keyed on firing time, not run time; raw µs keeps it timezone-independent.
    const RECENT_TRIGGER_MS = 15 * 60 * 1000; // "hot" — fired in the last 15 min
    const RECENT_TRIGGER_DAY_MS = 24 * 60 * 60 * 1000; // "warm" — within a day
    const triggerAgeMs = (rawMicros: unknown): number | null => {
      const n = Number(rawMicros);
      if (!rawMicros || !Number.isFinite(n) || n <= 0) return null;
      return Date.now() - n / 1000; // microseconds → milliseconds
    };
    const recencyLevel = (rawMicros: unknown): "hot" | "warm" | "cold" | "none" => {
      const age = triggerAgeMs(rawMicros);
      if (age === null) return "none";
      if (age <= RECENT_TRIGGER_MS) return "hot";
      if (age <= RECENT_TRIGGER_DAY_MS) return "warm";
      return "cold";
    };

    // ── SLO alerts in this list (Feature 5, Phase 2) ────────────────────────
    // An SLO alert watches no stream and runs no query, so without this branch
    // its row says nothing at all about what it is for. It names its SLO
    // instead, and links there — which is also where it is edited (D1).

    const isSloRow = (row: any): boolean => isSloAlert(row);
    const rowAnomalyLocked = (row: any): boolean =>
      anomalyLicenseLocked.value && (row?.type === "anomaly" || isSloRow(row));
    // Every action on an anomaly row calls the anomaly detection API; SLO alerts only edit through it.
    const anomalyRowLocked = (row: any): boolean =>
      anomalyLicenseLocked.value && row?.type === "anomaly";
    const alertAutoResolve = useAlertListAutoResolve(rowAnomalyLocked, anomalyLockedReason);

    /** id -> name for every SLO in the org. `list_slos` is unpaginated and
     *  folder-agnostic when asked without a folder, so ONE call resolves every
     *  row — an alert may well sit in a different folder from its SLO. */
    const sloNamesById = ref<Record<string, string>>({});
    // Two flags, not one: the row set is reassigned on every folder switch,
    // cache hit and refresh, so a SUCCESSFUL lookup must not repeat — but a
    // FAILED one must, or a single transient 5xx leaves every SLO row showing a
    // raw KSUID for the rest of the visit, with Refresh unable to fix it.
    let sloNamesInFlight = false;
    let sloNamesLoaded = false;

    const ensureSloNames = (rows: any[]): void => {
      if (sloNamesInFlight || sloNamesLoaded || anomalyLicenseLocked.value) return;
      if (!rows?.some((row: any) => isSloRow(row))) return;
      // The org can legitimately be unset on the very first tick; throwing here
      // would surface as an unhandled error inside a watcher, from a lookup
      // nobody asked for.
      const org = store.state.selectedOrganization?.identifier;
      if (!org) return;
      sloNamesInFlight = true;
      sloService
        .list(org)
        .then((res: any) => {
          const names: Record<string, string> = {};
          for (const slo of res?.data?.list ?? []) {
            if (slo?.id && slo?.name) names[slo.id] = slo.name;
          }
          sloNamesById.value = names;
          sloNamesLoaded = true;
        })
        .catch(() => {
          // Swallowed, and deliberately NOT marked loaded: an unresolved name
          // degrades to the raw id, which still answers "which SLO?", and the
          // next refresh gets to try again. A toast here would fire on a page
          // the user did not ask anything of.
        })
        .finally(() => {
          sloNamesInFlight = false;
        });
    };

    /** Never blank. The name if known, else the raw id — the only thing that
     *  makes an unresolvable row diagnosable. */
    const sloLabel = (row: any): string => sloNamesById.value[row?.slo_id] || row?.slo_id || "--";

    const goToSlo = (row: any) => {
      if (!row?.slo_id) return;
      router.push(sloDetailRoute(row.slo_id, store.state.selectedOrganization?.identifier));
    };

    // ── Last run outcome (Part IV) ─────────────────────────────────────────
    // A disabled alert freezes its last outcome, so the badge is suppressed
    // unless the alert is actually running — otherwise a paused alert would
    // advertise "Firing" indefinitely.
    const showRunOutcome = (row: any): boolean =>
      shouldShowRunOutcome(row?.enabled, row?.last_outcome);
    const viewerZone = useViewerTimezone();
    const realtimeChipOf = (row: { last_satisfied_at_raw?: number | null }) =>
      realtimeRunChip(t, row.last_satisfied_at_raw, (ms) =>
        runClock(ms, viewerZone.value, Date.now()),
      );

    // A firing that an active downtime keeps quiet: the state stays Firing, only the badge goes quiet.
    const isMutedFiring = (row: { active_downtime?: unknown; last_outcome?: unknown }): boolean =>
      !!row.active_downtime && isFiringOutcome(row.last_outcome);

    // The list's ack exists only while it is in force, so it needs no firing check of its own.
    const isAckedFiring = (row: any): boolean => isFiringListRow(row) && !!row?.ack;

    // Never present the outcome as live state: it is the result of the LAST
    // evaluation, so it is always qualified with when that ran.
    const runOutcomeTooltip = (row: any) => {
      const at = row?.last_outcome_at
        ? formatTimestampInTimezoneOrLocal(
            row.last_outcome_at,
            "YYYY-MM-DD HH:mm:ss",
            store.state.timezone,
          )
        : null;
      // Pass every label: outcomeLabel's own defaults are English.
      const label = outcomeLabel(
        row?.last_outcome,
        t("alerts.historyTimeline.firing"),
        t("alerts.historyTimeline.ok"),
        t("alerts.historyTimeline.error"),
        t("alerts.historyTimeline.skipped"),
        t("alerts.historyTimeline.unknown"),
        t("alerts.historyTimeline.pending"),
      );
      return raw(at ? `${label} ${t("alerts.asOf")} ${at}` : label);
    };

    // Full-row highlight — only the EXCEPTIONS get a wash, so attention goes to
    // what's off, not what's fine: failed=light red, paused=muted grey, active
    // stays clean (its state still reads from the green left rail).
    // Rows a starter just created; an outline marks them without taking space or a status colour.
    const justAddedNames = ref<ReadonlySet<string>>(new Set());
    const alertRowClass = (row: any): string => {
      const s = alertOperationalState(row);
      const wash =
        s === "failed" ? "!bg-status-error-bg" : s === "paused" ? "!bg-surface-panel" : "";
      return justAddedNames.value.has(row?.name)
        ? `${wash} outline-accent outline-2 -outline-offset-2 outline-solid`
        : wash;
    };

    // Extreme-left state rail — a full-height colour bar at the very start of the
    // row (inset box-shadow so it paints regardless of border-collapse). rem width
    // + token colour keep it theme-aware and hardcode-free.
    const railColor: Record<AlertRailState, string> = {
      failed: "var(--color-error-500)",
      firing: "var(--color-error-500)",
      acknowledged: "var(--color-warning-500)",
      paused: "var(--color-grey-400)",
      active: "var(--color-success-500)",
    };
    const alertRowStyle = (row: any): Record<string, string> => ({
      boxShadow: `var(--shadow-rail-geom) ${railColor[alertRailState(row, statusUnavailable.value)]}`,
    });

    // Type chip (the "left chip"): glyph + colour by alert type.
    const typeIconName = (row: any): IconName =>
      isSloRow(row)
        ? "track-changes"
        : row?.alert_type === "Composite"
          ? "account-tree"
          : row?.is_real_time === "anomaly"
            ? "query-stats"
            : row?.is_real_time
              ? "bolt"
              : "schedule";
    const typeIconClass = (row: any): string =>
      // Deliberately the neutral tone, not a status colour: green here reads as
      // "healthy" on a row whose actual state lives two columns to the right.
      // The glyph and the badge carry the family; colour carries state.
      isSloRow(row)
        ? "text-text-secondary"
        : row?.alert_type === "Composite"
          ? "text-status-warning-text"
          : row?.is_real_time === "anomaly"
            ? "text-status-info-text"
            : row?.is_real_time
              ? "text-status-warning-text"
              : "text-text-secondary";

    // At-a-glance operational counts for the summary strip. Counts over the rows
    // currently shown (folder + tab + search) so it tracks what the user sees.
    const stateCounts = computed(() => {
      const rows = filteredResults.value || [];
      let active = 0;
      let paused = 0;
      let failed = 0;
      let firing = 0;
      let acknowledged = 0;
      let recent = 0;
      let error = 0;
      let notify_failed = 0;
      for (const r of rows) {
        // active = unpaused (enabled); paused = disabled. These two partition the
        // rows. `failed` is an orthogonal health overlay (a failed anomaly is still
        // active), so it is counted separately and may overlap with active/paused.
        if (r.enabled) active += 1;
        else paused += 1;
        if (r.is_real_time === "anomaly" && String(r.status).toLowerCase() === "failed")
          failed += 1;
        if (isFiringListRow(r)) firing += 1;
        if (isAckedFiring(r)) acknowledged += 1;
        if (recencyLevel(r.last_satisfied_at_raw) === "hot") recent += 1;
        if (showRunOutcome(r) && isErrorOutcome(r.last_outcome)) error += 1;
        if (showRunOutcome(r) && isNotifyFailedOutcome(r.last_outcome)) notify_failed += 1;
      }
      return {
        active,
        paused,
        failed,
        firing,
        acknowledged,
        recent,
        error,
        notify_failed,
        total: rows.length,
      };
    });

    // Stat tiles for the summary strip. `tone` is the single source of colour so
    // states stay consistent with the row-level State pills. When the folder is
    // empty (no data at all) every tile shows a muted "—"; once there IS data,
    // real counts show — including a legitimate "0". The `max` gives each state
    // tile a proportion bar (its share of the total).
    // The shared strip gives a tile no reason of its own, so a "—" value says why through this page's tooltip.
    const LIVE_TILES = ["firing", "acknowledged", "error", "notify-failed"];
    const dashTip = ref<{ el: HTMLElement; reason: I18nText } | null>(null);
    const showDashReason = (event: Event) => {
      const tile = (event.target as Element | null)?.closest?.("[data-test^='alert-summary-']");
      const value = tile?.querySelector<HTMLElement>('[data-test="o-stat-card-value"]');
      if (!tile || !value || value.textContent?.trim() !== "—") {
        dashTip.value = null;
        return;
      }
      const key = String(tile.getAttribute("data-test")).replace("alert-summary-", "");
      const unknown = listLoadFailed.value || (statusUnavailable.value && LIVE_TILES.includes(key));
      dashTip.value = {
        el: value,
        reason: t(unknown ? "alerts.statusUnavailableTitle" : "alerts.tileNoAlerts"),
      };
    };
    const summaryStats = computed<StatItem[]>(() => {
      const c = stateCounts.value;
      const hasData = c.total > 0;
      const v = (n: number): string | number => (hasData ? n : "—");
      const live = (n: number): string | number =>
        statusUnavailable.value || listLoadFailed.value ? "—" : v(n);
      const share = hasData ? c.total : undefined;
      // Severity-descending, matching the Incidents / Eval Jobs strips; Total stays last.
      return [
        {
          key: "failed",
          label: t("alerts.summaryFailed"),
          value: v(c.failed),
          icon: "error-outline",
          tone: "error",
          max: share,
          dataTest: "alert-summary-failed",
        },
        {
          key: "firing",
          label: t("alerts.summaryFiring"),
          value: live(c.firing),
          icon: "notifications-active",
          tone: "error",
          max: share,
          dataTest: "alert-summary-firing",
        },
        {
          key: "acknowledged",
          label: t("alerts.ack.tile"),
          value: live(c.acknowledged),
          icon: "person",
          tone: "blue",
          max: share,
          dataTest: "alert-summary-acknowledged",
        },
        {
          key: "error",
          label: t("alerts.summaryEvalError"),
          value: live(c.error),
          icon: "report-problem",
          tone: "error",
          max: share,
          dataTest: "alert-summary-error",
        },
        {
          key: "notify_failed",
          label: t("alerts.summaryDeliveryFailed"),
          value: live(c.notify_failed),
          icon: "notifications-paused",
          tone: "error",
          max: share,
          dataTest: "alert-summary-notify-failed",
        },
        {
          key: "recent",
          label: t("alerts.summaryRecent"),
          value: v(c.recent),
          icon: "bolt",
          tone: "warning",
          max: share,
          dataTest: "alert-summary-recent",
        },
        {
          key: "active",
          label: t("alerts.summaryActive"),
          value: v(c.active),
          icon: "check-circle",
          tone: "success",
          max: share,
          dataTest: "alert-summary-active",
        },
        {
          key: "paused",
          label: t("alerts.summaryPaused"),
          value: v(c.paused),
          icon: "pause",
          tone: "neutral",
          max: share,
          dataTest: "alert-summary-paused",
        },
        {
          key: "total",
          label: t("common.allStates"),
          value: v(c.total),
          icon: "format-list-bulleted",
          tone: "primary",
          // Total is clickable (clears the filter) but never shows the ring — the
          // selected key is only ever a real state, never "total". No bar (its
          // share of itself is always 100%).
          dataTest: "alert-summary-total",
        },
      ];
    });

    // ── Stat-tile quick filter ──────────────────────────────────────────────
    // Tiles toggle states in and out (OR'd); the tile counts stay scope totals, only the rows filter.
    const urlQuery = router.currentRoute.value.query;
    const urlStates = readFilterKeys(urlQuery.state, isAlertStateKey);
    // A fresh visit opens on what is firing; any `?state=` link, the all-states value included, picks the tiles instead.
    const stateFilters = ref<AlertStateKey[]>(
      urlQuery.state === undefined ? ["firing"] : urlStates,
    );
    // URL-only: the saved state never carries it.
    const levelFilter = ref<AlertLevelFilter | null>(
      parseQueryChoice(urlQuery.level, ALERT_LEVEL_FILTERS),
    );
    // Several selected tags AND, matching the server's `?tags=` filter.
    const tagFilter = ref<string[]>([]);
    const matchesStateFilter = (r: any, f: AlertStateKey): boolean => {
      if (f === "firing") return isFiringListRow(r);
      if (f === "error") return showRunOutcome(r) && isErrorOutcome(r.last_outcome);
      if (f === "notify_failed") return showRunOutcome(r) && isNotifyFailedOutcome(r.last_outcome);
      if (f === "acknowledged") return isAckedFiring(r);
      if (f === "recent") return recencyLevel(r.last_satisfied_at_raw) === "hot";
      if (f === "failed")
        return r.is_real_time === "anomaly" && String(r.status).toLowerCase() === "failed";
      // active = unpaused (enabled); paused = disabled — matching the summary
      // counts. A failed anomaly is still active here (failed is an overlay).
      return f === "active" ? !!r.enabled : !r.enabled;
    };
    // Counts list fetches as they start, so a write can tell a fetch that began after it settled from one already in flight.
    let alertsFetchSeq = 0;
    // Rows a confirmed write moved out of the selected tile stay in place, tagged, until a fetch started after the write or a filter change; keyed by alert id to the fetch count at the write.
    const leftFilterIds = ref(new Map<string, number>());
    // Confirmed write states a fetch begun before them may not carry yet, keyed by alert id.
    const confirmedWrites = new Map<string, { enabled: boolean; seq: number }>();
    // The newest fetch meant for the table: an older one's answer or failure would paint an outdated view over it.
    let latestTableFetch = 0;
    // Fetch count at the start of each list key's request in flight: fetchQuery hands a later fetch of that key the same request.
    const listRequestStarts = new Map<string, number>();
    // List reads still outstanding, by the start of the request each one waits on.
    const pendingListReads = new Set<{ start: number }>();
    const displayedAlerts = computed(() => {
      if (anomalyTabLicenseLocked.value) return [];
      const rows = filteredResults.value || [];
      const f = stateFilters.value;
      const level = levelFilter.value;
      const byState = f.length
        ? rows.filter(
            (r: any) =>
              matchesAnyKey(f, r, matchesStateFilter) ||
              leftFilterIds.value.has(String(r.alert_id)),
          )
        : rows;
      const byLevel = level ? byState.filter((r: any) => r.level === level) : byState;
      const tags = tagFilter.value;
      const byTags = tags.length
        ? byLevel.filter((r: any) => tags.every((tag) => (r.tags || []).includes(tag)))
        : byLevel;
      // The server lists names in byte order; unsorted rows follow the Name column's order instead.
      return [...byTags].sort(compareAlertNames);
    });
    // Selected tags stay offered so a search or tab that hides them never hides an active filter.
    const availableTags = computed<string[]>(() => {
      const set = new Set<string>(tagFilter.value);
      (filteredResults.value || []).forEach((r: any) =>
        (r.tags || []).forEach((tag: string) => set.add(tag)),
      );
      return Array.from(set).sort();
    });
    // Only the state tiles emptied the table: the scope still holds alerts, so the copy names the tile, not a search.
    const stateFilterEmptied = computed(
      () =>
        stateFilters.value.length > 0 &&
        !(filterQuery.value || searchQuery.value || levelFilter.value || tagFilter.value.length) &&
        displayedAlerts.value.length === 0 &&
        (filteredResults.value?.length ?? 0) > 0,
    );
    // An empty folder, where the org has other folders, may only mean its alerts live elsewhere.
    const emptyFolderElsewhere = computed(
      () =>
        activeTab.value === "all" &&
        !(filterQuery.value || searchQuery.value || levelFilter.value) &&
        !searchAcrossFolders.value &&
        !listLoadFailed.value &&
        (filteredResults.value?.length ?? 0) === 0 &&
        (store.state.organizationData.foldersByType?.alerts?.length ?? 0) > 1,
    );
    // A tile over a folder with no alerts at all still reads as first run.
    const listFiltered = computed(
      () =>
        !!(filterQuery.value || searchQuery.value || levelFilter.value || tagFilter.value.length) ||
        stateFilterEmptied.value,
    );
    // An alert notifies no one until a destination exists, so first run lays out what comes before it.
    // Only All reads the whole folder, and a list not yet read (or forbidden) claims no step.
    const showSetupSteps = computed(
      () =>
        activeTab.value === "all" &&
        !listFiltered.value &&
        !allAlerts.value.length &&
        templatesRead.value &&
        destinationsRead.value,
    );
    const setupStep = computed(() => (destinations.value.length ? 3 : 2));
    // The live tiles read "—" while run state is unknown, so a table they emptied is a failure, not "nothing firing".
    const statusErrorEmpty = computed(
      () =>
        (listLoadFailed.value && displayedAlerts.value.length === 0) ||
        (statusUnavailable.value &&
          stateFilterEmptied.value &&
          stateFilters.value.some((f) => LIVE_STATE_KEYS.includes(f))),
    );
    const NO_FIRING_KEYS: Record<
      "folder" | "anyFolder",
      Record<"anyType" | "oneType", { title: I18nKey; description: I18nKey }>
    > = {
      folder: {
        anyType: {
          title: "alerts.noAlertsFiringThisFolder",
          description: "alerts.noAlertsFiringThisFolderDescription",
        },
        oneType: {
          title: "alerts.noTypeAlertsFiringThisFolder",
          description: "alerts.noTypeAlertsFiringThisFolderDescription",
        },
      },
      anyFolder: {
        anyType: {
          title: "alerts.noAlertsFiringAnyFolder",
          description: "alerts.noAlertsFiringAnyFolderDescription",
        },
        oneType: {
          title: "alerts.noTypeAlertsFiringAnyFolder",
          description: "alerts.noTypeAlertsFiringAnyFolderDescription",
        },
      },
    };
    // A type toggle narrows the rows, so the quiet claim names that type instead of the whole scope.
    const noFiringCopy = computed(() => {
      if (statusUnavailable.value || listLoadFailed.value || !stateFilterEmptied.value)
        return undefined;
      if (stateFilters.value.join() !== "firing") return undefined;
      const type = alertTabs.value.find(
        (tab) => tab.value !== "all" && tab.value === activeTab.value,
      )?.label;
      const keys = NO_FIRING_KEYS[searchAcrossFolders.value ? "anyFolder" : "folder"];
      return type ? { ...keys.oneType, params: { type } } : { ...keys.anyType, params: {} };
    });
    const markIfLeftFilter = (row: any): boolean => {
      const f = stateFilters.value;
      if (!f.length) return false;
      if (matchesAnyKey(f, row, matchesStateFilter)) {
        // A row toggled back into the filter matches again, so its old tag would be false.
        leftFilterIds.value.delete(String(row.alert_id));
        return false;
      }
      leftFilterIds.value.set(String(row.alert_id), alertsFetchSeq);
      return true;
    };
    // A request that started after a write settled has the server's word on it, so the write's tag goes.
    const dropSettledTags = (requestStart: number) => {
      for (const [id, seq] of leftFilterIds.value) {
        if (seq < requestStart) leftFilterIds.value.delete(id);
      }
    };
    // A write is kept until no read that began before it is outstanding, since any such read can still answer with the old state.
    const dropUnneededWrites = () => {
      let oldest = Infinity;
      for (const read of pendingListReads) oldest = Math.min(oldest, read.start);
      for (const [id, write] of confirmedWrites) {
        if (write.seq < oldest) confirmedWrites.delete(id);
      }
    };
    const trackListRead = (queryKey: readonly unknown[], fetchStart: number) => {
      const hash = hashKey(queryKey);
      const state = queryClient.getQueryState(queryKey);
      const joined = !!state && state.fetchStatus !== "idle";
      // A request in flight that no list fetch started may predate every write, so it counts as the oldest.
      const read = { start: joined ? (listRequestStarts.get(hash) ?? 0) : fetchStart };
      if (!joined) listRequestStarts.set(hash, fetchStart);
      pendingListReads.add(read);
      return read;
    };
    const releaseListRead = (read: { start: number }) => {
      pendingListReads.delete(read);
      dropUnneededWrites();
    };
    // The read wrote its answer into the cache, so every write it predates is laid back over the cached rows.
    const repatchConfirmedWrites = (requestStart: number) => {
      for (const [id, write] of confirmedWrites) {
        if (write.seq >= requestStart) patchCachedAlert(id, { enabled: write.enabled });
      }
    };
    const withConfirmedWrites = (rows: any[], requestStart: number): any[] =>
      confirmedWrites.size
        ? rows.map((r: any) => {
            const write = confirmedWrites.get(String(r?.alert_id ?? r?.anomaly_id ?? r?.id));
            return write && write.seq >= requestStart ? { ...r, enabled: write.enabled } : r;
          })
        : rows;
    const loadedOrg = useLoadedOrg(
      () => displayedAlerts.value,
      () => store.state.selectedOrganization?.identifier ?? "",
    );
    const levelFilterLabel = computed<I18nText>(() =>
      t("alerts.levelFilter", {
        level: (levelFilter.value === "critical"
          ? t("alerts.levelCritical")
          : t("alerts.levelWarning")
        ).toLowerCase(),
      }),
    );
    const clearLevelFilter = () => {
      levelFilter.value = null;
    };
    const onStatSelect = (key: string) => {
      levelFilter.value = null;
      stateFilters.value = toggleFilterKey(stateFilters.value, key, "total");
    };
    // Any chip change drops the linked level, as the level has no chip of its own.
    const onStateFiltersUpdate = (keys: string[]) => {
      levelFilter.value = null;
      stateFilters.value = keys.filter(isAlertStateKey);
    };

    const activeFolderToMove = ref("default");

    // Tabs for alerts view
    const alertTabs = computed(() => {
      const tabs: { label: I18nText; value: string; icon?: IconName; locked?: boolean }[] = [
        { label: t("alerts.all"), value: "all", icon: "format-list-bulleted" },
        { label: t("alerts.scheduled"), value: "scheduled", icon: "schedule" },
        { label: t("alerts.realTime"), value: "realTime", icon: "bolt" },
        { label: t("alerts.compositeAlert"), value: "composite", icon: "account-tree" },
      ];
      if (anomalyDetectionTabVisible.value) {
        tabs.push({
          label: t("alerts.anomalyDetection"),
          value: "anomalyDetection",
          icon: "query-stats",
          locked: anomalyLicenseLocked.value || !isAnomalyDetectionEnabled.value,
        });
      }
      return tabs;
    });

    // Keep old tabs for backward compatibility if needed
    const tabs = reactive([
      {
        label: t("alerts.all"),
        value: "all",
      },
      {
        label: t("alerts.scheduled"),
        value: "scheduled",
      },
      {
        label: t("alerts.realTime"),
        value: "realTime",
      },
      {
        label: t("alerts.compositeAlert"),
        value: "composite",
      },
    ]);

    const columns = computed<OTableColumnDef[]>(() => {
      const baseColumns: OTableColumnDef[] = [
        {
          id: "name",
          accessorKey: "name",
          header: t("alerts.name"),
          sortable: true,
          sortingFn: compareAlertNames,
          hideable: true,
          size: 280,
          minSize: 320,
          // Flex: fills the leftover width on load, freezes on first resize.
          meta: { align: "left", flex: true },
        },
        // "last_outcome" — did the most recent evaluation fire? Distinct from
        // "state" (is it running?) and from the anomaly-only "status" (is the
        // model trained?). Backed by the alert_states rollup row.
        {
          id: "last_outcome",
          accessorKey: "last_outcome",
          header: t("alerts.lastOutcome"),
          cell: " ",
          sortable: true,
          resizable: true,
          hideable: true,
          size: 176,
          minSize: 130,
          meta: { align: "left" },
        },
        // "priority" — how much humans care (Feature 2, PT-3). A different
        // axis from "last_outcome" (did it fire): a P1 alert whose last run was
        // normal is perfectly ordinary.
        {
          id: "priority",
          accessorKey: "priority",
          header: t("alerts.priority"),
          cell: " ",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.status,
          meta: { align: "left" },
        },
        // "groups" — multi-alert fan-out summary (alerts_2.md §5.4). Blank for
        // every alert that has not opted in to per-group evaluation. Not
        // sortable: the value is a composite of two counts plus their
        // exactness, so a single sort order would misrepresent it.
        {
          id: "groups",
          accessorKey: "groups_observed",
          header: t("alerts.groups.tab"),
          cell: " ",
          sortable: false,
          resizable: true,
          hideable: true,
          size: 170,
          meta: { align: "left" },
        },
        // "oncall_team" — which team this alert would page. Only present on a
        // build with on-call enabled, and hidden by default: it is an audit
        // column, not something every alerts list needs open.
        ...(oncallEnabled.value
          ? [
              {
                id: "oncall_team",
                accessorKey: "oncall_team",
                header: t("alerts.oncallTeam"),
                cell: " ",
                sortable: true,
                resizable: true,
                hideable: true,
                size: 200,
                meta: { align: "left" },
              } as OTableColumnDef,
            ]
          : []),
        // "tags" — the selection primitive (PT-6). Not sortable: a tag list has
        // no meaningful order and sorting by it would imply one.
        {
          id: "tags",
          accessorKey: "tags",
          header: t("alerts.tags"),
          cell: " ",
          sortable: false,
          resizable: true,
          hideable: true,
          size: 200,
          meta: { align: "left" },
        },
        {
          id: "owner",
          accessorKey: "owner",
          header: t("alerts.owner"),
          cell: " ",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.owner,
          meta: { align: "left" },
        },
        // "frequency" — the "Check every" cadence, meaningless for real-time alerts
        ...(activeTab.value !== "realTime"
          ? [
              {
                id: "frequency",
                accessorKey: "frequency",
                header: t("alerts.frequency"),
                cell: " ",
                sortable: true,
                resizable: true,
                hideable: true,
                size: COL.frequency,
                meta: { align: "left" },
              } as OTableColumnDef,
            ]
          : []),
        {
          id: "last_triggered_at",
          accessorKey: "last_triggered_at",
          header: t("alerts.lastTriggered"),
          cell: " ",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.dateAbsolute,
          meta: { align: "left" },
        },
        {
          id: "last_satisfied_at",
          accessorKey: "last_satisfied_at",
          header: t("alerts.lastSatisfied"),
          cell: " ",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.dateAbsolute,
          meta: { align: "left" },
        },
        // Anomaly Detection columns — shown on anomalyDetection and all tabs
        ...(activeTab.value === "anomalyDetection" || activeTab.value === "all"
          ? [
              {
                id: "status",
                accessorKey: "status",
                header: t("alerts.status"),
                cell: " ",
                sortable: true,
                resizable: true,
                hideable: true,
                size: COL.status,
                meta: { align: "left" },
              } as OTableColumnDef,
            ]
          : []),
        {
          id: "actions",
          header: t("alerts.actions"),
          isAction: true,
          sortable: false,
          size: 160,
          meta: { align: "center", cellClass: "actions-column", actionCount: 4 },
        },
      ];

      // Folder goes after the state columns, so Last Outcome to Groups keep their place in both views.
      if (searchAcrossFolders.value) {
        const afterGroups = baseColumns.findIndex((c) => c.id === "groups") + 1;
        baseColumns.splice(afterGroups || 1, 0, {
          id: "folder_name",
          accessorKey: "folder_name",
          header: t("alerts.folder"),
          cell: " ",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.folder,
          meta: { align: "left" },
        } as OTableColumnDef);
      }

      return baseColumns;
    });

    const destinations = ref([]);
    const destinationsRead = ref(false);
    const templates = ref([0]);
    const templatesRead = ref(false);
    const selectedAlertIds = ref<string[]>([]);
    const selectedAlerts = computed({
      get: () =>
        filteredResults.value.filter(
          (row: any) => selectedAlertIds.value.includes(row.alert_id) || row.selected === true,
        ),
      set: (val) => {
        if (val.length === 0) {
          selectedAlertIds.value = [];
          filteredResults.value.forEach((row: any) => {
            row.selected = false;
          });
        }
      },
    });
    const allSelectedAlerts = ref(false);
    const allAlerts: Ref<any[]> = ref([]);
    // Template onboarding is a first run: a folder holding alerts that a tile or search emptied keeps its own state.
    const noTemplatesEmpty = computed(() => !templates.value.length && !allAlerts.value.length);
    const { locked: pageLicenseLocked } = useFeatureLock();
    const createDenied = computed(() => foldersForbidden.value === true);
    const newAlertUnavailableReason = computed(() => {
      if (createDenied.value) return gatedCreateReason(t, "alerts", "alertFolders");
      return newAlertNeedsTemplate.value ? t("alerts.noTemplatesMsg") : undefined;
    });
    // A license lock on the page or the Anomaly tab disables New alert too; then the template is not the reason.
    const newAlertNeedsTemplate = computed(
      () => !templates.value.length && !pageLicenseLocked.value && !anomalyTabLicenseLocked.value,
    );

    // Watched rather than called from `getAlertsFn`: a folder revisit is served
    // from `allAlertsListByFolderId` by `getAlertsByFolderId`, which never
    // reaches the fetch path — so names wired only into the fetch would go
    // missing on exactly the second visit to a folder.
    watch(allAlerts, (rows) => ensureSloNames(rows as any[]), {
      immediate: true,
    });

    // A state, level or scope link lands on exactly the rows clicked, so the saved search is not restored.
    const urlAllFolders = urlQuery.all_folders === ALERT_LIST_ALL_FOLDERS;
    const linkedFilter =
      urlQuery.state !== undefined || levelFilter.value !== null || urlAllFolders;
    const searchQuery = ref<any>(linkedFilter ? "" : savedAlertListFilters.searchQuery || "");
    const filterQuery = ref<any>(linkedFilter ? "" : savedAlertListFilters.filterQuery || "");
    const searchAcrossFolders = ref<any>(
      urlAllFolders || (!linkedFilter && (savedAlertListFilters.searchAcrossFolders || false)),
    );
    if (urlAllFolders) isRestoringState.value = true;
    // The link filters apply once; leaving them in the URL would override the saved search on Back or reload.
    const dropListLink = () => {
      const query = router.currentRoute.value.query;
      if (query.state === undefined && query.level === undefined && query.all_folders === undefined)
        return;
      const { state: _state, level: _level, all_folders: _allFolders, ...rest } = query;
      router.replace({ query: rest });
    };
    dropListLink();
    // FolderList mirrors a folder-less link to "default" in this same flush; only a user's pick may end the link's scope.
    let ignoreFolderSync = false;
    // The in-list editor closes onto this same instance, so a `?state=` or `?all_folders=` link applies here too.
    watch(
      [
        () => router.currentRoute.value.query.state,
        () => router.currentRoute.value.query.all_folders,
      ],
      ([state, allFolders]) => {
        const route = router.currentRoute.value;
        if ((state === undefined && allFolders === undefined) || route.name !== "alertList") return;
        stateFilters.value =
          state === undefined ? ["firing"] : readFilterKeys(state, isAlertStateKey);
        levelFilter.value = parseQueryChoice(route.query.level, ALERT_LEVEL_FILTERS);
        // Same as a fresh mount: the link's scope, and no search left over to hide the linked rows.
        searchAcrossFolders.value = route.query.all_folders === ALERT_LIST_ALL_FOLDERS;
        if (searchAcrossFolders.value && route.query.folder === undefined) {
          ignoreFolderSync = true;
          void nextTick(() => (ignoreFolderSync = false));
        }
        searchQuery.value = "";
        filterQuery.value = "";
        tagFilter.value = [];
        dropListLink();
      },
    );
    const selectedAlertToMove: Ref<any[]> = ref([]);
    const selectedAnomalyConfigsToMove: Ref<any[]> = ref([]);
    const folderIdToBeCloned = ref<any>(router.currentRoute.value.query.folder ?? "default");
    // ---------------------------------------------------------------------------
    // Anomaly detection scaffolding — TEMPORARY until backend returns anomaly
    // data as part of the alert list API. Remove this block when that happens.
    // ---------------------------------------------------------------------------
    // Normalizes an anomaly-detection item returned by the merged alerts list API
    // (alert_type === "anomaly_detection") into the standard alert row shape.
    // A row's uuid keys `alertStateLoadingMap` and the enable/disable match, so
    // it has to survive a re-paint of the same list — a fresh getUUID() per map
    // would hand the same alert a new identity on every revalidation.
    const rowUuids = new Map<string, string>();
    const stableUuid = (identity: string) => {
      let uuid = rowUuids.get(identity);
      if (!uuid) {
        uuid = getUUID();
        rowUuids.set(identity, uuid);
      }
      return uuid;
    };

    const normalizeAnomalyToAlertRow = (anomaly: any, _num?: number): any => ({
      alert_id: anomaly.alert_id || anomaly.anomaly_id || anomaly.id,
      anomaly_id: anomaly.alert_id || anomaly.anomaly_id || anomaly.id,
      active_downtime: anomaly.active_downtime ?? null,
      name: anomaly.name,
      alert_type: "anomaly_detection",
      stream_name: anomaly.stream_name || "--",
      stream_type: anomaly.stream_type || "--",
      enabled: anomaly.enabled,
      conditions: "--",
      rawCondition: {},
      detection_function: anomaly.detection_function || "",
      query_mode: anomaly.query_mode || "filters",
      custom_sql: anomaly.custom_sql || "",
      filters: anomaly.filters || [],
      histogram_interval: anomaly.histogram_interval || "",
      description: anomaly.description || "",
      uuid: stableUuid(anomaly.alert_id || anomaly.anomaly_id || anomaly.id || anomaly.name),
      owner: anomaly.owner || "",
      period: anomaly.trigger_condition?.period ?? "",
      frequency: anomaly.trigger_condition?.frequency ?? "",
      frequency_type: anomaly.trigger_condition?.frequency_type ?? "minutes",
      last_triggered_at: anomaly.last_triggered_at
        ? convertUnixToDateFormat(anomaly.last_triggered_at)
        : "",
      last_triggered_at_raw: anomaly.last_triggered_at ?? null,
      last_satisfied_at_raw: anomaly.last_satisfied_at ?? null,
      last_satisfied_at: anomaly.last_satisfied_at
        ? convertUnixToDateFormat(anomaly.last_satisfied_at)
        : "",
      detection_window: (() => {
        const mins = anomaly.trigger_condition?.period_minutes;
        if (!mins) return "--";
        if (mins >= 60) {
          const h = Math.floor(mins / 60);
          const m = mins % 60;
          return m === 0 ? `${h} Hours` : `${h} Hours ${m} Mins`;
        }
        return `${mins} mins`;
      })(),
      last_trained_at: anomaly.last_trained_at
        ? convertUnixToDateFormat(anomaly.last_trained_at)
        : "",
      total_evaluations: anomaly.total_evaluations ?? "--",
      firing_count: anomaly.firing_count ?? "--",
      status: anomaly.status || "--",
      last_error: anomaly.last_error || null,
      // Anomaly rows share the alerts table, so they share its On-call team
      // column. This branch returns before the mapping below, so anything the
      // column needs has to be listed here as well or the row renders as
      // unbound whatever the API sent.
      oncall_team: anomaly.oncall_team ?? null,
      // Built field by field: anything unlisted is invisible to the table.
      last_outcome: anomaly.last_outcome ?? null,
      last_outcome_at: anomaly.last_outcome_at ?? null,
      // The Firing tile reads these to keep an open firing whose latest run errored.
      firing_started_at: anomaly.firing_started_at ?? null,
      groups_firing: anomaly.groups_firing,
      groups_firing_is_lower_bound: anomaly.groups_firing_is_lower_bound,
      ack: anomaly.ack ?? null,
      // Feature 2 carries these on anomaly configs too, and the API sends them
      // — `anomaly_priority_tag_tests` pins that. This branch returns before
      // the mapping that reads them for scheduled alerts, so an anomaly row
      // showed no priority and no tags however the config was set.
      priority: anomaly.priority ?? null,
      tags: anomaly.tags ?? [],
      selected: false,
      type: "anomaly",
      folder_name: {
        name: anomaly.folder_name || "default",
        id: anomaly.folder_id || "",
      },
      // Marker: "anomaly" distinguishes these rows from boolean is_real_time alerts
      is_real_time: "anomaly",
    });

    // ---------------------------------------------------------------------------

    // The folder is part of the query key, so a revisit inside the tier's
    // staleTime resolves from cache with no request and no special loading path.
    const getAlertsByFolderId = async (store: any, folderId: any) => {
      await getAlertsFn(store, folderId);
    };
    const getAlertsFn = async (
      store: any,
      folderId: any,
      query = "",
      refreshResults = true,
      alertType = "",
      force = false,
      keepSelection = false,
    ) => {
      //why refreshResults flag is used
      // this is the only used for one edge case when we move alerts from one folder to another folder
      //we forcing the destination and source folder to fetch the alerts again
      //so what happens is that if destination folder takes time to fetch the alerts by the time source folder finishes it call
      //and assign the alerts and the after that destination folder will resovle and override the source folder alerts
      //so to avoid this we are using the refreshResults flag
      //if the flag is false then we are not assigning the alerts to the filteredResults
      //and if the flag is true then we are assigning the alerts to the filteredResults
      //and also we are not filtering the alerts by the activeTab if the flag is false because we dont need to show the alerts in the table
      //for a moment also so we are not filtering the alerts by the activeTab
      if (!keepSelection) {
        selectedAlerts.value = [];
        allSelectedAlerts.value = false;
      }
      // The alerts list is refreshed after every alert mutation — drop the shared
      // dependency-graph cache so the destination/template impact dialogs reflect
      // the change on next open.
      invalidateDependencyGraphCache();
      if (query) {
        //here we reset the filteredResults before fetching the filtered alerts
        filteredResults.value = [];
      }
      // The scope toggle widens the table itself, so a table read with no term still spans every folder.
      const allFolders = !!query || (refreshResults && !!searchAcrossFolders.value);
      if (allFolders) {
        folderId = "";
      }

      const isCurrentScope = () =>
        allFolders ? !!query || !!searchAcrossFolders.value : folderId == activeFolderId.value;

      // Painting the same rows twice is safe: uuids are stable per alert, and
      // the route-driven dialogs below run once, on the fresh result. Returns
      // false when the folder changed mid-flight and the render was skipped.
      const renderAlerts = (rows: any[], requestStart: number): boolean => {
        var counter = 1;
        let localAllAlerts = [];
        //this is the alerts that we use to store
        localAllAlerts = withConfirmedWrites(rows, requestStart).map((alert: any) => {
          return {
            ...alert,
            uuid: stableUuid(alert.alert_id || alert.name),
          };
        });

        //general alerts that we use to display (formatting the alerts into the table format)
        //localAllAlerts is the alerts that we use to store
        // PERFORMANCE OPTIMIZATION: Store raw condition data without conversion
        // Conversion happens lazily only when user expands an alert (in triggerExpand)
        // Anomaly detection items (alert_type === "anomaly_detection") are handled by
        // normalizeAnomalyToAlertRow which reads period/frequency from trigger_condition.
        localAllAlerts = localAllAlerts.map((data: any) => {
          if (data.alert_type === "anomaly_detection") {
            const num = counter++;
            return normalizeAnomalyToAlertRow(data, num);
          }

          if (data.alert_type === "composite") {
            return {
              ...data,
              alert_id: data.alert_id || data.id,
              alert_type: "Composite",
              stream_name: "--",
              stream_type: "",
              conditions: data.expression_summary || data.composite_condition?.expression || "--",
              rawCondition: null,
              period: "",
              frequency: "",
              status: "--",
              child_count: data.child_count ?? data.children?.length ?? 0,
              referenced_by_composite_count: data.referenced_by_composite_count ?? 0,
              uuid: data.uuid,
              selected: false,
              type: "composite",
              folder_name: {
                name: data.folder_name,
                id: data.folder_id,
              },
              is_real_time: "composite",
              last_triggered_at: convertUnixToDateFormat(data.last_triggered_at),
              last_triggered_at_raw: data.last_triggered_at ?? null,
              last_satisfied_at_raw: data.last_satisfied_at ?? null,
              last_satisfied_at: convertUnixToDateFormat(data.last_satisfied_at),
            };
          }

          let frequency = "";
          if (data.trigger_condition?.frequency_type == "cron") {
            frequency = data.trigger_condition.cron;
          } else {
            frequency = data.trigger_condition.frequency;
          }

          return {
            alert_id: data.alert_id,
            name: data.name,
            alert_type: data.is_real_time ? "Real Time" : "Scheduled",
            stream_name: data.stream_name ? data.stream_name : "--",
            stream_type: data.stream_type,
            enabled: data.enabled,
            conditions: "--", // Placeholder - will be converted on-demand in triggerExpand
            rawCondition: data.condition, // Store raw condition for lazy conversion
            description: data.description,
            uuid: data.uuid,
            owner: data.owner,
            period: data.is_real_time ? "" : data?.trigger_condition?.period,
            frequency: data.is_real_time ? "" : frequency,
            frequency_type: data?.trigger_condition?.frequency_type,
            last_triggered_at: convertUnixToDateFormat(data.last_triggered_at),
            last_triggered_at_raw: data.last_triggered_at ?? null,
            last_satisfied_at_raw: data.last_satisfied_at ?? null,
            last_satisfied_at: convertUnixToDateFormat(data.last_satisfied_at),
            last_trained_at: "",
            status: "--",
            // Durable run state from the alert_states rollup row (Part IV).
            // This is the LAST RUN outcome, not a live firing flag — always
            // paired with last_outcome_at so the UI can say "as of <time>".
            last_outcome: data.last_outcome ?? null,
            // Configured priority & tags (Feature 2). Must be carried
            // explicitly: this mapping builds the row object field by field,
            // so anything not listed here is invisible to the table no matter
            // what the API returns.
            priority: data.priority ?? null,
            tags: data.tags ?? [],
            // The team this alert names, for the On-call team column. Same
            // reason as the two above: the column, the name resolver and the
            // team fetch all existed, and the field was carried by neither the
            // API nor this mapping — so every alert rendered "From ownership",
            // including ones deliberately pinned to a team.
            oncall_team: data.oncall_team ?? null,
            // Severity axis (alerts_2.md Feature 1) — independent of outcome.
            level: data.level ?? null,
            level_since: data.level_since ?? null,
            // Whether the alert CURRENTLY evaluates per group — either the
            // aggregation opt-in or the PromQL per-series one. The counts
            // below survive an opt-out (§5.3 leaves the rollup row alone), so
            // without this flag a simple alert would keep advertising the
            // group summary from back when it was a multi-alert.
            multi_alert:
              data.condition?.type === "promql"
                ? !!data.condition?.promql_multi_alert
                : !!data.condition?.aggregation?.multi_alert,
            // Multi-alert fan-out counts (§5.4). `undefined` — not 0 — for an
            // alert that never opted in, so the cell can render "—" rather
            // than claiming it observed zero groups.
            groups_observed: data.groups_observed,
            groups_firing: data.groups_firing,
            groups_observed_is_lower_bound: data.groups_observed_is_lower_bound,
            groups_firing_is_lower_bound: data.groups_firing_is_lower_bound,
            last_outcome_at: data.last_outcome_at ?? null,
            last_outcome_since: data.last_outcome_since ?? null,
            active_downtime: data.active_downtime ?? null,
            ack: data.ack ?? null,
            leases: data.leases ?? [],
            firing_started_at: data.firing_started_at ?? null,
            selected: false,
            type: data.condition.type,
            // The SLO this alert belongs to (Feature 5, Phase 2). Read from the
            // RAW api row — `condition` — because the mapped row below has no
            // such key; it keeps only the flattened `type` and `rawCondition`.
            // Empty string, not undefined, for an SLO alert whose stored
            // condition is NULL: the row is still an SLO alert (`type`), it
            // just has nowhere to link.
            slo_id: isSloAlert(data) ? (sloIdOf(data) ?? "") : "",
            folder_name: {
              name: data.folder_name,
              id: data.folder_id,
            },
            is_real_time: data.is_real_time,
          };
        });

        //this is the condition where we are setting the alertStateLoadingMap
        localAllAlerts.forEach((alert: any) => {
          alertStateLoadingMap.value[alert.uuid as string] = false;
        });
        //this is the condition where we are setting the allAlertsListByFolderId in the store
        store?.dispatch("setAllAlertsListByFolderId", {
          ...store.state.organizationData.allAlertsListByFolderId,
          [folderId]: localAllAlerts,
        });
        //RACE CONDITION handling
        //this is the condition where we are checking the if the folderId is not equal to the activeFolderId
        //if it is not equal then we are returning  and if is not search across folders then we are returning as well as in previous step we are anyways storing in the store for future use
        //this will prevent the side effects of allAlerts are overriding the actual alerts if users are rapidly moving from one folder to another folder
        if (!isCurrentScope()) {
          return false;
        }
        //here we are actually assigning the localAllAlerts to the allAlerts to avoid the side effects of allAlerts are overriding the actual alerts if users are rapidly moving from one folder to another folder
        allAlerts.value = localAllAlerts;
        listLoadFailed.value = false;
        statusUnavailable.value = rows.some((r: any) => r?.status_unavailable);
        //this is the condition where we are setting the filteredResults
        //1. If it is search across folders then also we are setting the filteredResults(which contains the filtered alerts)
        //2. If it is not search across folders then we are setting the filteredResults to the alerts(which contains all the alerts)
        //here we are setting the filteredResults to the alerts
        if (refreshResults) {
          filteredResults.value = allAlerts.value;
        }

        if (!router.currentRoute.value.query.action) {
          showAddAlertDialog.value = false;
          showImportAlertDialog.value = false;
        }

        //here we are filtering the alerts by the activeTab
        //why we are passing the refreshResults flag as false because we dont need to show the alerts in the table
        filterAlertsByTab(refreshResults);
        return true;
      };

      const org = store?.state?.selectedOrganization?.identifier;

      // Stale-while-revalidate: the rows already on screen stay put while the
      // folder revalidates, so only a cold cache spins and toasts.
      // renderAlerts reports whether it rendered — the folder can change
      // mid-flight — so the paint is driven here rather than through `apply`.
      // Painted even on a manual refresh: the rows stay while the request runs.
      const fetchStart = ++alertsFetchSeq;
      if (refreshResults) latestTableFetch = fetchStart;
      const obsolete = () => refreshResults && fetchStart !== latestTableFetch;
      const cachedRows = queryClient.getQueryData<any[]>(
        alertKeys.list(org, folderId, query, alertType),
      );
      // Cached rows have no known request behind them, so every kept write applies.
      const painted = cachedRows ? renderAlerts(cachedRows, 0) : false;
      const opts = alertsListQuery(org, folderId, query, alertType);
      // Marks the entry stale in place, so the read is tracked against the request fetchQuery really joins.
      if (force)
        void queryClient.invalidateQueries({
          queryKey: opts.queryKey,
          exact: true,
          refetchType: "none",
        });
      const read = trackListRead(opts.queryKey, fetchStart);
      const pending = fetchAlertRead(queryClient, org, opts);

      loading.value = !painted;
      fetching.value = true;
      forbidden.value = false;
      const dismiss = painted
        ? () => {}
        : toast({
            variant: "loading",
            message: t("toastMessages.alerts.pleaseWaitWhileLoadingAlerts"),
            timeout: 0,
          });

      try {
        const rows = await pending;
        repatchConfirmedWrites(read.start);
        if (obsolete() || !renderAlerts(rows, read.start)) {
          dismiss();
          return;
        }
        if (refreshResults) dropSettledTags(read.start);
        if (keepSelection) {
          const present = new Set(allAlerts.value.map((a: any) => String(a.alert_id)));
          selectedAlertIds.value = selectedAlertIds.value.filter((id) => present.has(String(id)));
        }
        // The cache records the fetch time; fetchQuery does not hand it back, so read it here.
        lastUpdatedAt.value = queryClient.getQueryState(opts.queryKey)?.dataUpdatedAt ?? Date.now();
        // `?action=…` deep links are handled by the immediate watcher on
        // `query.action` below. Handling them here too re-opened a blank form
        // after every save: the post-save refresh reads the route before
        // hideForm's cleanup push lands, so it still sees the stale `action`.
        dismiss();
      } catch (error: any) {
        console.error(error);
        dismiss();
        if (obsolete()) return;
        forbidden.value = forbiddenState(error);
        if (refreshResults && isCurrentScope()) {
          listLoadFailed.value = !forbidden.value;
          if (!painted) {
            allAlerts.value = [];
            filteredResults.value = [];
          }
        }
        // An outage already raised the shared outage toast; a second toast would only repeat it.
        if (!forbidden.value && !isAuthzOutageError(error)) {
          toast({
            variant: "error",
            message: t("toastMessages.alerts.errorWhilePullingAlerts"),
          });
        }
      } finally {
        releaseListRead(read);
        // A newer fetch still running owns the loading state.
        if (fetchStart === alertsFetchSeq) {
          loading.value = false;
          fetching.value = false;
        }
      }
    };
    /** Send an SLO alert to its SLO page instead of the generic editor.
     *  Returns true when it handled the alert and the caller must stop. */
    const divertSloAlert = async (alert: any): Promise<boolean> => {
      const sloRoute = sloAlertEditRoute(alert, store.state.selectedOrganization.identifier);
      if (sloRoute) {
        await router.push(sloRoute);
        return true;
      }
      if (isUnplaceableSloAlert(alert)) {
        toast({ variant: "error", message: t("alerts.sloAlertUnplaceable") });
        // Refusing is not enough: this path is reached FROM the URL, so leaving
        // `?action=update&alert_id=<bad>` behind makes the refusal permanent.
        // The editor is opened by a watcher on `query.action` alone, so the
        // next edit of an ordinary alert pushes `action=update` again, the
        // watched value never changes, and the form silently never opens.
        //
        // Swallowed: both call sites sit inside a try/catch that reports
        // "Error while pulling alerts" / "Failed to load alert for editing".
        // A tidy-up of the URL failing must not be reported as either — the
        // alert has already been refused, correctly, and the toast is out.
        // `name` goes too: it is written alongside `action`/`alert_id` when the
        // editor is opened and is read by nothing, so leaving it behind is just
        // a stale alert name sitting in the URL of a refused edit.
        const {
          action: _action,
          alert_id: _alertId,
          name: _name,
          ...rest
        } = router.currentRoute.value.query;
        await router.replace({ name: "alertList", query: rest }).catch(() => {});
        return true;
      }
      return false;
    };

    const getAlertById = async (id: string, folderId?: string) => {
      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.alerts.pleaseWaitWhileLoadingAlert"),
        timeout: 0,
      });
      try {
        const org = store.state.selectedOrganization.identifier;
        const data = await fetchAlertRead(queryClient, org, alertDetailQuery(org, id, folderId));
        dismiss();
        return data;
      } catch (error) {
        dismiss();
        throw error;
      }
    };
    onBeforeMount(async () => {
      await getTemplates();
      getDestinations();
    });
    onActivated(() => getDestinations());

    // Define filterAlertsByTab before watchers that use it
    const filterAlertsByTab = (refreshResults: boolean = true) => {
      if (!refreshResults) {
        return;
      }
      // When incidents tab is active, skip filtering (IncidentList handles its own data)
      if (activeTab.value === "incidents") {
        return;
      }
      if (activeTab.value === "scheduled") {
        // Scheduled: is_real_time is falsy (false / undefined / null) — anomaly rows ("anomaly") excluded
        filteredResults.value = allAlerts.value.filter(
          (alert: any) => !alert.is_real_time && alert.alert_type !== "Composite",
        );
      } else if (activeTab.value === "realTime") {
        // Real-time: strictly boolean true — anomaly rows excluded
        filteredResults.value = allAlerts.value.filter((alert: any) => alert.is_real_time === true);
      } else if (activeTab.value === "anomalyDetection") {
        // Anomaly Detection: rows injected by normalizeAnomalyToAlertRow with is_real_time === "anomaly"
        filteredResults.value = allAlerts.value.filter(
          (alert: any) => alert.is_real_time === "anomaly",
        );
      } else if (activeTab.value === "composite") {
        filteredResults.value = allAlerts.value.filter(
          (alert: any) => alert.alert_type === "Composite",
        );
      } else {
        // "all" — show everything
        filteredResults.value = allAlerts.value;
      }
    };

    const onAlertTabChange = async (tab: string) => {
      // OToggleGroup is controlled (`:model-value`), so refusing to advance
      // `activeTab` here is what keeps a locked tab from becoming active —
      // clicking it opens the upgrade dialog instead of switching.
      if (tab === "anomalyDetection" && anomalyLicenseLocked.value) {
        activeTab.value = tab;
        return;
      }
      if (tab === "anomalyDetection" && !isAnomalyDetectionEnabled.value) {
        openUpgradeDialog();
        return;
      }
      activeTab.value = tab;
      const apiType =
        tab === "realTime" ? "realtime" : tab === "anomalyDetection" ? "anomaly_detection" : tab;
      await getAlertsFn(store, activeFolderId.value, "", true, apiType);
    };

    // The rows paint from `fetchQuery`, with no observer the mutation's invalidation can
    // refetch, so the Muted chip of a fresh quick mute needs an explicit reload.
    const muteAndRefresh = async (rows: any[], seconds: number) => {
      const id = await muteRows(rows, seconds);
      if (id) await refreshAlerts();
      return id;
    };

    // ── Acknowledge and the alert's own mute (MK-3) ─────────────────────────
    const alertActions = useAlertActions();
    const downtimeRowActions = useDowntimeRowActions();
    const extendUntilOpen = ref(false);
    const extendUntilRow = ref<any>(null);

    // Anomaly configs have no alert-scoped routes, so they keep the generic downtime mute.
    const isAlertScopedMute = (row: any): boolean => row?.type !== "anomaly";

    // In the all-folders view a row's folder is not the sidebar's, and the API checks access per folder.
    const rowFolderId = (row: any): string => row?.folder_name?.id || activeFolderId.value;

    // A bulk request authorizes against one `?folder=`, so a selection spanning folders is sent per folder.
    const groupByFolder = (rows: any[]): [string, any[]][] => {
      const groups = new Map<string, any[]>();
      for (const row of rows)
        groups.set(rowFolderId(row), [...(groups.get(rowFolderId(row)) ?? []), row]);
      return [...groups];
    };

    const rowActionTarget = (row: any): AlertActionTarget => ({
      alertId: String(row.alert_id),
      name: row.name,
      folderId: row.folder_name?.id || undefined,
    });

    const rowMuteRef = (row: any): AlertMuteRef | null =>
      row?.active_downtime
        ? {
            id: row.active_downtime.id,
            ends_at: row.active_downtime.ends_at,
            version: row.active_downtime.version,
            folder_id: row.active_downtime.folder_id,
          }
        : null;

    const downtimeLinkOf = (row: any) =>
      downtimeLink(row.active_downtime, store.state.selectedOrganization?.identifier ?? "");

    // A multi-alert is offered Acknowledge while any firing group is still un-acked.
    const canAcknowledgeRow = (row: any): boolean =>
      isAlertScopedMute(row) && isFiringListRow(row) && ackCanChange(row);

    const refreshAfter = async (ok: boolean) => {
      if (ok) await refreshAlerts();
      return ok;
    };

    // The shown firing's start lets the backend refuse an ack of a newer one; a refusal leaves the row stale, so any answer reloads.
    const acknowledgeRow = async (row: any) => {
      const ok = await alertActions.acknowledge(
        rowActionTarget(row),
        row.multi_alert
          ? { allGroups: true }
          : { firingStartedAt: row.firing_started_at ?? undefined },
      );
      await refreshAlerts();
      return ok;
    };

    const muteRowWith = async (row: any, end: AlertMuteEnd) =>
      refreshAfter(await alertActions.mute(rowActionTarget(row), end));

    const muteRowFor = async (row: any, seconds: number) =>
      isAlertScopedMute(row)
        ? muteRowWith(row, { minutes: Math.round(seconds / 60) })
        : muteAndRefresh([row], seconds);

    const muteRowUntilClear = (row: any) => muteRowWith(row, { untilClear: true });

    // Any answer refreshes: a refused End or Extend means the row shows a stale mute.
    const refreshAfterMute = async (result: MuteActionResult) => {
      if (result !== "failed") await refreshAlerts();
      return result;
    };

    // An anomaly row has no Until it clears, so its only extend is by a preset.
    const extendRow = async (row: any, end: AlertMuteEnd): Promise<MuteActionResult> => {
      const downtime = rowMuteRef(row);
      if (!downtime) return "failed";
      if (!isAlertScopedMute(row)) {
        if (!("minutes" in end)) return "failed";
        return refreshAfterMute(
          await downtimeRowActions.extendBy(row.active_downtime, end.minutes * 60),
        );
      }
      return refreshAfterMute(await alertActions.extend(rowActionTarget(row), downtime, end));
    };

    const endRowMute = async (row: any): Promise<MuteActionResult> => {
      const downtime = rowMuteRef(row);
      if (!downtime) return "failed";
      return refreshAfterMute(
        isAlertScopedMute(row)
          ? await alertActions.endMute(rowActionTarget(row), downtime)
          : await downtimeRowActions.end(row.active_downtime),
      );
    };

    // Until… for one alert opens the alert-scoped Quick Mute, so an on-call responder can use it.
    const muteAlertContext = ref<QuickMuteAlertContext | null>(null);

    const openRowMuteDialog = (row: any) => {
      muteAlertContext.value = isAlertScopedMute(row) ? rowActionTarget(row) : null;
      openMuteDialog([row]);
    };

    const bulkMuteAlert = computed(() =>
      selectedAlerts.value.length === 1 && isAlertScopedMute(selectedAlerts.value[0])
        ? selectedAlerts.value[0]
        : null,
    );

    const openBulkMuteDialog = () => {
      if (bulkMuteAlert.value) {
        openRowMuteDialog(bulkMuteAlert.value);
        return;
      }
      muteAlertContext.value = null;
      openMuteDialog(selectedAlerts.value);
    };

    const openExtendUntil = async (row: any) => {
      if (!isAlertScopedMute(row)) {
        // The list loads without a query observer, so a refused open refreshes it here.
        const opened = await downtimeRowActions.openExtendUntil(row.active_downtime);
        if (opened === "conflict") await refreshAlerts();
        return;
      }
      extendUntilRow.value = row;
      extendUntilOpen.value = true;
    };

    // Keeps the rows, page and selection, dimming the rows like any other list refetch.
    // A person pressing Refresh or Retry may have been granted access since the refusal was remembered.
    const retryAlerts = () => {
      clearForbiddenReads(store.state.selectedOrganization.identifier);
      return refreshAlerts();
    };
    const refreshAlerts = async () => {
      refreshing.value = true;
      try {
        if (searchAcrossFolders.value && searchQuery.value) {
          await getAlertsFn(store, activeFolderId.value, searchQuery.value, true, "", true, true);
        } else {
          await getAlertsFn(store, activeFolderId.value, "", true, "", true, true);
        }
      } finally {
        refreshing.value = false;
      }
      filterAlertsByTab();
      // Re-apply the in-folder search too. Without it a refresh handed back the
      // whole folder while the search box still showed the term — the same
      // shape every other reload path here already guards against.
      if (filterQuery.value) {
        filterAlertsByQuery(filterQuery.value);
      }
    };

    onMounted(async () => {
      await getAlertsByFolderId(store, activeFolderId.value);
      filterAlertsByTab();
    });
    const { on: onAssistantChange, off: offAssistantChange } = useAiDashboardEvents();
    const onAlertsChanged = (event: AiDashboardEvent) => {
      if (event.type === "alerts_changed") void refreshAlerts();
    };
    onMounted(() => onAssistantChange(onAlertsChanged));
    onBeforeUnmount(() => offAssistantChange(onAlertsChanged));
    watch(
      () => store.state.organizationData.foldersByType["alerts"],
      async (folders) => {
        if (!folders) return;

        const folderQuery = router.currentRoute.value.query.folder;
        const matchingFolder = folders.find((it: any) => it.folderId === folderQuery);
        // An all-folders link carries no folder param, so the folder it returns to is the one already held.
        const keptFolder =
          searchAcrossFolders.value &&
          folders.some((it: any) => it.folderId === activeFolderId.value);

        if (matchingFolder) activeFolderId.value = folderQuery;
        else if (!keptFolder) activeFolderId.value = "default";
        filterAlertsByTab();
      },
      { immediate: true },
    );
    watch(
      () => activeFolderId.value,
      async (newVal) => {
        folderIdToBeCloned.value = newVal;
        // A folder pick ends all-folders scope before it lands here; any other change only moves where the scope returns to.
        if (searchAcrossFolders.value) return;
        selectedAlerts.value = [];
        allSelectedAlerts.value = false;

        if (newVal == router.currentRoute.value.query.folder) {
          // Not refetching here — clear the initial loading flag so the table
          // doesn't stay stuck on the skeleton.
          loading.value = false;
          return;
        }
        // A folder switch starts a new list; the page persisted for the previous folder must not be restored onto it.
        currentPage.value = 1;
        await getAlertsByFolderId(store, newVal);
        if (router.currentRoute.value.query.folder != newVal) {
          router.push({
            name: "alertList",
            query: {
              ...router.currentRoute.value.query,
              org_identifier: store.state.selectedOrganization.identifier,
              folder: activeFolderId.value,
            },
          });
        }
        filterAlertsByTab();
      },
    );

    watch(searchQuery, async (newQuery) => {
      selectedAlerts.value = [];
      allSelectedAlerts.value = false;
      //here we check the if the new Query is empty and searchAcrossFolders is true
      //then only we are fetching the alerts by the folderId and then filtering the alerts by the activeTab
      //this is done because when we click on the any folder that is there in the the row when we do search across folders
      //at that time also we are resetting theh searchQuery if any so it will trigger this watch which will cause fetching the alerts again
      //so to avoid we are checking the if the newQuery is empty and searchAcrossFolders is true
      if (newQuery == "" && searchAcrossFolders.value) {
        //here we are fetching the alerts by the folderId and then filtering the alerts by the activeTab
        //this is done because for empty searchQuery we need to fetch the alerts by the folderId
        await getAlertsByFolderId(store, activeFolderId.value);
        filterAlertsByTab();
      } else {
        //here we are filtering the alerts by the searchQuery
        await debouncedSearch(newQuery);
        filterAlertsByTab();
      }
    });
    const showAddUpdateFn = async (props: any) => {
      //made this async because we need to wait for the router to navigate
      //so that we can get the alert_type from the query params
      formData.value = props.row;
      let action;
      try {
        if (!props.row) {
          isUpdated.value = false;
          action = "Add Alert";
          await router.push({
            name: "alertList",
            query: {
              ...router.currentRoute.value.query,
              action: "add",
              org_identifier: store.state.selectedOrganization.identifier,
              folder: activeFolderId.value,
              alert_type: activeTab.value,
            },
          });
        } else {
          isUpdated.value = true;
          action = "Update Alert";
          await router.push({
            name: "alertList",
            query: {
              ...router.currentRoute.value.query,
              alert_id: props.row.id,
              action: "update",
              name: props.row.name,
              org_identifier: store.state.selectedOrganization.identifier,
              folder: editFolderId.value || activeFolderId.value,
            },
          });
        }
        addAlert();
        analytics.track("Button Click", {
          button: action,
          user_org: store.state.selectedOrganization.identifier,
          page: "Alerts",
        });
        track("Button Click", {
          button: action,
          page: "Add Alert",
        });
      } catch (error) {
        console.error("Navigation failed:", error);
      }
    };
    // The one handler for `?action=…` deep links (hard reload, bookmark, Back).
    // Named so tests can drive it without racing the router.
    const handleActionQuery = async (action: unknown) => {
      if (!action) {
        showAddAlertDialog.value = false;
        showImportAlertDialog.value = false;
        return;
      }

      // Handle update action
      if (action === "update" && router.currentRoute.value.query.alert_id) {
        const alertId = router.currentRoute.value.query.alert_id as string;
        editFolderId.value = String(router.currentRoute.value.query.folder ?? "");
        try {
          // Without ?folder= the read names no folder, as /alerts/edit/<id> does: the sidebar's is not the alert's.
          const alert = await getAlertById(alertId, editFolderId.value || undefined);
          if (!(await divertSloAlert(alert))) {
            // A link without ?folder= edits, saves and returns to the alert's own folder, as /alerts/edit/<id> does.
            const ownFolder = editFolderId.value
              ? ""
              : String(alert?.folder_id || alert?.folderId || "");
            if (ownFolder) editFolderId.value = ownFolder;
            await showAddUpdateFn({ row: alert });
            // Only once the URL names it: the folder-list watcher resets a folder the URL does not name.
            if (ownFolder && ownFolder !== activeFolderId.value) {
              activeFolderId.value = ownFolder;
              // The folder watcher skips a folder the URL already names, so its list is loaded here.
              await getAlertsByFolderId(store, ownFolder);
              filterAlertsByTab();
            }
          }
        } catch (error: any) {
          console.error("AlertList: Failed to load alert", error);
          if (error?.response?.status === 403) return;
          const draftDropped =
            isNotFoundError(error) &&
            dropDraftOfMissingAlert({
              org: String(store.state.selectedOrganization?.identifier ?? ""),
              entityId: alertId,
              userEmail: String(store.state.userInfo?.email ?? ""),
            });
          toast(
            draftDropped
              ? {
                  variant: "info",
                  message: t("common.editorDraft.itemDeleted", {
                    entity: t("common.editorDraft.entities.alert"),
                  }),
                }
              : {
                  variant: "error",
                  message: t("toastMessages.alerts.failedToLoadAlertForEditing"),
                },
          );
        }
      }

      // Handle add action
      if (action === "add" && !createDenied.value) {
        showAddUpdateFn({ row: undefined });
      }

      // Handle import action
      if (action === "import" && !createDenied.value) {
        showImportAlertDialog.value = true;
      }
    };
    let consumedAlertIntent = "";
    let consumingAlertIntent = false;
    watch(
      [
        () => router.currentRoute.value.query.action,
        () => router.currentRoute.value.query.palette_intent,
      ],
      async ([action, intent]) => {
        if (consumingAlertIntent) return;
        if (typeof intent !== "string" || action !== "add") {
          await handleActionQuery(action);
          return;
        }
        if (intent === consumedAlertIntent || showAddAlertDialog.value) return;
        consumedAlertIntent = intent;
        await handleActionQuery(action);
        consumingAlertIntent = true;
        try {
          // `action` stays: a list response that lands later closes the form when it is missing.
          const query = { ...router.currentRoute.value.query };
          delete query.palette_intent;
          await router.replace({ query });
        } finally {
          consumingAlertIntent = false;
        }
      },
      { immediate: true },
    );
    const getDestinations = async (force = false) => {
      const options = destinationsQuery(store.state.selectedOrganization.identifier, "alert");
      // A destination created in the form's new tab never expires this tab's cache, so refresh forces.
      const ready = force
        ? queryClient.invalidateQueries({
            queryKey: options.queryKey,
            exact: true,
            refetchType: "none",
          })
        : Promise.resolve();
      void ready
        .then(() => queryClient.fetchQuery(options))
        .then((list: any) => {
          destinations.value = list as any;
          destinationsRead.value = true;
        })
        .catch((err: { response?: { status?: number } }) => {
          destinationsRead.value = false;
          if (err?.response?.status === 403 || isAuthzOutageError(err)) return;
          toast({
            variant: "error",
            message: t("toastMessages.alerts.errorWhileFetchingDestinations"),
          });
        });
    };

    const getTemplates = (force = false) => {
      const options = templatesQuery(store.state.selectedOrganization.identifier);
      // Cache-first, except a cached empty list: it disables New alert, and a template made in
      // another tab never expires it. The form's refresh button always forces a server read.
      const reread = force || queryClient.getQueryData(options.queryKey)?.length === 0;
      const ready = reread
        ? queryClient.invalidateQueries({
            queryKey: options.queryKey,
            exact: true,
            refetchType: "none",
          })
        : Promise.resolve();
      void ready
        .then(() => queryClient.fetchQuery(options))
        .then((list: any) => {
          templates.value = list;
          templatesRead.value = true;
        })
        .catch((err: { response?: { status?: number } }) => {
          templatesRead.value = false;
          if (err?.response?.status === 403 || isAuthzOutageError(err)) return;
          toast({
            variant: "error",
            message: t("toastMessages.alerts.errorWhileFetchingTemplates"),
          });
        });
    };
    // The form's refresh event carries no payload, so a bare `getTemplates` handler would never see `force`.
    const refreshTemplates = () => getTemplates(true);
    const pageSize = ref<number>(savedAlertListFilters.perPage || 20);
    const pageSizeOptions = [20, 50, 100, 250, 500];
    // Restored the same way as pageSize above, so returning from add/edit/detail lands back on the page the user was viewing instead of resetting to page 1.
    const currentPage = ref<number>(savedAlertListFilters.currentPage || 1);
    const onPageChange = (page: number) => {
      currentPage.value = page;
    };
    const sortBy = ref<string>(savedAlertListFilters.sortBy);
    const sortOrder = ref<"asc" | "desc">(savedAlertListFilters.sortOrder);
    // No timezone suffix in this table, unlike the other lists.
    const convertUnixToDateFormat = (unixMicroseconds: any) =>
      convertUnixToFormat(unixMicroseconds, "YYYY-MM-DD HH:mm:ss");

    const addAlert = () => {
      showAddAlertDialog.value = true;
    };

    const duplicateAlert = async (row: any) => {
      if (anomalyRowLocked(row)) return;
      // SLO alerts are not clonable (D1). The dialog's first act is to demand a
      // stream type and name, which this family has none of — and a clone that
      // did succeed would be a creation path outside the SLO page that silently
      // consumes one of the SLO's eight burn-window pair slots.
      //
      // Keyed on "is an SLO alert", NOT on "has a resolvable SLO": an SLO alert
      // whose condition is missing is the row a clone would corrupt hardest.
      // The disabled button is the affordance; this is what makes a keyboard
      // shortcut or a stale handler harmless.
      if (isSloRow(row)) return;
      toBeClonedID.value = row.alert_id;
      toBeCloneAlertName.value = row.name;
      // The dialog's folder picker rewrites folderIdToBeCloned with the destination while the source loads.
      const sourceFolderId = rowFolderId(row);
      folderIdToBeCloned.value = sourceFolderId;
      toBeClonedIsAnomaly.value = row.type === "anomaly";
      toBeClonedIsComposite.value = row.alert_type === "Composite";
      // Pre-fill from the original alert's row — composite rows carry no
      // single stream, and a row that genuinely has none renders it as the
      // "--" placeholder (both the list table's own convention and the one
      // anomaly rows fall back to), which must not get selected as if it
      // were a real stream type/name.
      toBeClonestreamType.value =
        toBeClonedIsComposite.value || !row.stream_type || row.stream_type === "--"
          ? ""
          : row.stream_type;
      toBeClonestreamName.value =
        toBeClonedIsComposite.value || !row.stream_name || row.stream_name === "--"
          ? ""
          : row.stream_name;
      const needsSource = !toBeClonedIsAnomaly.value && !toBeClonedIsComposite.value;
      const request = ++cloneSourceRequest;
      toBeClonedAlert.value = null;
      isCloneSourceLoading.value = needsSource;
      showForm.value = true;
      // Load the stream-name options for the pre-filled stream type so the
      // dialog's dropdown reflects it instead of showing an empty list. A
      // failed load must not abort the clone itself — the dialog still opens,
      // just with an empty stream-name list the user has to fill by hand —
      // so the alert-to-clone fetch below always runs regardless.
      if (toBeClonestreamType.value) {
        try {
          await updateStreams(false);
        } catch {
          // handled above: dialog stays open with an empty stream-name list
        }
      }
      // Anomaly and composite rows use the /clone endpoint — no need to pre-fetch full data
      if (needsSource) {
        try {
          const source = await getAlertById(row.alert_id, sourceFolderId);
          // getAlertById hands back the cached detail, and submitForm renames the copy and drops its id.
          if (request === cloneSourceRequest)
            toBeClonedAlert.value = structuredClone(toRaw(source));
        } finally {
          if (request === cloneSourceRequest) isCloneSourceLoading.value = false;
        }
      }
    };
    let landingTimer: ReturnType<typeof setTimeout> | undefined;
    const markLandedRow = (rowIndex: number) => {
      clearTimeout(landingTimer);
      landedRowIndex.value = rowIndex;
      document
        .querySelector(`[data-test="alert-list-table"] [data-test="o2-table-row-${rowIndex}"]`)
        ?.scrollIntoView({ block: "center" });
      landingTimer = setTimeout(() => (landedRowIndex.value = null), 2000);
    };
    // Waits for rows read after the save; the table's own reset-on-data-change runs first, hence the timeout.
    const landOnSavedAlert = () => {
      const saved = pendingLanding.value;
      const table = oTableRef.value?.table;
      if (!saved || !table || loading.value || refreshing.value || !displayedAlerts.value.length)
        return;
      pendingLanding.value = null;
      if (router.currentRoute.value.query.saved !== undefined) {
        const { saved: _saved, ...rest } = router.currentRoute.value.query;
        void router.replace({ query: rest });
      }
      // The newest across the folder, not the tab: an alert the tab hides must not hand off to another.
      const id = savedAlertId(
        (allAlerts.value ?? []).map((r: any) => String(r?.alert_id)),
        saved,
        Date.now() / 1000,
      );
      const rows = table.getPrePaginationRowModel().rows;
      const index = rows.findIndex((r: any) => String(r.original?.alert_id) === id);
      if (!id || index < 0) return;
      const page = Math.floor(index / pageSize.value) + 1;
      currentPage.value = page;
      setTimeout(async () => {
        oTableRef.value?.restorePage?.(page);
        await nextTick();
        markLandedRow(rows[index].index);
      }, 0);
    };
    watch([pendingLanding, displayedAlerts, loading, refreshing, oTableRef], landOnSavedAlert, {
      flush: "post",
    });
    onBeforeUnmount(() => clearTimeout(landingTimer));
    // Unfiltered: a tile or search left set would hide the new, never-evaluated alert. Scope goes first,
    // or the forced read refreshes the org-wide list and the folder reopens from its pre-save cache.
    const showSavedAlert = async (folderId: string) => {
      activeFolderId.value = folderId;
      stateFilters.value = [];
      levelFilter.value = null;
      filterQuery.value = "";
      tagFilter.value = [];
      searchAcrossFolders.value = false;
      searchQuery.value = "";
      await getAlertsFn(store, folderId, "", true, "", true);
    };
    const submitForm = async () => {
      // #14627: neither clone endpoint rejects a blank name, and an unnamed
      // alert is a row that cannot be searched, toggled or deleted by name. The
      // disabled Save button is the affordance; this guard is what makes a stale
      // handler or a keyboard submit harmless.
      if (!toBeCloneAlertName.value.trim()) {
        toast({
          variant: "error",
          message: t("alerts.nameRequired"),
        });
        return;
      }
      // Anomaly rows: use the dedicated /clone endpoint (no fetch+mutate dance needed)
      if (toBeClonedIsAnomaly.value) {
        if (!toBeClonestreamType.value) {
          toast({
            variant: "error",
            message: t("toastMessages.alerts.pleaseSelectStreamType"),
          });
          return;
        }
        if (!toBeClonestreamName.value) {
          toast({
            variant: "error",
            message: t("toastMessages.alerts.pleaseSelectStreamName"),
          });
          return;
        }
        isSubmitting.value = true;
        const dismiss = toast({
          variant: "loading",
          message: t("toastMessages.alerts.pleaseWait"),
          timeout: 0,
        });
        try {
          await cloneAnomalyAlert.mutateAsync({
            alertId: toBeClonedID.value,
            data: {
              name: toBeCloneAlertName.value,
              folder_id: (folderIdToBeCloned.value as string) || "default",
              stream_type: toBeClonestreamType.value,
              stream_name: toBeClonestreamName.value,
            },
            folderId: folderIdToBeCloned.value,
          });
          dismiss();
          toast({
            variant: "success",
            message: t("toastMessages.alerts.anomalyDetectionClonedSuccessfully"),
          });
          showForm.value = false;
          await showSavedAlert(folderIdToBeCloned.value);
        } catch (e: any) {
          dismiss();
          if (isAuthzOutageError(e)) return;
          if (e?.response?.status === 403) {
            showForm.value = false;
            return;
          }
          toast({
            variant: "error",
            message: e?.response?.data?.message || t("alerts.messages.cloneAnomalyFailed"),
          });
        } finally {
          isSubmitting.value = false;
        }
        return;
      }

      // Composite rows: no single stream to select, so use the dedicated
      // /clone endpoint the same way as anomaly rows, minus stream_type/stream_name
      // (the backend rejects those fields on a composite payload).
      if (toBeClonedIsComposite.value) {
        isSubmitting.value = true;
        const dismiss = toast({
          variant: "loading",
          message: t("toastMessages.alerts.pleaseWait"),
          timeout: 0,
        });
        try {
          await alertsService.clone_by_id(
            store.state.selectedOrganization.identifier,
            toBeClonedID.value,
            {
              name: toBeCloneAlertName.value,
              folder_id: (folderIdToBeCloned.value as string) || "default",
            },
            folderIdToBeCloned.value,
          );
          dismiss();
          toast({
            variant: "success",
            message: t("toastMessages.alerts.alertClonedSuccessfully"),
          });
          showForm.value = false;
          // force (#14626): the list this refetches is the one the clone was
          // just added to, and an unforced fetchQuery answers from cache —
          // leaving the new row invisible until the user refreshes by hand.
          await showSavedAlert(folderIdToBeCloned.value);
        } catch (e: any) {
          dismiss();
          if (isAuthzOutageError(e)) return;
          if (e?.response?.status === 403) {
            showForm.value = false;
            return;
          }
          toast({
            variant: "error",
            message: e?.response?.data?.message,
          });
        } finally {
          isSubmitting.value = false;
        }
        return;
      }

      if (!toBeClonedAlert.value) {
        toast({
          variant: "error",
          message: t("toastMessages.alerts.alertNotFound"),
        });
        return;
      }
      if (!toBeClonestreamType.value) {
        toast({
          variant: "error",
          message: t("toastMessages.alerts.pleaseSelectStreamType"),
        });
        return;
      }
      if (!toBeClonestreamName.value) {
        toast({
          variant: "error",
          message: t("toastMessages.alerts.pleaseSelectStreamName"),
        });
        return;
      }
      isSubmitting.value = true;
      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.alerts.pleaseWait"),
        timeout: 0,
      });

      toBeClonedAlert.value.name = toBeCloneAlertName.value;
      toBeClonedAlert.value.stream_name = toBeClonestreamName.value;
      toBeClonedAlert.value.stream_type = toBeClonestreamType.value;
      // The destination, not the folder being cloned from (#14625): the create
      // endpoint refuses a body folder_id that disagrees with its ?folder=.
      toBeClonedAlert.value.folder_id = folderIdToBeCloned.value;
      try {
        //removed id from the alert payload
        if (toBeClonedAlert.value?.id) {
          delete toBeClonedAlert.value?.id;
        }
        //assigning the owner from the alert payload because the current logged in user will be the owner of the cloned alert
        toBeClonedAlert.value.owner = store.state.userInfo.email;
        //assigning the last_edited_by from the alert payload because the current logged in user will be the last_edited_by of the cloned alert
        toBeClonedAlert.value.last_edited_by = store.state.userInfo.email;
        //here using the folderIdToBeCloned.value because we need to clone the alert in the folder which is selected by the user
        alertsService
          .create_by_alert_id(
            store.state.selectedOrganization.identifier,
            toBeClonedAlert.value,
            folderIdToBeCloned.value,
          )
          .then(async (res) => {
            dismiss();
            if (res.data.code == 200) {
              toast({
                variant: "success",
                message: t("toastMessages.alerts.alertClonedSuccessfully"),
              });
              showForm.value = false;
              await showSavedAlert(folderIdToBeCloned.value);
            } else {
              toast({
                variant: "error",
                message: res.data.message,
              });
            }
          })
          .catch((e: any) => {
            dismiss();
            if (isAuthzOutageError(e)) return;
            if (e.response?.status == 403) {
              showForm.value = false;
              isSubmitting.value = false;
              return;
            }
            toast({
              variant: "error",
              message: e.response.data.message,
            });
          })
          .finally(() => {
            isSubmitting.value = false;
          });
      } catch (e: any) {
        showForm.value = true;
        isSubmitting.value = false;
        toast({
          variant: "error",
          message: e.data.message,
        });
      }
    };
    const refreshList = async (folderId?: string, options?: AlertSavedOptions) => {
      const resolvedFolderId = folderId || activeFolderId.value || "default";
      const { action, alert_id: editedId } = router.currentRoute.value.query;
      // An editor save lands here, and the editor opens alerts from their detail
      // cache (getAlertById): mark those stale, or a reopen within a minute shows
      // the pre-save copy.
      void queryClient.invalidateQueries({
        queryKey: alertKeys.all(store.state.selectedOrganization.identifier),
        predicate: (q: any) => q.queryKey[3] === "detail",
        refetchType: "none",
      });
      // The leave dialog's Save: the pending navigation decides where the user goes, so the list keeps its scope.
      if (options?.navigate === false) {
        await getAlertsFn(store, resolvedFolderId, "", true, "", true);
        if (filterQuery.value) filterAlertsByQuery(filterQuery.value);
        return;
      }
      await showSavedAlert(resolvedFolderId);
      await hideForm();
      pendingLanding.value =
        action === "update" && editedId ? String(editedId) : ALERT_LIST_SAVED_NEW;
    };
    const hideForm = async () => {
      showAddAlertDialog.value = false;
      // Drop the form-specific params the editor pushed, keep the rest (page included).
      const {
        action: _action,
        alert_id: _alertId,
        name: _name,
        alert_type: _alertType,
        ...rest
      } = router.currentRoute.value.query;
      // Unfiltered, so the alert just saved is in view whatever tile was selected before.
      await router.push({
        name: "alertList",
        query: {
          ...rest,
          org_identifier: store.state.selectedOrganization.identifier,
          folder: activeFolderId.value,
          tab: activeTab.value,
          state: ALERT_LIST_ALL_STATES,
        },
      });
      track("Button Click", {
        button: "Hide Form",
        page: "Add Alert",
      });
    };
    const alertWriteOrgId = useOrgId();
    const toggleAlertStateWrite = useMutation(() =>
      toggleAlertStateMutation(alertWriteOrgId.value),
    );
    const toggleAnomalyState = useMutation(() =>
      toggleAnomalyAlertStateMutation(alertWriteOrgId.value),
    );
    const cloneAnomalyAlert = useMutation(() => cloneAnomalyAlertMutation(alertWriteOrgId.value));
    const retrainAnomalyAlert = useMutation(() => retrainAnomalyMutation(alertWriteOrgId.value));

    // Only the entries that hold alert rows: the same scope also holds templates, destinations, sources and history, which a patch would re-stamp as fresh.
    const ALERT_ROW_KEYS = ["list", "search", "dependencies"];
    const alertRowEntries = (org: string) => ({
      queryKey: alertKeys.all(org),
      predicate: (q: any) => ALERT_ROW_KEYS.includes(q.queryKey[3]),
    });
    // Table rows are mapped copies, so a local field flip must also reach the cached raw rows every folder revisit re-renders from.
    const patchCachedAlert = (alertId: any, patch: Record<string, any>) => {
      if (!alertId) return;
      const id = String(alertId);
      const org = store.state.selectedOrganization.identifier;
      queryClient.setQueriesData(alertRowEntries(org), (cached: any) => {
        if (!Array.isArray(cached)) return undefined;
        let hit = false;
        const next = cached.map((r: any) => {
          if (String(r?.alert_id ?? r?.anomaly_id ?? r?.id) !== id) return r;
          hit = true;
          return { ...r, ...patch };
        });
        // `undefined` leaves an entry without this alert untouched instead of re-stamping it as fresh.
        return hit ? next : undefined;
      });
      // The editor reads the detail entry cache-first and a row patch cannot reach it; invalidated rather than removed so an in-flight editor read is not cancelled.
      void queryClient.invalidateQueries({
        queryKey: alertKeys.detail(org, id),
        refetchType: "none",
      });
    };

    // A delete is one row leaving a list the server has already confirmed. Splice
    // it out — of the rows, the filtered view, the selection AND the per-folder
    // cache a folder revisit is served from — instead of refetching every alert in
    // the folder behind a loading toast and the table's skeleton, which reads as a
    // page reload and takes the user's scroll and page with it.
    const dropAlerts = (alertIds: any[]) => {
      const gone = new Set(alertIds.filter(Boolean).map((id: any) => String(id)));
      if (!gone.size) return;
      dropAlertDrafts([...gone]);

      const keep = (row: any) => !gone.has(String(row?.alert_id));
      // Read before the splice below removes the rows this has to inspect.
      const droppedAnomaly = allAlerts.value.some(
        (row: any) => !keep(row) && row?.type === "anomaly",
      );
      allAlerts.value = allAlerts.value.filter(keep);
      filteredResults.value = filteredResults.value.filter(keep);
      // Anything that failed to delete stays selected, so a bulk retry is one click.
      selectedAlertIds.value = selectedAlertIds.value.filter((id: string) => !gone.has(String(id)));

      // Without this the row returns the moment the user leaves the folder and
      // comes back — that path reads the store, never the API. EVERY cached
      // folder, not just the active one: a cross-folder search deletes alerts
      // that live elsewhere, and that folder's own cache still holds them.
      const byFolder = store.state.organizationData.allAlertsListByFolderId;
      if (byFolder && typeof byFolder === "object") {
        const pruned = Object.fromEntries(
          Object.entries(byFolder).map(([folderId, rows]) => [
            folderId,
            Array.isArray(rows) ? rows.filter(keep) : rows,
          ]),
        );
        store.dispatch("setAllAlertsListByFolderId", pruned);
      }

      // The store copy above is not the only cache the list is served from: the
      // per-folder query entries are what a revisit inside staleTime reads, so
      // splice the rows out of every one of them too, and drop each deleted
      // alert's detail entry outright.
      const org = store.state.selectedOrganization.identifier;
      queryClient.setQueriesData(alertRowEntries(org), (cached: any) => {
        if (!Array.isArray(cached)) return undefined;
        const next = cached.filter(keep);
        return next.length === cached.length ? undefined : next;
      });
      gone.forEach((id: string) =>
        queryClient.removeQueries({ queryKey: alertKeys.detail(org, id) }),
      );
      queryClient.invalidateQueries({ queryKey: alertKeys.firing(org) });

      // The deletes that call this are direct service calls, so the anomaly scope has no mutation to drop it from.
      if (droppedAnomaly) queryClient.invalidateQueries({ queryKey: anomalyKeys.all(org) });

      // The alert is gone from every destination and template that referenced it.
      invalidateDependencyGraphCache();
    };

    const deleteAlertByAlertId = () => {
      alertsService
        .delete_by_alert_id(
          store.state.selectedOrganization.identifier,
          selectedDelete.value.alert_id,
          rowFolderId(selectedDelete.value),
        )
        .then(async (res: any) => {
          if (res.data.code == 200) {
            toast({
              variant: "success",
              message: res.data.message,
            });
            dropAlerts([selectedDelete.value.alert_id]);
          } else {
            toast({
              variant: "error",
              message: res.data.message,
            });
          }
        })
        .catch((err) => {
          if (err.response?.status == 403 || isAuthzOutageError(err)) {
            return;
          }
          if (err.response?.status === 409 && err.response?.data?.code === "child_referenced") {
            openReferenceConflict({
              alert_id: selectedDelete.value.alert_id,
              ...err.response.data,
            });
            return;
          }
          toast({
            variant: "error",
            message: err?.response?.data?.message || t("alerts.messages.deleteAlertFailed"),
          });
        });
      analytics.track("Button Click", {
        button: "Delete Alert",
        user_org: store.state.selectedOrganization.identifier,
        alert_name: selectedDelete.value.name,
        page: "Alerts",
      });
    };
    const showDeleteDialogFn = (props: any) => {
      if (anomalyRowLocked(props?.row)) return;
      selectedDelete.value = props.row;
      confirmDelete.value = true;
    };
    const filterColumns = (options: any[], val: String, update: Function) => {
      let filteredOptions: any[] = [];
      if (val === "") {
        update(() => {
          filteredOptions = [...options];
        });
        return filteredOptions;
      }
      update(() => {
        const value = val.toLowerCase();
        filteredOptions = options.filter((column: any) => column.toLowerCase().indexOf(value) > -1);
      });
      return filteredOptions;
    };
    const updateStreamName = (selectedOption: any) => {
      toBeClonestreamName.value = selectedOption;
    };
    const updateStreams = (resetStream = true) => {
      if (resetStream) toBeClonestreamName.value = "";
      if (streams.value[toBeClonestreamType.value]) {
        schemaList.value = streams.value[toBeClonestreamType.value];
        indexOptions.value = streams.value[toBeClonestreamType.value].map((data: any) => {
          return data.name;
        });
        updateStreamName(toBeClonestreamName.value);

        return;
      }

      if (!toBeClonestreamType.value) return Promise.resolve();

      isFetchingStreams.value = true;
      return getStreams(toBeClonestreamType.value, false)
        .then((res: any) => {
          streams.value[toBeClonestreamType.value] = res.list;
          schemaList.value = res.list;
          indexOptions.value = res.list.map((data: any) => {
            return data.name;
          });

          return Promise.resolve();
        })
        .catch(() => Promise.reject())
        .finally(() => (isFetchingStreams.value = false));
    };
    const filterStreams = (val: string, update: any) => {
      streamNames.value = filterColumns(indexOptions.value, val, update);
    };

    // Confirmed writes only, found by id at settle time, since a refresh mid-write replaces the row objects.
    const applyConfirmedState = (alertId: any, enabled: boolean): boolean => {
      const id = String(alertId);
      let left = false;
      confirmedWrites.set(id, { enabled, seq: alertsFetchSeq });
      for (const alert of filteredResults.value as any[]) {
        if (String(alert.alert_id) !== id) continue;
        alert.enabled = enabled;
        left = markIfLeftFilter(alert) || left;
      }
      patchCachedAlert(alertId, { enabled });
      patchStoredAlert(id, enabled);
      dropUnneededWrites();
      return left;
    };
    let withdrawLeftFilterNote: (() => void) | null = null;
    // A write that settles after the page is left must not announce on the page the user went to.
    let leftFilterNoteOwned = true;
    // A bulk write has no one row to undo, so the polite line is its only confirmation.
    const announceLeftFilter = (names: string[], enabled: boolean) => {
      if (!leftFilterNoteOwned || !names.length) return;
      const params = { name: raw(names[0]), count: names.length };
      withdrawLeftFilterNote?.();
      withdrawLeftFilterNote = announcePolite(
        enabled
          ? t("alerts.rowAction.resumedLeftFilter", params, names.length)
          : t("alerts.rowAction.pausedLeftFilter", params, names.length),
      );
    };
    onBeforeUnmount(() => {
      leftFilterNoteOwned = false;
      withdrawLeftFilterNote?.();
      withdrawLeftFilterNote = null;
    });
    // Turning off a cross-folder search restores the folder from the store's copy, so a write reaches that copy too.
    const patchStoredAlert = (id: string, enabled: boolean) => {
      const byFolder = store.state.organizationData.allAlertsListByFolderId;
      if (!byFolder || typeof byFolder !== "object") return;
      let hit = false;
      const next = Object.fromEntries(
        Object.entries(byFolder).map(([folderId, rows]) => [
          folderId,
          Array.isArray(rows)
            ? rows.map((r: any) => {
                if (String(r?.alert_id) !== id || r.enabled === enabled) return r;
                hit = true;
                return { ...r, enabled };
              })
            : rows,
        ]),
      );
      if (hit) store.dispatch("setAllAlertsListByFolderId", next);
    };

    // One toast per row write is its confirmation and the way back from a misclick; an undo offers no second undo.
    const confirmRowWrite = (
      row: any,
      enabled: boolean,
      leftFilter: boolean,
      undoable: boolean,
    ) => {
      const params = { name: raw(row.name), count: 1 };
      const message = enabled
        ? leftFilter
          ? t("alerts.rowAction.resumedLeftFilter", params, 1)
          : t("alerts.rowAction.resumed", params)
        : leftFilter
          ? t("alerts.rowAction.pausedLeftFilter", params, 1)
          : t("alerts.rowAction.paused", params);
      const close = toast({
        variant: "success",
        message,
        ...(undoable
          ? {
              action: {
                label: t("alerts.rowAction.undo"),
                handler: () => {
                  close();
                  void setAlertState(row, !enabled, false);
                },
              },
            }
          : {}),
      });
    };

    const setAlertState = (row: any, enabled: boolean, undoable = true) => {
      if (anomalyRowLocked(row)) return;
      alertStateLoadingMap.value[row.uuid] = true;

      // Two mutations, not one conditional invalidation: an anomaly row is also a config Overview renders.
      const toggle = row.type === "anomaly" ? toggleAnomalyState : toggleAlertStateWrite;

      return toggle
        .mutateAsync({
          alertId: row.alert_id,
          enabled,
          folderId: rowFolderId(row),
        })
        .then((res: any) => {
          const isEnabled = res.data.enabled;
          const left = applyConfirmedState(row.alert_id, isEnabled);
          confirmRowWrite(row, isEnabled, left && leftFilterNoteOwned, undoable);
        })
        .catch(() => {
          /* the mutation handler already toasts the failure; this only keeps the rejection handled */
        })
        .finally(() => {
          alertStateLoadingMap.value[row.uuid] = false;
        });
    };

    const toggleAlertState = (row: any) => setAlertState(row, !row?.enabled);

    const routeTo = (name: string) => {
      router.push({
        name: name,
        query: {
          action: "add",
          org_identifier: store.state.selectedOrganization.identifier,
          folder: activeFolderId.value,
        },
      });
    };

    const refreshDestination = async () => {
      await getDestinations(true);
    };

    const importAlert = () => {
      showImportAlertDialog.value = true;
      router.push({
        name: "alertList",
        query: {
          ...router.currentRoute.value.query,
          action: "import",
          org_identifier: store.state.selectedOrganization.identifier,
          folder: activeFolderId.value,
        },
      });
    };

    const alertStarterRef = ref<InstanceType<typeof AlertStarter> | null>(null);
    // Push a route, not just swap the view, so Back and discard return to the list.
    const openNewAlertForm = () => {
      if (activeTab.value !== "anomalyDetection") {
        showAddUpdateFn({});
        return;
      }
      router.push({
        name: "addAnomalyDetection",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          folder: activeFolderId.value,
          tab: activeTab.value,
        },
      });
    };
    // New alert opens the starter; with the button locked away, the form opens as before.
    const startNewAlert = () =>
      alertStarterRef.value ? alertStarterRef.value.openStarter() : showAddUpdateFn({});
    // The empty state already lists the other ways to start, so its New alert goes straight to the form.
    const startFromEmptyState = () =>
      anomalyTabLicenseLocked.value ? showAddUpdateFn({}) : openNewAlertForm();

    let justAddedTimer: ReturnType<typeof setTimeout> | undefined;
    // Client paging: the first marked row's page is found in the table's own sort order.
    const revealJustAdded = async (names: ReadonlySet<string>) => {
      const rows = oTableRef.value?.table?.getSortedRowModel?.().rows ?? [];
      const at = rows.findIndex((r: any) => names.has(r.original?.name));
      if (at < 0) return;
      const page = Math.floor(at / pageSize.value) + 1;
      if (page !== currentPage.value) {
        currentPage.value = page;
        oTableRef.value?.restorePage?.(page);
      }
      await nextTick();
      document
        .querySelector(
          `[data-test="alert-list-table"] [data-test="o2-table-row-${rows[at].index}"]`,
        )
        ?.scrollIntoView({ block: "nearest" });
    };
    const showJustAdded = async (added: JustAddedAlerts) => {
      await showSavedAlert(added.folderId);
      const names: ReadonlySet<string> = new Set(added.names);
      // A tab that hides every new alert would leave nothing to mark.
      if (activeTab.value !== "all" && !displayedAlerts.value.some((r: any) => names.has(r.name)))
        await onAlertTabChange("all");
      clearTimeout(justAddedTimer);
      justAddedNames.value = names;
      await nextTick();
      await revealJustAdded(names);
      justAddedTimer = setTimeout(() => (justAddedNames.value = new Set()), JUST_ADDED_MARK_MS);
    };
    // The starter's creations wait while the form covers the list, then land in their folder, marked.
    watch(
      [justAddedAlerts, showAddAlertDialog],
      ([added, formShown]) => {
        if (!added || formShown) return;
        const taken = takeJustAdded();
        if (taken) void showJustAdded(taken);
      },
      { immediate: true },
    );
    onBeforeUnmount(() => clearTimeout(justAddedTimer));

    // Raw split (no trim), the same rule AlertSectionTabs hides the Library tab by.
    const showAlertLibrary = computed(
      () => !(store.state.zoConfig?.custom_hide_menus ?? "").split(",").includes("alertLibrary"),
    );

    const goToAlertLibrary = () => {
      router.push({
        name: "alertLibrary",
        query: { org_identifier: store.state.selectedOrganization.identifier },
      });
    };

    const goToAlertInsights = () => {
      router.push({
        name: "alertInsights",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          folder: activeFolderId.value,
          tab: activeTab.value,
        },
      });
    };

    const goToAlertHistory = () => {
      router.push({
        name: "alertHistory",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          folder: activeFolderId.value,
          tab: activeTab.value,
        },
      });
    };

    // ── Export ────────────────────────────────────────────────────────────────
    // Export opens a dialog rather than downloading straight away: the same
    // definition can leave as JSON or as an openobserve_alert Terraform resource,
    // and the user picks there.
    const showExportDialog = ref(false);
    const alertsToExport = ref<Record<string, unknown>[]>([]);
    const exportFolderIds = ref<string[]>([]);
    // Converted here rather than inside the dialog: each resource type has its
    // own exporter, and the dialog only renders what it is handed.
    const alertsTerraform = computed(() =>
      alertsToTerraform(alertsToExport.value, { folderId: exportFolderIds.value }),
    );
    // Destination names only exist in the source org; Terraform keeps them for re-applying to it.
    const alertsJsonExport = computed(() =>
      alertsToExport.value.map((alert) =>
        alert.alert_type === "anomaly_detection"
          ? { ...alert, alert_destinations: [] }
          : { ...alert, destinations: [], recovery_destinations: [], warning_destinations: [] },
      ),
    );
    const exportLoading = ref(false);

    // The /export endpoint strips runtime fields from anomaly configs and works
    // for ordinary alerts too.
    const fetchAlertForExport = async (alertId: string) => {
      const res = await alertsService.export_by_id(
        store.state.selectedOrganization.identifier,
        alertId,
      );
      const data = res.data;
      // An id belongs to the alert that was exported, not to the one this
      // definition will create.
      if (data && Object.prototype.hasOwnProperty.call(data, "id")) delete data.id;
      return data;
    };

    const exportAlert = async (row: any) => {
      if (exportLoading.value || anomalyRowLocked(row)) return;
      exportLoading.value = true;
      try {
        const alert = await fetchAlertForExport(row.alert_id);
        if (!alert) throw new Error("empty export payload");
        alertsToExport.value = [alert];
        exportFolderIds.value = [rowFolderId(row)];
        showExportDialog.value = true;
      } catch (error: any) {
        if (error?.response?.status === 403) return;
        toast({
          variant: "error",
          message:
            raw(error?.response?.data?.message) ||
            t("toastMessages.alerts.errorExportingAlertsPleaseTryAgain"),
        });
      } finally {
        exportLoading.value = false;
      }
    };

    const onExportDownloaded = ({ count }: { format: string; count: number }) => {
      toast({
        variant: "success",
        message: t("toastMessages.alerts.successfullyExportedAlert", { count }, count),
      });
      selectedAlerts.value = [];
      allSelectedAlerts.value = false;
    };

    const triggerAlert = async (row: any) => {
      if (anomalyLicenseLocked.value && row?.type === "anomaly") return;
      try {
        const res = await alertsService.trigger_alert(
          store.state.selectedOrganization.identifier,
          row.alert_id,
          row.folder_name?.id,
        );
        // A lost claim or an ineligible row means nothing ran, so success would mislead.
        toast(
          res?.data?.claim_lost === true
            ? { variant: "warning", message: t("alerts.anomaly.detectionAlreadyRunning") }
            : res?.data?.ineligible === true
              ? {
                  variant: "warning",
                  message: res.data.message || t("alerts.messages.triggerAlertFailed"),
                }
              : res?.data?.warning
                ? { variant: "warning", message: raw(res.data.warning) }
                : { variant: "success", message: t("alerts.alertTriggeredSuccess") },
        );
        if (row.type === "anomaly") {
          await getAlertsFn(store, activeFolderId.value, "", true, "", true);
        }
      } catch (error: any) {
        if (error?.response?.status === 403 || isAuthzOutageError(error)) return;
        toast({
          variant: "error",
          message: error?.response?.data?.message || t("alerts.messages.triggerAlertFailed"),
        });
      }
    };

    const retrainAnomaly = async (row: any) => {
      if (anomalyLicenseLocked.value) return;
      try {
        await retrainAnomalyAlert.mutateAsync(row.alert_id);
        row.status = "training";
        // Patched, not invalidated: refetching the whole folder for one cell would take the scroll with it.
        patchCachedAlert(row.alert_id, { status: "training" });
        toast({
          variant: "success",
          message: t("toastMessages.alerts.retrainingTriggered"),
        });
      } catch (error: any) {
        if (error?.response?.status === 403 || isAuthzOutageError(error)) return;
        toast({
          variant: "error",
          message: error?.response?.data?.message || t("alerts.messages.triggerRetrainingFailed"),
        });
      }
    };

    const updateActiveFolderId = async (newVal: any) => {
      if (ignoreFolderSync) {
        ignoreFolderSync = false;
        return;
      }
      //this is the condition we kept because when we we click on the any folder that is there in the the row when we do search across folders
      //at that time if it is the same folder it wont trigger the watch and it will show the alerts of the filtered only
      //so we are fetching the alerts by the folderId and then filtering the alerts by the activeTab this is done explicitly on only if users clicks on same folder
      if (newVal == activeFolderId.value) {
        if (isRestoringState.value) {
          // Force fresh fetch from backend (cache may be stale after add/edit on another route)
          isRestoringState.value = false;
          await getAlertsFn(store, newVal);
          if (searchAcrossFolders.value && searchQuery.value) {
            await getAlertsFn(store, activeFolderId.value, searchQuery.value);
            filterAlertsByTab();
          } else if (filterQuery.value) {
            filterAlertsByQuery(filterQuery.value);
          } else {
            filterAlertsByTab();
          }
          return;
        }
        await getAlertsByFolderId(store, newVal);
        filterAlertsByTab();
        // A folder set while this one reloaded (an old edit link's own folder) is newer; don't restore this one over it.
        if (activeFolderId.value != newVal) return;
      }
      // When restoring state from a prior navigation, skip clearing search filters
      if (isRestoringState.value) {
        isRestoringState.value = false;
        await getAlertsFn(store, newVal);
        if (filterQuery.value) {
          filterAlertsByQuery(filterQuery.value);
        } else {
          filterAlertsByTab();
        }
        activeFolderId.value = newVal;
        return;
      }
      //here we are resetting the searchQuery, filterQuery, searchAcrossFolders, allSelectedAlerts, selectedAlerts
      //here we only reset if the value is not null
      if (searchQuery.value) searchQuery.value = "";
      if (filterQuery.value) filterQuery.value = "";
      if (searchAcrossFolders.value) searchAcrossFolders.value = false;
      if (tagFilter.value.length) tagFilter.value = [];
      if (allSelectedAlerts.value) allSelectedAlerts.value = false;
      if (selectedAlerts.value) selectedAlerts.value = [];
      activeFolderId.value = newVal;
      //here we are resetting the selected alerts
      //this is done because we need to reset the selected alerts when the user is changing the folder
      //this is not needed but we are doing it to avoid any potential issues
      filteredResults.value?.forEach((alert: any) => {
        alert.selected = false;
      });
    };

    const editAlert = async (row: any) => {
      if (rowAnomalyLocked(row)) return;
      // SLO alerts are authored on the SLO page: the generic editor has no way
      // to represent one (no stream, no query, a different condition), and
      // saving from it would either fail forever or strip the SLO wiring.
      const sloRoute = sloAlertEditRoute(row, store.state.selectedOrganization.identifier);
      if (sloRoute) {
        await router.push(sloRoute);
        return;
      }
      if (isUnplaceableSloAlert(row)) {
        // An SLO alert whose SLO cannot be resolved. Falling through would open
        // the generic editor on an alert it cannot represent.
        toast({ variant: "error", message: t("alerts.sloAlertUnplaceable") });
        return;
      }
      // Anomaly detection rows route to the dedicated edit page
      if (row.type === "anomaly") {
        await router.push({
          name: "editAnomalyDetection",
          params: { anomaly_id: row.alert_id },
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
            folder: rowFolderId(row),
            tab: activeTab.value,
          },
        });
        return;
      }
      // Don't fetch alert data here - let the watcher handle it to avoid duplicate API calls
      // Just trigger the route change with alert_id, the watcher will fetch and call showAddUpdateFn
      await router.push({
        name: "alertList",
        query: {
          ...router.currentRoute.value.query,
          alert_id: row.alert_id,
          action: "update",
          name: row.name,
          org_identifier: store.state.selectedOrganization.identifier,
          folder: rowFolderId(row),
        },
      });
    };

    const moveAlertToAnotherFolder = (row: any) => {
      if (anomalyRowLocked(row)) return;
      showMoveAlertDialog.value = true;
      if (row.type === "anomaly") {
        selectedAlertToMove.value = [];
        selectedAnomalyConfigsToMove.value = [row.alert_id];
      } else {
        selectedAlertToMove.value = [row.alert_id];
        selectedAnomalyConfigsToMove.value = [];
      }
      activeFolderToMove.value = rowFolderId(row);
    };

    // A delete inside the dependency popover — reload the current folder's alerts
    // so the table drops the removed row.
    // Forced: a cached reload would paint the deleted alert straight back.
    const onDependencyDeleted = () => getAlertsFn(store, activeFolderId.value, "", true, "", true);

    const updateAcrossFolders = async (activeFolderId: any, selectedFolderId: any) => {
      //here we are fetching the alerts of the selected folder first and then fetching the alerts of the active folder
      // A post-write reload, so both folders force past staleTime.
      if (selectedFolderId === activeFolderId) {
        await getAlertsFn(store, activeFolderId, "", true, "", true);
      } else {
        await getAlertsFn(store, selectedFolderId, "", false, "", true);
        await getAlertsFn(store, activeFolderId, "", true, "", true);
      }
      showMoveAlertDialog.value = false;
      selectedAlertToMove.value = [];
      selectedAnomalyConfigsToMove.value = [];
      activeFolderToMove.value = "";
      selectedAlerts.value = [];
      allSelectedAlerts.value = false;
    };

    const moveMultipleAlerts = () => {
      showMoveAlertDialog.value = true;
      selectedAlertToMove.value = selectedAlerts.value
        .filter((alert: any) => alert.type !== "anomaly")
        .map((alert: any) => alert.alert_id);
      selectedAnomalyConfigsToMove.value = selectedAlerts.value
        .filter((alert: any) => alert.type === "anomaly")
        .map((alert: any) => alert.alert_id);
      // The move route checks each alert itself, so a selection spanning folders names no source folder.
      const folders = groupByFolder(selectedAlerts.value);
      activeFolderToMove.value = folders.length === 1 ? folders[0][0] : "";
    };

    const dynamicQueryModel = computed({
      get() {
        return searchAcrossFolders.value ? searchQuery.value : filterQuery.value;
      },
      set(value) {
        if (searchAcrossFolders.value) {
          searchQuery.value = value;
          // filterQuery.value = value;
        } else {
          filterQuery.value = value;
          // searchQuery.value = value;
        }
      },
    });

    const clearSearchHistory = () => {
      searchQuery.value = "";
      filteredResults.value = [];
    };

    const debouncedSearch = debounce(async (query) => {
      if (!query) return;
      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.alerts.pleaseWaitWhileSearchingForDashboards"),
        timeout: 0,
      });
      dismiss();
      await getAlertsFn(store, activeFolderId.value, query);
    }, 600);

    watch(filterQuery, (newVal) => {
      if (newVal == "") {
        filterAlertsByTab();
      }
      if (newVal) {
        filterAlertsByQuery(newVal);
      }
    });
    watch(searchAcrossFolders, (newVal) => {
      selectedAlerts.value = [];
      allSelectedAlerts.value = false;
      if (newVal) {
        //here we are setting the searchQuery to null and then setting the filterQuery to the searchQuery
        //this is done because we want to clear the searchQuery and then set the filterQuery to the searchQuery
        searchQuery.value = null;
        searchQuery.value = filterQuery.value;
        filterQuery.value = null;
        // An empty term never reaches the searchQuery watcher, so the widened list is loaded here.
        if (!searchQuery.value) void getAlertsByFolderId(store, activeFolderId.value);
      }
      if (!newVal) {
        //here we are restoring the current folder's alerts and re-filtering by the active tab
        //this ensures cross-folder results are cleared and only the current folder's data is shown
        const currentFolderAlerts =
          store.state.organizationData.allAlertsListByFolderId[activeFolderId.value] || [];
        allAlerts.value = currentFolderAlerts;
        filterQuery.value = null;
        searchQuery.value = null;
        filterAlertsByTab();
        // An all-folders entry never loaded this folder on its own.
        void getAlertsByFolderId(store, activeFolderId.value);
      }
    });
    // Persist filter state to Vuex so it survives navigation to add/edit screens
    // Closing the editor remounts FolderList, whose first emit would otherwise clear the active search as a same-folder click.
    watch([showAddAlertDialog, showImportAlertDialog], ([adding, importing]) => {
      if (
        !adding &&
        !importing &&
        (searchQuery.value || filterQuery.value || searchAcrossFolders.value)
      ) {
        isRestoringState.value = true;
      }
    });
    watch(
      [searchQuery, filterQuery, searchAcrossFolders, sortBy, sortOrder, pageSize, currentPage],
      () => {
        Object.assign(savedAlertListFilters, {
          searchQuery: searchQuery.value || "",
          filterQuery: filterQuery.value || "",
          searchAcrossFolders: !!searchAcrossFolders.value,
          sortBy: sortBy.value,
          sortOrder: sortOrder.value,
          perPage: pageSize.value,
          currentPage: currentPage.value,
        });
      },
    );
    // The table keeps its page across data changes (a refresh, a toggle), so a new filter, search, tab or sort starts at page 1 here.
    watch(
      [
        stateFilters,
        activeTab,
        searchQuery,
        filterQuery,
        searchAcrossFolders,
        tagFilter,
        sortBy,
        sortOrder,
      ],
      () => {
        leftFilterIds.value.clear();
        currentPage.value = 1;
        oTableRef.value?.restorePage?.(1);
      },
    );
    // A refresh or delete that shrinks the list must not leave the table on a page past its end.
    watch(
      () => displayedAlerts.value.length,
      (count) => {
        if (loading.value || !count) return;
        const last = Math.ceil(count / pageSize.value);
        const shown = (oTableRef.value?.table?.getState?.().pagination?.pageIndex ?? 0) + 1;
        if (shown <= last) return;
        currentPage.value = last;
        oTableRef.value?.restorePage?.(last);
      },
      { flush: "post" },
    );
    // Bulk actions read the selection from the unfiltered scope, so rows a tag hides must not stay selected.
    watch(tagFilter, () => {
      selectedAlerts.value = [];
      allSelectedAlerts.value = false;
    });
    watch(activeTab, async (newVal) => {
      if (tagFilter.value.length) tagFilter.value = [];
      //here we are resetting the filterQuery when the activeTab is changed
      //this is done because we need to trigger again the filterQuery watch
      if (filterQuery.value) {
        let tempQuery = filterQuery.value;
        filterQuery.value = null;
        await nextTick();
        filterQuery.value = tempQuery;
      }
      //here we are filtering the alerts by the activeTab
      filterAlertsByTab();

      // Update URL query parameter to persist tab state across page refreshes
      router.push({
        query: { ...router.currentRoute.value.query, tab: newVal },
      });
    });

    const openMenu = (event: Event, _row?: unknown) => {
      event.stopPropagation();
    };

    const multipleExportAlert = async () => {
      if (exportLoading.value) return;
      exportLoading.value = true;
      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.alerts.exportingAlerts"),
        timeout: 0, // Set timeout to 0 to keep it showing until dismissed
      });
      try {
        const selected = selectedAlerts.value as any[];
        const fetched = await Promise.all(
          selected.map((alert: any) => fetchAlertForExport(alert.alert_id)),
        );
        const usable = fetched.filter(Boolean);
        // Every fetch coming back empty is a failure, not an export of nothing:
        // without this the dialog opens on a blank definition.
        if (!usable.length) throw new Error("empty export payload");
        alertsToExport.value = usable;
        exportFolderIds.value = selected.filter((_, i) => fetched[i]).map(rowFolderId);
        showExportDialog.value = true;

        // A definition that came back empty is a gap in the export. Dropping it
        // quietly would leave the success toast reporting the smaller count as
        // though everything had been exported.
        const missing = selected.filter((_, i) => !fetched[i]).map((alert: any) => alert.name);
        if (missing.length) {
          toast({
            variant: "warning",
            message: t("toastMessages.alerts.someAlertsCouldNotBeExported", {
              names: missing.join(", "),
            }),
          });
        }
      } catch (error: any) {
        console.error("Error exporting alerts:", error);
        if (error?.response?.status === 403) return;
        toast({
          variant: "error",
          message: t("toastMessages.alerts.errorExportingAlertsPleaseTryAgain"),
        });
      } finally {
        dismiss();
        exportLoading.value = false;
      }
    };
    const computedOwner = (owner: string) => {
      if (!owner) {
        return "--";
      }
      if (owner.length > 15) {
        const firstTen = owner.substring(0, 7);
        const lastFour = owner.substring(owner.length - 4);
        return firstTen + "****" + lastFour;
      }
      return owner;
    };

    //this function is used to refresh the imported alerts
    const refreshImportedAlerts = async (store: any, folderId: any) => {
      await getAlertsFn(store, folderId, "", true, "", true);
    };
    const updateFolderIdToBeCloned = (folderId: any) => {
      folderIdToBeCloned.value = folderId.value;
    };

    // V1 format: {or: [...]} or {and: [...]}
    function transformToExpression(data: any, wrap = true): any {
      if (!data) return null;

      const keys = Object.keys(data);
      if (keys.length !== 1) return null;

      const label = keys[0].toUpperCase(); // AND or OR
      const itemsArray = data[label.toLowerCase()];

      const parts = itemsArray.map((item: any) => {
        if (item.and || item.or) {
          return transformToExpression(item, true); // wrap nested groups
        } else {
          const column = item.column;
          const operator = item.operator;
          const value = typeof item.value === "string" ? `'${item.value}'` : item.value;
          return `${column} ${operator} ${value}`;
        }
      });

      const joined = parts.join(` ${label} `);
      return wrap ? `(${joined})` : joined;
    }

    //this function is used to filter the alerts by the local search not the global search
    //this will be used when the user is searching for the alerts in the same folder
    const filterAlertsByQuery = (query: string) => {
      let tempResults = allAlerts.value.filter((alert: any) =>
        alert.name.toLowerCase().includes(query.toLowerCase()),
      );
      filteredResults.value = tempResults.filter((alert: any) => {
        if (activeTab.value === "scheduled") {
          return !alert.is_real_time && alert.alert_type !== "Composite";
        } else if (activeTab.value === "realTime") {
          return alert.is_real_time === true;
        } else if (activeTab.value === "anomalyDetection") {
          return alert.is_real_time === "anomaly";
        } else if (activeTab.value === "composite") {
          return alert.alert_type === "Composite";
        } else {
          return true;
        }
      });
    };

    const bulkToggleBusy = ref<"pause" | "resume" | null>(null);
    // Each bulk write gets a number, so only the latest one may set the summary, the busy state and the selection.
    let bulkRequestSeq = 0;
    const bulkToggleAlerts = async (action: "pause" | "resume") => {
      // Synchronous, so a second bulk write can't start before the first one's busy state renders.
      if (bulkWriteBusy.value) return;
      const isResuming = action === "resume";
      const alertsToToggle = selectedAlerts.value.filter((alert: any) =>
        isResuming ? !alert.enabled : alert.enabled,
      );

      if (alertsToToggle.length === 0) {
        toast({
          variant: "error",
          message: isResuming
            ? t("toastMessages.alerts.noAlertsToResume")
            : t("toastMessages.alerts.noAlertsToPause"),
        });
        return;
      }

      const request = ++bulkRequestSeq;
      bulkToggleBusy.value = action;
      let failed: any[] = [];
      let failureMessage: I18nText | null = null;
      try {
        const groups = groupByFolder(alertsToToggle);
        const results = await Promise.allSettled(
          groups.map(([folder, rows]) =>
            alertsService.bulkToggleState(
              store.state.selectedOrganization.identifier,
              isResuming,
              { ids: rows.map((a: any) => a.alert_id), names: rows.map((a: any) => a.name) },
              folder,
            ),
          ),
        );
        // Only when every folder's request failed is it the request's error; otherwise those rows count as failed.
        const rejected = results.filter((r) => r.status === "rejected");
        if (rejected.length && rejected.length === results.length) {
          const ordinary = rejected.find((r) => !isAuthzOutageError(r.reason));
          throw (ordinary ?? rejected[0]).reason;
        }
        const refused = new Set<string>();
        let needsErrorToast = false;
        results.forEach((result, i) => {
          const ids =
            result.status === "fulfilled"
              ? (result.value?.data?.unsuccessful ?? [])
              : groups[i][1].map((a: any) => a.alert_id);
          if (ids.length && (result.status === "fulfilled" || !isAuthzOutageError(result.reason))) {
            needsErrorToast = true;
          }
          for (const id of ids) refused.add(String(id));
        });
        failed = alertsToToggle.filter((a: any) => refused.has(String(a.alert_id)));
        queryClient.invalidateQueries({
          queryKey: alertKeys.firing(store.state.selectedOrganization.identifier),
        });
        const leftRows = alertsToToggle.filter(
          (row: any) =>
            !refused.has(String(row.alert_id)) && applyConfirmedState(row.alert_id, isResuming),
        );
        announceLeftFilter(
          leftRows.map((row: any) => String(row.name)),
          isResuming,
        );
        if (failed.length && needsErrorToast) {
          const params = { failed: failed.length, total: alertsToToggle.length };
          failureMessage = isResuming
            ? t("alerts.rowAction.bulkResumeFailed", params, alertsToToggle.length)
            : t("alerts.rowAction.bulkPauseFailed", params, alertsToToggle.length);
        }
      } catch (error: any) {
        failed = alertsToToggle;
        console.error(`Error ${action}ing alerts:`, error);
        if (error?.response?.status !== 403 && !isAuthzOutageError(error))
          failureMessage = isResuming
            ? t("toastMessages.alerts.errorResumingAlerts")
            : t("toastMessages.alerts.errorPausingAlerts");
      }
      if (request !== bulkRequestSeq) return;
      bulkToggleBusy.value = null;
      // No success toast: the rows' buttons, tags and the tile counts already show the result.
      if (!failed.length) {
        selectedAlerts.value = [];
        return;
      }
      if (failureMessage) toast({ variant: "error", message: failureMessage });
      // Only the rows that failed stay selected, so a retry is one click.
      selectedAlertIds.value = failed.map((a: any) => a.alert_id);
      for (const row of filteredResults.value as any[]) row.selected = false;
    };

    const confirmBulkDelete = ref<boolean>(false);
    const bulkDeleteLoading = ref<boolean>(false);
    // While one bulk write runs, the other bulk actions are inactive, so two writes never race on one selection.
    const bulkWriteBusy = computed(() => bulkToggleBusy.value !== null || bulkDeleteLoading.value);
    const swallowWhileBulkBusy = (event: Event) => {
      if (!bulkWriteBusy.value || !activates(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    const openBulkDeleteDialog = () => {
      if (bulkWriteBusy.value) return;
      confirmBulkDelete.value = true;
    };

    const bulkDeleteAlerts = async () => {
      if (bulkWriteBusy.value) return;
      bulkDeleteLoading.value = true;
      const dismiss = toast({
        variant: "loading",
        message: t("toastMessages.alerts.deletingAlerts"),
        timeout: 0,
      });

      try {
        if (selectedAlerts.value.length === 0) {
          toast({
            variant: "error",
            message: t("toastMessages.alerts.noAlertsSelectedForDeletion"),
          });
          dismiss();
          return;
        }

        const org = String(store.state.selectedOrganization.identifier);
        const requested = selectedAlerts.value.map((row: AlertRowRef) => String(row?.alert_id));
        const groups = groupByFolder(selectedAlerts.value);
        const results = await Promise.allSettled(
          groups.map(([folder, rows]) =>
            alertsService.bulkDelete(org, { ids: rows.map((a: any) => a.alert_id) }, folder),
          ),
        );
        // A 503 mid-batch still lists the alerts it deleted; those must leave the list.
        const deletedBeforeFailure = (result: PromiseSettledResult<any>): string[] => {
          if (result.status !== "rejected") return [];
          const done = result.reason?.response?.data?.successful;
          return Array.isArray(done) ? done.map(String) : [];
        };
        // Only when every folder's request failed outright is it the request's error; otherwise those rows count as failed.
        const rejected = results.find((r) => r.status === "rejected");
        if (
          rejected &&
          results.every((r) => r.status === "rejected" && !deletedBeforeFailure(r).length)
        )
          throw rejected.reason;
        const replies = results.map((result, i) => {
          if (result.status === "fulfilled") return result.value?.data;
          const done = new Set(deletedBeforeFailure(result));
          return {
            successful: [...done],
            unsuccessful: groups[i][1]
              .filter((a: any) => !done.has(String(a.alert_id)))
              .map((a: any) => ({ alert_id: a.alert_id })),
          };
        });

        dismiss();

        // `successful` carries the ids the server actually deleted; the shape has
        // varied, so accept a bare id or an object carrying one.
        const recognised = replies.every((reply: any) => Array.isArray(reply?.successful));
        const successful = replies.flatMap((reply: any) =>
          Array.isArray(reply?.successful) ? reply.successful : [],
        );
        const unsuccessful = replies.flatMap((reply: any) =>
          Array.isArray(reply?.unsuccessful) ? reply.unsuccessful : [],
        );
        const failCount = unsuccessful.length;
        const successCount = recognised ? successful.length : requested.length - failCount;
        const referenceFailure = unsuccessful.find(
          (failure: any) => failure.code === "child_referenced",
        );
        if (referenceFailure) openReferenceConflict(referenceFailure);

        if (failCount > 0 && successCount > 0) {
          toast({
            variant: "warning",
            message: t("toastMessages.alerts.alertsDeletedWithFailures", {
              count: successCount,
              failed: failCount,
            }),
            timeout: 5000,
          });
        } else if (failCount > 0) {
          toast({
            variant: "error",
            message: t("toastMessages.alerts.failedToDeleteAlerts", { count: failCount }),
          });
        } else {
          toast({
            variant: "success",
            message: t("toastMessages.alerts.alertsDeletedSuccessfully", { count: successCount }),
          });
        }

        // An unrecognised reply is NOT taken as "all of them" — splicing rows the
        // server may have kept would show a delete that never happened; refetch and
        // let the server say.
        if (recognised) {
          dropAlerts(successful.map((entry: any) => entry?.alert_id ?? entry?.id ?? entry));
        } else {
          selectedAlerts.value = [];
          queryClient.invalidateQueries({ queryKey: alertKeys.firing(org) });
          // Forced: the point of this branch is to hear it from the server, and an
          // unforced read inside staleTime answers from cache without asking.
          await getAlertsFn(store, activeFolderId.value, "", true, "", true);
          if (filterQuery.value) filterAlertsByQuery(filterQuery.value);
          // The list may now show another folder, so each alert is asked for by id and only a 404 proves it gone.
          dropAlertDrafts(
            await findDeletedAlertIds(requested, (id) => alertsService.get_by_alert_id(org, id)),
          );
        }
      } catch (error: any) {
        dismiss();

        // Show error message from response if available
        const errorMessage =
          error.response?.data?.message ||
          error?.message ||
          t("alerts.messages.bulkDeleteAlertsFailed");
        if (error.response?.status !== 403 && error?.status !== 403) {
          toast({
            variant: "error",
            message: errorMessage,
          });
        }
      } finally {
        bulkDeleteLoading.value = false;
      }

      confirmBulkDelete.value = false;
    };

    // ── Keyboard shortcuts ──────────────────────────────────────────────
    useShortcuts([
      {
        id: "alertsCreate",
        handler: () => {
          if (isInputFocused() || anomalyTabLicenseLocked.value || createDenied.value) return;
          if (!templates.value.length) {
            // The editor and import screens replace the list, so `n` there has no button to explain.
            const listShown = !showAddAlertDialog.value && !showImportAlertDialog.value;
            if (newAlertNeedsTemplate.value && listShown) {
              toast({ variant: "warning", message: t("alerts.noTemplatesMsg") });
            }
            return;
          }
          startNewAlert();
        },
      },
      {
        id: "alertsImport",
        handler: () => {
          if (isInputFocused() || createDenied.value) return;
          importAlert();
        },
      },
      {
        id: "alertsRefresh",
        handler: () => {
          if (isInputFocused()) return;
          retryAlerts();
        },
      },
      {
        id: "alertsFocusSearch",
        handler: () => {
          focusSearchInput("alert-list-search-input");
        },
      },
    ]);

    return {
      alertDoor,
      alertRca,
      alertAutoResolve,
      toBeClonedID,
      assistantGlyph,
      downtimesEnabled,
      muteDialogOpen,
      muteSelection,
      muteAndRefresh,
      openMuteDialog,
      oncallEnabled,
      oncallTeamName,
      lgUp,
      raw,
      t,
      store,
      router,
      onDependencyDeleted,
      columns,
      recencyLevel,
      alertRowClass,
      alertRowStyle,
      landedRowIndex,
      typeIconName,
      typeIconClass,
      isSloRow,
      sloLabel,
      goToSlo,
      stateCounts,
      summaryStats,
      dashTip,
      showDashReason,
      stateFilters,
      stateFilterEmptied,
      showSetupSteps,
      setupStep,
      emptyFolderElsewhere,
      listFiltered,
      statusErrorEmpty,
      noTemplatesEmpty,
      newAlertNeedsTemplate,
      noFiringCopy,
      statusUnavailable,
      listLoadFailed,
      levelFilter,
      levelFilterLabel,
      clearLevelFilter,
      tagFilter,
      availableTags,
      displayedAlerts,
      leftFilterIds,
      onStatSelect,
      onStateFiltersUpdate,
      bulkToggleBusy,
      refreshing,
      formData,
      hideForm,
      confirmDelete,
      selectedDelete,
      updateStreams,
      updateStreamName,
      refreshList,
      pageSize,
      pageSizeOptions,
      sortBy,
      sortOrder,
      currentPage,
      onPageChange,
      oTableRef,
      addAlert,
      isUpdated,
      showAddUpdateFn,
      alertStarterRef,
      openNewAlertForm,
      startNewAlert,
      startFromEmptyState,
      editFolderId,
      editorKey,
      handleActionQuery,
      showDeleteDialogFn,
      duplicateAlert,
      showAddAlertDialog,
      alertDrafts,
      hasNewDraft,
      newDraftSavedAt,
      showForm,
      toBeCloneAlertName,
      toBeClonedAlert,
      isCloneSourceLoading,
      toBeClonedIsAnomaly,
      toBeClonedIsComposite,
      toBeClonestreamType,
      toBeClonestreamName,
      streamTypes,
      filterColumns,
      filterStreams,
      streamNames,
      submitForm,
      schemaList,
      indexOptions,
      streams,
      isFetchingStreams,
      loading,
      fetching,
      tableKeepsRows,
      lastUpdatedAt,
      forbidden,
      foldersForbidden,
      createDenied,
      newAlertUnavailableReason,
      isSubmitting,
      filterQuery,
      getImageURL,
      activeTab,
      destinations,
      verifyOrganizationStatus,
      folders,
      splitterModel,
      alertStateLoadingMap,
      showRunOutcome,
      realtimeChipOf,
      isMutedFiring,
      isAnomalyDataReadinessStatus,
      isAckedFiring,
      canAcknowledgeRow,
      acknowledgeRow,
      isAlertScopedMute,
      rowActionTarget,
      rowMuteRef,
      muteAlertContext,
      openRowMuteDialog,
      bulkMuteAlert,
      openBulkMuteDialog,
      muteRowFor,
      muteRowUntilClear,
      extendRow,
      endRowMute,
      downtimeRowActions,
      downtimeLinkOf,
      openExtendUntil,
      extendUntilOpen,
      extendUntilRow,
      runOutcomeTooltip,
      toggleAlertState,
      templates,
      routeTo,
      refreshDestination,
      showImportAlertDialog,
      importAlert,
      showAlertLibrary,
      goToAlertLibrary,
      goToAlertInsights,
      goToAlertHistory,
      getTemplates,
      refreshTemplates,
      exportAlert,
      showExportDialog,
      alertsToExport,
      alertsJsonExport,
      alertsTerraform,
      onExportDownloaded,
      triggerAlert,
      retrainAnomaly,
      updateActiveFolderId,
      activeFolderId,
      editAlert,
      deleteAlertByAlertId,
      showMoveAlertDialog,
      selectedAlertToMove,
      selectedAnomalyConfigsToMove,
      moveAlertToAnotherFolder,
      activeFolderToMove,
      updateAcrossFolders,
      selectedAlerts,
      selectedAlertIds,
      moveMultipleAlerts,
      dynamicQueryModel,
      searchAcrossFolders,
      searchQuery,
      clearSearchHistory,
      filteredResults,
      triggerExpand,
      formatGroupCount,
      allSelectedAlerts,
      copyToClipboard,
      openMenu,
      getAlertsFn,
      multipleExportAlert,
      computedOwner,
      tabs,
      alertTabs,
      filterAlertsByTab,
      showHistoryDrawer,
      selectedHistoryAlertId,
      selectedHistoryAlertName,
      refreshImportedAlerts,
      folderIdToBeCloned,
      updateFolderIdToBeCloned,
      transformToExpression,
      filterAlertsByQuery,
      bulkToggleAlerts,
      bulkWriteBusy,
      swallowWhileBulkBusy,
      openBulkDeleteDialog,
      bulkDeleteAlerts,
      confirmBulkDelete,
      bulkDeleteLoading,
      config,
      isCompactToolbar,
      isAnomalyDetectionEnabled,
      anomalyLicenseLocked,
      anomalyLockedReason,
      anomalyTabLicenseLocked,
      rowAnomalyLocked,
      anomalyRowLocked,
      refreshAlerts,
      retryAlerts,
      onAlertTabChange,
      referenceDrawerOpen,
      referenceAlertId,
      referenceRows,
      hiddenReferenceCount,
      referenceConflictCode,
      handleReferenceOpen,
      navigateToReference,
    };
  },
});
</script>
