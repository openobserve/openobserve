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
  <div class="rounded-default p-0" data-test="incident-detail-page">
    <OPageLayout
      :back="{
        onClick: close,
        label: t('alerts.incidents.goBack'),
        dataTest: 'incident-detail-back-btn',
      }"
      :title="incidentDetails ? undefined : t('alerts.incidents.incident')"
      :subtitle="incidentDetails ? t('alerts.incidents.incident') : undefined"
      title-overflow="visible"
      tabs-below
      bleed
    >
      <!-- Incident name — click the title to rename, Enter or blur saves,
           Escape restores. Replaces a hand-rolled input plus an Edit button and
           a Save/Cancel pair in #actions: three affordances for one field, and
           a mode the rest of the app no longer has. -->
      <template v-if="incidentDetails" #title>
        <OInlineEdit
          :model-value="incidentDetails.title ?? ''"
          data-test="incident-detail-title"
          :aria-label="t('alerts.incidents.title_field')"
          :edit-hint="t('alerts.incidents.editIncidentTitleTooltip')"
          @edit-start="isEditingTitle = true"
          @commit="saveTitleEdit"
          @cancel="isEditingTitle = false"
        />
      </template>

      <!-- Status, Severity, Alerts badges — trail immediately after the title
           (soft dot-badge variant used in the Incident list). -->
      <template #title-trail>
        <template v-if="incidentDetails && !isEditingTitle">
          <!-- The header chips are the only status and severity controls, so they work on every tab. -->
          <ODropdown align="start">
            <template #trigger>
              <OTag
                type="incidentStatus"
                :value="incidentDetails.status"
                clickable
                :disabled="updating"
                :aria-label="
                  t('alerts.incidents.overview.changeStatus', {
                    status: getStatusLabel(incidentDetails.status),
                  })
                "
                data-test="incident-detail-status-chip"
                >{{ getStatusLabel(incidentDetails.status)
                }}<OIcon name="expand-more" size="xs" aria-hidden="true"
              /></OTag>
            </template>
            <ODropdownItem
              v-for="option in statusOptions"
              :key="option.value"
              role="menuitemradio"
              :aria-checked="editableStatus === option.value"
              :description="option.help"
              :data-test="`incident-status-menu-${option.value}`"
              @select="
                editableStatus !== option.value &&
                handleStatusChange(option.value as 'open' | 'acknowledged' | 'resolved')
              "
            >
              <span :class="{ 'text-accent': editableStatus === option.value }">{{
                option.label
              }}</span>
              <template #icon-right>
                <OIcon
                  name="check"
                  size="sm"
                  class="ms-auto"
                  :class="editableStatus === option.value ? 'text-accent' : 'invisible'"
                />
              </template>
            </ODropdownItem>
          </ODropdown>

          <span
            v-if="incidentDetails.acknowledged_by"
            class="inline-flex cursor-default items-center gap-1"
          >
            <span class="text-text-secondary text-xs">{{
              t("alerts.incidents.acknowledgedBy")
            }}</span>
            <OUserCell :value="incidentDetails.acknowledged_by" />
          </span>

          <ODropdown align="start">
            <template #trigger>
              <OTag
                type="severity"
                :value="incidentDetails.severity"
                clickable
                :disabled="updating"
                :aria-label="
                  t('alerts.incidents.overview.changeSeverity', {
                    severity: incidentDetails.severity,
                  })
                "
                data-test="incident-detail-severity-chip"
                >{{ incidentDetails.severity
                }}<OIcon name="expand-more" size="xs" aria-hidden="true"
              /></OTag>
            </template>
            <ODropdownItem
              v-for="option in severityOptions"
              :key="option.value"
              role="menuitemradio"
              :aria-checked="editableSeverity === option.value"
              :data-test="`incident-severity-menu-${option.value}`"
              @select="
                editableSeverity !== option.value &&
                handleSeverityChange(option.value as 'P1' | 'P2' | 'P3' | 'P4')
              "
            >
              <OTag type="severity" :value="option.value" size="sm" />
              <span :class="{ 'text-accent': editableSeverity === option.value }">{{
                option.word
              }}</span>
              <template #icon-right>
                <OIcon
                  name="check"
                  size="sm"
                  class="ms-auto"
                  :class="editableSeverity === option.value ? 'text-accent' : 'invisible'"
                />
              </template>
            </ODropdownItem>
          </ODropdown>

          <OTag type="countChip" value="alerts" data-test="incident-detail-firings-chip">{{
            firingsChip
          }}</OTag>

          <span v-if="externalSources.length" class="inline-flex cursor-default">
            <OTag variant="default-outline" data-test="incident-external-source-badge">
              <OIcon name="webhook" size="xs" />
              {{ externalSources.join(", ") }}
            </OTag>
            <OTooltip
              :content="
                raw(t('alerts.incidents.externalSourceTooltip') + ': ' + externalSources.join(', '))
              "
            />
          </span>

          <!-- Only the security badge follows, and it waits for the chip, so the skeleton's growth moves nothing. -->
          <OSkeleton
            v-if="liveChip === 'loading'"
            animation="none"
            class="h-5 w-36 rounded-full"
            :aria-label="t('common.loading')"
          />
          <span
            v-else-if="liveChip"
            class="inline-flex cursor-default"
            data-test="incident-detail-live-chip"
          >
            <OTag
              :variant="liveChip.firing ? 'warning-soft' : 'default-soft'"
              :dot="liveChip.firing"
              size="sm"
              :label="liveChip.label"
            />
            <OTooltip v-if="liveChip.tooltip" :content="liveChip.tooltip" />
          </span>

          <OTag
            v-if="findingBadge && liveChip !== 'loading'"
            :variant="findingBadge.quiet ? 'error-soft' : 'default-soft'"
            icon="shield"
            :label="findingBadge.label"
            data-test="incident-detail-security-source"
          />
          <LinkedRecordTag
            v-if="incidentDetails.linked_ids?.length"
            kind="case"
            size="sm"
            :ids="incidentDetails.linked_ids"
          />
        </template>
      </template>

      <template #actions>
        <template v-if="incidentDetails">
          <OButton
            v-if="autoResolveShown"
            variant="outline"
            size="sm"
            icon-left="build"
            data-test="incident-autoresolve-triage"
            @click="triageWithAutoResolve"
          >
            {{
              autoResolveLiveRunId
                ? t("autoresolve.incident.viewRun")
                : t("autoresolve.incident.triage")
            }}
          </OButton>
          <OButton
            variant="outline"
            size="icon-md"
            icon-left="refresh"
            :loading="refreshing"
            :aria-label="refreshLabel"
            data-test="incident-detail-refresh-btn"
            @click="refreshDetails"
            ><OTooltip :content="refreshLabel"
          /></OButton>
          <OButton
            v-if="incidentDetails.status === 'open'"
            variant="primary"
            size="sm"
            :loading="updating"
            :aria-label="t('alerts.incidents.acknowledgeAriaLabel')"
            @click="acknowledgeIncident"
            ><OIcon name="check-circle" size="sm" aria-hidden="true" />{{
              t("alerts.incidents.acknowledge")
            }}<OTooltip :delay="500" :content="t('alerts.incidents.markAsAcknowledgedTooltip')"
          /></OButton>
          <OButton
            v-if="incidentDetails.status !== 'resolved'"
            variant="outline"
            size="sm"
            :loading="updating"
            @click="resolveIncident"
            ><OIcon name="task-alt" size="sm" />{{ t("alerts.incidents.resolve")
            }}<OTooltip :delay="500" :content="t('alerts.incidents.markAsResolvedTooltip')"
          /></OButton>
          <OButton
            v-if="incidentDetails.status === 'resolved'"
            variant="outline"
            size="sm"
            :loading="updating"
            @click="reopenIncident"
            ><OIcon name="refresh" size="sm" />{{ t("alerts.incidents.reopen")
            }}<OTooltip :delay="500" :content="t('alerts.incidents.reopenIncidentTooltip')"
          /></OButton>
        </template>
      </template>

      <template v-if="incidentDetails" #header-tabs>
        <div class="flex items-center">
          <OTabs
            v-model="activeTab"
            align="left"
            class="min-w-0 flex-1"
            mobile-arrows
            :breakpoint="0"
            reorderable
            @reorder="onTabReorder"
          >
            <OTab
              v-for="tab in shownTabs"
              :key="tab"
              :name="tab"
              :label="tab === 'alertTriggers' ? undefined : tabLabels[tab]"
              :data-test="TAB_TEST_IDS[tab]"
              :suffix-icon="isCorrelationTab(tab) && correlationLocked ? 'lock' : undefined"
              :tooltip="
                isCorrelationTab(tab) && correlationLocked ? correlationLockedReason : undefined
              "
            >
              <template v-if="tab === 'alertTriggers'" #default>
                <div class="flex items-center gap-1.5">
                  <span>{{ tabLabels.alertTriggers }}</span>
                  <OTag
                    v-if="!loading"
                    type="countChip"
                    value="neutral"
                    data-test="incident-alert-triggers-count"
                    >{{ triggerRowCount }}</OTag
                  >
                </div>
              </template>
            </OTab>
          </OTabs>
        </div>
      </template>

      <!-- Content -->
      <div
        v-if="!loading && incidentDetails"
        class="bg-card-glass-bg flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <div v-if="incidentDetails.muted_by_downtime_id" class="shrink-0 px-3 pt-2">
          <OBanner
            variant="warning"
            dense
            inline-actions
            icon="notifications-paused"
            data-test="incident-detail-muted-banner"
          >
            {{ mutedBannerText }}
            <template #actions>
              <OButton
                variant="ghost"
                size="sm"
                data-test="incident-detail-muted-view"
                @click="openMutingDowntime"
              >
                {{ t("toastMessages.downtimes.viewDowntime") }}
              </OButton>
            </template>
          </OBanner>
        </div>
        <!-- Tab Content Container -->
        <div class="flex flex-1 overflow-hidden">
          <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
            <!-- Incident Analysis tab: its own analysis column + thread column (02 E5) -->
            <IncidentRCAAnalysis
              v-if="activeTab === 'incidentAnalysis' || activeTab === 'report'"
              :view="activeTab === 'report' ? 'report' : 'analysis'"
              :org-id="incidentOrgId"
              :incident-id="incidentDetails?.id || ''"
              :rca="rcaSummary"
              :report-run="rcaReportRun"
              :viewed-run="rcaViewedRun"
              :history="rcaHistory"
              :stale="rcaStale"
              :error="rcaError"
              :report-text="rcaReportText"
              :report-verdict="rcaReportVerdict"
              :report-loading="rcaReportLoading"
              :report-failed="rcaReportFailed"
              :thread-run-id="rcaThreadRunId"
              :thread-live="rcaThreadLive"
              :thread-run-is-v1="rcaThreadRunIsV1"
              :thread="rcaThread"
              :thread-status="rcaThreadStatus"
              :run-summary="rcaRunSummary"
              :run-summary-status="rcaRunSummaryStatus"
              :steering="rcaSteering"
              :steering-status="rcaSteeringStatus"
              :triggering="rcaTriggering"
              :cancelling="rcaCancelling"
              :resume-run-id="rcaResumeRunId"
              :resuming="rcaResuming"
              :incident-title="incidentDetails?.title || ''"
              :refusal="rcaRefusal"
              :analyze-credit-cost="aiCreditCosts?.incident ?? null"
              :reanalyze-credit-cost="aiCreditCosts?.incident_reanalysis ?? null"
              :firings="analysisCase ? (analysisCase.triggers ?? []) : triggers"
              :alerts-now="analysisCaseId ? null : rcaAlertsNow"
              :incident-events="analysisCaseId ? null : rcaIncidentEvents"
              :from-case="rcaFromCase"
              :linked-cases="rcaLinkedCases"
              :autoresolve-compose="autoResolveCompose"
              @trigger-rca="triggerRca"
              @cancel-rca="cancelRca"
              @view-run="viewRcaRun"
              @retry-live="retryRcaLive"
              @resume-rca="resumeRca"
              @ask-ai="askAboutRca"
              @open-report="activeTab = 'report'"
              @open-analysis="activeTab = 'incidentAnalysis'"
              @retry-report="retryRcaReport"
              @retry-case="retryAnalysisSource"
            />

            <!-- Tab Content Area -->
            <div
              v-else
              class="relative flex flex-1 flex-col overflow-hidden pt-4 pb-2"
              :class="{
                'px-page-edge': activeTab !== 'logs' || !!findingLogsRoute,
              }"
            >
              <div
                v-if="activeTab === 'overview'"
                class="flex flex-1 flex-col gap-3 overflow-y-auto"
                data-test="incident-overview"
              >
                <IncidentLinksStrip
                  :incident="incidentDetails"
                  :links="incidentDetails.links ?? []"
                />
                <div class="flex shrink-0 gap-3 max-lg:flex-col">
                  <IncidentOverviewTimeline
                    class="min-w-0 lg:flex-2"
                    :incident="incidentDetails"
                    :triggers="triggers"
                    :zone="zone"
                    :now="nowMicros"
                    :correlated-by="getCorrelationMethodLabel(incidentDetails.key_type)"
                  />
                  <div class="flex min-w-0 flex-col gap-3 lg:flex-1">
                    <!-- Who this incident woke. Absent entirely when it paged
                         nobody, which is also the OSS and on-call-disabled
                         case, so no feature flag is needed. -->
                    <div
                      v-if="oncallResponse"
                      class="border-card-glass-border rounded-default bg-card-glass-bg flex min-h-0 shrink flex-col overflow-hidden border"
                      data-test="incident-oncall-panel"
                    >
                      <div class="px-4 pt-2 pb-1">
                        <div class="text-text-heading text-sm font-semibold">
                          {{ t("alerts.incidents.onCall") }}
                        </div>
                      </div>
                      <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pb-3">
                        <!-- Which team is carrying this, at what priority. The
                             panel used to answer neither, so an incident named
                             no owner while the record behind it did. -->
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallTeam") }}
                          </span>
                          <OTruncatedText class="text-text-body text-xs">
                            {{ raw(oncallTeamName) }}
                          </OTruncatedText>
                        </div>
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallPriority") }}
                          </span>
                          <OTag type="alertPriority" :value="oncallPriority" size="sm" />
                        </div>
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallState") }}
                          </span>
                          <OTag
                            type="oncallResponseState"
                            :value="oncallResponse.state"
                            size="sm"
                          />
                        </div>
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallOpened") }}
                          </span>
                          <OTimeCell
                            :value="oncallResponse.opened_at"
                            unit="us"
                            :timezone="store.state.timezone"
                          />
                        </div>
                        <!-- Who answered, and when. An unanswered page is the
                             fact worth a colour: it is still climbing. -->
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallAckedBy") }}
                          </span>
                          <OUserCell
                            v-if="oncallResponse.acked_by"
                            :value="oncallResponse.acked_by"
                          />
                          <span v-else class="text-status-warning-text text-xs">
                            {{ t("alerts.incidents.onCallUnanswered") }}
                          </span>
                        </div>
                        <!-- A snoozed page looks identical to a quiet one, and
                             it is the reading that gets an incident forgotten. -->
                        <div
                          v-if="oncallResponse.snoozed_until"
                          class="flex items-center justify-between gap-2"
                          data-test="incident-oncall-snoozed"
                        >
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallSnoozedUntil") }}
                          </span>
                          <OTimeCell
                            :value="oncallResponse.snoozed_until"
                            unit="us"
                            :timezone="store.state.timezone"
                          />
                        </div>
                        <div
                          v-if="oncallResponse.closed_at"
                          class="flex items-center justify-between gap-2"
                        >
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallResolved") }}
                          </span>
                          <OTimeCell
                            :value="oncallResponse.closed_at"
                            unit="us"
                            :timezone="store.state.timezone"
                          />
                        </div>
                        <!-- The ladder ran a second time because the record
                             changed hands. Without it the timeline reads as one
                             very long escalation. -->
                        <div
                          v-if="(oncallResponse.ladder_run ?? 1) > 1"
                          class="flex items-center justify-between gap-2"
                          data-test="incident-oncall-ladder-run"
                        >
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallLadderRun") }}
                          </span>
                          <span class="text-text-body text-xs">
                            {{ raw(String(oncallResponse.ladder_run)) }}
                          </span>
                        </div>

                        <!-- Impacted teams are paged alongside the owner to
                             contain the blast radius. Listing only the first
                             record hid every one of them. -->
                        <div
                          v-if="oncallLiaisons.length"
                          class="border-border-default flex flex-col gap-1 border-t pt-2"
                          data-test="incident-oncall-liaisons"
                        >
                          <span class="text-text-secondary text-xs">
                            {{ t("alerts.incidents.onCallAlsoPaged") }}
                          </span>
                          <span
                            v-for="liaison in oncallLiaisons"
                            :key="liaison.id"
                            class="flex items-center justify-between gap-2"
                          >
                            <OTruncatedText class="text-text-body text-xs">
                              {{ raw(oncallTeamNameFor(liaison.team_id)) }}
                            </OTruncatedText>
                            <OTag type="oncallResponseState" :value="liaison.state" size="sm" />
                          </span>
                        </div>

                        <router-link
                          class="text-accent text-xs"
                          :to="{
                            name: 'onCallResponseDetail',
                            params: { responseId: oncallResponse.id },
                            query: { org_identifier: store.state.selectedOrganization.identifier },
                          }"
                          data-test="incident-oncall-link"
                        >
                          {{ t("alerts.incidents.openPage") }}
                        </router-link>
                      </div>
                    </div>

                    <OCard variant="glass" data-test="incident-overview-dimensions">
                      <OCardSection role="header" dense>
                        <h2 class="text-text-heading text-sm font-semibold">
                          {{ t("alerts.incidents.stableDimensions") }}
                        </h2>
                      </OCardSection>
                      <OCardSection role="body" dense>
                        <dl
                          v-if="services.length || overviewDimensions.length"
                          class="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)]"
                        >
                          <template v-if="services.length">
                            <dt
                              class="text-text-secondary border-border-default border-b py-2 text-xs"
                            >
                              {{ t("alerts.incidents.overview.servicesAffected") }}
                            </dt>
                            <dd
                              class="text-text-body border-border-default flex min-w-0 items-baseline gap-1.5 border-b py-2 text-sm"
                              data-test="incident-overview-services"
                            >
                              <span class="text-text-heading font-semibold tabular-nums">{{
                                services.length.toLocaleString(locale)
                              }}</span>
                              <span class="text-text-secondary">·</span>
                              <span
                                class="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5"
                                data-test="incident-detail-dimension-service"
                              >
                                <span
                                  v-for="(service, index) in shownServices"
                                  :key="service.key"
                                  class="min-w-0"
                                >
                                  <router-link
                                    v-if="!tracesLocked"
                                    :to="serviceRoute(service.key, 'services-catalog')"
                                    class="text-accent hover:underline"
                                    data-test="incident-overview-service-link"
                                    ><ServiceNameLabel
                                      :service-key="service.key"
                                      :display-name="service.display"
                                  /></router-link>
                                  <ServiceNameLabel
                                    v-else
                                    :service-key="service.key"
                                    :display-name="service.display"
                                  /><template v-if="index < shownServices.length - 1">,</template>
                                </span>
                                <OPopover
                                  v-if="moreServices.length"
                                  side="bottom"
                                  align="start"
                                  :aria-label="t('alerts.incidents.overview.servicesAffected')"
                                >
                                  <template #trigger>
                                    <OButton
                                      variant="ghost-primary"
                                      size="xs"
                                      data-test="incident-overview-services-more"
                                      >{{
                                        t("alerts.incidents.overview.servicesMore", {
                                          count: moreServices.length,
                                        })
                                      }}</OButton
                                    >
                                  </template>
                                  <ul
                                    class="flex max-h-64 max-w-80 flex-col gap-1 overflow-y-auto p-3 text-sm"
                                    data-test="incident-overview-services-list"
                                  >
                                    <li v-for="service in moreServices" :key="service.key">
                                      <router-link
                                        v-if="!tracesLocked"
                                        :to="serviceRoute(service.key, 'services-catalog')"
                                        class="text-accent hover:underline"
                                        data-test="incident-overview-service-link"
                                        ><ServiceNameLabel
                                          :service-key="service.key"
                                          :display-name="service.display"
                                      /></router-link>
                                      <ServiceNameLabel
                                        v-else
                                        :service-key="service.key"
                                        :display-name="service.display"
                                      />
                                    </li>
                                  </ul>
                                </OPopover>
                                <OTooltip
                                  v-if="mapBuilt"
                                  :content="tracesLockedReason"
                                  :disabled="!tracesLocked"
                                >
                                  <OButton
                                    variant="ghost-primary"
                                    size="xs"
                                    :icon-left="tracesLocked ? 'lock' : undefined"
                                    :aria-disabled="tracesLocked || undefined"
                                    data-test="incident-overview-service-graph"
                                    @click="openServiceGraph"
                                    >{{ t("alerts.incidents.overview.serviceGraph") }}</OButton
                                  >
                                </OTooltip>
                              </span>
                            </dd>
                          </template>
                          <template v-for="(dim, index) in overviewDimensions" :key="dim.key">
                            <dt
                              class="text-text-secondary border-border-default border-b py-2 text-xs"
                              :class="{ 'border-b-0': index === overviewDimensions.length - 1 }"
                              data-test="incident-dimension-row"
                            >
                              {{ dim.label }}
                            </dt>
                            <dd
                              class="text-text-body border-border-default border-b py-2 text-sm break-words"
                              :class="{ 'border-b-0': index === overviewDimensions.length - 1 }"
                              data-test="incident-dimension-value"
                            >
                              {{ dim.value }}
                            </dd>
                          </template>
                        </dl>
                        <p v-else class="text-text-secondary py-2 text-sm">
                          {{ t("alerts.incidents.noDimensionsAvailable") }}
                        </p>
                      </OCardSection>
                    </OCard>
                  </div>
                </div>
                <AiFactoryImpactCard :incident-id="incidentDetails.id" />
                <IncidentOverviewAlerts
                  :triggers="triggers"
                  :definitions="incidentDetails.alerts ?? []"
                  :rows="alertListRows"
                  :zone="zone"
                  :now="nowMicros"
                  :open="incidentDetails.status !== 'resolved'"
                />
              </div>

              <!-- Activity Tab Content -->
              <IncidentTimeline
                v-if="activeTab === 'activity'"
                :org-id="store.state.selectedOrganization.identifier"
                :incident-id="incidentDetails?.id || ''"
                :visible="activeTab === 'activity'"
                :refresh-trigger="timelineRefreshTrigger"
                :format-time="momentOf"
                :format-span="spanOf"
              />
              <div v-if="activeTab === 'serviceGraph'" class="absolute inset-0 flex flex-col">
                <IncidentServiceMapTab :key="incidentDetails.id" :incident="incidentDetails" />
              </div>

              <!-- Alert Triggers Tab Content -->
              <div v-if="activeTab === 'alertTriggers'" class="flex flex-1 overflow-hidden">
                <!-- Left Section: Alert Triggers Table -->
                <div class="flex flex-1 flex-col overflow-hidden pe-2 pt-4">
                  <div
                    :class="[
                      'border-card-glass-border rounded-default flex flex-1 flex-col overflow-hidden border',
                    ]"
                  >
                    <IncidentAlertTriggersTable
                      :triggers="tableTriggers"
                      :isDarkMode="isDarkMode"
                      :show-correlation-reason="false"
                      :selected-row-id="selectedTriggerRowId"
                      hide-empty-columns
                      @row-click="handleTriggerRowClick"
                    />
                  </div>
                </div>

                <!-- Right Section: Trigger Details -->
                <div class="flex w-100 flex-shrink-0 flex-col pt-4">
                  <div
                    :class="[
                      'border-card-glass-border rounded-default flex flex-1 flex-col overflow-hidden border',
                    ]"
                  >
                    <!-- Header -->
                    <div
                      :class="[
                        '!bg-theme-table-header-bg flex flex-shrink-0 items-center gap-2 border-b px-3 py-2',
                        'border-border-default',
                      ]"
                    >
                      <OIcon name="info" size="sm" class="opacity-80" />
                      <span
                        :class="'text-text-secondary'"
                        class="text-sm font-semibold"
                        data-test="incident-trigger-details-header"
                      >
                        {{
                          isFinding
                            ? t("alerts.incidents.findingDetailsHeader")
                            : t("alerts.incidents.alertDetailsHeader")
                        }}
                      </span>
                      <div v-if="selectedAlert" class="ms-auto flex items-center gap-1">
                        <OButton
                          v-if="selectedLogsHref"
                          as="a"
                          variant="ghost"
                          size="icon-sm"
                          icon-left="article"
                          :href="selectedLogsHref"
                          target="_blank"
                          rel="noopener"
                          :aria-label="t('alerts.incidents.logsAtFireTime')"
                          data-test="incident-trigger-logs-btn"
                          ><OTooltip :content="t('alerts.incidents.logsAtFireTime')"
                        /></OButton>
                        <OButton
                          v-if="selectedAlertRoute"
                          variant="ghost"
                          size="icon-sm"
                          icon-left="open-in-new"
                          :aria-label="t('alerts.incidents.panel.openAlert')"
                          data-test="incident-trigger-open-alert-btn"
                          @click="openSelectedAlert"
                          ><OTooltip :content="t('alerts.incidents.panel.openAlert')"
                        /></OButton>
                      </div>
                    </div>
                    <!-- Content -->
                    <div class="flex-1 overflow-auto p-3" data-test="incident-trigger-details-body">
                      <!-- A finding has no alert rule behind it, so the panel shows the finding. -->
                      <IncidentFindingDetails
                        v-if="isFinding && (!alerts || alerts.length === 0)"
                        :facts="findingFactsShown"
                      />

                      <!-- An external alert, or one deleted since it fired, has no definition here. -->
                      <div
                        v-else-if="selectedAlertId !== null && !selectedAlert"
                        :class="'text-text-muted'"
                        class="mt-8 text-center text-sm italic"
                        data-test="incident-trigger-definition-unavailable"
                      >
                        {{ t("alerts.incidents.alertDefinitionUnavailable") }}
                      </div>

                      <!-- No alerts available -->
                      <div
                        v-else-if="!alerts || alerts.length === 0"
                        :class="'text-text-muted'"
                        class="text-sm italic"
                      >
                        {{ t("alerts.incidents.noAlertDetailsAvailable") }}
                      </div>

                      <!-- No trigger selected -->
                      <div
                        v-else-if="!selectedAlert"
                        :class="'text-text-muted'"
                        class="mt-8 text-center text-sm italic"
                      >
                        {{ t("alerts.incidents.clickOnTriggerToViewDetails") }}
                      </div>

                      <!-- Alert details -->
                      <div v-else class="flex flex-col gap-3">
                        <!-- Alert Configuration Section -->
                        <div class="space-y-2">
                          <!-- Alert Name -->
                          <div class="flex flex-col gap-0.5">
                            <span :class="'text-text-secondary'" class="text-3xs">
                              {{ t("alerts.incidents.alertName") }}
                            </span>
                            <span :class="'text-text-body'" class="text-sm font-medium">
                              {{ selectedAlert?.name || raw("N/A") }}
                            </span>
                          </div>

                          <!-- Composite members have no stream/query — show the type. -->
                          <div
                            v-if="selectedAlert?.alert_type === 'composite'"
                            class="flex flex-col gap-0.5"
                          >
                            <span :class="'text-text-secondary'" class="text-3xs">
                              {{ t("alerts.alertType") }}
                            </span>
                            <OTag type="alertType" :value="'composite'" class="w-fit" />
                          </div>

                          <!-- Stream Type & Name -->
                          <div v-if="!isSelectedComposite" class="grid grid-cols-2 gap-2">
                            <div class="flex flex-col gap-0.5">
                              <span :class="'text-text-secondary'" class="text-3xs">
                                {{ t("alerts.streamType") }}
                              </span>
                              <OTag
                                type="streamType"
                                :value="selectedAlert?.stream_type || raw('N/A')"
                                class="w-fit"
                              />
                            </div>
                            <div class="flex flex-col gap-0.5">
                              <span :class="'text-text-secondary'" class="text-3xs">
                                {{ t("alerts.stream_name") }}
                              </span>
                              <OTruncatedText :class="'text-text-body'" class="text-sm font-medium">
                                {{ selectedAlert?.stream_name || raw("N/A") }}
                              </OTruncatedText>
                            </div>
                          </div>

                          <!-- Threshold & Period -->
                          <div v-if="!isSelectedComposite" class="grid grid-cols-2 gap-2">
                            <div class="flex flex-col gap-0.5">
                              <span :class="'text-text-secondary'" class="text-3xs">
                                {{ t("alerts.messages.thresholdMarkLine") }}
                              </span>
                              <span
                                :class="'text-text-body'"
                                class="text-sm font-medium"
                                data-test="incident-alert-threshold"
                              >
                                {{ selectedAlert?.trigger_condition?.operator || "" }}
                                {{ formatThreshold(selectedAlert?.trigger_condition?.threshold) }}
                              </span>
                            </div>
                            <div class="flex flex-col gap-0.5">
                              <span :class="'text-text-secondary'" class="text-3xs">
                                {{ t("alerts.incidents.period") }}
                              </span>
                              <span :class="'text-text-body'" class="text-sm font-medium">
                                {{ formatPeriod(selectedAlert?.trigger_condition?.period) }}
                              </span>
                            </div>
                          </div>

                          <!-- Frequency & Silence -->
                          <div v-if="!isSelectedComposite" class="grid grid-cols-2 gap-2">
                            <div class="flex flex-col gap-0.5">
                              <span :class="'text-text-secondary'" class="text-3xs">
                                {{ t("alerts.incidents.frequency") }}
                              </span>
                              <span :class="'text-text-body'" class="text-sm font-medium">
                                {{ formatFrequency(selectedAlert?.trigger_condition) }}
                              </span>
                            </div>
                            <div class="flex flex-col gap-0.5">
                              <span :class="'text-text-secondary'" class="text-3xs">
                                {{ t("alerts.incidents.silence") }}
                              </span>
                              <span
                                :class="'text-text-body'"
                                class="text-sm font-medium"
                                data-test="incident-alert-silence"
                              >
                                {{ formatSilence(selectedAlert?.trigger_condition?.silence) }}
                              </span>
                            </div>
                          </div>
                        </div>

                        <!-- Alert Conditions Section -->
                        <div
                          v-if="!isSelectedComposite"
                          :class="[
                            'rounded-default border-card-glass-border rounded-default flex flex-col border',
                          ]"
                          class="h-98 overflow-hidden"
                        >
                          <div
                            :class="[
                              '!bg-theme-table-header-bg flex flex-shrink-0 items-center justify-between border-b px-2.5 py-1.5',
                              'border-border-default',
                            ]"
                          >
                            <span :class="'text-text-secondary'" class="text-2xs font-semibold">
                              {{
                                selectedAlert?.query_condition?.type === "sql"
                                  ? t("alerts.alertDetails.sqlQuery")
                                  : selectedAlert?.query_condition?.type === "promql"
                                    ? t("alerts.alertDetails.promqlQuery")
                                    : t("alerts.alertDetails.conditions")
                              }}
                            </span>
                          </div>
                          <div class="flex-1 overflow-y-auto p-2.5">
                            <!-- SQL Query -->
                            <div v-if="selectedAlert?.query_condition?.sql">
                              <pre
                                :class="[
                                  'text-compact overflow-x-auto break-words whitespace-pre-wrap',
                                  'text-text-body',
                                ]"
                                >{{ selectedAlert?.query_condition?.sql }}</pre>
                            </div>

                            <!-- PromQL Query -->
                            <div v-else-if="selectedAlert?.query_condition?.promql">
                              <pre
                                :class="[
                                  'text-compact overflow-x-auto break-words whitespace-pre-wrap',
                                  'text-text-body',
                                ]"
                                >{{ selectedAlert?.query_condition?.promql }}</pre>
                            </div>

                            <!-- Custom Conditions -->
                            <div v-else-if="selectedAlert?.query_condition?.conditions">
                              <pre
                                :class="[
                                  'text-compact overflow-x-auto break-words whitespace-pre-wrap',
                                  'text-text-body',
                                ]"
                                >{{ t("alerts.incidents.ifPrefix") }} {{
                                  formatCustomConditions(selectedAlert?.query_condition?.conditions)
                                }}</pre>
                            </div>

                            <!-- No conditions -->
                            <div v-else :class="'text-text-muted'" class="text-sm italic">
                              {{ t("alerts.incidents.noConditionsDefined") }}
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- Logs Tab Content -->
              <template v-if="activeTab === 'logs' && findingLogsRoute">
                <div
                  v-if="findingItemQuery.isLoading.value"
                  class="flex flex-1 items-center justify-center p-4"
                  data-test="incident-finding-logs-loading"
                >
                  <OSpinner />
                </div>
                <IssueLogsLink
                  v-else
                  :route="findingLogsRoute"
                  :streams="findingLogStreams"
                  :ended="findingEndUs !== null"
                />
              </template>
              <LicenseDeniedState
                v-else-if="correlationLocked && isCorrelationTab(activeTab)"
                :features="['correlation']"
                data-test="incident-correlation-license-denied"
              />
              <div
                v-else-if="activeTab === 'logs'"
                class="flex h-full flex-1 flex-col overflow-hidden"
              >
                <!-- Loading State -->
                <div
                  v-if="correlationLoading"
                  class="flex h-[70vh] flex-1 flex-col items-center justify-center"
                >
                  <OSpinner
                    size="lg"
                    class="mb-4"
                    data-test="incident-telemetry-loading-indicator"
                  />
                </div>

                <!-- Error/No Data State -->
                <div
                  v-else-if="correlationError || !hasCorrelatedData || !hasAnyStreams"
                  class="flex h-full flex-1 flex-col items-center justify-center gap-2"
                >
                  <OIcon
                    :name="
                      correlationError
                        ? correlationError.includes('disambiguation fields')
                          ? 'warning'
                          : 'error-outline'
                        : 'info-outline'
                    "
                    :class="[
                      'h-16 w-16',
                      correlationError
                        ? correlationError.includes('disambiguation fields')
                          ? 'text-warning'
                          : 'text-status-negative'
                        : 'text-text-muted',
                    ]"
                  />
                  <div class="mt-3 text-xl font-semibold">
                    {{
                      correlationError || telemetryEmptyText(t("alerts.incidents.noCorrelatedLogs"))
                    }}
                  </div>
                  <div
                    v-if="correlationError && correlationError.includes('disambiguation fields')"
                    class="text-text-secondary mt-2 max-w-125 text-center text-sm"
                  >
                    {{ t("alerts.incidents.disambiguationChangedMessage") }}
                  </div>
                  <OButton
                    v-if="correlationError && !correlationError.includes('disambiguation fields')"
                    variant="outline"
                    size="md"
                    @click="refreshCorrelation"
                    class="mt-3"
                    ><OIcon name="refresh" size="sm" class="me-1" />{{ t("common.retry") }}</OButton
                  >
                </div>

                <!-- Success State - CorrelatedLogsTable -->
                <div
                  v-else-if="hasCorrelatedData && correlationData"
                  class="flex h-full flex-1 flex-col overflow-hidden"
                >
                  <div
                    v-for="stream in alertLogStreams"
                    :key="stream.stream_name"
                    class="border-card-glass-border flex flex-wrap items-center gap-1.5 border-b border-solid px-3 py-1 text-xs"
                    data-test="incident-alert-log-stream"
                  >
                    <span class="font-medium">{{ stream.stream_name }}</span>
                    <OTag v-for="alert in stream.alerts" :key="alert.id" type="fieldTag"
                      ><OIcon name="notifications-active" size="xs" class="me-0.5" />{{
                        alert.name
                      }}</OTag
                    >
                    <template v-if="stream.alert_condition">
                      <span class="text-text-secondary">{{
                        t("correlation.alertFilteredBy")
                      }}</span>
                      <OTag type="fieldTag">{{ stream.alert_condition }}</OTag>
                    </template>
                  </div>
                  <OInlineNotice
                    v-for="name in alertBlockedStreams.logs"
                    :key="name"
                    class="px-3"
                    wrap
                    :text="t('correlation.alertLogsBlocked', { stream: name })"
                    data-test="incident-alert-log-stream-blocked"
                  />
                  <CorrelatedLogsTable
                    :service-name="correlationData.serviceName"
                    :matched-dimensions="actualMatchedDimensions"
                    :additional-dimensions="{}"
                    :log-streams="correlationData.logStreams"
                    :source-stream="'incidents'"
                    :source-type="'incidents'"
                    :available-dimensions="availableDimensions"
                    :semantic-groups="semanticGroups"
                    :fts-fields="ftsFields"
                    :time-range="telemetryTimeRange"
                    :hide-view-related-button="true"
                    :hide-search-term-actions="true"
                    :hide-dimension-filters="true"
                    :hide-reset-filters-button="true"
                    indent-header
                  />
                </div>
              </div>

              <!-- Metrics Tab Content -->
              <div
                v-else-if="activeTab === 'metrics'"
                class="flex h-full flex-1 flex-col overflow-hidden"
              >
                <!-- Loading State -->
                <div
                  v-if="correlationLoading"
                  class="flex h-full flex-1 flex-col items-center justify-center"
                >
                  <OSpinner
                    size="lg"
                    class="mb-4"
                    data-test="incident-telemetry-loading-indicator"
                  />
                  <div class="text-base">{{ t("alerts.incidents.loadingCorrelatedMetrics") }}</div>
                </div>

                <!-- Error/No Data State -->
                <div
                  v-else-if="correlationError || !hasCorrelatedData || !hasAnyStreams"
                  class="flex h-full flex-1 flex-col items-center justify-center gap-2"
                >
                  <OIcon
                    :name="
                      correlationError
                        ? correlationError.includes('disambiguation fields')
                          ? 'warning'
                          : 'error-outline'
                        : 'info-outline'
                    "
                    :class="[
                      'h-16 w-16',
                      correlationError
                        ? correlationError.includes('disambiguation fields')
                          ? 'text-warning'
                          : 'text-status-negative'
                        : 'text-text-muted',
                    ]"
                  />
                  <div class="mt-3 text-xl font-semibold">
                    {{
                      correlationError ||
                      telemetryEmptyText(t("alerts.incidents.noCorrelatedMetrics"))
                    }}
                  </div>
                  <div
                    v-if="correlationError && correlationError.includes('disambiguation fields')"
                    class="text-text-secondary mt-2 max-w-125 text-center text-sm"
                  >
                    {{ t("alerts.incidents.disambiguationChangedMessage") }}
                  </div>
                  <OButton
                    v-if="correlationError && !correlationError.includes('disambiguation fields')"
                    variant="outline"
                    size="md"
                    @click="refreshCorrelation"
                    class="mt-3"
                    ><OIcon name="refresh" size="sm" class="me-1" />{{ t("common.retry") }}</OButton
                  >
                </div>

                <!-- Success State - TelemetryCorrelationDashboard -->
                <div
                  v-else-if="hasCorrelatedData && correlationData"
                  class="flex-1 overflow-hidden"
                >
                  <TelemetryCorrelationDashboard
                    mode="embedded-tabs"
                    :externalActiveTab="'metrics'"
                    :serviceName="correlationData.serviceName"
                    :display-service-name="correlationData.displayServiceName"
                    :service-display="correlationData.serviceDisplay"
                    :matchedDimensions="correlationData.matchedDimensions"
                    :additionalDimensions="correlationData.additionalDimensions"
                    :matched-set-id="correlationMatchedSetId"
                    :chip-dimensions="correlationChipDimensions"
                    :chip-groups="correlationChipGroups"
                    :logStreams="correlationData.logStreams"
                    :metricStreams="correlationData.metricStreams"
                    :traceStreams="correlationData.traceStreams"
                    :timeRange="telemetryTimeRange"
                    :hideDimensionFilters="true"
                    :alert-firings="alertFirings"
                    :alerts-started-at="incidentDetails?.first_alert_at"
                    :trust-server-data-check="true"
                    :served-time-range="correlationData.servedTimeRange"
                  />
                </div>
              </div>

              <!-- Traces Tab Content -->
              <div
                v-else-if="activeTab === 'traces'"
                class="flex h-full flex-1 flex-col overflow-hidden"
              >
                <!-- Refresh Button (shown when traces data is loaded) -->
                <div
                  v-if="
                    hasCorrelatedData &&
                    !correlationLoading &&
                    (correlationData?.traceStreams?.length ?? 0) > 0
                  "
                  class="border-card-glass-border flex items-center gap-2 border-b border-solid px-4 py-2"
                >
                  <span class="text-xs">{{ t("alerts.incidents.showingCorrelatedTraces") }}</span>
                  <OButton
                    variant="ghost"
                    size="icon-sm"
                    :disabled="correlationLoading"
                    @click="refreshCorrelation"
                    ><OIcon name="refresh" size="sm" /><OTooltip
                      :content="t('alerts.incidents.refreshCorrelatedData')"
                  /></OButton>
                </div>

                <!-- Loading State -->
                <div
                  v-if="correlationLoading"
                  class="flex h-full flex-1 flex-col items-center justify-center"
                >
                  <OSpinner
                    size="lg"
                    class="mb-4"
                    data-test="incident-telemetry-loading-indicator"
                  />
                  <div class="text-base">{{ t("alerts.incidents.loadingCorrelatedTraces") }}</div>
                </div>

                <!-- Error/No Data State -->
                <div
                  v-else-if="correlationError || !hasCorrelatedData || !hasAnyStreams"
                  class="flex h-full flex-1 flex-col items-center justify-center gap-2"
                >
                  <OIcon
                    :name="
                      correlationError
                        ? correlationError.includes('disambiguation fields')
                          ? 'warning'
                          : 'error-outline'
                        : 'info-outline'
                    "
                    :class="[
                      'h-16 w-16',
                      correlationError
                        ? correlationError.includes('disambiguation fields')
                          ? 'text-warning'
                          : 'text-status-negative'
                        : 'text-text-muted',
                    ]"
                  />
                  <div class="mt-3 text-xl font-semibold">
                    {{
                      correlationError ||
                      telemetryEmptyText(t("alerts.incidents.noCorrelatedTraces"))
                    }}
                  </div>
                  <div
                    v-if="correlationError && correlationError.includes('disambiguation fields')"
                    class="text-text-secondary mt-2 max-w-125 text-center text-sm"
                  >
                    {{ t("alerts.incidents.disambiguationChangedMessage") }}
                  </div>
                  <OButton
                    v-if="correlationError && !correlationError.includes('disambiguation fields')"
                    variant="outline"
                    size="md"
                    @click="refreshCorrelation"
                    class="mt-3"
                    ><OIcon name="refresh" size="sm" class="me-1" />{{ t("common.retry") }}</OButton
                  >
                </div>

                <!-- Success State - TelemetryCorrelationDashboard -->
                <div
                  v-else-if="hasCorrelatedData && correlationData"
                  class="flex-1 overflow-hidden"
                >
                  <OInlineNotice
                    v-for="name in alertBlockedStreams.traces"
                    :key="name"
                    class="px-3"
                    wrap
                    :text="t('correlation.alertLogsBlocked', { stream: name })"
                    data-test="incident-alert-trace-stream-blocked"
                  />
                  <TelemetryCorrelationDashboard
                    mode="embedded-tabs"
                    :externalActiveTab="'traces'"
                    :serviceName="correlationData.serviceName"
                    :display-service-name="correlationData.displayServiceName"
                    :service-display="correlationData.serviceDisplay"
                    :matchedDimensions="correlationData.matchedDimensions"
                    :additionalDimensions="correlationData.additionalDimensions"
                    :logStreams="correlationData.logStreams"
                    :metricStreams="correlationData.metricStreams"
                    :traceStreams="correlationData.traceStreams"
                    :timeRange="telemetryTimeRange"
                    :hideDimensionFilters="true"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Loading state -->
      <div v-if="loading" class="flex flex-1 items-center justify-center">
        <OSpinner size="md" />
      </div>
      <LicenseDeniedState
        v-else-if="licenseDenied"
        :features="licenseDenied"
        data-test="incident-detail-license-denied"
      />
      <OEmptyState
        v-else-if="loadError"
        :illustration="loadError === 'notFound' ? 'no-results' : 'broken-panel'"
        :title="
          loadError === 'notFound'
            ? t('alerts.incidents.notFoundTitle')
            : t('alerts.incidents.loadErrorTitle')
        "
        :description="
          loadError === 'notFound'
            ? t('alerts.incidents.notFoundDescription')
            : t('emptyState.loadError.description')
        "
        :action-label="loadError === 'notFound' ? t('alerts.incidents.goBack') : t('common.retry')"
        :data-test="
          loadError === 'notFound' ? 'incident-detail-not-found' : 'incident-detail-load-error'
        "
        @action="loadError === 'notFound' ? close() : retryLoad()"
      />
    </OPageLayout>
  </div>
</template>

<script lang="ts">
import { useDowntimeLookup } from "@/composables/downtimes/useDowntimeLookup";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import LinkedRecordTag from "@/components/shared/LinkedRecordTag.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import {
  defineComponent,
  nextTick,
  ref,
  watch,
  computed,
  onMounted,
  onBeforeUnmount,
  onUnmounted,
} from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import { useTheme } from "@/composables/useTheme";
import { useRouter, useRoute, type LocationQuery } from "vue-router";
import { isAxiosError } from "axios";
import incidentsService, {
  Incident,
  IncidentWithAlerts,
  IncidentAlert,
  IncidentCorrelatedStreams,
} from "@/services/incidents";
import { oncallTeamsQuery, responsesForIncidentQuery } from "@/services/oncall.queries";
import type { OnCallResponse } from "@/ts/interfaces/oncall";
import { streamSchemaQuery } from "@/services/stream.queries";
import { queryClient } from "@/composables/query/queryClient";
import {
  incidentEventsQuery,
  INCIDENT_EVENTS_POLL_MS,
  updateIncidentMutation,
  updateIncidentStatusMutation,
} from "@/services/incidents.queries";
import type { AckAlertResponse, UnackAlertResponse } from "@/ts/interfaces/alert";
import { incidentRefusalToast, incidentStatusToast } from "@/utils/alerts/ackState";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { alertSqlQuery, firingAlertsQuery } from "@/services/alerts.queries";
import { useNowMicros } from "@/composables/downtimes/useNowMicros";
import { FIRING_CLOCK_MS } from "@/utils/alerts/firingAlerts";
import {
  incidentFiringCounts,
  incidentLiveSummary,
  incidentLiveWords,
  incidentZone,
  unfoldDuration,
  liveRowsOf,
  maxOf,
} from "@/utils/incidents/incidentUnfold";
import {
  incidentMoment,
  incidentSpan,
  incidentUntil,
  servicesAffected,
} from "@/utils/incidents/incidentOverview";
import {
  alertDetailLocation,
  alertLogsLocation,
  alertLogsWindow,
} from "@/utils/incidents/incidentAlertPanel";
import { getIntlLocale } from "@/locales";
import { useOrgId } from "@/composables/query";
import serviceStreamsApi, {
  buildChipDimensionsFromFilters,
  chipDimensionGroups,
  type CorrelationResponse,
  type StreamInfo,
} from "@/services/service_streams";
import { buildConditionsString } from "@/utils/alerts/conditionsFormatter";
import TelemetryCorrelationDashboard from "@/plugins/correlation/TelemetryCorrelationDashboard.vue";
import ServiceNameLabel from "@/components/shared/ServiceNameLabel.vue";
import CorrelatedLogsTable from "@/plugins/correlation/CorrelatedLogsTable.vue";
import AiFactoryImpactCard from "@/components/aiFactory/AiFactoryImpactCard.vue";
import IncidentServiceMapTab from "./incidentMap/IncidentServiceMapTab.vue";
import IncidentLinksStrip from "./incidentMap/IncidentLinksStrip.vue";
import { useMapIncidentNav } from "./incidentMap/useMapIncidentNav";
import IncidentRCAAnalysis from "./IncidentRCAAnalysis.vue";
import IncidentTimeline from "./IncidentTimeline.vue";
import IncidentOverviewAlerts from "./IncidentOverviewAlerts.vue";
import IncidentOverviewTimeline from "./IncidentOverviewTimeline.vue";
import IncidentAlertTriggersTable from "./IncidentAlertTriggersTable.vue";
import IncidentFindingDetails from "./IncidentFindingDetails.vue";
import IssueLogsLink from "@/components/autoobserve/live/IssueLogsLink.vue";
import { securityBadge } from "@/components/autoobserve/live/causeCopy";
import { issueContextOf } from "@/components/autoobserve/live/liveAdapter";
import { useContextFlags } from "@/components/autoobserve/live/liveModel";
import {
  logsForFinding,
  PAGED_LEAD_US,
} from "@/components/autoobserve/insight/targets/logsTargets";
import { findingLogs } from "@/components/autoobserve/live/incidentsCopy";
import {
  issueEndUs,
  issueLogsEndMs,
  issueLogStreams,
} from "@/components/autoobserve/live/issueModel";
import { autoobserveIncidentItemQuery } from "@/services/autoobserve.queries";
import {
  AUTOOBSERVE_TRIGGER_KIND,
  dimensionDisplay,
  findingFacts,
  findingLabels,
  isFindingIncident,
  orderedDimensionKeys,
} from "@/utils/incidents/findingDimensions";
import { contextRegistry, createIncidentsContextProvider } from "@/composables/contextProviders";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OInlineEdit from "@/lib/forms/InlineEdit/OInlineEdit.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import {
  alertRowFilter,
  correlatedScope,
  isAlertStream,
  type AlertFiring,
} from "@/plugins/correlation/alertSignal";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import { useIncidentRca } from "@/composables/useIncidentRca";
import type { RcaFromCase } from "./rca/rcaLight";
import { analysisSource } from "@/utils/security/caseGrouping";
import { autoresolveIncidentQuery } from "@/services/autoresolve.queries";
import type { RcaAskPayload } from "@/utils/incidents/rcaAskAttachment";
import BillingService, { type AiCreditCounts } from "@/services/billings";
import config from "@/aws-exports";
import { licenseDeniedFeatures } from "@/utils/featureGate";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";

const LS_INCIDENT_TAB_ORDER_KEY = "o2_incident_detail_tab_order";
const DEFAULT_INCIDENT_TAB_ORDER = [
  "incidentAnalysis",
  "report",
  "overview",
  "activity",
  "serviceGraph",
  "alertTriggers",
  "logs",
  "metrics",
  "traces",
] as const;
type IncidentTab = (typeof DEFAULT_INCIDENT_TAB_ORDER)[number];
const TAB_TEST_IDS: Record<IncidentTab, string> = {
  incidentAnalysis: "incident-analysis-tab",
  report: "incident-report-tab",
  overview: "incident-overview-tab",
  activity: "incident-activity-tab",
  serviceGraph: "incident-service-map-tab",
  alertTriggers: "incident-alert-triggers-tab",
  logs: "incident-logs-tab",
  metrics: "incident-metrics-tab",
  traces: "incident-traces-tab",
};

const CORRELATION_TABS: readonly string[] = ["logs", "metrics", "traces"];

function isCorrelationTab(name: unknown): boolean {
  return CORRELATION_TABS.includes(name as string);
}

function isIncidentTab(name: unknown): name is IncidentTab {
  return DEFAULT_INCIDENT_TAB_ORDER.includes(name as IncidentTab);
}

/** The saved order minus unknown names; a tab added since sits after its default neighbour, or first. */
function loadIncidentTabOrder(): IncidentTab[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(LS_INCIDENT_TAB_ORDER_KEY) ?? "[]");
    if (Array.isArray(saved)) {
      const order = [...new Set(saved.filter(isIncidentTab))];
      DEFAULT_INCIDENT_TAB_ORDER.forEach((tab, i) => {
        if (order.includes(tab)) return;
        const after = i > 0 ? order.indexOf(DEFAULT_INCIDENT_TAB_ORDER[i - 1]) : -1;
        order.splice(i === 0 ? 0 : after < 0 ? order.length : after + 1, 0, tab);
      });
      return order;
    }
  } catch {
    /* unreadable: fall back to the default order */
  }
  return [...DEFAULT_INCIDENT_TAB_ORDER];
}

const SHOWN_SERVICES = 3;

export default defineComponent({
  name: "IncidentDetailDrawer",
  components: {
    OInlineNotice,
    LinkedRecordTag,
    OPageLayout,
    OTabs,
    OTab,
    TelemetryCorrelationDashboard,
    ServiceNameLabel,
    CorrelatedLogsTable,
    IncidentServiceMapTab,
    IncidentLinksStrip,
    IncidentAlertTriggersTable,
    IncidentFindingDetails,
    IssueLogsLink,
    IncidentRCAAnalysis,
    IncidentTimeline,
    IncidentOverviewAlerts,
    AiFactoryImpactCard,
    IncidentOverviewTimeline,
    ODropdown,
    OPopover,
    ODropdownItem,
    OCard,
    OCardSection,
    OButton,
    OEmptyState,
    OSpinner,
    OTooltip,
    OTimeCell,
    OUserCell,
    OIcon,
    OTag,
    OSkeleton,
    OTruncatedText,
    OInlineEdit,
    OBanner,
    LicenseDeniedState,
  },
  emits: ["close", "status-updated", "sendToAiChat"],
  setup(props, { emit }) {
    const { t } = useI18nTyped();
    const store = useStore();
    const router = useRouter();
    const route = useRoute();
    const { confirm } = useConfirmDialog();

    const incidentOrgId = useOrgId();
    const updateIncidentStatus = useMutation(() =>
      updateIncidentStatusMutation(incidentOrgId.value),
    );
    const updateIncident = useMutation(() => updateIncidentMutation(incidentOrgId.value));

    const loading = ref(false);
    const licenseDenied = ref<string[] | null>(null);
    const loadError = ref<"notFound" | "failed" | null>(null);
    const refreshing = ref(false);
    const lastLoadedAt = ref<number | null>(null);
    const refreshLabel = computed(() =>
      lastLoadedAt.value === null
        ? t("refreshButton.refresh")
        : t("alerts.incidents.refreshWithTime", {
            time: new Date(lastLoadedAt.value).toLocaleTimeString(getIntlLocale(), {
              hour: "2-digit",
              minute: "2-digit",
            }),
          }),
    );
    const updating = ref(false);
    // Backend also returns a top-level correlation_reason not declared on IncidentWithAlerts.
    const incidentDetails = ref<(IncidentWithAlerts & { correlation_reason?: string }) | null>(
      null,
    );
    // The downtimes list is read only to name the downtime that mutes this incident.
    const { downtimeOf, nameOf } = useDowntimeLookup(
      () => !!incidentDetails.value?.muted_by_downtime_id,
    );

    const mutedBannerText = computed(() => {
      const id = incidentDetails.value?.muted_by_downtime_id;
      if (!id) return "";
      const end = downtimeOf(id)?.current_window?.end;
      return end
        ? t("alerts.downtimes.incident.bannerUntil", {
            name: nameOf(id),
            end: incidentUntil(t, zone.value, end, nowMicros.value),
          })
        : t("alerts.downtimes.incident.banner", { name: nameOf(id) });
    });
    const openMutingDowntime = () => {
      const id = incidentDetails.value?.muted_by_downtime_id;
      if (!id) return;
      void router.push({
        name: "downtimeDetail",
        params: { id },
        query: {
          org_identifier: store.state.selectedOrganization?.identifier,
          folder: downtimeOf(id)?.folder_id,
        },
      });
    };
    // The on-call record this incident paged, if any. Null in OSS, when
    // on-call is off, and when nothing was routed — all of which mean the
    // panel simply does not render.
    const oncallResponse = ref<OnCallResponse | null>(null);
    /// Every record this incident opened. The owner's is the headline; an
    /// impacted team gets its own record and used to be dropped on the floor
    /// by taking `[0]` and discarding the rest.
    const oncallResponses = ref<OnCallResponse[]>([]);
    const oncallTeamNames = ref<Record<string, string>>({});
    const triggers = ref<IncidentAlert[]>([]);

    // Firings, not trigger rows: one evaluation can write several rows.
    const firingsChip = computed(() => {
      const { firings, alerts } = incidentFiringCounts(triggers.value);
      const locale = getIntlLocale();
      return t("alerts.incidents.firingsAlerts", {
        firings: t(
          "alerts.incidents.unfold.firings",
          { count: firings.toLocaleString(locale) },
          firings,
        ),
        alerts: t(
          "alerts.incidents.unfold.alerts",
          { count: alerts.toLocaleString(locale) },
          alerts,
        ),
      });
    });

    const triggerRowCount = computed(() => triggers.value.length.toLocaleString(getIntlLocale()));

    const alertRows = useQuery(() =>
      Object.assign(firingAlertsQuery(incidentOrgId.value), {
        enabled: !!incidentOrgId.value && !!incidentDetails.value,
        refetchInterval: incidentDetails.value?.status !== "resolved" ? FIRING_CLOCK_MS : false,
      }),
    );
    const nowMicros = useNowMicros();
    // One read with the Alert Graph's and the Activity tab's: all use the same query key.
    // A resolved incident still polls: comments and analyses keep landing after it.
    const incidentEvents = useQuery(() =>
      Object.assign(incidentEventsQuery(incidentOrgId.value, incidentDetails.value?.id ?? ""), {
        enabled: !!incidentOrgId.value && !!incidentDetails.value?.id,
        refetchInterval: INCIDENT_EVENTS_POLL_MS,
      }),
    );
    const rcaIncidentEvents = computed(() => incidentEvents.data.value ?? null);
    const rcaAlertsNow = computed(() => {
      if (!incidentDetails.value || alertRows.data.value === undefined) {
        return null;
      }
      const ids = [...new Set(triggers.value.map((tr) => tr.alert_id))];
      const rows = liveRowsOf(alertRows.data.value);
      const fired = triggers.value.map((tr) => tr.alert_fired_at);
      const last = fired.length ? maxOf(fired) : undefined;
      return incidentLiveSummary(ids, rows, nowMicros.value, last);
    });
    // A resolved incident needs no live state; an open one says it in the same words as the facts row.
    const liveChip = computed(() => {
      const incident = incidentDetails.value;
      if (
        !incident ||
        incident.status === "resolved" ||
        (alertRows.isError.value && alertRows.data.value === undefined)
      )
        return null;
      if (alertRows.isPending.value) return "loading" as const;
      const live = rcaAlertsNow.value;
      const words = live && incidentLiveWords(t, live, getIntlLocale());
      if (!live || !words) return null;
      const tooltip =
        live.lastFiring === undefined
          ? undefined
          : t("alerts.incidents.liveLastFired", {
              duration: unfoldDuration(t, nowMicros.value - live.lastFiring),
            });
      return { ...words, tooltip };
    });

    const zone = computed(() => incidentZone(store.state.timezone));
    const momentOf = (us: number) => incidentMoment(t, zone.value, us, nowMicros.value);
    const spanOf = (fromUs: number, toUs: number) =>
      String(incidentSpan(t, zone.value, fromUs, toUs, nowMicros.value));
    const alertListRows = computed(() => liveRowsOf(alertRows.data.value));
    const locale = getIntlLocale();

    /// Newest firing wins: the panel answers "who has it now". A failed read keeps the
    /// last answer, so one bad poll does not hide it, and never claims nobody was paged.
    async function loadOnCallResponse(org: string, incidentId: string) {
      // With on-call off the route is unregistered, and cloud answers it with a 401 that logs the user out.
      if (store.state.zoConfig?.oncall_enabled !== true) return;
      try {
        const records = await queryClient.fetchQuery(responsesForIncidentQuery(org, incidentId));
        if (incidentDetails.value?.id !== incidentId) return;
        oncallResponses.value = records;
        // The owner fixes the thing; a liaison contains the blast radius. The
        // owner's record is the one the panel is about.
        oncallResponse.value =
          records.find((record) => record.responder_role !== "impacted") ?? records[0] ?? null;
        await loadOnCallTeamNames(org, records);
      } catch {
        // The panel is cleared with the shown incident, not here.
      }
    }

    /// A team id is a ksuid, and printing one asks the reader to look it up
    /// somewhere else. One list call resolves every record's team at once.
    async function loadOnCallTeamNames(org: string, records: OnCallResponse[]) {
      if (!records.some((record) => record.team_id)) return;
      try {
        const teams = await queryClient.fetchQuery(oncallTeamsQuery(org));
        oncallTeamNames.value = Object.fromEntries(teams.map((team) => [team.id, team.name]));
      } catch {
        // The ids still render; a failed lookup must not blank the panel.
        oncallTeamNames.value = {};
      }
    }

    // A page nothing routed has no team, so it reads as unrouted rather than as a blank name.
    const oncallTeamNameFor = (teamId: string | null): string =>
      teamId ? (oncallTeamNames.value[teamId] ?? teamId) : String(t("oncall.statUnrouted"));

    const oncallTeamName = computed(() =>
      oncallResponse.value ? oncallTeamNameFor(oncallResponse.value.team_id) : "",
    );

    /// `OTag` keys its palette on the lowercase name, and the wire sends 1–5.
    const oncallPriority = computed(() =>
      oncallResponse.value ? `p${oncallResponse.value.priority}` : "",
    );

    const oncallLiaisons = computed(() =>
      oncallResponses.value.filter((record) => record.id !== oncallResponse.value?.id),
    );
    const alerts = ref<any[]>([]);

    // Title editing
    const isEditingTitle = ref(false);

    // Tabs are drag-reorderable (OTabs `reorderable`); the page opens on the first one.
    const tabOrder = ref<IncidentTab[]>(loadIncidentTabOrder());
    const activeTab = ref<string>(tabOrder.value[0]);
    const tabLabels = computed<Record<IncidentTab, I18nText>>(() => ({
      incidentAnalysis: t("alerts.incidents.incidentAnalysis"),
      report: t("alerts.incidents.reportTab"),
      overview: t("alerts.insights.tabs.overview"),
      activity: t("alerts.incidents.activityTab"),
      serviceGraph: t("alerts.incidents.map.serviceMapTab"),
      alertTriggers: t("alerts.incidents.alertTriggers"),
      logs: t("common.logs"),
      metrics: t("search.metrics"),
      traces: t("menu.traces"),
    }));

    function onTabReorder({
      from,
      to,
      before = true,
    }: {
      from: string | number;
      to: string | number;
      before?: boolean;
    }) {
      if (from === to || !isIncidentTab(from)) return;
      const order = tabOrder.value.filter((name) => name !== from);
      const toIdx = order.indexOf(to as IncidentTab);
      if (toIdx === -1) return;
      order.splice(before ? toIdx : toIdx + 1, 0, from);
      tabOrder.value = order;
      try {
        localStorage.setItem(LS_INCIDENT_TAB_ORDER_KEY, JSON.stringify(order));
      } catch {
        /* storage unavailable: the order still applies until reload */
      }
    }

    // Counter to trigger timeline refresh (prop-based approach)
    const timelineRefreshTrigger = ref(0);

    // Alert Triggers tab: by id, since two alerts in different folders can share a name.
    const selectedAlertId = ref<string | null>(null);
    const selectedFiredAt = ref(0);
    const selectedTriggerRowId = ref<string | null>(null);
    const selectedAlert = computed(() =>
      selectedAlertId.value === null
        ? null
        : (alerts.value.find((alert: any) => alert.id === selectedAlertId.value) ?? null),
    );

    // A composite member has no stream/query/threshold/frequency, so those
    // sections and the query panel are hidden for it (§9.6).
    const isSelectedComposite = computed(() => selectedAlert.value?.alert_type === "composite");

    // Computed property to process alerts with formatted conditions upfront
    // Editable status and severity for Overview tab
    const editableStatus = ref<"open" | "acknowledged" | "resolved">("open");
    const editableSeverity = ref<"P1" | "P2" | "P3" | "P4">("P3");

    // Status and Severity options
    // Leaving Acknowledged for Open is an Unacknowledge: it clears the ack everywhere and pages again.
    const statusOptions = computed(() => [
      {
        label:
          editableStatus.value === "acknowledged"
            ? t("alerts.ack.unacknowledge")
            : t("alerts.incidents.statusOpen"),
        value: "open",
        help: t("alerts.incidents.overview.statusOpenHelp"),
      },
      {
        label: t("alerts.incidents.statusAcknowledged"),
        value: "acknowledged",
        help: t("alerts.incidents.overview.statusAcknowledgedHelp"),
      },
      {
        label: t("alerts.incidents.statusResolved"),
        value: "resolved",
        help: t("alerts.incidents.overview.statusResolvedHelp"),
      },
    ]);

    const severityOptions = [
      { word: t("components.badge.severity.critical"), value: "P1" },
      { word: t("components.badge.severity.high"), value: "P2" },
      { word: t("components.badge.severity.medium"), value: "P3" },
      { word: t("components.badge.severity.low"), value: "P4" },
    ];

    const { locked: correlationLocked, lockedReason: correlationLockedReason } =
      useLicenseLock("correlation");
    // Telemetry correlation state
    const correlationData = ref<IncidentCorrelatedStreams | null>(null);
    const correlationLoading = ref(false);
    const correlationError = ref<string | null>(null);

    // Semantic groups for display name mapping
    const semanticGroups = ref<
      Array<{ id: string; display: string; group?: string; fields: string[] }>
    >([]);

    // Create a lookup map for semantic group ID to display name
    const semanticGroupDisplayMap = computed(() => {
      const map = new Map<string, string>();
      for (const group of semanticGroups.value) {
        map.set(group.id, group.display);
      }
      return map;
    });

    // Helper function to get display name for a semantic group ID
    const getSemanticGroupDisplayName = (id: string): string => {
      return semanticGroupDisplayMap.value.get(id) || id;
    };

    const isFinding = computed(() =>
      isFindingIncident(incidentDetails.value?.group_values, triggers.value),
    );
    const findingFactsShown = computed(() =>
      findingFacts(t, incidentDetails.value?.group_values, triggers.value),
    );

    // The AutoObserve list names the incident's member streams, so this Logs tab says what its drawer says.
    const findingItemQuery = useQuery(() => ({
      ...autoobserveIncidentItemQuery(incidentOrgId.value, incidentDetails.value?.id ?? ""),
      enabled: isFinding.value && !!incidentOrgId.value && !!incidentDetails.value?.id,
    }));
    const findingItem = computed(() => findingItemQuery.data.value?.item ?? null);
    const contextFlags = useContextFlags();
    const findingContext = computed(() =>
      isFinding.value && contextFlags.value.context ? issueContextOf(findingItem.value) : null,
    );
    const findingBadge = computed(() =>
      findingContext.value && findingItem.value
        ? securityBadge(t, findingContext.value, issueEndUs(findingItem.value) !== null)
        : null,
    );
    const findingEndUs = computed(
      () =>
        (findingItem.value ? issueEndUs(findingItem.value) : null) ??
        (incidentDetails.value?.status === "resolved"
          ? (incidentDetails.value.resolved_at ?? null)
          : null),
    );

    // A finding has no alert to correlate from, so its Logs tab opens the stream at the incident window.
    const findingLogsRoute = computed(() => {
      const facts = isFinding.value ? findingFactsShown.value : null;
      if (!facts) return null;
      const endMs = issueLogsEndMs(findingEndUs.value, Date.now());
      if (findingItem.value) return findingLogs(findingItem.value, endMs);
      return logsForFinding(
        {
          stream_type: facts.streamType,
          stream_name: facts.streamName,
          signal_at: facts.startedAt ?? incidentDetails.value?.first_alert_at ?? 0,
          lead_us: PAGED_LEAD_US,
        },
        endMs * 1000,
      );
    });
    const findingLogStreams = computed(() => {
      if (findingItem.value) return issueLogStreams(findingItem.value);
      return findingFactsShown.value ? [findingFactsShown.value.streamName] : [];
    });

    // Metrics and Traces stay empty for a finding, so only incidents with alerts show them.
    const { openMap, mapBuilt } = useMapIncidentNav();
    const { locked: tracesLocked, lockedReason: tracesLockedReason } = useLicenseLock("traces");
    // The Service map reads the service graph, which is licensed with Traces.
    const serviceMapShown = computed(() => mapBuilt && !tracesLocked.value);
    // Report has nothing to show while AI analysis is off; Analysis still hosts AutoResolve.
    const rcaEnabled = computed(() => store.state.zoConfig?.incidents_rca_enabled === true);
    const autoResolveEnabled = computed(
      () => config.isEnterprise == "true" && store.state.zoConfig?.autoresolve_enabled === true,
    );
    const shownTabs = computed<IncidentTab[]>(() => {
      const tabs = tabOrder.value.filter(
        (tab) =>
          (serviceMapShown.value || tab !== "serviceGraph") &&
          (tab !== "incidentAnalysis" || rcaEnabled.value || autoResolveEnabled.value) &&
          (tab !== "report" || rcaEnabled.value),
      );
      return isFinding.value
        ? tabs.filter(
            (tab) =>
              tab !== "metrics" && tab !== "traces" && (tab !== "logs" || !!findingLogsRoute.value),
          )
        : tabs;
    });
    watch(
      shownTabs,
      (tabs) => {
        if (!tabs.includes(activeTab.value as IncidentTab)) activeTab.value = tabs[0];
      },
      { immediate: true },
    );
    const dimensionRows = computed(() => {
      const groupValues = incidentDetails.value?.group_values ?? {};
      return orderedDimensionKeys(groupValues, triggers.value).map((key) => {
        const shown = dimensionDisplay(t, groupValues, key, groupValues[key], triggers.value);
        return { key, label: shown.label ?? getSemanticGroupDisplayName(key), value: shown.value };
      });
    });
    const services = computed(() =>
      servicesAffected(
        incidentDetails.value?.group_values,
        incidentDetails.value?.group_values_display,
        incidentDetails.value?.topology_context,
      ),
    );
    const shownServices = computed(() => services.value.slice(0, SHOWN_SERVICES));
    const moreServices = computed(() => services.value.slice(SHOWN_SERVICES));
    // The catalog keys a Kubernetes place as "k8s:<cluster>/<namespace>"; without both it picks the service's own.
    const serviceWhere = computed(() => {
      const values = incidentDetails.value?.group_values ?? {};
      const cluster = values["k8s-cluster"] ?? values.k8s_cluster;
      const namespace = values["k8s-namespace"] ?? values.k8s_namespace;
      return cluster && namespace ? `k8s:${cluster}/${namespace}` : undefined;
    });
    // Computed properties for TelemetryCorrelationDashboard
    // The panels reload on any new range object, and every poll replaces the incident.
    const telemetryTimeRange = computed<{ startTime: number; endTime: number }>((previous) => {
      // Expand time range to ensure we capture relevant telemetry
      // If first_alert_at == last_alert_at (single alert), expand ±15 minutes
      const FIFTEEN_MINUTES_MICROS = 15 * 60 * 1000000;
      const startTime = incidentDetails.value
        ? incidentDetails.value.first_alert_at - FIFTEEN_MINUTES_MICROS
        : 0;
      const endTime = incidentDetails.value
        ? incidentDetails.value.last_alert_at + FIFTEEN_MINUTES_MICROS
        : 0;
      return previous?.startTime === startTime && previous.endTime === endTime
        ? previous
        : { startTime, endTime };
    });

    const serviceRoute = (service: string, tab: "services-catalog" | "service-graph") => {
      const { startTime: from, endTime } = telemetryTimeRange.value;
      const to = incidentDetails.value?.status === "resolved" ? endTime : nowMicros.value;
      return {
        name: "traces",
        query: {
          org_identifier: store.state.selectedOrganization?.identifier,
          tab,
          panel: "operations",
          panelSvc: service,
          ...(serviceWhere.value && { panelWhere: serviceWhere.value }),
          ...(from && to && { from: String(from), to: String(Math.max(from, to)) }),
        },
      };
    };
    const openServiceGraph = () => {
      const [first] = services.value;
      if (tracesLocked.value || !first) return;
      void openMap(incidentDetails.value ?? undefined);
    };
    // The service dimension is the Services affected row, so it is not listed twice.
    const overviewDimensions = computed(() =>
      services.value.length
        ? dimensionRows.value.filter((row) => row.key !== "service")
        : dimensionRows.value,
    );
    // The server sends a finding's trigger with no labels; the finding's own dimensions are its labels.
    const tableTriggers = computed(() => {
      const labels = findingLabels(t, incidentDetails.value?.group_values);
      if (!labels) return triggers.value;
      return triggers.value.map((trigger) =>
        trigger.alert_kind === AUTOOBSERVE_TRIGGER_KIND &&
        !(trigger.labels && Object.keys(trigger.labels).length)
          ? { ...trigger, labels }
          : trigger,
      );
    });

    // Identity set + chip dimensions powering the "View by" subject tabs in the
    // embedded TelemetryCorrelationDashboard (metrics tab). Without matchedSetId
    // the dashboard cannot build subject chips, so the toggle never renders.
    // Both derive from the correlate API response; chip dimensions stay reactive
    // to semanticGroups (used only for dedup) so they refresh if groups load late.
    const correlationMatchedSetId = computed(
      () => correlationData.value?.correlationData?.matched_set_id ?? undefined,
    );
    const correlationChipDimensions = computed<Record<string, string>>(() => {
      const resp = correlationData.value?.correlationData;
      return resp ? buildChipDimensionsFromFilters(resp, semanticGroups.value) : {};
    });
    const correlationChipGroups = computed<Record<string, string>>(() => {
      const resp = correlationData.value?.correlationData;
      return resp ? chipDimensionGroups(resp, semanticGroups.value) : {};
    });

    // An incident a case's escalation opened has no alerts of its own, so its analysis is the case's.
    const analysisSourceState = computed(() =>
      analysisSource(
        incidentEvents.data.value,
        incidentEvents.isError.value,
        !!incidentDetails.value?.linked_ids?.length,
      ),
    );
    const analysisCaseId = computed(() => {
      const source = analysisSourceState.value;
      return typeof source === "object" ? source.caseId : null;
    });
    const analysisCase = ref<IncidentWithAlerts | null>(null);
    const analysisCaseFailed = ref(false);
    const loadAnalysisCase = async () => {
      const org = incidentOrgId.value;
      const id = analysisCaseId.value;
      analysisCase.value = null;
      analysisCaseFailed.value = false;
      if (!id) return;
      try {
        const response = await incidentsService.get(org, id);
        if (analysisCaseId.value === id) analysisCase.value = response.data;
      } catch (error) {
        console.error("Failed to load the case of an escalated incident:", error);
        if (analysisCaseId.value === id) analysisCaseFailed.value = true;
      }
    };
    watch(analysisCaseId, () => void loadAnalysisCase(), { immediate: true });
    const retryAnalysisSource = () =>
      analysisSourceState.value === "failed"
        ? void incidentEvents.refetch()
        : void loadAnalysisCase();
    // An empty id means the opening case is not known yet, so no analysis shows.
    const rcaFromCase = computed<RcaFromCase | null>(() => {
      const source = analysisSourceState.value;
      if (source === "own") return null;
      if (source === "loading" || source === "failed")
        return { id: "", title: null, state: source };
      const id = source.caseId;
      if (analysisCaseFailed.value) return { id, title: null, state: "failed" };
      const record = analysisCase.value;
      return record
        ? { id, title: record.title || null, state: "ready" }
        : { id, title: null, state: "loading" };
    });
    // Cases linked into this incident, named from the response read the AutoResolve panel already makes.
    const autoresolveResponse = useQuery(() =>
      Object.assign(
        autoresolveIncidentQuery(incidentOrgId.value, incidentDetails.value?.id ?? ""),
        {
          enabled: autoResolveEnabled.value && !!incidentOrgId.value && !!incidentDetails.value?.id,
        },
      ),
    );
    const rcaLinkedCases = computed<RcaFromCase[]>(() =>
      (autoresolveResponse.data.value?.linked_cases ?? []).map((c) => ({
        id: c.incident_id,
        title: c.title || null,
        state: "ready",
      })),
    );
    const analysisRecord = computed(() => {
      const source = analysisSourceState.value;
      if (source === "own") return incidentDetails.value;
      return typeof source === "object" ? analysisCase.value : null;
    });

    // Run state, history and report text come from the detail's `rca`; while the
    // run is live or the Analysis tab is open, one live stream keeps them current.
    const {
      summary: rcaSummary,
      stale: rcaStale,
      currentError: rcaError,
      reportRun: rcaReportRun,
      history: rcaHistory,
      viewedRun: rcaViewedRun,
      reportText: rcaReportText,
      reportVerdict: rcaReportVerdict,
      reportLoading: rcaReportLoading,
      reportFailed: rcaReportFailed,
      retryReport: retryRcaReport,
      threadRunId: rcaThreadRunId,
      threadLive: rcaThreadLive,
      threadRunIsV1: rcaThreadRunIsV1,
      thread: rcaThread,
      threadStatus: rcaThreadStatus,
      runSummary: rcaRunSummary,
      runSummaryStatus: rcaRunSummaryStatus,
      steering: rcaSteering,
      steeringStatus: rcaSteeringStatus,
      retryLive: retryRcaLive,
      triggering: rcaTriggering,
      cancelling: rcaCancelling,
      resuming: rcaResuming,
      resumeRunId: rcaResumeRunId,
      refusal: rcaRefusal,
      rcaWrites,
      streaming: rcaStreaming,
      reload: reloadRca,
      viewRun: viewRcaRun,
      trigger: triggerRca,
      cancel: cancelRca,
      resume: resumeRca,
    } = useIncidentRca(
      incidentOrgId,
      analysisRecord,
      computed(() => activeTab.value === "incidentAnalysis" || activeTab.value === "report"),
    );

    // J5: this routed page hands Ask to MainLayout; a new chat with the analysis attached.
    const askAboutRca = (payload: RcaAskPayload) => emit("sendToAiChat", payload);

    // No answer means AutoResolve is off or refused the person, and then nothing of it is drawn.
    const autoResolveShown = computed(() => !!autoresolveResponse.data.value);
    const autoResolveLiveRunId = computed(() => {
      const run = autoresolveResponse.data.value?.run;
      return run?.live ? run.run_id : null;
    });
    const autoResolveCompose = ref(0);
    const autoResolveComposeAsked = ref(false);
    // The section mounts with the loaded incident's Analysis tab, so a request waits for both.
    watch(
      () => autoResolveComposeAsked.value && !loading.value && !!incidentDetails.value,
      async (ready) => {
        if (!ready) return;
        autoResolveComposeAsked.value = false;
        activeTab.value = "incidentAnalysis";
        await nextTick();
        autoResolveCompose.value++;
      },
    );
    const triageWithAutoResolve = () => {
      const runId = autoResolveLiveRunId.value;
      if (!runId) {
        autoResolveComposeAsked.value = true;
        return;
      }
      void router.push({
        name: "autoresolveRun",
        params: { id: runId },
        query: { org_identifier: incidentOrgId.value },
      });
    };

    // A run that starts or ends adds an AI event to the Activity timeline.
    watch([() => rcaSummary.value?.run_id, () => rcaSummary.value?.state], () => {
      timelineRefreshTrigger.value++;
    });

    // `tab` and `run` mirror the view so a reload or shared link reopens it; `replace` keeps them
    // out of the back stack, and each write merges into the last one since `currentRoute` lags.
    let requestedQuery: LocationQuery | null = null;
    const requestedQueries = new Set<LocationQuery>();
    const shownQuery = () => requestedQuery ?? router.currentRoute.value.query;
    const replaceQuery = (changes: Record<string, string | null>) => {
      const query: LocationQuery = { ...shownQuery() };
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) delete query[key];
        else query[key] = value;
      }
      requestedQuery = query;
      requestedQueries.add(query);
      void router.replace({ query }).finally(() => {
        requestedQueries.delete(query);
        if (requestedQuery === query) requestedQuery = null;
      });
    };
    // A linked run waits for its own incident's run history; until then the URL keeps it.
    let pendingRun: { incidentId: string; runId: string } | null = null;
    const applyPendingRun = (incidentId: string) => {
      const pending = pendingRun;
      if (pending?.incidentId !== incidentId || incidentDetails.value?.id !== incidentId) return;
      pendingRun = null;
      viewRcaRun(pending.runId);
      if (rcaViewedRun.value?.run_id !== pending.runId) {
        viewRcaRun(null);
        replaceQuery({ run: null });
      }
    };
    watch(activeTab, (tab) => {
      const linkedTab = shownQuery().tab;
      if (typeof router.currentRoute.value.params.id !== "string") return;
      if (linkedTab === tab || (linkedTab === undefined && tab === shownTabs.value[0])) return;
      replaceQuery({ tab });
    });
    watch(
      () => rcaViewedRun.value?.run_id ?? null,
      (runId) => {
        if (
          pendingRun !== null ||
          incidentDetails.value?.id !== router.currentRoute.value.params.id
        )
          return;
        if ((shownQuery().run ?? null) !== runId) replaceQuery({ run: runId });
      },
    );

    // Dark mode via the single sanctioned JS seam
    const { isDark: isDarkMode } = useTheme();

    // Distinct external sources (Grafana, Alertmanager, etc.) that fed this
    // incident — empty when every contributing alert is an internal O2 alert.
    const externalSources = computed(() => {
      const sources = new Set<string>();
      for (const trigger of triggers.value) {
        if (trigger.alert_kind === "external" && trigger.detected_source) {
          sources.add(trigger.detected_source);
        }
      }
      return Array.from(sources);
    });

    // Correlation Type
    const correlationType = computed(() => {
      if (!incidentDetails.value?.correlation_reason) return "Unknown";

      // The correlation_reason field contains the type
      const reason = incidentDetails.value.correlation_reason.toLowerCase();
      if (reason.includes("temporal")) {
        return "Temporal";
      } else if (reason.includes("spatial")) {
        return "Spatial";
      }
      return incidentDetails.value.correlation_reason;
    });

    const correlationTooltip = computed(() => {
      const type = correlationType.value;
      if (type === "Temporal") {
        return t("alerts.incidents.correlationTooltipTemporal");
      } else if (type === "Spatial") {
        return t("alerts.incidents.correlationTooltipSpatial");
      }
      return t("alerts.incidents.correlationTooltipDefault");
    });

    // Fetch correlated telemetry streams
    const fetchCorrelatedStreams = async (force: boolean = false) => {
      if (!incidentDetails.value || correlationLocked.value) return;

      // Skip if already loaded and not forcing refresh
      if (!force && correlationData.value) return;

      correlationLoading.value = true;
      correlationError.value = null;

      try {
        const org = store.state.selectedOrganization.identifier;
        correlationData.value = await incidentsService.getCorrelatedStreams(
          org,
          incidentDetails.value,
          t,
          { triggers: triggers.value, window: telemetryTimeRange.value },
        );
        alertBlockedStreams.value = await carryAlertConditions(correlationData.value);

        // Check if correlation failed (null response or no data) — try fallback
        if (
          !correlationData.value?.correlationData &&
          !correlationData.value?.logStreams?.length &&
          !correlationData.value?.metricStreams?.length &&
          !correlationData.value?.traceStreams?.length
        ) {
          // No correlation data found - try building fallback correlation
          await buildFallbackCorrelation(org, incidentDetails.value, force);
        }
      } catch (error: any) {
        console.error("Failed to load correlated streams:", error);
        correlationError.value =
          error?.response?.data?.message || error?.message || t("correlation.failedToLoad");
      } finally {
        correlationLoading.value = false;
      }
    };

    // The firings the Metrics tab marks and keeps first when its series cap cuts.
    const alertFirings = computed<AlertFiring[]>(() =>
      triggers.value.map((trigger) => ({
        alert_id: trigger.alert_id,
        fired_at: trigger.alert_fired_at,
        labels: trigger.labels ?? {},
      })),
    );
    const alertBlockedStreams = ref<{ logs: string[]; traces: string[] }>({ logs: [], traces: [] });
    const alertLogStreams = computed(() =>
      (correlationData.value?.logStreams ?? []).filter(isAlertStream),
    );

    // A log or trace alert's stream is searched under its condition; one that can't carry it
    // is left out with a reason, never searched wider than the alert counted.
    const carryAlertConditions = async (data: IncidentCorrelatedStreams | null) => {
      const blocked = { logs: [] as string[], traces: [] as string[] };
      if (!data) return blocked;
      const carry = async (streams: StreamInfo[], kind: "logs" | "traces") => {
        const kept: StreamInfo[] = [];
        for (const stream of streams) {
          if (!isAlertStream(stream)) {
            kept.push(stream);
            continue;
          }
          const filter = await alertRowFilter(stream);
          const own = stream.filters ?? {};
          // The traces tab searches by fields only, so it carries a condition only as field values.
          const asFields = kind === "traces" && !!filter.where;
          const clash = Object.entries(filter.fields ?? {}).some(
            ([k, v]) => k in own && own[k] !== v,
          );
          if (filter.blocked || (asFields && (!filter.fields || clash))) {
            blocked[kind].push(stream.stream_name);
          } else {
            kept.push({
              ...stream,
              filters: asFields ? { ...own, ...filter.fields } : own,
              alert_condition: kind === "logs" ? filter.where : undefined,
            });
          }
        }
        return kept;
      };
      data.logStreams = await carry(data.logStreams ?? [], "logs");
      data.traceStreams = await carry(data.traceStreams ?? [], "traces");
      return blocked;
    };

    // Build fallback correlation using first alert's stream schema
    const buildFallbackCorrelation = async (org: string, incident: Incident, force = false) => {
      try {
        const groupValues: Record<string, string> = incident.group_values ?? {};
        // Get first alert to determine source stream
        const firstAlert = alerts.value?.[0];
        if (!firstAlert) {
          console.warn("[Fallback Correlation] No alerts found in incident");
          return;
        }

        // Use actual stream type and name from the alert
        const streamType = firstAlert.stream_type || "logs";
        const streamName = firstAlert.stream_name || "default";

        // Step 1: Get stream schema (like logs page does)
        const schemaOptions = streamSchemaQuery(org, streamName, streamType);
        // Retry is the user asking again, so a field added since the last read must show up.
        if (force) {
          await queryClient.invalidateQueries({
            queryKey: schemaOptions.queryKey,
            exact: true,
            refetchType: "none",
          });
        }
        const schema = await queryClient.fetchQuery(schemaOptions);

        // Step 2: Extract schema fields (like logs page does)
        // CRITICAL FIX: Use uds_schema (user-defined schema) if available!
        // The logs page shows uds_schema fields in the left pane, NOT all schema fields
        // uds_schema is the curated list of fields the user cares about
        const schemaFieldsArray =
          schema.uds_schema && schema.uds_schema.length > 0
            ? schema.uds_schema
            : schema.schema || schema.fields || [];
        const schemaFields = new Set<string>(schemaFieldsArray.map((f: any) => f.name));

        // Step 3: Get semantic groups to resolve dimension names to field patterns
        const semanticGroupsResponse = await serviceStreamsApi.getSemanticGroups(org);
        const semanticGroups = semanticGroupsResponse.data;

        const filters: Record<string, string> = {};
        const filterAliases: Record<string, string[]> = {};

        // Step 4: For each dimension, find the matching schema field
        for (const [dimId, dimValue] of Object.entries(groupValues)) {
          let matchedField = null;

          // Get semantic group
          const group = semanticGroups.find((g: any) => g.id === dimId);

          if (group && group.fields && group.fields.length > 0) {
            const present = group.fields.filter((f: string) => schemaFields.has(f));
            matchedField = present[0] ?? null;
            if (present.length > 1) filterAliases[present[0]] = present.slice(1);
          } else {
            console.warn(`[Fallback Correlation] No semantic group found for: ${dimId}`);
          }

          // Fallback: If semantic group didn't work, scan schema directly by pattern
          if (!matchedField) {
            console.warn(
              `[Fallback Correlation] Semantic group failed, scanning schema fields directly...`,
            );
            const dimParts = dimId.split("-");

            const schemaFieldsArray = Array.from(schemaFields).filter((f) => !f.startsWith("_"));
            for (const schemaField of schemaFieldsArray) {
              const fieldLower = schemaField.toLowerCase();
              const allPartsMatch = dimParts.every((part) =>
                fieldLower.includes(part.toLowerCase()),
              );

              if (allPartsMatch) {
                matchedField = schemaField;
                break;
              }
            }
          }

          if (matchedField) {
            filters[matchedField] = dimValue;
          }
        }

        if (Object.keys(filters).length === 0) {
          console.warn("[Fallback Correlation] No dimensions could be mapped to stream fields");
          return;
        }
        // Build StreamInfo object
        const streamInfo = {
          stream_name: streamName,
          stream_type:
            streamType === "logs" ? "Logs" : streamType === "metrics" ? "Metrics" : "Traces",
          filters,
          filter_aliases: filterAliases,
        };

        // Build correlation response with only the source stream type
        correlationData.value = {
          serviceName: `dimension-match-${groupValues.service || "unknown"}`,
          // The synthetic id above is internal only; titles show the service's display name.
          displayServiceName:
            incidentDetails.value?.group_values_display?.service ||
            groupValues.service ||
            undefined,
          matchedDimensions: groupValues,
          additionalDimensions: {},
          logStreams: streamType === "logs" ? [streamInfo] : [],
          metricStreams: streamType === "metrics" ? [streamInfo] : [],
          traceStreams: streamType === "traces" ? [streamInfo] : [],
          correlationData: {
            service_name: `dimension-match-${groupValues.service || "unknown"}`,
            matched_dimensions: groupValues,
            additional_dimensions: {},
            related_streams: {
              logs: streamType === "logs" ? [streamInfo] : [],
              metrics: streamType === "metrics" ? [streamInfo] : [],
              traces: streamType === "traces" ? [streamInfo] : [],
              profiles: [],
            },
            // Extra marker consumed downstream; not part of CorrelationResponse.
            correlation_method: "frontend-fallback",
          } as CorrelationResponse,
        };
      } catch (fallbackError) {
        console.error("[Fallback Correlation] Failed to build fallback:", fallbackError);
        // Don't set error - let tabs show "No correlated X found"
      }
    };

    // Refresh correlation data
    // Returns the promise so callers (and specs) can await the refresh.
    const refreshCorrelation = () => fetchCorrelatedStreams(true);

    // `?tab=logs` sets the tab before the incident and its triggers load, so the lazy
    // load waits for both; one boolean flips once, so the two changing never double-fetch.
    const telemetryTabReady = computed(
      () => isCorrelationTab(activeTab.value) && !!incidentDetails.value && !loading.value,
    );
    watch(telemetryTabReady, (ready) => {
      if (
        ready &&
        !findingLogsRoute.value &&
        !correlationData.value &&
        !correlationLoading.value &&
        !correlationError.value
      ) {
        fetchCorrelatedStreams();
      }
    });

    // Computed property for SRE chat incident context
    const contextOf = (details: IncidentWithAlerts) => ({
      id: details.id,
      title: details.title,
      status: details.status,
      severity: details.severity,
      alert_count: details.alert_count,
      first_alert_at: details.first_alert_at,
      last_alert_at: details.last_alert_at,
      group_values: details.group_values,
      topology_context: details.topology_context,
      triggers: triggers.value,
      rca_analysis: rcaReportText.value,
    });
    // A poll hands over equal data in new objects; each new one re-registers the assistant context.
    const incidentContextData = computed<ReturnType<typeof contextOf> | null>((previous) => {
      if (!incidentDetails.value) return null;
      const next = contextOf(incidentDetails.value);
      return previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
    });

    // The three telemetry tabs say the same thing when the incident has nothing to correlate by.
    const telemetryEmptyText = (noneFound: string) =>
      correlationData.value?.emptyReason === "no_service_dimensions"
        ? t("alerts.incidents.noServiceDimensions")
        : noneFound;

    const hasCorrelatedData = computed(() => {
      return !!correlationData.value;
    });

    const hasAnyStreams = computed(() => {
      if (!correlationData.value) return false;
      // A blocked alert stream still shows, as its reason, so the tab isn't an unexplained empty.
      const { logs, traces } = alertBlockedStreams.value;
      return (
        logs.length + traces.length > 0 ||
        correlationData.value.logStreams.length > 0 ||
        correlationData.value.metricStreams.length > 0 ||
        correlationData.value.traceStreams.length > 0
      );
    });

    // A correlated stream's filters hold the shared scope under real field names; an alert's
    // condition stays on its own stream, else it would narrow every other stream too.
    const logsScope = computed(() => correlatedScope(correlationData.value?.logStreams ?? []));

    const actualMatchedDimensions = computed(
      () => logsScope.value ?? correlationData.value?.matchedDimensions ?? {},
    );

    const availableDimensions = computed(() => logsScope.value ?? {});

    const ftsFields = computed(() => {
      // FTS fields can be empty for now, as the log streams will determine this
      return [];
    });

    const clearShownIncident = () => {
      incidentDetails.value = null;
      triggers.value = [];
      alerts.value = [];
      oncallResponse.value = null;
      oncallResponses.value = [];
    };
    let detailRequest = 0;
    // A write voids detail reads still in flight, which would paint the old value back.
    // Null once another incident shows: the write must not land on it.
    const fenceDetailReads = (incidentId: string) => {
      if (incidentDetails.value?.id !== incidentId) return null;
      detailRequest++;
      return incidentDetails.value;
    };
    // Only the load that raised the spinner may lower it; a refresh or poll can supersede its read.
    let spinnerRequest = 0;
    // "load" opens an incident; "refresh" and "poll" re-read it in place, so a failure keeps it shown.
    const loadDetails = async (incidentId: string, mode: "load" | "refresh" | "poll" = "load") => {
      if (router.currentRoute.value.params.id !== incidentId) return;
      const request = ++detailRequest;
      const isShown = () => router.currentRoute.value.params.id === incidentId;
      const isCurrent = () => request === detailRequest && isShown();
      const rcaWritesAtStart = rcaWrites.value;
      if (mode === "load") {
        spinnerRequest = request;
        loading.value = true;
        licenseDenied.value = null;
        loadError.value = null;
        clearShownIncident();
        correlationData.value = null;
        correlationError.value = null;
      }

      try {
        const org = store.state.selectedOrganization.identifier;
        const response = await incidentsService.get(org, incidentId);
        if (!isCurrent()) return;

        const previous = incidentDetails.value?.id === incidentId ? incidentDetails.value : null;
        // The live stream and the RCA re-reads are newer than this read's `rca`,
        // and replacing it with an older state would close the stream.
        if (previous && (rcaStreaming.value || rcaWrites.value !== rcaWritesAtStart)) {
          response.data.rca = previous.rca;
        }
        incidentDetails.value = response.data;
        loadError.value = null;
        lastLoadedAt.value = Date.now();
        // After the flush, so the RCA state's reset for a new incident runs first.
        void nextTick(() => {
          if (isCurrent()) applyPendingRun(incidentId);
        });
        // A poll that changed nothing does not ask on-call again.
        if (
          mode !== "poll" ||
          previous?.status !== response.data.status ||
          previous.updated_at !== response.data.updated_at
        ) {
          void loadOnCallResponse(org, incidentId);
        }
        triggers.value = response.data.triggers || [];
        // Composites have no `alerts` row, so the live-definition resolver
        // returns them under `composite_alerts`; merge so the id-based
        // trigger→details lookup finds them too (§9.6).
        alerts.value = [...(response.data.alerts || []), ...(response.data.composite_alerts || [])];

        // Initialize editable status and severity from incident data
        editableStatus.value = response.data.status;
        editableSeverity.value = response.data.severity;

        if (mode !== "load") return;
        // Load semantic groups for display name mapping
        try {
          const semanticGroupsResponse = await serviceStreamsApi.getSemanticGroups(org);
          if (isShown()) semanticGroups.value = semanticGroupsResponse.data || [];
        } catch (semanticError) {
          if (!isShown()) return;
          console.warn("Failed to load semantic groups:", semanticError);
          semanticGroups.value = [];
        }
      } catch (error) {
        if (!isCurrent()) return;
        console.error("Failed to load incident details:", error);
        const notFound = isAxiosError(error) && error.response?.status === 404;
        // An incident deleted elsewhere must not stay on screen, polled forever.
        if (notFound && mode !== "load") {
          clearShownIncident();
          loadError.value = "notFound";
          return;
        }
        if (mode === "poll") return;
        if (mode === "load") {
          if (pendingRun?.incidentId === incidentId) pendingRun = null;
          licenseDenied.value = licenseDeniedFeatures(error);
          if (!licenseDenied.value) loadError.value = notFound ? "notFound" : "failed";
          return;
        }
        toast({
          variant: "error",
          message: t("toastMessages.alerts.failedToLoadIncidentDetails"),
        });
      } finally {
        if (spinnerRequest === request) loading.value = false;
      }
    };

    const retryLoad = () => {
      const { params, query } = router.currentRoute.value;
      if (typeof params.id !== "string") return;
      if (typeof query.run === "string" && query.run !== "") {
        pendingRun = { incidentId: params.id, runId: query.run };
      }
      void loadDetails(params.id);
    };

    // Refresh re-reads every read on the page, not only the incident.
    const refreshDetails = async () => {
      const id = incidentDetails.value?.id;
      if (!id || refreshing.value || loading.value) return;
      refreshing.value = true;
      try {
        await Promise.all([
          loadDetails(id, "refresh").then(() =>
            correlationData.value || correlationError.value ? refreshCorrelation() : undefined,
          ),
          incidentEvents.refetch(),
          alertRows.refetch(),
        ]);
      } finally {
        refreshing.value = false;
      }
    };

    // New firings and status changes made elsewhere land without a reload while the incident is live.
    let pollInFlight = false;
    const pollTimer = setInterval(() => {
      const incident = incidentDetails.value;
      if (
        pollInFlight ||
        !incident ||
        incident.status === "resolved" ||
        document.visibilityState !== "visible" ||
        loading.value ||
        refreshing.value ||
        updating.value ||
        isEditingTitle.value
      )
        return;
      pollInFlight = true;
      void loadDetails(incident.id, "poll").finally(() => {
        pollInFlight = false;
      });
    }, FIRING_CLOCK_MS);
    onBeforeUnmount(() => clearInterval(pollTimer));

    watch(
      [
        () => router.currentRoute.value.params.id,
        () => router.currentRoute.value.query.tab,
        () => router.currentRoute.value.query.run,
        () => router.currentRoute.value.query.autoresolve,
      ],
      ([incidentId, tab, run, autoresolve], [previousId, previousTab, previousRun]) => {
        const changedIncident = incidentId !== previousId;
        // An intermediate replace may land while a newer page write is still in flight.
        if (
          !changedIncident &&
          [...requestedQueries].some(
            (query) => query.tab === tab && query.run === run && query.autoresolve === autoresolve,
          )
        ) {
          return;
        }
        requestedQuery = null;
        requestedQueries.clear();
        if (typeof incidentId !== "string" || !incidentId.trim()) {
          if (typeof incidentId === "string" && incidentId)
            console.warn("Invalid incident ID in URL");
          pendingRun = null;
          loading.value = false;
          correlationData.value = null;
          correlationError.value = null;
          return;
        }

        // The old incident's tabs must not judge this link; a finding narrows its tabs once loaded.
        if (changedIncident) clearShownIncident();
        const changes: Record<string, string | null> = {};
        if (changedIncident || tab !== previousTab) {
          // The page is reused across incidents, so another incident opens on the first tab.
          if (isIncidentTab(tab) && shownTabs.value.includes(tab)) activeTab.value = tab;
          else if (changedIncident && !previousId && activeTab.value !== shownTabs.value[0]) {
            changes.tab = activeTab.value;
          } else {
            activeTab.value = shownTabs.value[0];
            if (tab !== undefined) changes.tab = null;
          }
        }
        if (changedIncident || run !== previousRun) {
          pendingRun = typeof run === "string" && run !== "" ? { incidentId, runId: run } : null;
          if (pendingRun === null) {
            if (run !== undefined) changes.run = null;
            if (!changedIncident) viewRcaRun(null);
          }
        }
        // `?autoresolve=new` asks for the AutoResolve new-run box; it is consumed once, like `tab`.
        if (autoresolve === "new") autoResolveComposeAsked.value = true;
        if (autoresolve !== undefined) changes.autoresolve = null;
        if (Object.keys(changes).length > 0) replaceQuery(changes);
        if (changedIncident) {
          selectedAlertId.value = null;
          selectedTriggerRowId.value = null;
          void loadDetails(incidentId);
        } else applyPendingRun(incidentId);
      },
      { immediate: true },
    );

    // Watch incident context and automatically register it for AI chat
    watch(
      incidentContextData,
      (contextData) => {
        if (contextData) {
          const incidentProvider = createIncidentsContextProvider(contextData, store);
          contextRegistry.register("incidents", incidentProvider);
          contextRegistry.setActive("incidents");
        } else {
          contextRegistry.setActive("");
        }
      },
      { immediate: true },
    );

    // Clean up incident context when component unmounts (user navigates away)
    onUnmounted(() => {
      contextRegistry.setActive("");
      contextRegistry.unregister("incidents");
    });

    const close = () => {
      // Clear correlation data when closing
      correlationData.value = null;
      correlationError.value = null;

      // Clear incident context when explicitly closing
      contextRegistry.setActive("");
      contextRegistry.unregister("incidents");

      // Back to the list with this route's own query (e.g. page); `tab` and `run` belong to the detail.
      const { tab: _tab, run: _run, ...listQuery } = route.query;
      router.push({
        name: "incidentList",
        query: {
          ...listQuery,
          org_identifier: store.state.selectedOrganization.identifier,
        },
      });
    };

    // Esc leaves the page only when nothing else on it owns the key: no
    // text field has focus and no dialog, menu, listbox or popover is open. Leaving
    // never cancels a run. Overlays close themselves on Esc, so whether one was open
    // is read in the capture phase, before their own handlers run.
    const OPEN_OVERLAY_SELECTOR = [
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[role="menu"]',
      '[role="listbox"]',
    ]
      .map((selector) => `${selector}:not([data-state="closed"]):not([hidden])`)
      .join(", ");
    const TEXT_FIELD_SELECTOR =
      'textarea, select, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"])';

    const escapeOwnedElsewhere = () => {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        (active.isContentEditable || active.matches(TEXT_FIELD_SELECTOR))
      ) {
        return true;
      }
      return document.querySelector(OPEN_OVERLAY_SELECTOR) !== null;
    };

    let escapeCapturedAsOwned = false;

    const captureEscapeKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" || event.key === "Esc") {
        escapeCapturedAsOwned = escapeOwnedElsewhere();
      }
    };

    const handleEscapeKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" && event.key !== "Esc") return;
      const owned =
        escapeCapturedAsOwned ||
        event.defaultPrevented ||
        isEditingTitle.value ||
        escapeOwnedElsewhere();
      escapeCapturedAsOwned = false;
      if (!owned) close();
    };

    // Credit costs label the analysis actions; without them the actions show no cost.
    const aiCreditCosts = ref<AiCreditCounts | null>(null);

    // Add keyboard event listener on mount
    onMounted(() => {
      window.addEventListener("keydown", captureEscapeKey, true);
      window.addEventListener("keydown", handleEscapeKey);
      if (config.isCloud === "true") {
        BillingService.get_ai_usage(store.state.selectedOrganization.identifier)
          .then((res) => (aiCreditCosts.value = res.data.costs ?? null))
          .catch(() => {});
      }
    });

    // Remove keyboard event listeners on unmount
    onBeforeUnmount(() => {
      window.removeEventListener("keydown", captureEscapeKey, true);
      window.removeEventListener("keydown", handleEscapeKey);
    });

    /** The one ack's toast for an acknowledge or unacknowledge; `null` for any other change. */
    const statusToastOf = (
      status: "open" | "acknowledged" | "resolved",
      response:
        { data?: Incident } | { data?: Incident; ack: AckAlertResponse | UnackAlertResponse },
    ) =>
      incidentStatusToast(
        status,
        "ack" in response ? response.ack : undefined,
        incidentDetails.value?.title || incidentDetails.value?.id || "",
        store.state.userInfo?.email,
        t,
      );

    const updateStatus = async (newStatus: "open" | "acknowledged" | "resolved") => {
      if (!incidentDetails.value) return;
      const id = incidentDetails.value.id;
      updating.value = true;
      try {
        const response = await updateIncidentStatus.mutateAsync({
          id,
          status: newStatus,
          from: incidentDetails.value.status,
        });
        const shown = fenceDetailReads(id);
        const updated = response.data;
        if (shown && updated) {
          shown.status = updated.status;
          shown.acknowledged_by = updated.acknowledged_by;
          shown.acknowledged_at = updated.acknowledged_at;
          shown.resolved_at = updated.resolved_at ?? undefined;
          shown.updated_at = updated.updated_at || Date.now() * 1000;
          editableStatus.value = updated.status;
        } else if (shown) {
          // The write stood but its read-back failed: read the incident again.
          void loadDetails(id, "refresh");
        }
        toast(
          statusToastOf(newStatus, response) ?? {
            variant: "success",
            message: t("alerts.incidents.statusUpdated"),
          },
        );
        // Mark data as stale so incident list will refresh when navigating back
        store.dispatch("incidents/setShouldRefresh", true);
        emit("status-updated");
        if (!shown) return;
        // The one ack stopped or restarted the incident's pages; the write expired their read.
        void loadOnCallResponse(store.state.selectedOrganization.identifier, id);

        // Refresh events in timeline if Activity tab is active
        if (activeTab.value === "activity") {
          timelineRefreshTrigger.value++;
        }

        // Reopening may start an automatic run — re-read the run state now
        if (newStatus === "open") {
          await reloadRca();
        }
      } catch (error) {
        console.error("[UPDATE STATUS] Failed to update status:", error);
        toast(
          incidentRefusalToast(error, newStatus, t) ?? {
            variant: "error",
            message: t("alerts.incidents.statusUpdateFailed"),
          },
        );
      } finally {
        updating.value = false;
      }
    };

    const acknowledgeIncident = async () => {
      const ok = await confirm({
        title: t("alerts.incidents.acknowledgeConfirmTitle"),
        message: t("alerts.incidents.acknowledgeConfirmMessage"),
        confirmLabel: t("alerts.incidents.acknowledgeConfirmLabel"),
        cancelLabel: t("alerts.incidents.acknowledgeConfirmCancelLabel"),
        persistent: false,
      });
      if (!ok) return;
      // The caller's promise must cover the update, not just the confirm dialog.
      return updateStatus("acknowledged");
    };
    // Resolving closes the incident, so it confirms like Acknowledge; Reopen too.
    const resolveIncident = async () => {
      const ok = await confirm({
        title: t("alerts.incidents.resolveConfirmTitle"),
        message: t("alerts.incidents.resolveConfirmMessage"),
        confirmLabel: t("alerts.incidents.resolve"),
        cancelLabel: t("common.cancel"),
        persistent: false,
      });
      if (!ok) return;
      return updateStatus("resolved");
    };
    const reopenIncident = async () => {
      const ok = await confirm({
        title: t("alerts.incidents.reopenConfirmTitle"),
        message: t("alerts.incidents.reopenConfirmMessage"),
        confirmLabel: t("alerts.incidents.reopen"),
        cancelLabel: t("common.cancel"),
        persistent: false,
      });
      if (!ok) return;
      return updateStatus("open");
    };
    const unacknowledgeIncident = async () => {
      const ok = await confirm({
        title: t("alerts.incidents.unacknowledgeConfirmTitle"),
        message: t("alerts.incidents.unacknowledgeConfirmMessage"),
        confirmLabel: t("alerts.ack.unacknowledge"),
        cancelLabel: t("common.cancel"),
        persistent: false,
      });
      if (!ok) return;
      return updateStatus("open");
    };

    // Title editing. OInlineEdit owns the open/close and the Escape-restores
    // behaviour; this only has to persist a committed value. `isEditingTitle`
    // survives purely so the status/severity chips in #title-trail still step
    // aside while the input is open.
    const cancelTitleEdit = () => {
      isEditingTitle.value = false;
    };

    const saveTitleEdit = async (value: string) => {
      isEditingTitle.value = false;
      const nextTitle = value.trim();

      // Nothing to do for a blank name or an unchanged one. A blank commit
      // leaves the stored title alone — OInlineEdit re-renders it from
      // incidentDetails, so the field snaps back on its own.
      if (!incidentDetails.value || !nextTitle || nextTitle === incidentDetails.value.title) {
        return;
      }

      try {
        const id = incidentDetails.value.id;
        const response = await updateIncident.mutateAsync({
          id,
          updates: { title: nextTitle },
        });

        // Update local state with the actual title from the API response
        const shown = fenceDetailReads(id);
        if (shown) shown.title = response.data.title;
        isEditingTitle.value = false;

        toast({
          variant: "success",
          message: t("alerts.incidents.incidentTitleUpdatedSuccess"),
        });
        // Mark data as stale so incident list will refresh
        store.dispatch("incidents/setShouldRefresh", true);

        // Refresh events in timeline if Activity tab is active
        if (activeTab.value === "activity") {
          timelineRefreshTrigger.value++;
        }
      } catch (error: any) {
        console.error("Failed to update title:", error);
        toast({
          variant: "error",
          message: error?.response?.data?.message || t("alerts.incidents.titleUpdateFailed"),
        });
        cancelTitleEdit();
      }
    };

    const getStatusLabel = (status: string) => {
      switch (status) {
        case "open":
          return t("alerts.incidents.statusOpen");
        case "acknowledged":
          return t("alerts.incidents.statusAcknowledged");
        case "resolved":
          return t("alerts.incidents.statusResolved");
        default:
          return status;
      }
    };

    const formatSeconds = (totalSeconds: number | undefined) => {
      if (!totalSeconds) return raw("N/A");

      if (totalSeconds >= 60) {
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        if (seconds === 0) {
          return t("alerts.incidents.periodMinutes", { minutes });
        }
        return t("alerts.incidents.periodMinutesSeconds", { minutes, seconds });
      }

      return t("alerts.incidents.periodSeconds", { seconds: totalSeconds });
    };

    // The stored alert keeps `period` in minutes but `frequency` in seconds.
    const formatPeriod = (periodInMinutes: number | undefined) =>
      formatSeconds(periodInMinutes ? periodInMinutes * 60 : undefined);

    const formatFrequency = (triggerCondition?: {
      frequency?: number;
      frequency_type?: string;
      cron?: string;
    }) => {
      if (triggerCondition?.frequency_type === "cron") {
        return triggerCondition?.cron || raw("N/A");
      }
      return formatSeconds(triggerCondition?.frequency);
    };

    const formatThreshold = (threshold: number | null | undefined) =>
      typeof threshold === "number" ? String(threshold) : raw("N/A");

    const formatSilence = (silenceInMinutes: number | null | undefined) =>
      typeof silenceInMinutes === "number"
        ? t("alerts.incidents.periodMinutes", { minutes: silenceInMinutes })
        : raw("N/A");

    // Transform V1 format conditions (or/and structure) to readable expression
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

    // Transform V2 format conditions (filterType/logicalOperator structure) to readable expression
    function transformV2ToExpression(group: any, isRoot = true): string {
      const result = buildConditionsString(group, {
        sqlMode: false, // Display format (lowercase operators)
        addWherePrefix: false,
        formatValues: false, // Simple display without type-aware formatting
      });

      // Wrap in parentheses if it's the root level and has content
      return isRoot && result ? `(${result})` : result;
    }

    // Convert custom conditions to display string based on version
    const formatCustomConditions = (conditionData: any) => {
      if (!conditionData || Object.keys(conditionData).length === 0) {
        return "--";
      }

      // Detect format by structure
      if (conditionData?.filterType === "group") {
        // V2 format: {filterType: "group", logicalOperator: "AND", conditions: [...]}
        return transformV2ToExpression(conditionData);
      } else if (conditionData?.version === 2 && conditionData?.conditions) {
        // V2 format with version wrapper: {version: 2, conditions: {filterType: "group", ...}}
        return transformV2ToExpression(conditionData.conditions);
      } else if (conditionData?.or || conditionData?.and) {
        // V1 format: {or: [...]} or {and: [...]}
        return transformToExpression(conditionData);
      } else if (Array.isArray(conditionData) && conditionData.length > 0) {
        // V0 format (legacy): flat array [{column, operator, value}, ...]
        const parts = conditionData.map((item: any) => {
          const column = item.column || "field";
          const operator = item.operator || "=";
          const value = typeof item.value === "string" ? `'${item.value}'` : item.value;
          return `${column} ${operator} ${value}`;
        });
        return parts.length > 0 ? `(${parts.join(" AND ")})` : "--";
      }

      return typeof conditionData === "string" ? conditionData : "--";
    };

    // The Manage panel chips take the same confirmed path as the header buttons.
    const handleStatusChange = (newStatus: "open" | "acknowledged" | "resolved") => {
      if (updating.value) return;
      const actions = {
        open:
          incidentDetails.value?.status === "acknowledged" ? unacknowledgeIncident : reopenIncident,
        acknowledged: acknowledgeIncident,
        resolved: resolveIncident,
      };
      return actions[newStatus]();
    };

    const handleTriggerRowClick = (alertId: string, firedAt: number, rowId?: string) => {
      selectedAlertId.value = alertId;
      selectedFiredAt.value = firedAt;
      selectedTriggerRowId.value = rowId ?? null;
    };

    const selectedAlertRoute = computed(() => {
      const alert = selectedAlert.value;
      if (!alert?.id || alert.alert_type === "composite") return null;
      const folder = alertListRows.value?.find((row) => row.alert_id === alert.id)?.folder_id;
      return alertDetailLocation(alert.id, incidentOrgId.value, folder);
    });
    const openSelectedAlert = () => {
      if (selectedAlertRoute.value) void router.push(selectedAlertRoute.value);
    };
    // Same rule as the Alert Graph panel: logs alerts only, a filter-built one through its generated SQL.
    const selectedLogsAlert = computed(() => {
      const alert = selectedAlert.value;
      const type = alert?.query_condition?.type;
      return alert?.stream_type === "logs" &&
        alert.stream_name &&
        (type === "sql" || type === "custom")
        ? alert
        : null;
    });
    const selectedGeneratedSql = useQuery(() =>
      Object.assign(
        alertSqlQuery(incidentOrgId.value, selectedLogsAlert.value?.id ?? "", {
          stream_name: selectedLogsAlert.value?.stream_name ?? "",
          stream_type: "logs",
          query_condition: selectedLogsAlert.value?.query_condition,
        }),
        {
          enabled: selectedLogsAlert.value?.query_condition?.type === "custom",
          retry: false,
        },
      ),
    );
    const selectedLogsHref = computed(() => {
      const alert = selectedLogsAlert.value;
      if (!alert || !selectedFiredAt.value) return "";
      const sql =
        alert.query_condition.type === "sql"
          ? (alert.query_condition.sql ?? "")
          : (selectedGeneratedSql.data.value ?? "");
      if (!sql) return "";
      const window = alertLogsWindow(selectedFiredAt.value, alert.trigger_condition?.period);
      return router.resolve(alertLogsLocation(alert.stream_name, sql, window, incidentOrgId.value))
        .href;
    });

    // Handle severity change from dropdown
    const handleSeverityChange = async (newSeverity: "P1" | "P2" | "P3" | "P4") => {
      if (!incidentDetails.value || updating.value) return;

      updating.value = true;
      try {
        const incidentId = incidentDetails.value.id;
        const response = await updateIncident.mutateAsync({
          id: incidentId,
          updates: { severity: newSeverity },
        });

        const data = response.data;

        toast({
          variant: "success",
          message: t("toastMessages.alerts.incidentSeverityUpdatedTo", { severity: data.severity }),
        });
        // Mark data as stale so incident list will refresh
        store.dispatch("incidents/setShouldRefresh", true);

        // Update local state with the actual severity from the API response
        const shown = fenceDetailReads(incidentId);
        if (!shown) return;
        shown.severity = data.severity;
        editableSeverity.value = data.severity;

        // Handle reanalysis prompt based on in-flight state
        if ("analysis_in_flight" in data) {
          if (data.analysis_in_flight) {
            toast({
              variant: "info",
              message: t("toastMessages.alerts.aiAnalysisIsAlreadyRunningFor"),
            });
            await reloadRca();
          } else if (store.state.zoConfig?.incidents_rca_enabled === true) {
            const reanalysisCost = aiCreditCosts.value?.incident_reanalysis;
            const ok = await confirm({
              title: t("alerts.incidents.rerunAnalysisTitle"),
              message: reanalysisCost
                ? t(
                    "alerts.incidents.rerunAnalysisMessageWithCost",
                    { cost: reanalysisCost },
                    reanalysisCost,
                  )
                : t("alerts.incidents.rerunAnalysisMessage"),
              confirmLabel: t("alerts.incidents.rerunAnalysisConfirmLabel"),
              cancelLabel: t("alerts.incidents.rerunAnalysisCancelLabel"),
              persistent: false,
            });
            if (ok) {
              await triggerRca();
            }
          }
        }
      } catch (error: any) {
        console.error("Failed to update severity:", error);
        toast({
          variant: "error",
          message: error?.response?.data?.message || t("alerts.incidents.severityUpdateFailed"),
        });
        // Revert on error
        if (incidentDetails.value) editableSeverity.value = incidentDetails.value.severity;
      } finally {
        updating.value = false;
      }
    };

    // Humanize key_type for display
    const getCorrelationMethodLabel = (keyType: string | undefined) => {
      // A finding opens its own incident, so no alert rule correlated it.
      if (isFinding.value) return t("alerts.incidents.correlatedByFinding");
      switch (keyType?.toLowerCase()) {
        case "primary":
          return t("alerts.incidents.correlatedByServiceDiscovery");
        case "secondary":
          return t("alerts.incidents.correlatedBySemanticGroups");
        case "alert_id":
          return t("alerts.incidents.correlatedByAlertId");
        default:
          return keyType || t("common.unknown");
      }
    };

    return {
      alertFirings,
      alertBlockedStreams,
      alertLogStreams,
      findingBadge,
      firingsChip,
      zone,
      nowMicros,
      momentOf,
      spanOf,
      services,
      shownServices,
      moreServices,
      tracesLocked,
      tracesLockedReason,
      serviceRoute,
      mapBuilt,
      openServiceGraph,
      overviewDimensions,
      alertListRows,
      locale,
      triggerRowCount,
      liveChip,
      rcaAlertsNow,
      rcaIncidentEvents,
      licenseDenied,
      mutedBannerText,
      openMutingDowntime,
      raw,
      t,
      store,
      loading,
      updating,
      incidentDetails,
      oncallResponse,
      oncallLiaisons,
      oncallTeamName,
      oncallTeamNameFor,
      oncallPriority,
      triggers,
      alerts,
      isSelectedComposite,
      incidentOrgId,
      rcaSummary,
      analysisCase,
      analysisCaseId,
      rcaFromCase,
      rcaLinkedCases,
      retryAnalysisSource,
      rcaStale,
      rcaError,
      rcaReportRun,
      rcaHistory,
      rcaViewedRun,
      rcaReportText,
      rcaReportVerdict,
      rcaReportLoading,
      rcaReportFailed,
      retryRcaReport,
      rcaThreadRunId,
      rcaThreadLive,
      rcaThreadRunIsV1,
      rcaThread,
      rcaThreadStatus,
      rcaRunSummary,
      rcaRunSummaryStatus,
      rcaSteering,
      rcaSteeringStatus,
      rcaRefusal,
      aiCreditCosts,
      retryRcaLive,
      rcaTriggering,
      rcaCancelling,
      rcaResuming,
      rcaResumeRunId,
      reloadRca,
      viewRcaRun,
      cancelRca,
      resumeRca,
      askAboutRca,
      autoResolveShown,
      autoResolveLiveRunId,
      autoResolveCompose,
      triageWithAutoResolve,
      isDarkMode,
      activeTab,
      tabOrder,
      tabLabels,
      TAB_TEST_IDS,
      onTabReorder,
      timelineRefreshTrigger,
      correlationData,
      correlationMatchedSetId,
      correlationChipDimensions,
      correlationChipGroups,
      correlationLoading,
      correlationError,
      telemetryEmptyText,
      hasCorrelatedData,
      hasAnyStreams,
      telemetryTimeRange,
      actualMatchedDimensions,
      availableDimensions,
      semanticGroups,
      ftsFields,
      incidentContextData,
      externalSources,
      correlationType,
      correlationTooltip,
      getSemanticGroupDisplayName,
      refreshCorrelation,
      correlationLocked,
      correlationLockedReason,
      isCorrelationTab,
      close,
      acknowledgeIncident,
      resolveIncident,
      reopenIncident,
      isEditingTitle,
      cancelTitleEdit,
      saveTitleEdit,
      triggerRca,
      editableStatus,
      editableSeverity,
      statusOptions,
      severityOptions,
      handleStatusChange,
      handleSeverityChange,
      handleTriggerRowClick,
      selectedAlertId,
      selectedTriggerRowId,
      selectedAlert,
      selectedAlertRoute,
      openSelectedAlert,
      selectedLogsHref,
      loadError,
      retryLoad,
      refreshing,
      lastLoadedAt,
      refreshLabel,
      refreshDetails,
      isFinding,
      findingLogsRoute,
      findingItemQuery,
      findingLogStreams,
      findingEndUs,
      shownTabs,
      findingFactsShown,
      dimensionRows,
      tableTriggers,
      getStatusLabel,
      formatPeriod,
      formatFrequency,
      formatThreshold,
      formatSilence,
      formatCustomConditions,
      getCorrelationMethodLabel,
      updateSeverity: handleSeverityChange,
    };
  },
});
</script>
