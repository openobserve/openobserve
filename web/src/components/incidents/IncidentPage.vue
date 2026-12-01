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
  <OPageLayout bleed data-test="incident-v2-page">
    <template #header>
      <a
        v-if="!reviewing"
        href="#incident-next-action"
        class="sr-only focus:not-sr-only focus:absolute focus:z-10"
        @click.prevent="nextAction?.focus()"
      >
        {{ t("alerts.incidents.v2.skipToNextAction") }}
      </a>
      <IncidentPageHeader
        ref="pageHeader"
        :incident="incident"
        :view="activeView"
        :show-review="v2"
        :review-state="reviewStatus.data.value?.state"
        :phone="phone"
        :ownership-notice="ownershipNotice"
        :offer-take-over="offerTakeOver"
        :phone-ack-in-menu="phone && ownershipPrimary && !!incident?.assigned_to && !offerTakeOver"
        :now="now"
        :timezone="timezone"
        :back="back"
        :updated-at="eventsPoll.updatedAt.value"
        :stale-age="staleAge"
        :respond-layout="applied"
        :pending-count="pendingCount"
        :pending-identity="pendingIdentity"
        :changed-rank-at="changedRankAt"
        :on-call="onCall"
        :declared-at="declared?.timestamp"
        :declared-by="declaredBy"
        :declared-source="declaredSource"
        :archived-by-name="archivedByName"
        :saving="update.isPending.value"
        :can-resolve="canResolve"
        :can-draft-update="canDraftUpdate"
        :can-reopen="canReopen"
        :can-edit-recovery="canEditRecovery"
        :can-merge="moveAllowed"
        :can-unmerge="canUnmerge"
        :can-split="moveAllowed && alertIds.length > 1"
        :unmerging="unmerge.isPending.value"
        @merge="openMerge()"
        @merge-duplicate="openMerge"
        @unmerge="unmergeFromHeader"
        @split="showAlertsFor('split')"
        :recovery-run-now-href="recoveryRunNowHref"
        @resolve="resolveOpen = true"
        @draft-update="openStakeholderUpdate"
        @reopen="reopen"
        @edit-recovery="editRecoveryCondition"
        :can-reset="showAll || Object.keys(layout).length > 0"
        @rename="rename"
        @change-severity="changeSeverity"
        @duplicate-dismissed="refreshDuplicateChip"
        @retry="retry"
        @take-over="takeOwnership?.takeOver()"
        @take-ownership="takeOwnership?.takeOwnership()"
        @respond="respond"
        @investigate="setIncidentView(router, 'investigate')"
        @review="setIncidentView(router, 'review')"
        @show-all="expandAll"
        @show-findings="showFindings"
        @reset-view="resetView"
      >
        <template v-if="stakeholderReminder" #status-line>
          <div
            data-test="incident-stakeholder-reminder"
            class="bg-surface-subtle text-text-body ring-border-subtle text-compact rounded-default flex min-h-7.5 flex-wrap items-center gap-x-2 px-2.5 ring-1 ring-inset"
          >
            <span role="status">{{ stakeholderReminder }}</span>
            <OButton variant="link" size="sm" @click="openStakeholderUpdate">
              {{ t("alerts.incidents.stakeholderUpdate.draft") }}
            </OButton>
          </div>
        </template>
        <template #owner>
          <OwnerBlock
            v-bind="ownerBlockProps"
            @retry="retry"
            @take-over="takeOwnership?.takeOver()"
            @saved="refreshOwnership"
          />
        </template>
        <template v-if="!phone" #primary>
          <OButton
            v-if="primaryAction === 'record'"
            variant="primary"
            size="sm"
            @click="openRecord()"
          >
            {{ t("alerts.incidents.record.fix") }}
          </OButton>
          <OButton
            v-else-if="primaryAction === 'resolve'"
            data-test="incident-resolve-btn"
            :variant="resolveVariant"
            size="sm"
            icon-left="task-alt"
            @click="resolveOpen = true"
          >
            {{ t("alerts.incidents.resolve.submit") }}
          </OButton>
          <OButton
            v-else-if="primaryAction === 'reopen'"
            variant="outline"
            size="sm"
            icon-left="undo"
            :loading="update.isPending.value"
            @click="reopen"
          >
            {{ t("alerts.incidents.resolve.reopen") }}
          </OButton>
          <OButton
            v-else-if="primaryAction === 'restore'"
            data-test="incident-restore-btn"
            variant="outline"
            size="sm"
            icon-left="unarchive-outline"
            :loading="restoreMutation.isPending.value"
            @click="restore"
          >
            {{ t("alerts.incidents.archive.restore") }}
          </OButton>
        </template>
        <template v-if="activeView === 'respond' && incident" #respond-meta>
          <div
            class="flex min-w-0 items-center gap-1.5 empty:hidden [&>*]:shrink-0"
            :class="
              phone ? 'basis-full flex-wrap' : '-m-1 [scrollbar-width:none] overflow-x-auto p-1'
            "
          >
            <IncidentFieldChips
              :incident="incident"
              :brief="brief.data.value"
              :readonly="archived"
            />
            <IncidentChatChip :chat="incident.chat" data-test="incident-chat-channel" />
            <IncidentStatusPage
              :key="incident.id"
              :incident="incident"
              :affected-services="affectedServices"
            />
          </div>
        </template>
        <template #ownership>
          <Teleport defer :to="'#' + bottomBarId" :disabled="!showPhoneBar">
            <TakeOwnershipButton
              v-if="incident && !archived"
              ref="takeOwnership"
              :incident="incident"
              :viewer="viewer.id"
              :timezone="timezone"
              :button-id="ownershipButtonId"
              :phone="phone"
              :visible="!phone || showPhoneBar"
              @notice="setOwnershipNotice"
              @restore-focus="restoreOwnershipFocus"
              @saved="refreshOwnership"
            />
          </Teleport>
        </template>
      </IncidentPageHeader>
    </template>

    <div class="relative flex min-h-0 flex-1 flex-col">
      <div
        class="flex min-h-0 flex-1 flex-col max-md:overflow-y-auto"
        :class="{
          'overflow-y-auto': reviewing || phone || !investigateHasRun,
          'max-incident-wide:pe-73': !reviewing && !!state.ev && !phone && !investigateHasRun,
        }"
      >
        <IncidentPhoneSummary
          v-if="phone && incident && !reviewing"
          :incident="incident"
          :now="now"
          :timezone="timezone"
          :declared-at="declared?.timestamp"
          :declared-by="declaredBy"
        >
          <OwnerBlock
            v-bind="ownerBlockProps"
            @retry="retry"
            @take-over="takeOwnership?.takeOver()"
            @saved="refreshOwnership"
          />
          <template v-if="primaryAction" #primary>
            <OButton
              v-if="primaryAction === 'restore'"
              data-test="incident-restore-btn"
              variant="outline"
              size="sm"
              icon-left="unarchive-outline"
              :loading="restoreMutation.isPending.value"
              class="min-h-11 w-full"
              @click="restore"
            >
              {{ t("alerts.incidents.archive.restore") }}
            </OButton>
            <OButton
              v-else
              :data-test="primaryAction === 'resolve' ? 'incident-resolve-btn' : undefined"
              :variant="
                primaryAction === 'resolve'
                  ? resolveVariant
                  : primaryAction === 'reopen'
                    ? 'outline'
                    : 'primary'
              "
              :icon-left="
                primaryAction === 'resolve'
                  ? 'task-alt'
                  : primaryAction === 'reopen'
                    ? 'undo'
                    : 'check'
              "
              :loading="primaryAction === 'reopen' && update.isPending.value"
              size="sm"
              class="min-h-11 w-full"
              @click="pressPrimary"
            >
              {{
                t(
                  primaryAction === "record"
                    ? "alerts.incidents.record.fix"
                    : primaryAction === "resolve"
                      ? "alerts.incidents.resolve.submit"
                      : "alerts.incidents.resolve.reopen",
                )
              }}
            </OButton>
          </template>
          <template v-if="duplicateIds.length" #duplicates>
            <span class="inline-flex max-w-full" data-respond-duplicates>
              <DuplicateChip
                :org="org"
                :incident-id="id"
                :ids="duplicateIds"
                :current="incident"
                @dismissed="refreshDuplicateChip"
                @merge="openMerge"
              />
            </span>
          </template>
        </IncidentPhoneSummary>

        <div v-if="detail.isError.value && !incident" class="flex items-center gap-2 p-4">
          <span>{{ t("alerts.incidents.v2.loadFailed") }}</span>
          <OButton variant="outline" size="sm" @click="retry">
            {{ t("alerts.incidents.v2.retry") }}
          </OButton>
        </div>
        <ReviewView
          v-if="reviewing && incident"
          :org="org"
          :incident="incident"
          :timezone="timezone"
          :viewer="viewer.id"
          :admin="admin"
          :section="state.section"
          :brief="brief.data.value"
          :events="events.data.value"
          :name-of="nameOf"
        />
        <IncidentInvestigateView
          v-if="investigating && incident"
          :org="org"
          :incident="incident"
          :rca="rca"
          :has-run="investigateHasRun"
          :timezone="timezone"
          :phone="phone"
          :impact-start="impactStart"
          :viewer="viewer.id"
          :name-of="nameOf"
          :move-team-name="moveTeamName"
          :feedback-key="feedbackKey"
          :merges="incomingMerges"
          :unmerging="unmerge.isPending.value"
          :focus-move="focusMove"
          :split-owner="splitOwner"
          :split-from="splitFrom"
          @unmerge="unmergeFromTarget"
          @split="openSplitIncident"
          @move-focused="focusMove = undefined"
          @confirmed="detail.refetch()"
          @feedback="saveFeedback"
          @inspect="inspectEvidence"
        />
        <div
          v-if="!reviewing && !investigateHasRun"
          id="incident-respond"
          ref="main"
          :role="investigating ? undefined : 'tabpanel'"
          :aria-labelledby="investigating ? undefined : 'incident-respond-tab'"
          data-test="incident-respond-grid"
          :data-show-all="showAll || undefined"
          class="grid min-h-full"
          :class="
            phone
              ? 'grid-cols-1'
              : state.ev
                ? 'grid-cols-incident-respond max-incident-wide:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]'
                : 'grid-cols-incident-respond max-incident-wide:grid-cols-incident-respond-medium'
          "
        >
          <section
            :aria-label="t('alerts.incidents.v2.workingEvidence')"
            data-test="incident-working-evidence"
            class="flex min-w-0 flex-col gap-2 px-4 py-3 max-sm:px-3"
          >
            <p v-if="attachmentRestricted" class="text-text-secondary text-compact" role="status">
              {{ t("alerts.incidents.v2.respond.restricted") }}
            </p>
            <IncidentRespondPanel
              v-if="showAttachment"
              panel="started"
              :layout="{ state: 'expanded', held: false }"
              :title-override="t('alerts.incidents.declare.attachedContext')"
              :timezone="timezone"
              :phone="phone"
              hide-toggle
              data-respond-panel="attached-context"
              data-test="incident-attached-context"
            >
              <p
                v-if="attachment.data.value?.note"
                class="text-text-body text-compact mb-2 wrap-anywhere"
              >
                {{ attachment.data.value.note }}
              </p>
              <StartedHerePanel
                :source="attachedSource"
                :org="org"
                :timezone="timezone"
                :impact-start="impactStart"
                :run-now="false"
                :loading="attachment.isLoading.value"
                :error="attachment.isError.value"
                :restricted="!!attachment.data.value && !attachment.data.value.target"
                @retry="attachment.refetch()"
              />
            </IncidentRespondPanel>
            <template v-if="applied">
              <template v-for="panel in evidencePanels" :key="panel">
                <div
                  v-if="phone && panel === 'changed'"
                  :ref="setPhoneActionTarget"
                  class="contents"
                />
                <IncidentRespondPanel
                  :phone="phone"
                  :phone-meta="
                    panel === 'started'
                      ? phoneStartedMeta
                      : panel === 'impact'
                        ? phoneImpactMeta
                        : undefined
                  "
                  :panel="panel"
                  :layout="applied.panels[panel]"
                  :timezone="timezone"
                  :data-cause-verdict="
                    panel === 'cause' &&
                    causeCard?.state === 'verdict' &&
                    !causeCard.loading &&
                    !causeCard.error &&
                    !isLine(panel)
                      ? 'true'
                      : undefined
                  "
                  class="data-[cause-verdict=true]:border-s-badge-purple-soft-text data-[cause-verdict=true]:border-s-2"
                  @toggle="togglePanel(panel)"
                >
                  <template #title-adjacent>
                    <OBadge
                      v-if="panel === 'started' && startedBadge && !phone"
                      variant="default-soft"
                      size="sm"
                      shape="rounded"
                    >
                      {{ startedBadge }}
                    </OBadge>
                  </template>
                  <template #right>
                    <div
                      v-if="panel === 'started' && startedSource && !isLine(panel) && !phone"
                      class="flex min-w-0 flex-wrap items-center justify-end gap-1"
                    >
                      <RespondSegments
                        v-if="canRunStartedQuery"
                        v-model="queryWindow"
                        :label="t('alerts.incidents.v2.respond.started.window')"
                        :options="queryWindows"
                      />
                      <OButton
                        v-if="startedOpen"
                        as="a"
                        :href="startedOpen.href"
                        icon-left="open-in-new"
                        variant="ghost"
                        size="icon-xs-sq"
                        :aria-label="startedOpen.label"
                        :title="startedOpen.label"
                      />
                    </div>
                    <RespondSegments
                      v-else-if="panel === 'impact' && !isLine(panel) && !phone"
                      :model-value="lens"
                      :label="t('alerts.incidents.v2.respond.impact.lens')"
                      :options="impactLenses"
                      @update:model-value="selectedLens = $event"
                    />
                    <div
                      v-else-if="panel === 'cause' && !isLine(panel)"
                      class="flex w-full flex-wrap items-center gap-2"
                    >
                      <RespondAiBadge v-if="causeBadge" :label="causeBadge" />
                      <span
                        v-if="causeTime"
                        class="text-text-secondary ms-auto text-xs tabular-nums"
                        >{{ causeTime }}</span
                      >
                    </div>
                    <span
                      v-else-if="panel === 'changed' && !isLine(panel) && changeWindow"
                      class="text-text-secondary text-xs tabular-nums"
                    >
                      {{ changeWindow }}
                    </span>
                    <RouterLink
                      v-else-if="panel === 'changed' && isLine(panel) && changeSetupRoute"
                      :to="changeSetupRoute"
                      class="text-accent text-xs underline"
                    >
                      {{ t("alerts.incidents.v2.respond.changes.setup") }}
                    </RouterLink>
                  </template>
                  <StartedHerePanel
                    v-if="panel === 'started' && !isLine(panel)"
                    :key="layoutKey"
                    :source="startedSource"
                    :compact="phone"
                    :org="org"
                    :timezone="timezone"
                    :impact-start="impactStart"
                    :run-now="queryWindow === 'now' && canRunStartedQuery"
                    @run-started="runEnd = $event"
                    :restricted="restrictedDeclaration"
                    :loading="sourceLoading"
                    :error="sourceError"
                    @retry="retrySource"
                  />
                  <ImpactPanel
                    v-else-if="panel === 'impact'"
                    :brief="brief.data.value"
                    :declared-source="useDeclaredSource ? startedSource : undefined"
                    :service="displayService"
                    :events="events.data.value"
                    :timezone="timezone"
                    :lens="lens"
                    :loading="briefLoading"
                    :error="briefError"
                    @retry="briefPoll.refresh()"
                  />
                  <CauseCard
                    v-else-if="panel === 'cause' && causeCard"
                    :key="layoutKey"
                    v-bind="causeCard"
                    :org="org"
                    :incident="id"
                    :admin="admin"
                    :timezone="timezone"
                    :events="events.data.value"
                    :triggering="rca.triggering.value || rca.resuming.value"
                    @retry="retryCause"
                    @trigger="triggerCause"
                    @resume="rca.resume"
                    @feedback="saveFeedback"
                    @inspect-evidence="inspectEvidence"
                    @investigate="setIncidentView(router, 'investigate')"
                    @steered="eventsPoll.refresh()"
                  />
                  <WhatChangedPanel
                    v-else-if="panel === 'changed'"
                    :changes="brief.data.value?.changes"
                    :onset="brief.data.value?.onset?.at"
                    :run="completedRcaSummary"
                    :timezone="timezone"
                    :missing="changeMissing"
                    :hidden="hiddenChanges"
                    :setup-route="!isLine(panel) ? changeSetupRoute : undefined"
                    :rollbacks="applied.rollbackConfirmations"
                    :failed-rollback="incident?.not_recovering_at != null"
                    :historical="applied.changesHistorical"
                    :loading="briefLoading"
                    :error="briefError"
                    @retry="briefPoll.refresh()"
                  />
                </IncidentRespondPanel>
              </template>
            </template>
            <FalseAlarmResolution
              v-if="incident?.phase === 'resolved' && incident.customer_impact === 'none'"
              :incident="incident"
              :events="events.data.value ?? []"
              :phone="phone"
            />
          </section>
          <Teleport v-if="applied" :to="phoneActionTarget" :disabled="!phone || !phoneActionTarget">
            <section
              id="incident-next-action"
              ref="nextAction"
              tabindex="-1"
              :aria-label="t('alerts.incidents.v2.nextActionRecovery')"
              data-test="incident-next-action-recovery"
              class="border-border-subtle flex min-w-0 flex-col gap-2"
              :class="{ 'border-s px-3 py-3': !phone }"
            >
              <IncidentRespondPanel
                panel="next"
                :layout="applied.panels.next"
                :timezone="timezone"
                :phone="phone"
                @toggle="togglePanel('next')"
              >
                <template v-if="isLine('next') && applied.retract" #line-action>
                  <div class="flex shrink-0 flex-col items-end">
                    <OButton
                      data-test="incident-retract-btn"
                      variant="ghost"
                      size="xs"
                      :title="t('alerts.incidents.record.retractTooltip')"
                      :loading="retracting"
                      :class="{ 'min-h-11': phone }"
                      @click="retract"
                    >
                      {{ t("alerts.incidents.record.retract") }}
                    </OButton>
                    <span v-if="phone" class="text-text-secondary text-xs">
                      {{ t("alerts.incidents.record.retractTouch") }}
                    </span>
                  </div>
                </template>
                <NextActionCard
                  :key="layoutKey"
                  :org="org"
                  :incident-id="id"
                  :now="now"
                  :name-of="nameOf"
                  :events="actionEvents"
                  :teams="owningTeams.data.value"
                  :team-responders="brief.data.value?.responders"
                  :options="applied.nextOptions ?? []"
                  :changes="brief.data.value?.changes"
                  :can-copy="canCopy"
                  :phone="phone"
                  :ownership-target="recordOwnershipTarget"
                  :ownership-primary="ownershipPrimary"
                  :recordable="recordable"
                  :record-in-header="primaryAction === 'record'"
                  :action-error="recordError ?? claimError"
                  :busy="recordBusy || claiming"
                  :next-check="completedRcaSummary?.card.next_check"
                  :next-check-evidence="nextCheckEvidence"
                  :option-citations="optionCitations"
                  :rollbacks="applied.rollbackConfirmations"
                  :applied="appliedOption"
                  :show-applied-attempt="showAppliedAttempt"
                  :onset="brief.data.value?.onset?.at"
                  :timezone="timezone"
                  :loading="briefLoading"
                  :error="briefError"
                  @retry="briefPoll.refresh()"
                  @record="recordOption"
                  @record-other="openRecord()"
                  @claim="claim"
                  @paged="refreshPageTeam"
                  @inspect-evidence="inspectNextEvidence"
                >
                  <template v-if="showAutoResolveNext && autoResolveRun" #autoresolve>
                    <AutoResolveNextAction
                      :key="autoResolveRun.id"
                      :org="org"
                      :run="autoResolveRun"
                      :resolved="incident?.phase === 'resolved'"
                      :can-replan="canReplanAfterReopen"
                      :condition="approvalRecoveryCondition"
                      :relapsed-at="relapsedAt"
                      :verified-at="verifiedBeforeRelapse"
                      :worse="worseAt !== undefined"
                      :timezone="timezone"
                      :now="now"
                      :name-of="nameOf"
                      @changed="refreshRecovery"
                    />
                  </template>
                </NextActionCard>
              </IncidentRespondPanel>
              <p v-if="retractError" role="alert" class="text-badge-error-soft-text text-compact">
                {{ retractError }}
              </p>
              <RecoveryCard
                v-if="incident && !incident.security_case"
                ref="recoveryCard"
                :key="layoutKey"
                :org="org"
                :incident="incident"
                :layout="applied.panels.recovery"
                :checks="recovery.data.value"
                :impact="brief.data.value?.impact"
                :impact-start="incident.impact_start_at ?? brief.data.value?.onset?.at"
                :access-denied="recoveryAccessDenied"
                :preview="effectivePreview"
                :events="actionEvents"
                :relapsed-at="relapsedAt"
                :worse-at="worseAt"
                :autoresolve-fix="autoResolveFix"
                :autoresolve-run="autoResolveRun"
                :autoresolve-verdict="autoResolveVerdict"
                :name-of="nameOf"
                :live="liveAlerts"
                :timezone="timezone"
                :now="now"
                :phone="phone"
                :loading="recoveryLoading"
                :error="
                  recovery.isError.value || (!incident.fix_attempt_id && preview.isError.value)
                "
                :editable="recordable && !recordOwnershipTarget"
                :hidden-stream="hiddenRecoveryStream"
                :merge-available="moveAllowed"
                @merge="openMerge()"
                @toggle="togglePanel('recovery')"
                @edit-default="openRecord(true)"
                @retry="retryRecovery"
                @changed="refreshRecovery"
              />
              <IncidentStakeholderUpdate
                v-if="incident && brief.data.value?.stakeholder_update && !archived"
                :key="incident.id"
                :incident="incident"
              />
            </section>
          </Teleport>
          <aside
            :aria-label="t('alerts.incidents.v2.recordRail')"
            class="border-border-default bg-surface-subtle dark:bg-surface-base min-w-0 pt-3"
            :class="
              phone
                ? 'border-t px-3'
                : 'max-incident-wide:col-span-2 max-incident-wide:border-s-0 max-incident-wide:border-t border-s'
            "
          >
            <template v-if="applied">
              <IncidentRespondPanel
                v-for="panel in recordPanels"
                :key="panel"
                :panel="panel"
                :layout="
                  panel === 'similar'
                    ? (similarPanel ?? applied.panels[panel])
                    : applied.panels[panel]
                "
                :phone="phone"
                :timezone="timezone"
                :class="
                  panel === 'alerts' && !isRespondLine(applied.panels.alerts.state) ? 'mx-3' : ''
                "
                @toggle="togglePanel(panel)"
              >
                <template v-if="panel === 'timeline'" #[timelineToolbarSlot]>
                  <RespondSegments
                    :model-value="timelineFilter ?? applied.timelineFilter"
                    :label="t('alerts.incidents.v2.respond.timeline.filter')"
                    :options="timelineFilters"
                    @update:model-value="timelineFilter = $event"
                  />
                </template>
                <RecordRail
                  v-if="panel === 'timeline'"
                  :key="layoutKey"
                  :events="events.data.value"
                  :chat="incident?.chat"
                  :escalations="escalations.data.value"
                  :opened-at="openedAt"
                  :started-at="incident?.created_at"
                  :name-of="nameOf"
                  :run="rca.summary.value"
                  :run-summary="currentRcaSummary"
                  :filter="timelineFilter ?? applied.timelineFilter"
                  :phone="phone"
                  :org="org"
                  :incident="id"
                  :timezone="timezone"
                  :loading="!events.data.value && !events.isError.value"
                  :error="events.isError.value"
                  @retry="eventsPoll.refresh()"
                  @posted="eventsPoll.refresh()"
                />
                <SimilarIncidents
                  v-else-if="panel === 'similar'"
                  :incidents="latestBrief?.similar ?? []"
                  :org="org"
                  :timezone="timezone"
                />
                <ul
                  v-else-if="panel === 'alerts' && incident?.triggers?.length"
                  class="grid gap-2 text-xs"
                >
                  <li
                    v-for="trigger in incident.triggers.slice(0, 5)"
                    :key="trigger.alert_id + trigger.alert_fired_at"
                    class="flex flex-wrap items-center gap-2"
                  >
                    <time
                      :datetime="new Date(trigger.alert_fired_at / 1000).toISOString()"
                      class="text-text-secondary"
                    >
                      {{ respondTime(trigger.alert_fired_at, timezone) }}
                    </time>
                    <span class="wrap-anywhere">{{ trigger.alert_name }}</span>
                  </li>
                </ul>
                <p v-else-if="panel === 'alerts'" class="text-text-muted text-xs">
                  {{ t("alerts.incidents.v2.respond.summary.noAlerts") }}
                </p>
              </IncidentRespondPanel>
            </template>
          </aside>
        </div>
      </div>
      <EvidenceInspector
        v-if="!reviewing && state.ev && incident"
        :key="JSON.stringify([org, id, inspectorRunId, state.ev])"
        :entry="inspectedEvidence"
        :unverified="inspectedUnverified"
        :org="org"
        :incident="id"
        :back="route.fullPath"
        :timezone="timezone"
        :impact-start="impactStart"
        :onset="brief.data.value?.onset?.at ?? incident.impact_start_at"
        :phone="phone"
        :captured-at="inspectorCapturedAt"
        :captured-output="inspectorCall?.output ?? undefined"
        :loading="inspectorLoading"
        :rerun-on-open="rerunOnOpen"
        @close="replaceIncidentSubState(router, { ev: null })"
      />
    </div>
    <div
      :id="bottomBarId"
      v-show="showPhoneBar"
      class="border-border-subtle bg-surface-base sticky bottom-0 z-10 shrink-0 border-t p-3"
      :data-test="showPhoneBar ? 'incident-phone-bottom-bar' : undefined"
    />
    <RecordFixDialog
      v-if="recordDialog && !joinerAttempt"
      :preview="effectivePreview"
      :watch="watchOverride"
      :expect-effect-secs="effectOverride"
      :now="now"
      :timezone="timezone"
      :busy="recordBusy"
      :error="recordError"
      :edit-only="recordDialog === 'condition'"
      @close="closeRecord"
      @record="recordCustom"
      @condition="saveCondition"
    />
    <JoinerConfirmDialog
      v-if="joinerAttempt && pendingRecord"
      :attempt="joinerAttempt"
      :name="joinerName"
      :current-kind="joinerKind"
      :kind="pendingRecord.kind"
      :action="joinerAction"
      :unit="joinerUnit"
      :timezone="timezone"
      :now="now"
      :phone="phone"
      :busy="recordBusy"
      :error="recordError"
      @cancel="closeRecord"
      @supersede="recordFlow.supersede()"
    />
    <StakeholderUpdateDialog
      v-if="stakeholderOpen && canDraftUpdate"
      :key="id"
      v-model="stakeholderOpen"
      :org="org"
      :incident-id="id"
      @sent="stakeholderSent"
    />
    <span class="sr-only" role="status">{{ stakeholderNotice }}</span>
    <MergeDialog
      v-if="mergeOpen"
      v-model:open="mergeOpen"
      :org="org"
      :incidents="mergeIncidents"
      :discover="mergeIncidents.length === 1"
      @merged="openMergedIncident"
    />
    <ResolveDialog
      v-if="resolveOpen && incident"
      v-model:open="resolveOpen"
      :incident="incident"
      :field-view="brief.data.value"
      :timezone="timezone"
      :soak-until="soakUntil"
      :recovery-held="recoveryHeld"
      :now="now * 1_000"
      :summary="currentRcaSummary"
      :phone="phone"
      @resolved="refreshRecovery"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import {
  isCancelledError,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/vue-query";
import { computed, defineAsyncComponent, nextTick, ref, shallowRef, useId, watch } from "vue";
import config from "@/aws-exports";
import { useRoute, useRouter, type LocationQueryRaw, type RouteLocationRaw } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import { useIncidentArchive } from "@/composables/useIncidentArchive";
import { useIncidentRca } from "@/composables/useIncidentRca";
import { useOrgUserNames } from "@/composables/useOrgUserNames";
import { useMediaQuery, useTimestamp } from "@vueuse/core";
import { useDeferredLayout } from "@/composables/incidents/useDeferredLayout";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import incidents, {
  incidentRequestError,
  type Incident,
  type IncidentBrief,
  type IncidentRecorded,
  type IncidentRecordRequest,
  type IncidentEvent,
  type IncidentWithAlerts,
  type IncidentUpdate,
  type RcaRunFeedback,
  type RcaRunSummary,
} from "@/services/incidents";
import { alertSqlQuery, firingAlertsQuery } from "@/services/alerts.queries";
import { incidentKeys } from "@/services/incidents.querykeys";
import {
  incidentBriefQuery,
  incidentContextsQuery,
  incidentDefaultRecoveryQuery,
  incidentOwningTeamsQuery,
  INCIDENT_EVENTS_POLL_MS,
  incidentArchiveError,
  incidentEventsQuery,
  incidentLinksQuery,
  incidentQuery,
  incidentRecoveryChecksQuery,
  incidentReviewQuery,
  updateIncidentMutation,
  unmergeIncidentMutation,
} from "@/services/incidents.queries";
import {
  oncallTeamsQuery,
  responsesForIncidentQuery,
  responsesProgressQuery,
} from "@/services/oncall.queries";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import {
  canMoveIncident,
  canUnmergeIncident,
  confirmedMergeLinks,
  type MoveIncident,
} from "@/utils/incidents/incidentMoves";
import { needsOwnership } from "@/utils/incidents/incidentOwnership";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import { incidentLiveSummary, incidentZone, liveRowsOf } from "@/utils/incidents/incidentUnfold";
import {
  evaluate,
  formatRespondMessage,
  isRespondLine,
  RESPOND_AREAS,
  respondArm,
  respondMessage,
  similarFixesAlreadyListed,
} from "@/utils/incidents/respondRules";
import type {
  RespondInput,
  RespondLayout,
  RespondPanel,
} from "@/utils/incidents/respondRules.types";
import {
  changeRowKey,
  rankNextActions,
  type NextActionOption,
} from "@/utils/incidents/nextActions";
import {
  appliedMitigationOption,
  canEditRecoveryCheck,
  currentRecoveryChecks,
  mitigationKind,
  mitigationOptionKey,
  recoveryStatusState,
  retractEligible,
  revivalWatchBudget,
  watchBudgetLabel,
} from "@/utils/incidents/recordRecovery";
import { FIRING_CLOCK_MS } from "@/utils/alerts/firingAlerts";
import { sloDetailRoute } from "@/utils/alerts/sloAlertRouting";
import { incidentLinkQuery, rcaEvidenceLink } from "@/utils/incidents/rcaEvidenceLinks";
import {
  eventText,
  incidentEventIs,
  firstFiring,
  impactSummary,
  respondDuplicates,
  respondRunbook,
  respondTime,
  startedHereSource,
} from "@/utils/incidents/respondAdapter";
import { causeState, causeLabel } from "@/utils/incidents/respondCause";
import IncidentPageHeader from "./IncidentPageHeader.vue";
import StakeholderUpdateDialog from "./StakeholderUpdateDialog.vue";
import IncidentChatChip from "./IncidentChatChip.vue";
import IncidentFieldChips from "./fields/IncidentFieldChips.vue";
import IncidentStatusPage from "./respond/IncidentStatusPage.vue";
import IncidentStakeholderUpdate from "./respond/IncidentStakeholderUpdate.vue";
import DuplicateChip from "./header/DuplicateChip.vue";
import OwnerBlock from "./header/OwnerBlock.vue";
import TakeOwnershipButton from "./header/TakeOwnershipButton.vue";
import IncidentRespondPanel from "./IncidentRespondPanel.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import CauseCard from "./respond/CauseCard.vue";
import ImpactPanel from "./respond/ImpactPanel.vue";
import AutoResolveNextAction from "./respond/AutoResolveNextAction.vue";
import { recoveryConditionText } from "./respond/recoveryState";
import { recoveryReplan, useIncidentAutoResolve } from "./respond/useIncidentAutoResolve";
import { useRecordMitigation } from "./respond/useRecordMitigation";
import RecordRail from "./respond/RecordRail.vue";
import RespondAiBadge from "./respond/RespondAiBadge.vue";
import RespondSegments from "./respond/RespondSegments.vue";
import SimilarIncidents from "./respond/SimilarIncidents.vue";
import analytics from "@/services/product_analytics";
import StartedHerePanel from "./respond/StartedHerePanel.vue";
import WhatChangedPanel from "./respond/WhatChangedPanel.vue";
import {
  incidentLayoutKey,
  INCIDENT_PHONE_MEDIA,
  phoneEvidencePanels,
  readIncidentLayout,
  saveIncidentLayout,
  type IncidentLayout,
} from "./incidentLayout";
import {
  incidentListLocation,
  parseIncidentUrl,
  replaceIncidentSubState,
  setIncidentView,
} from "./incidentPageState";
import {
  BRIEF_POLL_MS,
  formatIncidentStaleness,
  RECOVERY_CHECKS_POLL_MS,
  useIncidentPoll,
} from "./useIncidentPoll";

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const store = useStore();
const queryClient = useQueryClient();
const org = useOrgId();
const id = computed(() => String(route.params.id ?? ""));
const ready = computed(() => Boolean(org.value && id.value));
const timezone = computed(() => incidentZone(store.state.timezone));
const state = computed(() => parseIncidentUrl(route.query));
const v2 = computed(() => store.state.zoConfig?.incidents_v2_enabled === true);
const defaultReview = ref(false);
const activeView = computed(() => {
  if (state.value.view === "investigate") return "investigate";
  if (!v2.value || route.query.view === "respond") return "respond";
  return state.value.view === "review" || defaultReview.value ? "review" : "respond";
});
const investigating = computed(() => activeView.value === "investigate");
const reviewing = computed(() => activeView.value === "review");
const back = computed(() => incidentListLocation(route.query, org.value));
const now = useTimestamp({ interval: 1_000 });
const nextAction = ref<HTMLElement | null>(null);
const main = ref<HTMLElement | null>(null);
const IncidentPhoneSummary = defineAsyncComponent(
  () => import("./header/IncidentPhoneSummary.vue"),
);
const NextActionCard = defineAsyncComponent(() => import("./respond/NextActionCard.vue"));
const IncidentInvestigateView = defineAsyncComponent(
  () => import("./investigate/IncidentInvestigateView.vue"),
);
const ReviewView = defineAsyncComponent(() => import("./review/ReviewView.vue"));
const EvidenceInspector = defineAsyncComponent(() => import("./investigate/EvidenceInspector.vue"));
const MergeDialog = defineAsyncComponent(() => import("./merge/MergeDialog.vue"));
const RecoveryCard = defineAsyncComponent(() => import("./respond/RecoveryCard.vue"));
const RecordFixDialog = defineAsyncComponent(() => import("./respond/RecordFixDialog.vue"));
const JoinerConfirmDialog = defineAsyncComponent(() => import("./respond/JoinerConfirmDialog.vue"));
const ResolveDialog = defineAsyncComponent(() => import("./respond/ResolveDialog.vue"));
const FalseAlarmResolution = defineAsyncComponent(
  () => import("./respond/FalseAlarmResolution.vue"),
);
const recoveryCard = ref<{ editCondition: (checkId?: string) => void }>();
const phone = useMediaQuery(INCIDENT_PHONE_MEDIA);
const timelineToolbarSlot = computed(() => (phone.value ? "body-toolbar" : "right"));
const localId = useId();
const bottomBarId = `${localId}-phone-action`;
const phoneActionTarget = shallowRef<HTMLElement>();
const ownershipButtonId = "incident-take-ownership-btn";
const takeOwnership = ref<InstanceType<typeof TakeOwnershipButton>>();
const pageHeader = ref<InstanceType<typeof IncidentPageHeader>>();
const ownershipNotice = ref<I18nText>();
const offerTakeOver = ref(false);
const evidencePanels = computed(() => {
  const panels = phone.value ? phoneEvidencePanels : RESPOND_AREAS.evidence;
  return investigating.value ? panels.filter((panel) => panel !== "cause") : panels;
});
function setPhoneActionTarget(element: unknown) {
  phoneActionTarget.value = element instanceof HTMLElement ? element : undefined;
}
function setOwnershipNotice(text: I18nText | undefined, takeOver: boolean) {
  ownershipNotice.value = text;
  offerTakeOver.value = takeOver;
}
const openedAt = now.value * 1_000;
const arm = respondArm();
const recordPanels = computed(() =>
  RESPOND_AREAS.record.filter((panel) => panel !== "similar" || latestBrief.value?.similar?.length),
);

const detail = useQuery(() => ({
  ...incidentQuery(org.value, id.value),
  enabled: ready.value,
}));
const incident = computed(() =>
  incidentArchiveError(detail.error.value).status === 404 ? undefined : detail.data.value,
);
const archived = computed(() => incident.value?.archived_at !== undefined);
const reviewStatus = useQuery(() => ({
  ...incidentReviewQuery(org.value, id.value),
  enabled: v2.value && ready.value && (incident.value?.phase === "resolved" || reviewing.value),
}));
const openReviewByDefault = ref<boolean>();
watch(
  incident,
  (value) => {
    if (value && openReviewByDefault.value === undefined) {
      openReviewByDefault.value =
        value.phase === "resolved" &&
        !["respond", "investigate", "review"].some((view) => view === route.query.view);
    }
  },
  { immediate: true },
);
watch(
  [openReviewByDefault, reviewStatus.isSuccess],
  ([eligible, loaded]) => {
    if (eligible && loaded) {
      const review = reviewStatus.data.value;
      defaultReview.value =
        !!review?.required && (review.state === "draft" || review.state === "in_review");
      openReviewByDefault.value = false;
    }
  },
  { immediate: true },
);
watch(
  () => route.query.view,
  () => {
    if (openReviewByDefault.value === true) openReviewByDefault.value = false;
  },
);
const autoResolveEnabled = computed(
  () =>
    ready.value &&
    !!incident.value &&
    !incident.value.security_case &&
    incident.value.phase !== "merged_away" &&
    !archived.value &&
    config.isEnterprise === "true" &&
    store.state.zoConfig?.autoresolve_enabled === true,
);
const {
  run: autoResolveRun,
  inFlightSteps: autoResolveInFlight,
  refresh: refreshAutoResolve,
} = useIncidentAutoResolve(
  org,
  id,
  autoResolveEnabled,
  computed(() => incident.value?.phase !== "resolved"),
);

const moveAllowed = computed(() => canMoveIncident(incident.value));
const moveLinks = useQuery(() => ({
  ...incidentLinksQuery(org.value, id.value),
  enabled: ready.value && (moveAllowed.value || incident.value?.phase === "merged_away"),
}));
const linksForMerge = computed(() => confirmedMergeLinks(moveLinks.data.value));
const incomingLinks = computed(() =>
  linksForMerge.value.filter((link) => link.related_incident_id === id.value),
);
const outgoingLink = computed(() =>
  linksForMerge.value.find((link) => link.incident_id === id.value),
);
const splitLink = computed(() =>
  moveLinks.data.value?.find(
    (link) =>
      link.incident_id === id.value && link.kind === "split_from" && link.state === "confirmed",
  ),
);
const linkedIncidents = useQueries({
  queries: () => {
    const linkedIds = incomingLinks.value.map((link) => link.incident_id);
    if (outgoingLink.value) linkedIds.push(outgoingLink.value.related_incident_id);
    if (splitLink.value) linkedIds.push(splitLink.value.related_incident_id);
    return [...new Set(linkedIds)].map((linked) => incidentQuery(org.value, linked, true));
  },
});
const linkedById = computed(
  () =>
    new Map(linkedIncidents.value.flatMap(({ data }) => (data ? [[data.id, data] as const] : []))),
);
const splitFrom = computed(() => {
  const source = splitLink.value?.related_incident_id;
  return source ? (linkedById.value.get(source) ?? { id: source }) : undefined;
});
const incomingMerges = computed(() =>
  incomingLinks.value.map((link) => ({
    link,
    incident: linkedById.value.get(link.incident_id),
  })),
);
const unmergeSources = computed(() =>
  incomingMerges.value.filter(({ incident: source }) => canUnmergeIncident(source, incident.value)),
);
const canUnmergeSource = computed(
  () =>
    outgoingLink.value &&
    canUnmergeIncident(
      incident.value,
      linkedById.value.get(outgoingLink.value.related_incident_id),
    ),
);
const canUnmerge = computed(() => !!canUnmergeSource.value || unmergeSources.value.length > 0);
const moveTeams = useQuery(() => ({
  ...oncallTeamsQuery(org.value),
  enabled:
    ready.value &&
    moveAllowed.value &&
    investigating.value &&
    state.value.tab === "alerts" &&
    (!!incident.value?.owner_team_id ||
      incomingLinks.value.some((link) => link.merge_record?.notified_teams?.length)) &&
    store.state.zoConfig?.oncall_enabled === true,
}));
const splitOwner = computed(() =>
  incident.value?.owner_team_id ? moveTeamName(incident.value.owner_team_id) : undefined,
);
function moveTeamName(id: string) {
  return moveTeams.data.value?.find((team) => team.id === id)?.name ?? id;
}
const unmerge = useMutation(() => unmergeIncidentMutation(org.value));
const mergeOpen = ref(false);
const mergeIncidents = ref<MoveIncident[]>([]);
const focusMove = ref<"split" | "unmerge">();

function openMerge(other?: MoveIncident) {
  const current = incident.value;
  if (!current || !canMoveIncident(current) || (other && !canMoveIncident(other))) return;
  mergeIncidents.value = other ? [current, other] : [current];
  mergeOpen.value = true;
}

function showAlertsFor(move: "split" | "unmerge") {
  focusMove.value = move;
  void router.push({ query: { ...route.query, view: "investigate", tab: "alerts" } });
}

function openMergedIncident(target: string) {
  if (target !== id.value) {
    void router.push({
      name: "incidentDetail",
      params: { id: target },
      query: { org_identifier: org.value },
    });
    return;
  }
  refreshDuplicateChip();
  void eventsPoll.refresh();
  void recoveryPoll.refresh();
}

function openSplitIncident(newIncident: string) {
  void router.push({
    name: "incidentDetail",
    params: { id: newIncident },
    query: { org_identifier: org.value, view: "investigate", tab: "alerts" },
  });
}

function unmergeFromHeader() {
  if (canUnmergeSource.value) void submitUnmerge();
  else if (unmergeSources.value.length === 1)
    unmergeFromTarget(unmergeSources.value[0].link.incident_id);
  else if (unmergeSources.value.length > 1) showAlertsFor("unmerge");
}

function unmergeFromTarget(source: string) {
  if (unmergeSources.value.some(({ link }) => link.incident_id === source))
    void submitUnmerge(source);
}

async function submitUnmerge(source?: string) {
  if (unmerge.isPending.value) return;
  try {
    await unmerge.mutateAsync({ id: id.value, source });
    analytics.track("incident_unmerged");
    refreshDuplicateChip();
    void eventsPoll.refresh();
    void recoveryPoll.refresh();
  } catch (failure) {
    const message = incidentRequestError(failure);
    toast({
      variant: "error",
      message: message ? raw(message) : t("alerts.incidents.moves.error"),
    });
  }
}

const ownershipPrimary = computed(() =>
  Boolean(!archived.value && incident.value && needsOwnership(incident.value)),
);
const showPhoneBar = computed(
  () =>
    phone.value &&
    !reviewing.value &&
    ownershipPrimary.value &&
    !incident.value?.assigned_to &&
    !offerTakeOver.value,
);
const recordOwnershipTarget = computed(() => {
  if (!ownershipPrimary.value) return;
  if (offerTakeOver.value) return "incident-take-over-status";
  return phone.value && incident.value?.assigned_to
    ? "incident-phone-take-ownership"
    : ownershipButtonId;
});
const canEditOwner = computed(
  () =>
    admin.value ||
    ["editor", "root"].includes(
      String(store.state.currentuser?.role ?? store.state.userInfo?.role ?? "").toLowerCase(),
    ),
);
async function restoreOwnershipFocus(origin?: Element) {
  if (!origin) return;
  await nextTick();
  if (!origin.isConnected && document.activeElement === document.body) {
    pageHeader.value?.focusHeading();
  }
}

async function refreshOwnership(origin?: Element) {
  void eventsPoll.refresh();
  void briefPoll.refresh();
  await detail.refetch();
  await restoreOwnershipFocus(origin);
}
const rcaIncident = ref<IncidentWithAlerts | null>(null);
watch(
  incident,
  (value) => {
    if (!value) {
      rcaIncident.value = null;
      return;
    }
    const current = rcaIncident.value;
    const live = current?.id === value.id && current.org_id === value.org_id ? current.rca : null;
    rcaIncident.value = {
      ...value,
      rca: live && live.updated_at > (value.rca?.updated_at ?? 0) ? live : value.rca,
    };
  },
  { immediate: true },
);
const rca = useIncidentRca(
  org,
  rcaIncident,
  computed(() => true),
  {
    enabled: investigating,
    runId: computed(() => (investigating.value ? (state.value.run ?? null) : null)),
  },
);
const investigateHasRun = computed(
  () => investigating.value && !!(rca.summary.value || rca.history.value.length || state.value.run),
);
const admin = computed(
  () => fullConfigLoad.loadedOrg === org.value && store.state.zoConfig?.is_org_admin === true,
);
const currentRcaSummary = computed(() =>
  rca.runSummary.value?.run_id === rca.summary.value?.run_id ? rca.runSummary.value : null,
);
const feedbackKey = (run?: string) => [
  ...incidentKeys.detail(org.value, id.value),
  "run-feedback",
  run,
];
const runFeedback = useQuery(() => ({
  queryKey: feedbackKey(rca.summary.value?.run_id),
  enabled:
    ready.value &&
    rca.summary.value?.state === "completed" &&
    rca.summary.value.report_format !== "v1",
  queryFn: async ({ signal }) => {
    const run = rca.summary.value;
    if (!run) return [];
    return (await incidents.getRunFeedback(org.value, id.value, run.run_id, signal)).data;
  },
}));
const wrongRun = computed(
  () =>
    runFeedback.data.value
      ?.filter((item) => item.target_kind === "run" && item.verdict === "wrong")
      .sort((a, b) => b.updated_at - a.updated_at)[0],
);
const cause = computed(() =>
  causeState({
    run: rca.summary.value,
    summary: currentRcaSummary.value,
    wrong: wrongRun.value,
    offReason: incident.value?.rca_off_reason,
  }),
);
const completedRcaSummary = computed(() =>
  !wrongRun.value &&
  rca.summary.value?.state === "completed" &&
  currentRcaSummary.value?.state === "completed"
    ? currentRcaSummary.value
    : null,
);
const causeLoading = computed(
  () =>
    !incident.value ||
    (rca.summary.value?.state === "completed" && rca.runSummaryStatus.value === "loading"),
);
const causeError = computed(
  () =>
    detail.isError.value ||
    rca.runSummaryStatus.value === "unavailable" ||
    (rca.summary.value?.state === "completed" && runFeedback.isError.value),
);
const triggerCause = (guidance?: string) => rca.trigger({ guidance });
async function saveFeedback(run: string, rows: RcaRunFeedback[]) {
  const key = feedbackKey(run);
  await queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData(key, rows);
  void eventsPoll.refresh();
}
function retryCause() {
  if (runFeedback.isError.value) void runFeedback.refetch();
  if (detail.isError.value) void detail.refetch();
  rca.retryLive();
}

const events = useQuery(() => ({
  ...incidentEventsQuery(org.value, id.value, true),
  enabled: false,
  retry: false,
  networkMode: "always" as const,
}));
const brief = useQuery(() => ({
  ...incidentBriefQuery(org.value, id.value),
  enabled: false,
  retry: false,
  networkMode: "always" as const,
}));
const recovery = useQuery(() => ({
  ...incidentRecoveryChecksQuery(org.value, id.value),
  enabled: false,
  retry: false,
  networkMode: "always" as const,
}));
const responses = useQuery(() => ({
  ...responsesForIncidentQuery(org.value, id.value),
  enabled: ready.value && store.state.zoConfig?.oncall_enabled === true,
}));

const responseIds = computed(() =>
  (responses.data.value ?? [])
    .filter((record) => record.responder_role !== "impacted")
    .map((record) => record.id)
    .sort(),
);
const escalations = useQuery(() => ({
  ...responsesProgressQuery(org.value, responseIds.value),
  enabled: ready.value && responseIds.value.length > 0,
}));

const pollOptions = { cancelRefetch: false, throwOnError: true };
const cancelRead = (queryKey: readonly unknown[]) =>
  queryClient.cancelQueries({ queryKey, exact: true });
let synchronizedEvents: IncidentEvent[] | undefined;
const eventsPoll = useIncidentPoll(
  INCIDENT_EVENTS_POLL_MS,
  async (reason) => {
    let nextEvents: IncidentEvent[] | undefined;
    try {
      nextEvents = (await events.refetch(pollOptions)).data;
    } catch (error) {
      if (!isCancelledError(error) && (reason === "retry" || detail.isError.value)) {
        await detail.refetch(pollOptions);
      }
      throw error;
    }
    if (responseIds.value.length) void escalations.refetch({ cancelRefetch: false });
    const changed = nextEvents !== synchronizedEvents;
    if (!changed && !detail.isError.value && reason !== "retry") return;
    // A 304 must keep retrying detail until the header reflects these events.
    await detail.refetch(pollOptions);
    const refreshOnCall = changed && synchronizedEvents !== undefined;
    synchronizedEvents = nextEvents;
    if (refreshOnCall && store.state.zoConfig?.oncall_enabled === true) {
      void responses.refetch({ cancelRefetch: false });
    }
  },
  {
    enabled: ready.value,
    cancel: () =>
      Promise.all([
        cancelRead(incidentKeys.events(org.value, id.value, true)),
        cancelRead(incidentKeys.detail(org.value, id.value)),
      ]),
  },
);
const { canArchive, restoreMutation, restoreIncident } = useIncidentArchive(
  org,
  (restoredOrg, restoredId) => {
    if (org.value === restoredOrg && id.value === restoredId) void eventsPoll.refresh();
  },
);
const briefLoading = computed(() => !brief.data.value && !brief.isError.value);
const briefError = computed(() => brief.isError.value);
const briefPoll = useIncidentPoll(BRIEF_POLL_MS, () => brief.refetch(pollOptions), {
  enabled: ready.value,
  cancel: () => cancelRead(incidentKeys.brief(org.value, id.value)),
});
const recoveryPoll = useIncidentPoll(RECOVERY_CHECKS_POLL_MS, () => recovery.refetch(pollOptions), {
  enabled: ready.value,
  cancel: () => cancelRead(incidentKeys.recoveryChecks(org.value, id.value)),
});
const staleAge = computed(() => {
  const stale = [eventsPoll, briefPoll, recoveryPoll]
    .map((poll) => poll.staleSince.value)
    .filter((value): value is number => value !== undefined);
  if (!stale.length) return;
  const age = Math.max(now.value, Date.now()) - Math.min(...stale);
  return formatIncidentStaleness(age, t);
});

const retry = () => {
  void eventsPoll.refresh();
  void briefPoll.refresh();
  retryRecovery();
  if (responses.isError.value) void responses.refetch();
};
const respond = () => {
  if (activeView.value !== "respond" || state.value.view !== "respond") {
    void setIncidentView(router, "respond");
  }
};

const declared = computed(() => events.data.value?.find((event) => event.type === "Declared"));
const isDeclared = computed(
  () => !!(incident.value?.declared_from || declared.value || brief.data.value?.declared_no_alert),
);
const { nameOf } = useOrgUserNames(() =>
  Boolean(
    declared.value ||
    reviewing.value ||
    autoResolveRun.value ||
    incident.value?.archived_by ||
    incident.value?.fix_attempt_id ||
    events.data.value?.some((event) => ["FixClaimed", "Archived", "Restored"].includes(event.type)),
  ),
);
const archivedByName = computed(() => {
  const actor = incident.value?.archived_by;
  return actor ? nameOf(actor) : undefined;
});
const contexts = useQuery(() => {
  const detail = incident.value;
  return {
    ...incidentContextsQuery(org.value, id.value),
    enabled: ready.value,
    // Alert capture may finish after the first read because it runs outside incident creation.
    refetchInterval: ({ state }) =>
      detail &&
      !detail.declared_from &&
      Date.now() - detail.created_at / 1_000 < BRIEF_POLL_MS &&
      !state.data?.some(({ role }) => role === "alert")
        ? INCIDENT_EVENTS_POLL_MS
        : false,
  };
});
const alertContext = computed(() => contexts.data.value?.find(({ role }) => role === "alert"));
const declaredContext = computed(() => {
  const entries = contexts.data.value;
  const selected = state.value.context;
  return (
    entries?.find((context) => context.id === selected && context.role === "declared") ??
    entries?.find((context) => context.role === "declared")
  );
});
const capture = computed(() => declaredContext.value ?? alertContext.value);
const context = useQuery(() => {
  const orgId = org.value;
  const incidentId = id.value;
  const entry = capture.value;
  const contextId = entry?.id ?? "";
  return {
    queryKey: [...incidentKeys.contexts(orgId, incidentId), contextId],
    // The list can carry counts without the stored query.
    enabled: ready.value && !!contextId,
    queryFn: async ({ signal }) =>
      (await incidents.getContext(orgId, incidentId, contextId, signal)).data,
  };
});
const attachedContextId = computed(() => {
  const selected = state.value.context;
  return !contexts.isPending.value &&
    selected &&
    /^[\w-]+$/.test(selected) &&
    selected !== declaredContext.value?.id &&
    !contexts.data.value?.some(({ id, role }) => id === selected && role === "alert")
    ? selected
    : "";
});
const attachment = useQuery(() => {
  const contextId = attachedContextId.value;
  const orgId = org.value;
  const incidentId = id.value;
  return {
    queryKey: [...incidentKeys.contexts(orgId, incidentId), contextId],
    enabled: ready.value && !!contextId,
    queryFn: async ({ signal }) =>
      (await incidents.getContext(orgId, incidentId, contextId, signal)).data,
    retry: false,
  };
});
const attachmentRestricted = computed(() =>
  Boolean(attachment.data.value && !attachment.data.value.id),
);
const showAttachment = computed(
  () =>
    !!attachedContextId.value &&
    !attachmentRestricted.value &&
    attachment.data.value?.role !== "alert" &&
    (!attachment.isPending.value ||
      contexts.data.value?.some(({ id }) => id === attachedContextId.value)),
);
const attachedSource = computed(() => {
  const detail = incident.value;
  const data = attachment.data.value;
  return detail && data ? startedHereSource(detail, data, true) : undefined;
});
const restrictedDeclaration = computed(
  () =>
    isDeclared.value &&
    !declaredContext.value &&
    Boolean(contexts.data.value?.some((context) => !context.id)),
);
const useDeclaredSource = computed(
  () =>
    isDeclared.value &&
    Boolean(declaredContext.value || restrictedDeclaration.value || contexts.isError.value),
);
const declarationPending = computed(
  // The query publishes its status before the response used by the initial layout.
  () =>
    (isDeclared.value || !!state.value.context) &&
    contexts.data.value === undefined &&
    !contexts.isError.value,
);
const firstAlert = computed(() => (incident.value ? firstFiring(incident.value).alert : undefined));
const builderAlert = computed(() => {
  const alert = firstAlert.value;
  const condition = alert?.query_condition;
  if (
    useDeclaredSource.value ||
    declarationPending.value ||
    alertContext.value ||
    !alert?.stream_name ||
    alert.stream_type !== "logs" ||
    !condition ||
    typeof condition !== "object" ||
    !("type" in condition) ||
    condition.type !== "custom"
  )
    return null;
  return {
    stream_name: alert.stream_name,
    stream_type: alert.stream_type,
    query_condition: condition,
  };
});
const alertSql = useQuery(() => ({
  ...alertSqlQuery(org.value, firstAlert.value?.id ?? "", builderAlert.value),
  enabled: ready.value && Boolean(builderAlert.value),
  retry: false,
}));
const startedSource = computed(() => {
  const detail = incident.value;
  if (!detail || declarationPending.value) return undefined;
  const entry = capture.value;
  const stored = context.data.value;
  let sourceContext = stored ?? entry;
  if (entry?.role === "alert" && stored) {
    sourceContext =
      stored.role === "alert"
        ? { ...entry, ...stored, result_summary: stored.result_summary ?? entry.result_summary }
        : { ...stored, role: entry.role };
  }
  return startedHereSource(
    detail,
    sourceContext,
    useDeclaredSource.value,
    brief.data.value?.onset?.at,
    alertSql.data.value,
  );
});
const canRunStartedQuery = computed(() => {
  const target = startedSource.value?.target;
  return Boolean(
    target && (target.sql || target.promql || (target.signal === "traces" && target.streams[0])),
  );
});
const sourceLoading = computed(() =>
  useDeclaredSource.value
    ? context.isLoading.value
    : !alertContext.value && alertSql.isLoading.value,
);
const sourceError = computed(() =>
  useDeclaredSource.value
    ? contexts.isError.value || context.isError.value
    : !alertContext.value && alertSql.isError.value,
);
function retrySource() {
  if (contexts.isError.value) void contexts.refetch();
  if (context.isError.value) void context.refetch();
  if (alertSql.isError.value) void alertSql.refetch();
}
const incidentBack = computed(
  () => router.resolve({ path: route.path, query: { ...route.query, view: "respond" } }).fullPath,
);
const runEnd = ref<number>();
const startedOpen = computed(() => {
  const source = startedSource.value;
  const target = source?.target;
  if (!target) return undefined;
  const nowRange =
    queryWindow.value === "now" && runEnd.value !== undefined
      ? { start_us: Math.max(0, impactStart.value - 3_600_000_000), end_us: runEnd.value }
      : undefined;
  const origin = source?.origin;
  const incidentContext = {
    incident: id.value,
    back: incidentBack.value,
    original: target,
    runNow: !!nowRange,
  };
  if (
    source?.kind === "panel" &&
    origin?.dashboard_id &&
    router.hasRoute("viewDashboard") &&
    !nowRange
  ) {
    const variables: LocationQueryRaw = {};
    for (const [key, value] of Object.entries(origin.variables ?? {})) {
      if (typeof value === "string" || typeof value === "number") {
        variables[`var-${key}`] = String(value);
      } else if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
        variables[`var-${key}`] = value;
      }
    }
    return {
      href: router.resolve({
        name: "viewDashboard",
        query: {
          ...variables,
          dashboard: origin.dashboard_id,
          folder: origin.folder_id,
          tab: origin.tab_id,
          from: target.start_us,
          to: target.end_us,
          org_identifier: org.value,
          ...incidentLinkQuery(incidentContext),
        },
      }).href,
      label: t("alerts.incidents.v2.respond.started.open.panel"),
    };
  }
  const link = rcaEvidenceLink(
    { ...target, signal: target.stream_type ?? target.signal, ...nowRange },
    org.value,
    incidentContext,
    origin,
  );
  if (!link) return undefined;
  return {
    href: router.resolve(link.route).href,
    label: t(`alerts.incidents.v2.respond.started.open.${link.page}`),
  };
});
function nextActionEvidence(summary: RcaRunSummary | null, numbers: readonly number[] = []) {
  if (!summary) return [];
  return numbers.flatMap((number) => {
    const entry = summary.evidence.find((item) => item.number === number);
    if (!entry) return [];
    return [
      {
        number,
        runId: summary.run_id,
        href: router.resolve({
          path: route.path,
          query: { ...route.query, run: summary.run_id, ev: entry.ids[0] ?? String(number) },
        }).href,
      },
    ];
  });
}

const nextCheckEvidence = computed(() => {
  const summary = completedRcaSummary.value;
  return nextActionEvidence(summary, summary?.card.next_check_evidence);
});
const optionCitations = computed(() => {
  const summary = completedRcaSummary.value;
  if (!summary) return {};
  return Object.fromEntries(
    (applied.value?.nextOptions ?? []).flatMap(({ key, citations }) =>
      citations?.runId === summary.run_id
        ? [[key, nextActionEvidence(summary, citations.numbers)] as const]
        : [],
    ),
  );
});
const rerunOnOpen = ref(false);
const inspectorRunId = computed(() => state.value.run ?? rca.summary.value?.run_id);
const inspectorSummaryRead = useQuery(() => {
  const orgId = org.value;
  const incidentId = id.value;
  const run = inspectorRunId.value ?? "";
  return {
    queryKey: [...incidentKeys.detail(orgId, incidentId), "rca-summary", run],
    enabled: !!(ready.value && state.value.ev && run && run !== rca.threadRunId.value),
    queryFn: async ({ signal }) =>
      (await incidents.getRcaRunSummary(orgId, incidentId, run, signal)).data,
    retry: false,
  };
});
const inspectorThreadRead = useQuery(() => {
  const orgId = org.value;
  const incidentId = id.value;
  const run = inspectorRunId.value ?? "";
  return {
    queryKey: [...incidentKeys.detail(orgId, incidentId), "rca-thread", run],
    enabled: !!(ready.value && state.value.ev && run && run !== rca.threadRunId.value),
    queryFn: async ({ signal }) =>
      (await incidents.getRcaRunThread(orgId, incidentId, run, signal)).data,
    retry: false,
  };
});
const inspectedSummary = computed(() =>
  rca.runSummary.value?.run_id === inspectorRunId.value
    ? rca.runSummary.value
    : inspectorSummaryRead.data.value,
);
const inspectorLoading = computed(() =>
  inspectorRunId.value === rca.threadRunId.value
    ? rca.runSummaryStatus.value === "loading"
    : inspectorSummaryRead.isLoading.value,
);
const inspectedEvidence = computed(() =>
  inspectedSummary.value?.evidence.find(
    (entry) => entry.ids.includes(state.value.ev ?? "") || String(entry.number) === state.value.ev,
  ),
);
const inspectedUnverified = computed(() =>
  inspectedSummary.value?.unverified.find((item) => item.evidence_id === state.value.ev),
);
const inspectorCall = computed(() => {
  const activeThread = rca.thread.value;
  const thread =
    activeThread?.run_id === inspectorRunId.value ? activeThread : inspectorThreadRead.data.value;
  const callId = inspectedEvidence.value?.call_id;
  if (!callId || !thread || thread.run_id !== inspectorRunId.value) return undefined;
  return thread.steps.flatMap((step) => step.tool_calls).find((call) => call.call_id === callId);
});
const inspectorCapturedAt = computed(() => {
  const call = inspectorCall.value;
  return call?.started_at != null && call.duration_ms != null
    ? call.started_at + call.duration_ms * 1_000
    : undefined;
});
watch(
  () => state.value.ev,
  (evidence) => {
    if (!evidence) rerunOnOpen.value = false;
  },
);
function inspectEvidence(evidence: string, rerun = false, run?: string) {
  rerunOnOpen.value = rerun;
  void replaceIncidentSubState(router, { ev: evidence, run });
}
function inspectNextEvidence(runId: string, number: number) {
  const summary = completedRcaSummary.value;
  const entry =
    summary?.run_id === runId && summary.evidence.find((item) => item.number === number);
  if (entry) inspectEvidence(entry.ids[0] ?? String(entry.number), false, runId);
}
const startedBadge = computed(() => {
  const source = startedSource.value;
  if (!source) return undefined;
  const kind = t(`alerts.incidents.v2.respond.started.kind.${source.kind}`);
  return source.title && source.kind === "panel"
    ? t("alerts.incidents.v2.respond.started.source", { kind, title: source.title })
    : kind;
});
const impactStart = computed(
  () =>
    incident.value?.impact_start_at ??
    brief.data.value?.onset?.at ??
    incident.value?.first_alert_at ??
    openedAt,
);
const displayService = computed(
  () =>
    incident.value?.group_values_display?.service ??
    incident.value?.group_values?.service ??
    brief.data.value?.impact?.scope?.services?.[0],
);
const affectedServices = computed(() => [
  ...new Set([
    ...(brief.data.value?.impact?.scope?.services ?? []),
    ...(incident.value?.topology_context?.nodes ?? []).map((node) => node.service_name),
    ...(incident.value?.group_values?.service ? [incident.value.group_values.service] : []),
  ]),
]);
const queryWindow = ref<"original" | "now">("original");
const queryWindows = computed(() => [
  { value: "original" as const, label: t("alerts.incidents.v2.respond.started.original") },
  { value: "now" as const, label: t("alerts.incidents.v2.respond.started.runNow") },
]);
const selectedLens = ref<RespondLayout["impactLens"]>();
const impactLenses = computed(() =>
  (["errors", "traffic", "dependency"] as const).map((value) => ({
    value,
    label: t(`alerts.incidents.v2.respond.impact.${value}`),
    testId: `incident-impact-lens-${value}`,
  })),
);
const timelineFilter = ref<"all" | "human" | "ai" | "alerts">();
const timelineFilters = computed(() =>
  (["all", "human", "ai", "alerts"] as const).map((value) => ({
    value,
    label: t(`alerts.incidents.v2.respond.timeline.${value}`),
    testId: `incident-timeline-filter-${value}`,
  })),
);

const declaredBy = computed(() => {
  const actor = declared.value?.data?.declared_by;
  return typeof actor === "string" ? nameOf(actor) : undefined;
});
const sourceLabels: Record<"logs" | "panel" | "traces" | "metrics" | "page", I18nKey> = {
  logs: "menu.search",
  panel: "menu.dashboard",
  traces: "menu.traces",
  metrics: "menu.metrics",
  page: "alerts.incidents.v2.pageSource",
};
const declaredSource = computed(() => {
  const kind = contexts.data.value?.find((context) => context.role === "declared")?.kind;
  return kind ? t(sourceLabels[kind]) : undefined;
});
const onCall = computed(() => {
  const records = responses.data.value;
  const record = records?.find((item) => item.responder_role !== "impacted") ?? records?.[0];
  if (!record) return;
  return {
    name: "onCallResponseDetail",
    params: { responseId: record.id },
    query: { org_identifier: org.value },
  };
});

const layoutKey = computed(() =>
  incidentLayoutKey(org.value, store.state.userInfo?.email ?? "", id.value),
);
const layout = ref(readIncidentLayout(layoutKey.value));
const visitLayout = ref<IncidentLayout>();
const showAll = computed(() => visitLayout.value !== undefined);
const changedWasLine = ref<boolean>();
const initialChanges = shallowRef<Set<string>>();

const phoneStartedMeta = computed(() => {
  const source = startedSource.value;
  const title = source?.title;
  if (!title || !startedBadge.value || source?.kind === "panel") return startedBadge.value;
  return t("alerts.incidents.v2.respond.join", { first: startedBadge.value, second: title });
});
const phoneImpactMeta = computed(
  () => impactLenses.value.find((item) => item.value === lens.value)?.label,
);

const ownerBlockProps = computed(() => ({
  org: org.value,
  phone: phone.value,
  incident: incident.value,
  brief: brief.data.value,
  events: events.data.value,
  responses: responses.data.value,
  viewer: viewer.value.id,
  canEdit: canEditOwner.value,
  now: now.value,
  timezone: timezone.value,
  loading: detail.isPending.value,
  error: detail.isError.value,
  onCallLoading: briefLoading.value || responses.isLoading.value,
  onCallError: briefError.value || responses.isError.value,
  progress: escalations.data.value,
}));

const viewer = computed<RespondInput["viewer"]>(() => {
  const email: string | undefined = store.state.userInfo?.email;
  let role: RespondInput["viewer"]["role"] = "other";
  if (email && email === (incident.value?.assigned_to ?? brief.data.value?.owner?.lead)) {
    role = "lead";
  } else if (
    email &&
    (email === incident.value?.acknowledged_by ||
      responses.data.value?.some((record) => record.acked_by === email))
  ) {
    role = "owner";
  } else if (email && brief.data.value?.responders?.some((record) => record.responder === email)) {
    role = "on_call";
  }
  return {
    id: email,
    role,
    width: phone.value ? "phone" : "desktop",
    changedWasLine: changedWasLine.value,
    admin: admin.value,
  };
});

const changeCoverage = computed(() => {
  const coverage = brief.data.value?.change_coverage;
  if (!coverage) return;
  if (coverage.unreadable_streams?.length) {
    return { complete: false, missing: respondMessage("why.sourcesUnreadable") };
  }
  if (coverage.truncated)
    return { complete: false, missing: respondMessage("why.changesTruncated") };
  if (!coverage.detected_deploys) {
    const service =
      incident.value?.group_values_display?.service ?? incident.value?.group_values?.service;
    return {
      complete: false,
      missing: service
        ? respondMessage("why.deploysMissingFor", { params: { service } })
        : respondMessage("why.deploysMissing"),
    };
  }
  if (!coverage.change_events)
    return { complete: false, missing: respondMessage("why.eventsMissing") };
  const complete = !coverage.unavailable_sources?.length;
  return { complete, missing: complete ? undefined : respondMessage("why.coverageMissing") };
});

const stakeholderOpen = ref(false);
let stakeholderTrigger: HTMLElement | undefined;
const stakeholderNotice = ref("");
const justSentAt = ref<number>();
const phaseChangedAt = ref<number>();
const stakeholderUpdate = computed(() => brief.data.value?.stakeholder_update);
const canDraftUpdate = computed(
  () =>
    v2.value &&
    !archived.value &&
    incident.value != null &&
    (incident.value.phase === "open" || incident.value.phase === "mitigated"),
);
const stakeholderReminder = computed(() => {
  const summary = stakeholderUpdate.value;
  const row = incident.value;
  if (!canDraftUpdate.value || !summary || !row || !viewer.value.id) return undefined;
  if (row.severity !== "P1" && row.severity !== "P2") return undefined;
  const recipient =
    row.comms_owner ??
    brief.data.value?.owner?.comms ??
    row.assigned_to ??
    brief.data.value?.owner?.lead;
  if (viewer.value.id !== recipient) return undefined;
  // A StakeholderUpdateSent event records intent before delivery; the brief carries the receipt.
  const last = Math.max(justSentAt.value ?? 0, summary.last_sent_at ?? 0);
  const due = justSentAt.value
    ? Math.max(summary.next_due_at ?? 0, last + summary.interval_min * 60_000_000)
    : summary.next_due_at;
  const phaseChanged =
    !!phaseChangedAt.value &&
    phaseChangedAt.value > last &&
    now.value * 1_000 - phaseChangedAt.value < summary.interval_min * 60_000_000;
  if (!phaseChanged && (due == null || due > now.value * 1_000)) return undefined;
  return last
    ? t(
        "alerts.incidents.stakeholderUpdate.lastUpdate",
        Math.max(0, Math.floor((now.value * 1_000 - last) / 60_000_000)),
      )
    : t("alerts.incidents.stakeholderUpdate.due");
});
watch(
  () => incident.value?.phase,
  (phase, previous) => {
    if (phase && previous && phase !== previous) phaseChangedAt.value = Date.now() * 1_000;
  },
);
watch([id, org], () => {
  stakeholderOpen.value = false;
  stakeholderNotice.value = "";
  justSentAt.value = undefined;
  phaseChangedAt.value = undefined;
});
watch(canDraftUpdate, (allowed) => {
  if (!allowed) stakeholderOpen.value = false;
});

watch(stakeholderOpen, (open) => {
  if (open) return;
  const trigger = stakeholderTrigger;
  stakeholderTrigger = undefined;
  void nextTick(() => {
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    else pageHeader.value?.focusHeading();
  });
});

function openStakeholderUpdate() {
  if (!canDraftUpdate.value) return;
  const active = document.activeElement;
  stakeholderTrigger = active instanceof HTMLElement ? active : undefined;
  stakeholderOpen.value = true;
}

function stakeholderSent(at: number) {
  justSentAt.value = at;
  stakeholderNotice.value = t("alerts.incidents.stakeholderUpdate.sent");
  void eventsPoll.refresh();
  void briefPoll.refresh();
}

const changeWindow = computed(() => {
  const at = brief.data.value?.onset?.at;
  return at === undefined
    ? undefined
    : t("alerts.incidents.v2.respond.changes.window", {
        from: respondTime(at - 7_200_000_000, timezone.value),
      });
});
const changeMissing = computed(() => {
  const message = changeCoverage.value?.missing;
  return message ? formatRespondMessage(t, message, timezone.value) : undefined;
});
const changeSetupRoute = computed<RouteLocationRaw | undefined>(() =>
  admin.value && changeCoverage.value?.complete === false && router.hasRoute("incidentsSettings")
    ? { name: "incidentsSettings", query: { org_identifier: org.value } }
    : undefined,
);
const hiddenChanges = computed(() => [
  ...new Set([
    ...(brief.data.value?.change_coverage?.unreadable_streams ?? []),
    ...(brief.data.value?.hidden ?? [])
      .filter((item) => item.section === "changes")
      .map((item) => item.stream),
  ]),
]);
const appliedFixEvent = computed(() =>
  actionEvents.value.find(
    (event) =>
      incident.value?.fix_attempt_id &&
      event.type === "FixApplied" &&
      event.data?.attempt_id === incident.value.fix_attempt_id,
  ),
);
const recordable = computed(
  () =>
    incident.value?.security_case !== true &&
    (incident.value?.phase === "open" || incident.value?.phase === "mitigated"),
);
const canReopen = computed(() => incident.value?.phase === "resolved" && !archived.value);
const canResolve = computed(() => recordable.value);
const resolveOpen = ref(false);
const watchOverride = shallowRef<IncidentRecordRequest["watch"]>();
const effectOverride = ref<number>();
const recordDialog = ref<"record" | "condition">();
const dialogAttempt = ref<string>();
const localRecord = shallowRef<IncidentEvent>();
const localClaims = ref<IncidentEvent[]>([]);
const claimError = ref<string>();
const retractError = ref<string>();
const claiming = ref(false);
const retracting = ref(false);
const refreshedChange = shallowRef<{ prior?: IncidentBrief; change: IncidentBrief["changes"] }>();
const latestBrief = computed(() => {
  const facts = brief.data.value;
  const refreshed = refreshedChange.value;
  return facts && refreshed && refreshed.prior === facts
    ? { ...facts, changes: refreshed.change }
    : facts;
});
const actionEvents = computed(() =>
  [
    ...(events.data.value ?? []),
    ...localClaims.value,
    ...(localRecord.value ? [localRecord.value] : []),
  ].sort((a, b) => a.timestamp - b.timestamp),
);
const relapsedAt = computed(() => {
  const latest = actionEvents.value.findLast((event) =>
    ["RecoveryRelapsed", "FixApplied", "RecoveryVerified", "Resolved"].includes(event.type),
  );
  return latest?.type === "RecoveryRelapsed" ? latest.timestamp : undefined;
});
const recoveryAttemptId = computed(
  () =>
    incident.value?.fix_attempt_id ??
    (relapsedAt.value !== undefined
      ? eventText(
          actionEvents.value.findLast((event) => event.type === "RecoveryRelapsed"),
          "attempt_id",
        )
      : undefined),
);
const autoResolveFix = computed(() =>
  autoResolveEnabled.value && recoveryAttemptId.value
    ? actionEvents.value.findLast(
        (event): event is IncidentEvent<"FixApplied"> =>
          incidentEventIs(event, "FixApplied") &&
          event.data.attempt_id === recoveryAttemptId.value &&
          event.data.provenance?.source === "autoresolve",
      )
    : undefined,
);
const heldEvent = computed(() =>
  actionEvents.value.findLast(
    (event) =>
      incidentEventIs(event, "RecoveryHeld") &&
      !!recoveryAttemptId.value &&
      event.data.attempt_id === recoveryAttemptId.value,
  ),
);
const worseAt = computed(() => {
  const attempt = recoveryAttemptId.value;
  if (!attempt) return;
  return actionEvents.value.findLast((event) => {
    if (!incidentEventIs(event, "RecoveryWorse") || event.data.attempt_id !== attempt) return false;
    const check = currentChecks.value.find((item) => item.check_id === event.data.check_id);
    return check?.generation == null || check.generation === event.data.generation;
  })?.timestamp;
});
const heldAt = computed(() => {
  const held = heldEvent.value;
  return held &&
    relapsedAt.value === undefined &&
    (worseAt.value === undefined || held.timestamp > worseAt.value)
    ? held.timestamp
    : undefined;
});
const verifiedBeforeRelapse = computed(() => {
  const relapse = relapsedAt.value;
  const attempt = recoveryAttemptId.value;
  if (relapse == null || !attempt) return undefined;
  return actionEvents.value.findLast(
    (event) =>
      event.type === "RecoveryVerified" &&
      event.data?.attempt_id === attempt &&
      event.timestamp < relapse,
  )?.timestamp;
});
const autoResolveVerdict = computed(() => {
  const fix = autoResolveFix.value;
  if (!fix) return;
  if (relapsedAt.value != null) return "relapsed";
  if (worseAt.value != null) return "worse";
  const verdictEvent = actionEvents.value.findLast(
    (event): event is IncidentEvent<"AutoResolveVerdict"> =>
      incidentEventIs(event, "AutoResolveVerdict") && event.data.attempt_id === fix.data.attempt_id,
  );
  if (verdictEvent) return verdictEvent.data.verdict;
  const run = autoResolveRun.value;
  if (run?.attempt_id === fix.data.attempt_id && run.platform_verdict) return run.platform_verdict;
  if (heldAt.value != null) return "held";
  if (fix.data.watch_refused === "no_signal") return "no_signal";
  if (fix.data.watch_refused) return "unverified";
  const recoveryState = recoveryStatusState(currentChecks.value);
  if (recoveryState === "verified") return "verified";
  return recoveryState === "checking" ? "checking" : undefined;
});
const canReplanAfterReopen = computed(() => {
  const run = autoResolveRun.value;
  if (
    !run ||
    !recordable.value ||
    !["worked", "no_change", "outcome_unknown", "declined"].includes(run.state)
  )
    return false;
  const lastReopen = actionEvents.value.findLast((event) => event.type === "Reopened");
  return !!lastReopen && lastReopen.timestamp >= (run.ended_at_us ?? run.created_at_us);
});
const showAutoResolveNext = computed(() => {
  const run = autoResolveRun.value;
  return (
    !!run &&
    (["investigating", "waiting_approval", "proceeding", "checking", "outcome_unknown"].includes(
      run.state,
    ) ||
      canReplanAfterReopen.value ||
      !!run.error)
  );
});
const recoveryAccessDenied = computed(() => recovery.data.value?.accessDenied === true);
const currentChecks = computed(() =>
  currentRecoveryChecks(incident.value, recovery.data.value?.checks ?? [], relapsedAt.value),
);
const recoveryHeld = computed(
  () =>
    relapsedAt.value === undefined &&
    worseAt.value === undefined &&
    (heldAt.value !== undefined || recoveryStatusState(currentChecks.value) === "held"),
);
const soakUntil = computed(() => {
  const ends = currentChecks.value
    .map((check) => check.timestamps.soak_until)
    .filter((end): end is number => end != null);
  return ends.length ? Math.max(...ends) : undefined;
});
const resolveVariant = computed(() =>
  recoveryStatusState(currentChecks.value) === "held" ||
  (soakUntil.value != null && now.value * 1_000 >= soakUntil.value)
    ? "primary"
    : "outline",
);
const preview = useQuery(() => ({
  ...incidentDefaultRecoveryQuery(org.value, id.value),
  enabled: ready.value && recordable.value,
  retry: false,
}));
const effectivePreview = computed(() => {
  const condition = preview.data.value;
  if (!condition || recoveryAccessDenied.value) return;
  return {
    ...condition,
    ...watchOverride.value,
    signal: condition.signal,
    expect_effect_secs: effectOverride.value ?? condition.expect_effect_secs,
  };
});
const approvalRecoveryCondition = computed(() =>
  preview.data.value?.state === "ready" && !preview.isError.value && !recoveryAccessDenied.value
    ? recoveryConditionText(t, preview.data.value)
    : undefined,
);

const alertIds = computed(() => [
  ...new Set((incident.value?.triggers ?? []).map((trigger) => trigger.alert_id)),
]);
const alertRows = useQuery(() =>
  Object.assign(firingAlertsQuery(org.value), {
    enabled: ready.value && alertIds.value.length > 0 && recordable.value,
    refetchInterval: recordable.value ? FIRING_CLOCK_MS : false,
  }),
);
const liveAlerts = computed(() =>
  incidentLiveSummary(alertIds.value, liveRowsOf(alertRows.data.value), now.value * 1_000),
);
const editableRecoveryCheck = computed(() =>
  recordable.value && !recordOwnershipTarget.value
    ? currentChecks.value.find(canEditRecoveryCheck)
    : undefined,
);
const canEditRecovery = computed(() => !!editableRecoveryCheck.value);
function editRecoveryCondition() {
  const check = editableRecoveryCheck.value;
  if (check) recoveryCard.value?.editCondition(check.check_id);
}
const recoveryLoading = computed(
  () =>
    (!recovery.data.value && !recovery.isError.value) ||
    (!incident.value?.fix_attempt_id && preview.isLoading.value),
);
const hiddenRecoveryStream = computed(
  () => brief.data.value?.hidden?.find((section) => section.section === "recovery")?.stream,
);
const recoveryRunNowHref = computed(() => {
  for (const check of currentChecks.value) {
    const verdict = check.recent_samples?.findLast(
      (sample) => sample.generation === check.generation,
    )?.verdict;
    if (verdict !== "no_data" && verdict !== "error") continue;
    if (check.source === "slo") {
      if (check.source_ref && router.hasRoute("sloDetail")) {
        return router.resolve(sloDetailRoute(check.source_ref, org.value)).href;
      }
      continue;
    }
    const source = check.target;
    if (!source) continue;
    const link = rcaEvidenceLink(
      {
        ...source,
        signal: source.stream_type ?? source.signal,
        start_us: undefined,
        end_us: undefined,
      },
      org.value,
      { incident: id.value, back: incidentBack.value, original: source, runNow: true },
    );
    if (!link) continue;
    const route = link.route;
    if (typeof route === "object" && "name" in route && route.name && !router.hasRoute(route.name))
      continue;
    return router.resolve(route).href;
  }
  return undefined;
});
const appliedMitigationKey = computed(() => eventText(appliedFixEvent.value, "option_key"));
const rankedOptions = computed(() => {
  const detail = incident.value;
  const facts = latestBrief.value;
  if (!detail || !facts) return [];
  const finished =
    rca.summary.value?.state === "completed" &&
    !wrongRun.value &&
    rca.summary.value.run_id === rca.displayedRunId.value &&
    cause.value === "verdict";
  const lead = facts.owner?.lead ?? detail.assigned_to;
  const acked =
    detail.status === "acknowledged" ||
    detail.acknowledged_at ||
    responses.data.value?.some((record) => Boolean(record.acked_by));
  const summary = completedRcaSummary.value;
  const proposals = summary?.card.proposed_actions;
  const options = rankNextActions({
    changes: facts.changes ?? [],
    onset: facts.onset?.at,
    affectedServices: affectedServices.value,
    env:
      detail.group_values?.env ??
      (facts.impact?.scope?.envs.length === 1 ? facts.impact.scope.envs[0] : undefined),
    region: detail.group_values?.region,
    regions: facts.impact?.scope?.regions,
    runbook: respondRunbook(detail),
    similar: facts.similar,
    proposals: finished ? (proposals ?? rca.reportVerdict.value?.proposedActions) : undefined,
    canFillPrimary: Boolean(
      detail.phase === "open" &&
      lead &&
      acked &&
      (!detail.fix_attempt_id || detail.not_recovering_at != null || relapsedAt.value != null),
    ),
    failedRollbackKey:
      detail.not_recovering_at != null || relapsedAt.value != null
        ? appliedMitigationKey.value
        : undefined,
  });
  if (!summary || !proposals?.length) return options;
  return options.map((option) => {
    const title = formatRespondMessage(t, option.label, timezone.value);
    const kind = option.tier === 3 ? "runbook" : option.mitigationKind;
    const numbers = proposals.find((item) => item.title === title && item.kind === kind)?.evidence;
    return numbers?.length ? { ...option, citations: { runId: summary.run_id, numbers } } : option;
  });
});

const optionServices = computed(() =>
  [
    ...new Set(
      rankedOptions.value.flatMap((option) =>
        option.tier !== 5 && option.service ? [option.service] : [],
      ),
    ),
  ].sort(),
);
const owningTeams = useQuery(() => ({
  ...incidentOwningTeamsQuery(org.value, id.value, optionServices.value),
  enabled:
    ready.value &&
    recordable.value &&
    optionServices.value.length > 0 &&
    store.state.zoConfig?.oncall_enabled === true,
  retry: false,
}));
const primaryAction = computed(() => {
  const detail = incident.value;
  if (!detail || ownershipPrimary.value) return;
  if (archived.value) return canArchive.value ? "restore" : undefined;
  if (canReopen.value) return "reopen";
  if (
    canResolve.value &&
    detail.phase === "mitigated" &&
    relapsedAt.value == null &&
    viewer.value.role === "lead"
  )
    return "resolve";
  if (
    recordable.value &&
    detail.phase === "open" &&
    !detail.fix_attempt_id &&
    viewer.value.role === "lead" &&
    brief.data.value &&
    rankedOptions.value.length === 0
  )
    return "record";
  return undefined;
});

const target = computed(() => {
  const detail = incident.value;
  const snapshot = rcaIncident.value;
  if (!detail || snapshot?.id !== detail.id || snapshot.org_id !== detail.org_id) return;
  const facts = latestBrief.value;
  const availability = facts?.impact?.availability;
  const changes = facts?.changes?.map((row) => ({
    atUs: row.at_us,
    onsetRelation: row.onset_relation,
    kind: row.kind,
    service: row.service,
    env: row.env,
    region: row.region,
    ref: row.ref ?? row.to_image,
    fromRef: row.from_ref ?? row.from_image,
  }));
  const appliedEvent = appliedFixEvent.value;
  const kind = eventText(appliedEvent, "kind");
  const summary =
    autoResolveFix.value?.data.summary ??
    (kind
      ? t(`alerts.incidents.record.kind.${mitigationKind(kind)}`)
      : eventText(appliedEvent, "summary"));
  const who = detail.fix_applied_by ?? eventText(appliedEvent, "actor");
  const recoveryState = recoveryStatusState(currentChecks.value);
  const deploy = appliedMitigationOption(
    rankedOptions.value,
    appliedMitigationKey.value,
  )?.rollbackTarget;
  const off = rca.summary.value ? undefined : detail.rca_off_reason;
  const analysisOff =
    off === "quota_exceeded" || off === "rca_disabled" || off === "ai_unavailable"
      ? off
      : undefined;
  const layoutResult = evaluate(
    {
      incident: {
        phase: detail.phase === "merged_away" ? "resolved" : detail.phase,
        createdAt: detail.created_at,
        startedFrom: useDeclaredSource.value
          ? "declared"
          : startedSource.value
            ? "alert"
            : undefined,
        causeOff: cause.value === "off",
        fixApplied: detail.fix_attempt_id,
        notRecoveringAt: detail.not_recovering_at,
        mitigatedAt: detail.mitigated_at,
        relapsedAt: relapsedAt.value,
        recovery: recoveryState,
        scopes: currentChecks.value.length,
        verifiedAt: detail.mitigated_at ?? undefined,
        monitoringEndsAt: soakUntil.value,
        impactDataMissing: availability === "no_data" || availability === "error",
        lead: facts?.owner?.lead ?? detail.assigned_to,
        commsOwner: facts?.owner?.comms,
        downtimeId: detail.muted_by_downtime_id ?? undefined,
        analysisOff,
      },
      brief: {
        changes,
        onsetAt: facts?.onset?.at,
        changeCoverage: changeCoverage.value,
        changesSinceOpen: facts?.changes?.filter((row) =>
          initialChanges.value
            ? !initialChanges.value.has(changeRowKey(row))
            : row.at_us > openedAt,
        ).length,
        declaredNoAlert: facts?.declared_no_alert,
        possibleDuplicates: respondDuplicates(facts),
        similarCount: Math.min(facts?.similar?.length ?? 0, 3),
        similarFixesAllListed: similarFixesAlreadyListed(
          facts?.similar,
          rankedOptions.value,
          Boolean(
            detail.fix_attempt_id && (detail.not_recovering_at != null || relapsedAt.value != null),
          ),
        ),
        trafficRatio: facts?.impact?.traffic?.ratio,
        topEdgeErrorShare: facts?.impact?.dependency?.top_share,
        topEdgeName: facts?.impact?.dependency?.edges[0]?.server,
      },
      timeline: {
        appliedBy: who,
        retractEligible: retractEligible(
          detail,
          recovery.data.value?.checks,
          events.data.value,
          viewer.value.id,
          admin.value,
        ),
        appliedAt: detail.fix_applied_at ?? appliedEvent?.timestamp,
        appliedTarget: deploy?.service,
        appliedRef: deploy?.ref,
        appliedOptionKey: deploy?.key,
        appliedSummary: summary,
      },
      optionTargets: rankedOptions.value.flatMap((option) =>
        option.rollbackTarget ? [option.rollbackTarget] : [],
      ),
      startedSummary: startedSource.value?.summary,
      viewer: viewer.value,
      overrides: visitLayout.value ?? layout.value,
      stale: staleAge.value !== undefined,
      now: openedAt,
    },
    { arm },
  );
  const options = rankedOptions.value;
  layoutResult.nextOptions = options.length ? options : undefined;
  layoutResult.structural.nextOptions =
    relapsedAt.value == null && detail.not_recovering_at == null;
  if (
    isRespondLine(layoutResult.panels.next.state) &&
    summary &&
    who &&
    detail.fix_applied_at != null
  ) {
    layoutResult.panels.next.summary = respondMessage("summary.targetAppliedBy", {
      params: { target: summary, by: nameOf(who) },
      times: { time: detail.fix_applied_at },
    });
  }
  const autoFix = autoResolveFix.value;
  const run = autoResolveRun.value;
  const next = layoutResult.panels.next;
  const needsDecision =
    run?.state === "waiting_approval" ||
    run?.state === "investigating" ||
    run?.state === "outcome_unknown" ||
    canReplanAfterReopen.value;
  if (needsDecision && !(visitLayout.value ?? layout.value).next && recordable.value) {
    next.state = "expanded";
    next.reason = undefined;
  }
  if (autoFix && who && detail.fix_applied_at != null) {
    next.summary = respondMessage("summary.autoResolveApplied", {
      params: { target: autoFix.data.summary, by: nameOf(who) },
      times: { time: detail.fix_applied_at },
    });
  }
  if (autoResolveEnabled.value && layoutResult.statusLine?.kind !== "stale") {
    const replan = recoveryReplan(run);
    const due = recovery.data.value?.due_at ?? detail.recovery_due_at;
    if (detail.phase === "resolved" && autoResolveInFlight.value) {
      layoutResult.statusLine = {
        kind: "recovery",
        tone: "warning",
        message: respondMessage("status.autoResolveInFlight", {
          plural: autoResolveInFlight.value,
        }),
      };
    } else if (replan && relapsedAt.value != null) {
      layoutResult.statusLine = {
        kind: "relapse",
        tone: "danger",
        message: respondMessage("status.autoResolveRelapse", { times: { time: relapsedAt.value } }),
      };
    } else if (worseAt.value != null && relapsedAt.value == null && recordable.value) {
      layoutResult.statusLine = {
        kind: "notRecovering",
        tone: "danger",
        message: respondMessage(
          replan ? "status.autoResolveWorseReplan" : "status.autoResolveWorse",
        ),
      };
    } else if (autoFix && heldAt.value != null && recordable.value) {
      layoutResult.statusLine = {
        kind: "recovery",
        tone: "neutral",
        message: respondMessage("status.autoResolveHeld", { times: { time: heldAt.value } }),
      };
    } else if (
      autoFix &&
      autoResolveVerdict.value === "checking" &&
      due != null &&
      detail.fix_applied_at != null &&
      !layoutResult.statusLine
    ) {
      layoutResult.statusLine = {
        kind: "recovery",
        tone: "neutral",
        message: respondMessage("status.autoResolveApplied", {
          times: { applied: detail.fix_applied_at, ran: autoFix.timestamp, due },
        }),
      };
    }
  }
  layoutResult.panels.impact.summary ??= impactSummary(facts?.impact);
  layoutResult.panels.cause.summary ??= causeLabel(
    cause.value,
    currentRcaSummary.value?.card.band ?? rca.summary.value?.confidence,
  );
  layoutResult.causeCard = {
    state: cause.value,
    run: rca.summary.value,
    summary: currentRcaSummary.value,
    wrong: wrongRun.value,
    offReason: detail.rca_off_reason,
    question: rca.steering.value?.open_question,
    canSteer: rca.steering.value?.can_steer,
    resumeRunId: rca.resumeRunId.value,
    loading: causeLoading.value,
    error: causeError.value,
  };
  layoutResult.panels.next.summary ??=
    options.find((option) => option.tier !== 5)?.label ?? respondMessage("next.empty");
  const count = facts?.grouping?.alert_count ?? detail.alert_count;
  const alertCount = respondMessage("summary.alertCount", { plural: count });
  layoutResult.panels.alerts.summary ??=
    count > 0
      ? facts?.grouping?.reason
        ? respondMessage("timeline.grouped", {
            params: {
              alerts: alertCount,
              reason: respondMessage(`timeline.grouping.${facts.grouping.reason}`),
            },
          })
        : alertCount
      : respondMessage("summary.noAlerts");
  return layoutResult;
});
const initialDataReady = computed(() =>
  Boolean(brief.data.value && !declarationPending.value && !causeLoading.value),
);
const { applied, canCopy, pendingCount, pendingIdentity, show } = useDeferredLayout(target, main, {
  initialDataReady,
});
const duplicateIds = computed(() => applied.value?.headerChip?.ids ?? []);
function refreshDuplicateChip() {
  show(["headerChip"]);
  void briefPoll.refresh();
}
const causeCard = computed(() => applied.value?.causeCard);
const causeBadge = computed(() => {
  const card = causeCard.value;
  const summary = applied.value?.panels.cause.summary;
  if (!card || card.loading || card.error || !summary) return undefined;
  if (!["theory", "verdict", "inconclusive"].includes(card.state)) return undefined;
  return formatRespondMessage(t, summary, timezone.value);
});
const causeTime = computed(() => {
  const card = causeCard.value;
  if (!card?.run || card.loading || card.error) return undefined;
  const { run, state } = card;
  const finished = run.state === "completed";
  const at = finished
    ? (run.current_run?.ended_at ?? run.report_run?.ended_at)
    : state === "theory"
      ? card.summary?.card.leading?.since_us
      : undefined;
  if (at == null) return undefined;
  return t(
    finished
      ? "alerts.incidents.v2.respond.cause.finished"
      : "alerts.incidents.v2.respond.cause.posted",
    { time: respondTime(at, timezone.value) },
  );
});
const changedRankAt = ref<number>();
const factRank = computed(
  () =>
    applied.value?.nextOptions
      ?.filter((option) => option.tier !== 5)
      .map((option) => option.key)
      .join("\n") ?? "",
);
watch([factRank, initialDataReady], ([rank, ready], [previous, wasReady]) => {
  if (ready && wasReady && rank !== previous) changedRankAt.value = Date.now() * 1_000;
});
const lens = computed(() => selectedLens.value ?? applied.value?.impactLens ?? "errors");
const isLine = (panel: RespondPanel) => {
  const layout = applied.value?.panels[panel];
  return layout ? isRespondLine(layout.state) : false;
};
const showAppliedAttempt = computed(
  () =>
    !!incident.value?.fix_attempt_id &&
    (incident.value.not_recovering_at != null || relapsedAt.value != null),
);
const appliedOption = computed(() => {
  const event = appliedFixEvent.value;
  const at = incident.value?.fix_applied_at ?? event?.timestamp;
  const option = appliedMitigationOption(
    applied.value?.nextOptions ?? [],
    appliedMitigationKey.value,
  );
  if (!showAppliedAttempt.value && (!option || at == null)) return;
  const summary =
    eventText(event, "summary") ||
    (option
      ? formatRespondMessage(t, option.label, timezone.value)
      : t(`alerts.incidents.record.kind.${mitigationKind(eventText(event, "kind"))}`));
  return { key: option?.key, at, summary };
});
const similarPanel = computed(() => {
  const shown = applied.value;
  const layout = shown?.panels.similar;
  if (
    !layout ||
    (layout.summary?.key !== "alerts.incidents.v2.respond.why.similarFixes" &&
      layout.reason?.key !== "alerts.incidents.v2.respond.why.similarFixes")
  )
    return layout;
  const next = shown?.panels.next.state;
  const options = (shown?.nextOptions ?? []).filter(
    (option, index) =>
      !showAppliedAttempt.value || (index !== 1 && option.key !== appliedOption.value?.key),
  );
  if (
    next !== "cut" &&
    next !== "line" &&
    next !== "footer" &&
    similarFixesAlreadyListed(latestBrief.value?.similar, options)
  )
    return layout;
  return {
    ...layout,
    reason: undefined,
    summary: respondMessage("similar.count", {
      plural: Math.min(latestBrief.value?.similar?.length ?? 0, 3),
    }),
  };
});
watch(
  () => latestBrief.value?.changes,
  (rows, previous) => {
    if (!rows) return;
    if (!initialChanges.value) {
      initialChanges.value = new Set(rows.filter((row) => row.at_us <= openedAt).map(changeRowKey));
    }
    if (previous && applied.value) {
      changedWasLine.value = isRespondLine(applied.value.panels.changed.state);
    }
  },
  { flush: "sync", immediate: true },
);
const visiblePanels = computed(() => [
  ...RESPOND_AREAS.evidence,
  ...RESPOND_AREAS.action,
  ...recordPanels.value,
]);
watch(layoutKey, (key) => {
  visitLayout.value = undefined;
  initialChanges.value = undefined;
  changedRankAt.value = undefined;
  changedWasLine.value = undefined;
  queryWindow.value = "original";
  runEnd.value = undefined;
  selectedLens.value = undefined;
  timelineFilter.value = undefined;
  layout.value = readIncidentLayout(key);
  closeRecord();
  resolveOpen.value = false;
  localRecord.value = undefined;
  localClaims.value = [];
  watchOverride.value = undefined;
  effectOverride.value = undefined;
  refreshedChange.value = undefined;
  claimError.value = undefined;
  retractError.value = undefined;
  show(visiblePanels.value);
});

function showFindings(keyboard: boolean) {
  const affected = show();
  if (!keyboard) return;
  void nextTick(() => {
    for (const panel of affected) {
      const target = main.value?.querySelector<HTMLElement>(
        `[data-respond-panel="${panel}"] :is([data-respond-toggle], h2)`,
      );
      if (!target) continue;
      target.focus({ preventScroll: true });
      break;
    }
  });
}

function togglePanel(panel: RespondPanel) {
  const current = applied.value?.panels[panel];
  if (!current) return;
  const choice = isRespondLine(current.state) ? "expanded" : "line";
  if (visitLayout.value) visitLayout.value = { ...visitLayout.value, [panel]: choice };
  layout.value = { ...layout.value, [panel]: choice };
  saveIncidentLayout(layoutKey.value, layout.value);
  show([panel]);
}

function expandAll() {
  visitLayout.value = Object.fromEntries(visiblePanels.value.map((panel) => [panel, "expanded"]));
  show(visiblePanels.value);
}

function resetView() {
  visitLayout.value = undefined;
  layout.value = {};
  saveIncidentLayout(layoutKey.value, layout.value);
  show(visiblePanels.value);
}

const update = useMutation(() => updateIncidentMutation(org.value));
const recordFlow = useRecordMitigation(
  async (request) => (await incidents.recordMitigation(org.value, id.value, request)).data,
  applyRecord,
  (conflict) => {
    if (conflict.kind === "change") {
      const facts = latestBrief.value;
      const change = conflict.change;
      const unaffected = facts?.changes?.filter(
        (row) =>
          !change ||
          row.service !== change.service ||
          row.env !== change.env ||
          row.region !== change.region ||
          row.at_us < change.at_us,
      );
      if (change) {
        refreshedChange.value = {
          prior: brief.data.value,
          change: [...(unaffected ?? []), change],
        };
      } else if (attemptedObservation.value) {
        const observation = attemptedObservation.value;
        refreshedChange.value = {
          prior: brief.data.value,
          change: facts?.changes?.filter(
            (row) =>
              !(
                row.service === observation.service &&
                row.env === observation.env &&
                row.region === observation.region &&
                row.at_us > (facts.onset?.at ?? 0)
              ),
          ),
        };
      }
      show(["rollbackConfirmations"]);
      void briefPoll.refresh();
    }
    if (conflict.kind === "ownership") {
      const actor = conflict.state.assigned_to ?? conflict.state.acked;
      setOwnershipNotice(
        actor
          ? t("alerts.incidents.owner.took", { name: nameOf(actor) })
          : t("alerts.incidents.owner.changed"),
        Boolean(actor && actor !== viewer.value.id),
      );
      void refreshOwnership();
    }
    if (conflict.kind === "attempt") void refreshRecovery();
  },
  () => t("alerts.incidents.record.failed"),
);
const {
  attempt: joinerAttempt,
  pending: pendingRecord,
  busy: recordBusy,
  error: recordError,
} = recordFlow;
const attemptedObservation = shallowRef<NextActionOption["rollbackTarget"]>();
const requestInFlight = shallowRef<IncidentRecordRequest>();
const joinerName = computed(() =>
  joinerAttempt.value?.applied_by
    ? nameOf(joinerAttempt.value.applied_by)
    : t("alerts.incidents.record.anotherResponder"),
);
const joinerKind = computed(() =>
  eventText(
    actionEvents.value.find(
      (event) =>
        event.type === "FixApplied" && event.data?.attempt_id === joinerAttempt.value?.attempt_id,
    ),
    "kind",
  ),
);
const joinerUnit = computed(
  () =>
    recovery.data.value?.checks.find(
      (check) => check.attempt_id && check.attempt_id === joinerAttempt.value?.attempt_id,
    )?.measure?.unit,
);
const joinerAction = computed(() => {
  const request = pendingRecord.value;
  if (!request) return "";
  const option = appliedMitigationOption(applied.value?.nextOptions ?? [], request.option_key);
  if (!option || (!option.rollbackTarget && option.mitigationKind !== "failover")) return "";
  const label = formatRespondMessage(t, option.label, timezone.value);
  return label.charAt(0).toLocaleLowerCase() + label.slice(1);
});

function pressPrimary() {
  if (primaryAction.value === "record") openRecord();
  if (primaryAction.value === "resolve") resolveOpen.value = true;
  if (primaryAction.value === "reopen") void reopen();
}

function openRecord(editOnly = false) {
  if (!recordable.value || recordOwnershipTarget.value || recordBusy.value) return;
  recordFlow.clear();
  dialogAttempt.value = incident.value?.fix_attempt_id;
  recordDialog.value = editOnly ? "condition" : "record";
}

function closeRecord() {
  recordFlow.clear();
  recordDialog.value = undefined;
  attemptedObservation.value = undefined;
  requestInFlight.value = undefined;
}

function saveCondition(watch: IncidentRecordRequest["watch"], seconds?: number) {
  watchOverride.value = watch;
  effectOverride.value = seconds;
  closeRecord();
}

function recordCustom(request: IncidentRecordRequest) {
  if (recordOwnershipTarget.value || !recordable.value || recordBusy.value) return;
  requestInFlight.value = { ...request, expected_attempt_id: dialogAttempt.value };
  void recordFlow.submit(requestInFlight.value);
}

function recordOption(option: NextActionOption, observedRef?: string) {
  if (recordOwnershipTarget.value || !recordable.value || recordBusy.value) return;
  const optionKey = optionKeyForWrite(option);
  if (!optionKey) return;
  recordFlow.clear();
  attemptedObservation.value = observedRef ? option.rollbackTarget : undefined;
  requestInFlight.value = {
    kind: mitigationKind(option.mitigationKind),
    summary: formatRespondMessage(t, option.label, timezone.value).slice(0, 2_000),
    option_key: optionKey,
    command: observedRef ? undefined : option.command,
    source_ref: option.rollbackTarget?.ref,
    observed_ref: observedRef,
    expected_attempt_id: incident.value?.fix_attempt_id,
    expect_effect_secs: effectOverride.value,
    watch: watchOverride.value,
  };
  void recordFlow.submit(requestInFlight.value);
}

function optionKeyForWrite(option: NextActionOption) {
  const key = mitigationOptionKey(option);
  if ([...key].length <= 1_024) return key;
  toast({ variant: "error", message: t("alerts.incidents.record.optionKeyTooLong") });
  return undefined;
}

async function applyRecord(result: IncidentRecorded) {
  const request = requestInFlight.value;
  if (!request) return;
  localRecord.value = {
    type: "FixApplied",
    timestamp: result.fix_applied_at,
    data: {
      attempt_id: result.attempt_id,
      actor: viewer.value.id,
      summary: request.summary,
      kind: request.kind,
      option_key: request.option_key,
      source_ref: request.source_ref,
      observed_ref: request.observed_ref,
      watch_refused: result.watch_refused,
      watch_cap: result.watch_cap,
      watch_limit: result.watch_limit,
    },
  };
  closeRecord();
  await refreshRecovery();
}

async function retract() {
  const detail = incident.value;
  if (
    !detail?.fix_attempt_id ||
    retracting.value ||
    !retractEligible(
      detail,
      recovery.data.value?.checks,
      events.data.value,
      viewer.value.id,
      admin.value,
    )
  )
    return;
  retracting.value = true;
  retractError.value = undefined;
  try {
    await incidents.retractMitigation(detail.org_id, detail.id, detail.fix_attempt_id);
    if (id.value === detail.id && org.value === detail.org_id) await refreshRecovery();
  } catch (error) {
    if (id.value !== detail.id || org.value !== detail.org_id) return;
    const budget = revivalWatchBudget(error);
    retractError.value = budget
      ? t("alerts.incidents.recovery.watchLimit", { limit: watchBudgetLabel(t, budget) })
      : (incidentRequestError(error) ?? t("alerts.incidents.record.retractFailed"));
    void refreshRecovery();
  } finally {
    retracting.value = false;
  }
}

async function claim(option: NextActionOption) {
  const incidentId = id.value;
  const organization = org.value;
  if (!recordable.value || claiming.value) return;
  const optionKey = optionKeyForWrite(option);
  if (!optionKey) return;
  const summary = formatRespondMessage(t, option.label, timezone.value).slice(0, 2_000);
  claiming.value = true;
  claimError.value = undefined;
  try {
    const { data } = await incidents.claimMitigation(organization, incidentId, {
      option_key: optionKey,
      summary,
    });
    if (id.value !== incidentId || org.value !== organization) return;
    localClaims.value = [
      ...localClaims.value.filter((event) => event.data?.option_key !== optionKey),
      {
        type: "FixClaimed",
        timestamp: data.at,
        data: { option_key: optionKey, actor: data.claimed_by, expires_at: data.expires_at },
      },
    ];
    void eventsPoll.refresh();
  } catch (error) {
    if (id.value !== incidentId || org.value !== organization) return;
    claimError.value = incidentRequestError(error) ?? t("alerts.incidents.record.claimFailed");
  } finally {
    claiming.value = false;
  }
}

function retryRecovery() {
  void recoveryPoll.refresh();
  if (preview.isError.value) void preview.refetch();
}

async function refreshRecovery() {
  await Promise.all([
    eventsPoll.refresh(),
    recoveryPoll.refresh(),
    briefPoll.refresh(),
    refreshAutoResolve(),
    queryClient.invalidateQueries({ queryKey: incidentKeys.all(org.value), refetchType: "none" }),
  ]);
  show(["next", "recovery", "rollbackConfirmations", "nextOptions", "retract"]);
}

function refreshPageTeam() {
  void eventsPoll.refresh();
  void briefPoll.refresh();
  void owningTeams.refetch();
}

function restore() {
  const value = incident.value;
  if (!value || !archived.value || !canArchive.value || restoreMutation.isPending.value) return;
  void restoreIncident(value.id, incidentDisplayId(value));
}

async function reopen() {
  if (!canReopen.value || update.isPending.value) return;
  try {
    await update.mutateAsync({ id: id.value, updates: { status: "open" } });
    await refreshRecovery();
  } catch (error) {
    const message = incidentRequestError(error);
    toast({
      variant: "error",
      message: message ? raw(message) : t("alerts.incidents.record.reopenFailed"),
    });
  }
}
async function save(updates: IncidentUpdate) {
  if (update.isPending.value) return;
  try {
    await update.mutateAsync({ id: id.value, updates });
  } catch {
    const failure =
      "title" in updates
        ? "alerts.incidents.titleUpdateFailed"
        : "alerts.incidents.severityUpdateFailed";
    toast({ variant: "error", message: t(failure) });
  }
}
const rename = (title: string) => {
  if (title && title !== incident.value?.title) void save({ title });
};
const changeSeverity = (severity: Incident["severity"]) => {
  if (severity !== incident.value?.severity) void save({ severity });
};
</script>
