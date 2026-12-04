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
  RunDetail — Full page run detail view for synthetic monitoring.

  Opens when clicking a row in the MonitorRuns OTable. Shows the step
  timeline, session replay (when available), error details for failed
  runs, and step-level metadata.

  Split layout: left panel is the session replay player (or "no replay"
  message), right panel is the execution timeline. Step detail sits below.
-->

<template>
  <!-- Protocol runs (http/tcp/tls/ssh) have no steps/replay — dedicated view -->
  <ProtocolRunSummary
    v-if="!overrideError && monitorType && monitorType !== 'browser'"
    :monitor-id="monitorId"
    :run-id="runIdParam"
    :execution-id="executionIdParam"
    :drawer-mode="drawerMode"
    :location-names="locationNames"
    @update-status="emit('update-status', $event)"
  />
  <OPageLayout v-else class="run-detail" data-test="synthetics-run-detail" bleed>
    <!-- ════════ HEADER ════════ -->
    <template #header v-if="!drawerMode">
      <OPageHeader
        class=""
        :title="raw(displayMonitorName)"
        title-data-test="synthetics-run-detail-title"
        :subtitle="raw(currentRun.timestamp)"
        :back="{
          label: t('synthetics.results.monitors'),
          onClick: goBack,
          dataTest: 'synthetics-run-detail-back-btn',
        }"
      >
        <template #title-trail>
          <OBadge
            v-if="hasRunStatus"
            :variant="statusBadgeVariant"
            size="sm"
            :icon="statusIcon"
            data-test="synthetics-run-detail-status-badge"
          >
            {{ statusLabel }}
          </OBadge>
          <OSkeleton v-else-if="loading" type="text" class="h-6 w-16" />
          <OBadge
            v-if="currentRun.url"
            variant="default"
            size="sm"
            icon="link"
            class="max-w-xs min-w-0"
            data-test="synthetics-run-detail-url-badge"
          >
            <OTruncatedText class="block">{{ currentRun.url }}</OTruncatedText>
          </OBadge>
          <div class="ms-1 flex">
            <OButton
              :aria-label="t('common.previous')"
              variant="ghost"
              size="icon-xs"
              icon-left="chevron-left"
              :disabled="true"
              data-test="synthetics-run-detail-prev-btn"
            />
            <OButton
              :aria-label="t('common.next')"
              variant="ghost"
              size="icon-xs"
              icon-left="chevron-right"
              :disabled="true"
              data-test="synthetics-run-detail-next-btn"
            />
          </div>
        </template>
        <template #actions>
          <!-- On a phone, a script run moves Download trace and Re-run into an overflow menu. -->
          <OButton
            v-if="isScriptRun && scriptTraceKey"
            variant="outline"
            size="sm"
            icon-left="download"
            class="max-md:hidden"
            data-test="synthetics-run-detail-trace-download-btn"
            @click="openScriptArtifact(scriptTraceKey)"
          >
            {{ t("synthetics.runDetail.openTrace") }}
          </OButton>
          <OButton
            v-if="!isScriptRun"
            variant="outline"
            size="sm"
            icon-left="open-in-new"
            data-test="synthetics-run-detail-trace-btn"
          >
            {{ t("synthetics.runDetail.openTrace") }}
          </OButton>
          <OButton
            v-if="canRerun"
            variant="outline"
            size="sm"
            icon-left="replay"
            :loading="rerunLoading"
            :class="isScriptRun ? 'max-md:hidden' : undefined"
            data-test="synthetics-run-detail-rerun-btn"
            @click="rerun"
          >
            {{ t("synthetics.journey.reRun") }}
          </OButton>
          <ODropdown v-if="isScriptRun && (scriptTraceKey || canRerun)" align="end">
            <template #trigger>
              <OButton
                :aria-label="t('common.more')"
                variant="outline"
                size="icon-sm"
                icon-left="more-vert"
                class="md:hidden"
                data-test="synthetics-run-detail-overflow-btn"
              />
            </template>
            <ODropdownItem
              v-if="scriptTraceKey"
              data-test="synthetics-run-detail-trace-download-item"
              @select="openScriptArtifact(scriptTraceKey)"
            >
              <template #icon-left>
                <OIcon name="download" size="sm" />
              </template>
              {{ t("synthetics.runDetail.openTrace") }}
            </ODropdownItem>
            <ODropdownItem
              v-if="canRerun"
              :disabled="rerunLoading"
              data-test="synthetics-run-detail-rerun-item"
              @select="rerun"
            >
              <template #icon-left>
                <OIcon name="replay" size="sm" />
              </template>
              {{ t("synthetics.journey.reRun") }}
            </ODropdownItem>
          </ODropdown>
        </template>
      </OPageHeader>
    </template>

    <!-- ════════ SUMMARY ════════ -->
    <div class="min-h-0 flex-1">
      <div class="flex h-full min-h-0 flex-1 flex-col py-3.5 pb-7">
        <!-- Info chips skeleton -->
        <template v-if="loading">
          <div
            class="grid grid-cols-5 gap-2.5 px-2"
            data-test="synthetics-run-detail-info-skeleton"
          >
            <div
              v-for="i in 5"
              :key="i"
              class="card-container rounded-default bg-surface-base border-border-default flex flex-row items-center gap-1.5 border px-3.5 py-2.5"
            >
              <OSkeleton type="circle" class="h-4 w-4 shrink-0" />
              <OSkeleton type="text" class="h-4 w-20" />
            </div>
          </div>
        </template>
        <!-- Info chips -->
        <template v-else>
          <div class="flex justify-between">
            <div class="grid grid-cols-6 gap-2.5 px-2" data-test="synthetics-run-detail-info-bar">
              <div
                v-for="chip in infoChips"
                :key="chip.label"
                class="card-container rounded-default bg-surface-base border-border-default flex flex-row items-center gap-1.5 border px-3.5 py-2.5"
              >
                <OIcon
                  v-if="chip.icon"
                  :name="chip.icon"
                  size="sm"
                  class="shrink-0"
                  :class="chip.colorClass ? chip.colorClass : ''"
                />
                <OTruncatedText
                  class="text-sm leading-none"
                  :class="chip.colorClass || 'text-text-body'"
                >
                  {{ chip.value }}
                </OTruncatedText>
              </div>
            </div>

            <div
              v-if="scriptInfo?.runnerVersion"
              class="card-container rounded-default bg-surface-base border-border-default flex flex-row items-center gap-1.5 border px-3.5 py-2.5 text-sm"
              data-test="synthetics-run-detail-runner-version"
            >
              <OIcon name="code" size="sm" class="shrink-0" />
              {{ t("synthetics.script.run.runnerVersion", { version: scriptInfo.runnerVersion }) }}
            </div>

            <!-- Attempts: a compact selector, because the info bar is already six
             chips wide and a retried run adds nothing the chip does not say. -->
            <div
              v-if="!loading && attemptViews.length > 1"
              class="flex items-center gap-2 px-2"
              data-test="synthetics-run-detail-attempt-select"
            >
              <OSelect
                v-model="selectedAttemptValue"
                :options="attemptOptions"
                size="md"
                class="w-42!"
                data-test="synthetics-run-detail-attempt-dropdown"
              />
            </div>
          </div>
        </template>

        <!-- Steps and Evidence are siblings, not stacked. Stacking them pushed
             a 158-row event list above the step table and broke the drawer's
             scroll: OTabPanels owns the scroll container (`grow scroll="y"`). -->
        <FeatureLockExempt class="contents">
          <OTabs
            v-if="!loading"
            v-model="detailTab"
            class="border-border-default mt-2 shrink-0 border-b px-2"
          >
            <OTab name="steps" data-test="synthetics-run-detail-tab-steps">
              {{ t("synthetics.runs.tabSteps") }}
              <OBadge variant="default" size="sm">{{ steps.length }}</OBadge>
              <OBadge
                v-if="skippedStepCount > 0"
                variant="default"
                size="sm"
                data-test="synthetics-run-detail-skipped-count"
                >{{ t("synthetics.runDetail.skippedCount", { n: skippedStepCount }) }}</OBadge
              >
            </OTab>
            <OTab name="evidence" data-test="synthetics-run-detail-tab-evidence">
              {{ t("synthetics.runDetail.evidenceSection") }}
            </OTab>
          </OTabs>
        </FeatureLockExempt>

        <div class="min-h-0 flex-1">
          <OTabPanels v-model="detailTab" grow scroll="y" class="h-full min-h-0">
            <OTabPanel name="evidence">
              <ScriptRunOutput v-if="scriptInfo && detailTab === 'evidence'" :info="scriptInfo" />
              <!-- v-if, not v-show: this is what makes the fetch happen on open
                   rather than with the record. -->
              <EvidencePanel
                v-if="detailTab === 'evidence'"
                :evidence-key="evidenceKey"
                :step-defs="evidenceStepDefs"
                :events="evidence.events.value"
                :status="evidence.status.value"
                :error="evidence.error.value"
                :error-kind="evidence.errorKind.value"
                :truncated="evidence.truncated.value"
                v-model:step-filter="evidenceStepFilter"
                :step-options="evidenceStepOptions"
                :run-passed="currentRun.status === 'pass'"
                @retry="evidence.load(true)"
              />
            </OTabPanel>

            <OTabPanel name="steps">
              <!-- Steps skeleton -->
              <template v-if="loading">
                <OCard class="gap-0 p-0">
                  <OCardSection role="header" class="gap-2">
                    <OSkeleton type="text" class="h-4 w-14" />
                  </OCardSection>
                  <OSeparator />
                  <OCardSection role="body" class="flex flex-col gap-2 p-3">
                    <div
                      v-for="i in 4"
                      :key="i"
                      class="rounded-default border-border-default flex items-center gap-2 border p-2"
                    >
                      <OSkeleton type="rect" class="rounded-default h-12 w-18 shrink-0" />
                      <OSkeleton type="circle" class="h-6 w-6 shrink-0" />
                      <OSkeleton type="text" class="h-4 flex-1" />
                      <OSkeleton type="text" class="h-4 w-16 shrink-0" />
                    </div>
                  </OCardSection>
                </OCard>
              </template>
              <!-- Playwright script run: its own tree, which also shows the rows of an
                   interrupted run under the error banner. -->
              <ScriptRunDetail
                v-else-if="scriptInfo && (scriptRows.length || scriptInfo.errorLocation)"
                :rows="scriptRows"
                :info="scriptInfo"
                :execution-error="
                  isErrorRun
                    ? synthetics.runDetail.value?.error || currentRun.errorReason || null
                    : null
                "
                :source="scriptSource"
                :artifact-url="scriptArtifactUrl"
              />
              <!-- Lambda execution error (no steps) -->
              <div
                v-else-if="isErrorRun"
                class="border-badge-error-ol-border/30 rounded-default bg-badge-error-soft-bg m-2 overflow-hidden border"
                role="alert"
                data-test="synthetics-run-detail-steps-error-banner"
              >
                <div class="flex items-start gap-2 p-3">
                  <OIcon name="error" class="text-status-error-text shrink-0" size="md" />
                  <div class="min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        class="text-status-error-text text-sm font-bold"
                        data-test="synthetics-run-detail-error-type"
                      >
                        {{ currentRun.errorType }}
                      </span>
                      <OBadge
                        v-if="errorSourceInfo"
                        variant="error"
                        size="sm"
                        data-test="synthetics-run-detail-error-source"
                      >
                        {{ errorSourceInfo.label }}
                      </OBadge>
                    </div>
                    <p
                      v-if="errorSourceInfo?.description"
                      class="text-text-secondary mt-1 text-xs leading-relaxed"
                      data-test="synthetics-run-detail-error-desc"
                    >
                      {{ errorSourceInfo.description }}
                    </p>
                    <OButton
                      v-if="currentRun.errorStack"
                      variant="ghost-destructive"
                      size="xs"
                      class="mt-1"
                      data-test="synthetics-run-detail-error-expand-btn"
                      @click="stackOpen = !stackOpen"
                    >
                      <template #icon-left>
                        <OIcon
                          name="expand-more"
                          size="xs"
                          class="transition-transform duration-150"
                          :class="{ 'rotate-180': stackOpen }"
                        />
                      </template>
                      <span class="text-2xs text-status-error-text font-semibold">
                        {{ t("synthetics.runDetail.viewFullError") }}
                      </span>
                    </OButton>
                    <pre
                      v-if="stackOpen && currentRun.errorStack"
                      class="text-2xs text-text-body bg-code-bg rounded-default mt-2 overflow-auto p-[0.625rem_0.75rem] font-mono leading-[1.6] whitespace-pre-wrap"
                      data-test="synthetics-run-detail-error-stack"
                      >{{ currentRun.errorStack }}</pre>
                  </div>
                </div>
              </div>

              <!-- ══ Split: Replay Player (left) + Steps Timeline (right) ══ -->
              <div v-else-if="steps.length > 0 || startRow" class="flex min-h-0 flex-1 items-start">
                <!-- ── Left: Session Replay Player ── -->
                <OCard v-if="currentRun.hasReplay" class="w-[30%] min-w-[30rem] gap-0 p-0">
                  <OCardSection role="header" class="gap-2">
                    <OIcon name="smart_display" size="sm" class="text-accent" />
                    <span class="text-text-heading text-sm font-bold">{{
                      t("synthetics.runDetail.sessionReplay")
                    }}</span>
                    <span class="flex-1" />
                    <span class="text-2xs text-text-secondary font-mono">
                      {{
                        t("synthetics.runDetail.stepOf", {
                          selected: selectedStep?.id,
                          total: steps.length,
                        })
                      }}
                    </span>
                  </OCardSection>
                  <OSeparator />

                  <div class="flex h-95 flex-col">
                    <div class="min-h-0 flex-1">
                      <VideoPlayer :events="[]" :segments="[]" :is-loading="false" />
                    </div>
                  </div>
                </OCard>

                <!-- ── Right: Execution Timeline ── -->
                <div class="flex h-full min-h-0 min-w-0 flex-1 flex-col">
                  <div class="min-h-0 flex-1 overflow-auto pb-2">
                    <!-- JourneySteps in results mode -->
                    <JourneySteps
                      :data="steps"
                      :start-row="startRow"
                      mode="results"
                      :total-duration-ms="totalDurationMs"
                      action-key="action"
                      name-key="name"
                      detail-key="detail"
                      icon-key="icon"
                      :dot-state-fn="stepDotState"
                      :step-badge-fn="stepStatusBadge"
                      :expanded-ids="expandedStepIdsArr"
                      @update:expanded-ids="handleUpdateExpanded"
                    >
                      <!-- Screenshot thumbnail -->
                      <template #screenshot-thumb="{ row }">
                        <img
                          v-if="row.screenshotKey"
                          :src="screenshotUrl(row.screenshotKey)"
                          :alt="t('synthetics.runDetail.screenshotAlt')"
                          class="h-full w-full object-cover"
                        />
                        <OIcon v-else name="image" size="xs" class="text-text-secondary" />
                      </template>

                      <!-- Expanded content: screenshot + metadata + error -->
                      <template #expansion="{ row }">
                        <div class="flex gap-4 p-3">
                          <div class="w-[40%] shrink-0">
                            <div
                              class="rounded-default border-border-default overflow-hidden border"
                            >
                              <div
                                class="flex aspect-[16/10] items-center justify-center overflow-hidden"
                                :class="
                                  row.status === 'fail' ? 'bg-status-error-bg' : 'bg-surface-subtle'
                                "
                              >
                                <div v-if="row.screenshotKey" class="group relative h-full w-full">
                                  <OButton
                                    variant="ghost"
                                    size="sm"
                                    class="h-full! w-full rounded-none! border-0! p-0!"
                                    data-test="synthetics-run-detail-step-screenshot-thumb"
                                    @click="openLightbox(row.id)"
                                  >
                                    <img
                                      :src="screenshotUrl(row.screenshotKey)"
                                      :alt="t('synthetics.runDetail.screenshotAlt')"
                                      class="h-full w-full object-contain transition-opacity group-hover:opacity-90"
                                    />
                                  </OButton>
                                  <div
                                    class="rounded-default bg-surface-base/80 pointer-events-none absolute top-2 right-2 flex h-7 w-7 items-center justify-center opacity-0 transition-opacity group-hover:opacity-100 max-md:opacity-100"
                                    aria-hidden="true"
                                  >
                                    <OIcon name="fullscreen" size="sm" class="text-text-body" />
                                  </div>
                                </div>
                                <template v-else>
                                  <OIcon
                                    name="image"
                                    :class="
                                      row.status === 'fail'
                                        ? 'text-status-error-text'
                                        : 'text-text-secondary'
                                    "
                                    size="lg"
                                  />
                                  <span
                                    class="text-xs font-semibold"
                                    :class="
                                      row.status === 'fail'
                                        ? 'text-status-error-text'
                                        : 'text-text-secondary'
                                    "
                                  >
                                    {{
                                      row.status === "fail"
                                        ? t("synthetics.runDetail.failureScreenshot")
                                        : t("synthetics.runDetail.screenshotPlaceholder")
                                    }}
                                  </span>
                                </template>
                              </div>
                            </div>

                            <!-- The lightbox was reachable only by hovering the
                                 thumbnail and noticing an icon fade in, which is
                                 discovery by accident. Naming it costs one row. -->
                            <div v-if="row.screenshotKey" class="mt-2 flex justify-center">
                              <OButton
                                variant="ghost"
                                size="xs"
                                icon-left="fullscreen"
                                data-test="synthetics-run-detail-step-screenshot-expand-btn"
                                @click="openLightbox(row.id)"
                              >
                                {{ t("synthetics.runDetail.expandScreenshot") }}
                              </OButton>
                            </div>
                          </div>

                          <!-- min-w-0: a flex item defaults to `min-width: auto` and so
                               refuses to shrink below its content, which lets one long URL
                               or the evidence table push this column past the expansion. -->
                          <div class="flex min-w-0 flex-1 flex-col gap-4">
                            <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
                              <dt
                                class="text-text-secondary text-sm font-semibold tracking-wide capitalize"
                              >
                                {{ t("synthetics.runDetail.detailAction") }}
                              </dt>
                              <dd class="text-text-secondary">{{ row.action }}</dd>
                              <template v-if="row.selector">
                                <dt
                                  class="text-text-secondary text-sm font-semibold tracking-wide capitalize"
                                >
                                  {{ t("synthetics.runDetail.detailSelector") }}
                                </dt>
                                <OTruncatedText
                                  as="dd"
                                  class="text-text-secondary font-mono"
                                  data-test="synthetics-run-detail-step-selector"
                                >
                                  {{ row.selector }}
                                </OTruncatedText>
                              </template>
                              <!-- The configured navigation target, not the page the
                                   step observed: the probe does not report that yet. -->
                              <template v-if="row.url">
                                <dt
                                  class="text-text-secondary text-sm font-semibold tracking-wide capitalize"
                                >
                                  {{ t("synthetics.runDetail.detailTargetUrl") }}
                                </dt>
                                <OTruncatedText
                                  as="dd"
                                  class="text-text-secondary"
                                  data-test="synthetics-run-detail-step-target-url"
                                >
                                  {{ row.url }}
                                </OTruncatedText>
                              </template>
                              <template v-if="row.stepId && row.id > 0">
                                <dt
                                  class="text-text-secondary text-sm font-semibold tracking-wide capitalize"
                                >
                                  {{ t("synthetics.runDetail.detailStepId") }}
                                </dt>
                                <OTruncatedText
                                  as="dd"
                                  class="text-text-secondary font-mono"
                                  data-test="synthetics-run-detail-step-id"
                                >
                                  {{ row.stepId }}
                                </OTruncatedText>
                              </template>
                              <template v-if="row.status === 'skipped' || row.status === 'unknown'">
                                <dt
                                  class="text-text-secondary text-sm font-semibold tracking-wide capitalize"
                                >
                                  {{ t("synthetics.runDetail.detailStatus") }}
                                </dt>
                                <dd
                                  class="text-text-secondary"
                                  data-test="synthetics-run-detail-step-status"
                                >
                                  {{
                                    row.status === "skipped"
                                      ? t("synthetics.runDetail.stepStatusSkipped")
                                      : t("synthetics.runDetail.stepStatusUnknown")
                                  }}
                                </dd>
                              </template>
                              <template v-if="row.status === 'skipped' && row.error">
                                <dt
                                  class="text-text-secondary text-sm font-semibold tracking-wide capitalize"
                                >
                                  {{ t("synthetics.runDetail.detailSkipReason") }}
                                </dt>
                                <dd
                                  class="text-text-secondary break-words whitespace-pre-wrap"
                                  data-test="synthetics-run-detail-step-skip-reason"
                                >
                                  {{ row.error }}
                                </dd>
                              </template>
                              <dt
                                class="text-text-secondary text-sm font-semibold tracking-wide capitalize"
                              >
                                {{ t("synthetics.results.duration") }}
                              </dt>
                              <dd class="text-text-secondary">{{ row.durStr }}</dd>
                            </dl>

                            <div
                              v-if="row.status === 'fail' && row.error"
                              class="rounded-default border-badge-error-ol-border/30 overflow-hidden border"
                              :data-test="`synthetics-run-detail-step-error-card-${row.id}`"
                            >
                              <div class="bg-badge-error-soft-bg flex items-center gap-2 px-3 py-2">
                                <OIcon
                                  name="error"
                                  size="sm"
                                  class="text-status-error-text"
                                  aria-hidden="true"
                                />
                                <span class="text-text-heading flex-1 text-xs font-semibold">{{
                                  t("synthetics.results.error")
                                }}</span>
                              </div>
                              <div class="px-3 py-3">
                                <pre
                                  class="text-text-body m-0 font-mono text-xs leading-relaxed whitespace-pre-wrap"
                                  :class="{
                                    'max-h-24 overflow-hidden':
                                      !expandedStepErrors.has(row.id) &&
                                      (row.error?.length ?? 0) > 200,
                                  }"
                                  >{{ row.error }}</pre>
                                <div class="mt-1.5 flex items-center gap-2">
                                  <OButton
                                    v-if="(row.error?.length ?? 0) > 200"
                                    variant="ghost"
                                    size="xs"
                                    class="text-text-link text-xs font-semibold"
                                    data-test="synthetics-run-detail-toggle-step-error-btn"
                                    @click="toggleStepError(row.id)"
                                  >
                                    {{
                                      expandedStepErrors.has(row.id)
                                        ? t("synthetics.runDetail.showLess")
                                        : t("synthetics.runDetail.showFullError")
                                    }}
                                  </OButton>
                                  <OButton
                                    variant="ghost"
                                    size="xs"
                                    data-test="synthetics-run-detail-step-view-error-btn"
                                    @click="openErrorFullscreen(row.id)"
                                  >
                                    {{ t("synthetics.runDetail.viewFullErrorBtn") }}
                                  </OButton>
                                </div>
                              </div>
                            </div>
                            <!-- P5.4 items 3-5: what the runner saw. Written by the
                           probe on every failed run and rendered by nothing
                           until now, which is why every failure looked alike. -->
                            <StepEvidence
                              v-if="row.evidence"
                              :detail="row.evidence"
                              :evidence="row.appEvidence"
                              :truncated="evidenceTruncated"
                            />
                            <!-- What the PAGE was doing during this step, as
                                 opposed to what the runner experienced.
                                 Rendered on any step that owns events, not only
                                 the failed one: a 503 during a step that passed
                                 is routinely the cause of the timeout two steps
                                 later. -->
                            <StepPageActivity
                              v-if="evidenceKey"
                              :step-id="row.stepId"
                              :events="row.bundleEvents"
                              :status="evidence.status.value"
                              :error="evidence.error.value"
                              :error-kind="evidence.errorKind.value"
                              :truncated="evidence.truncated.value"
                              :unattributed-count="evidence.unattributedCount.value"
                              @view-all="openEvidenceForStep"
                              @retry="evidence.load(true)"
                            />
                          </div>
                        </div>
                      </template>
                    </JourneySteps>
                  </div>
                </div>
              </div>
            </OTabPanel>
          </OTabPanels>
        </div>
      </div>
    </div>
  </OPageLayout>

  <!-- ════════════ Screenshot Lightbox ════════════ -->
  <ODialog
    v-model:open="lightboxOpen"
    size="full"
    :title="raw(lightboxTitle)"
    data-test="synthetics-run-detail-step-screenshot-lightbox"
  >
    <div
      v-if="lightboxStep"
      class="flex h-full items-center justify-center p-6"
      :class="lightboxStep.status === 'fail' ? 'bg-status-error-bg' : 'bg-surface-subtle'"
    >
      <img
        v-if="lightboxStep.screenshotKey"
        :src="screenshotUrl(lightboxStep.screenshotKey)"
        :alt="t('synthetics.runDetail.screenshotAlt')"
        class="max-h-[85vh] max-w-full object-contain"
      />
    </div>
  </ODialog>

  <!-- ════════════ Error Fullscreen ════════════ -->
  <ODialog
    v-model:open="errorOpen"
    size="full"
    :title="raw(errorTitle)"
    data-test="synthetics-run-detail-step-error-fullscreen"
  >
    <div v-if="errorStep" class="flex h-full flex-col overflow-y-auto p-6">
      <div class="rounded-default border-badge-error-ol-border/30 overflow-hidden border">
        <div class="bg-badge-error-soft-bg flex items-center gap-2 px-4 py-2.5">
          <OIcon name="error" size="sm" class="text-status-error-text" aria-hidden="true" />
          <span class="text-text-heading flex-1 text-sm font-semibold">{{
            t("synthetics.results.error")
          }}</span>
        </div>
        <div class="px-4 py-3">
          <pre class="text-text-body m-0 font-mono text-sm leading-relaxed whitespace-pre-wrap">{{
            errorStep.error
          }}</pre>
        </div>
      </div>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import { computed, nextTick, ref, watch } from "vue";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import { useRoute } from "vue-router";
import { useListBackNavigation } from "@/composables/useListBackNavigation";
import { useStore } from "vuex";
import syntheticsService from "@/services/synthetics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { errorHeadline, locationDisplayLabel } from "@/utils/synthetics/format";
import { syntheticsResultsRoute } from "@/utils/synthetics/routes";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import StepEvidence from "@/components/synthetics/StepEvidence.vue";
import StepPageActivity from "@/components/synthetics/results/StepPageActivity.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import VideoPlayer from "@/components/rum/VideoPlayer.vue";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import JourneySteps from "@/components/synthetics/journey/JourneySteps.vue";
import type { StepDotState } from "@/components/synthetics/journey/JourneySteps.vue";
import useSyntheticResults from "@/composables/useSyntheticResults";
import { useSyntheticEvidence } from "@/composables/useSyntheticEvidence";
import ProtocolRunSummary from "@/components/synthetics/results/ProtocolRunSummary.vue";
import EvidencePanel from "@/components/synthetics/results/EvidencePanel.vue";
import ScriptRunDetail from "@/components/synthetics/script/ScriptRunDetail.vue";
import ScriptRunOutput from "@/components/synthetics/script/ScriptRunOutput.vue";
import type { ScriptSource } from "@/components/synthetics/script/ScriptSourceView.vue";
import type { ScriptRowRaw } from "@/utils/synthetics/playwrightScript";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabPanels from "@/lib/navigation/Tabs/OTabPanels.vue";
import OTabPanel from "@/lib/navigation/Tabs/OTabPanel.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import {
  buildAttemptViews,
  effectiveSelector,
  stepOwnDetail,
} from "@/composables/synthetics/syntheticResultsSchema";
import type {
  AttemptView,
  EvidenceEvent,
  FailureDetail,
  StepEvidence as StepEvidenceSummary,
  SyntheticRunDetail,
  RecordedStep,
} from "@/composables/synthetics/syntheticResultsSchema";
import { START_LOAD_STEP_ID } from "@/constants/synthetics";
import awsSvgUrl from "@/assets/images/ingestion/aws.svg";
import gcpSvgUrl from "@/assets/images/ingestion/gcp.svg";
import chromiumSvgUrl from "@/assets/images/synthetics/chromium.svg";
import firefoxSvgUrl from "@/assets/images/synthetics/firefox.svg";
import webkitSvgUrl from "@/assets/images/synthetics/webkit.svg";

defineOptions({ name: "SyntheticRunDetail" });

const emit = defineEmits<{
  (
    e: "update-status",
    status: {
      variant: BadgeVariant;
      icon: string;
      label: I18nText;
      url: string;
      timestamp: string;
      /** Absent on the protocol summary's forwarded payload. */
      environment?: string;
    },
  ): void;
}>();

// ── Props — enable embedding in ODrawer ──────────────────────────────────────
/** A run that never executed (quota skip, reaper row): no ids to fetch, so the drawer renders it straight from the row. */
interface OverrideError {
  errorSource: string;
  message: string;
  timestamp: number;
  location: string;
  browser: string;
  device: string;
}

interface Props {
  drawerMode?: boolean;
  overrideMonitorId?: string;
  overrideMonitorName?: string;
  overrideRunId?: string;
  overrideExecutionId?: string;
  overrideMonitorType?: string;
  overrideError?: OverrideError | null;
}
const props = withDefaults(defineProps<Props>(), {
  drawerMode: false,
  overrideMonitorId: "",
  overrideMonitorName: "",
  overrideRunId: "",
  overrideExecutionId: "",
  overrideMonitorType: "",
  overrideError: null,
});

const { t } = useI18nTyped();
const route = useRoute();
const store = useStore();

// id -> "Name (region)" — the run's location field is the raw id (KSUID for
// private, "aws-us-east-1" for public); resolve it for display.
const locationNames = ref<Record<string, string>>({});
function locationLabel(id: string): string {
  return locationNames.value[id] ?? id;
}
// A script run is re-run only by a Q1 author; the locations answer says whether the caller is one.
const canAuthorScripts = ref(false);
syntheticsService
  .getLocations(store.state.selectedOrganization.identifier)
  .then((res) => {
    canAuthorScripts.value = !!(res.data as any).scripts?.can_author;
    const locations: { id: string; label: string; region: string }[] =
      (res.data as any).locations ?? [];
    locationNames.value = Object.fromEntries(
      locations.map((loc) => [loc.id, locationDisplayLabel(loc.label, loc.region)]),
    );
  })
  .catch((err) => console.error("[synthetics] failed to load locations", err));

// ── Source IDs — props in drawer mode, route params otherwise ────────────────
const monitorId = computed(() =>
  props.drawerMode ? props.overrideMonitorId : String(route.params.id ?? ""),
);
const runIdParam = computed(() =>
  props.drawerMode ? props.overrideRunId : String(route.params.runId ?? ""),
);
const executionIdParam = computed(() =>
  props.drawerMode ? props.overrideExecutionId : String(route.params.executionId ?? ""),
);
// The check's folder ID, carried on the results-page route as ?folder=.
// Passed to per-check API calls so RBAC can resolve folder-scoped grants.
const folderId = computed(() => String(route.query.folder ?? ""));

// Time range, environment and the run to reopen travel with the fallback so the results page lands where the user left it.
const backTo = computed(() => {
  const extra: Record<string, string> = {};
  for (const key of ["period", "from", "to", "env"]) {
    const v = route.query[key];
    if (typeof v === "string" && v) extra[key] = v;
  }
  if (runIdParam.value && executionIdParam.value) {
    extra.run = runIdParam.value;
    extra.exec = executionIdParam.value;
  }
  return syntheticsResultsRoute(
    { orgIdentifier: store.state.selectedOrganization?.identifier, folderId: folderId.value },
    monitorId.value,
    { name: displayMonitorName.value, extra },
  );
});

const goBack = useListBackNavigation({
  isListPath: (path) => /\/synthetics\/[^/]+\/results$/.test(path),
  fallback: () => backTo.value,
});

// ── Composable ─────────────────────────────────────────────────────────────
const synthetics = useSyntheticResults(t);

// ── Monitor type — protocol runs render ProtocolRunSummary instead ──────────
// null until resolved; browser view only fetches once known (avoids running
// the steps/screenshot query for protocol runs). In drawer mode the parent
// (MonitorResults.vue) already knows the type — seed from it to skip the
// redundant fetch and the render gap while this would otherwise be null.
const monitorType = ref<string | null>(
  props.drawerMode && props.overrideMonitorType ? props.overrideMonitorType : null,
);

async function resolveMonitorType() {
  try {
    const org = store.state.selectedOrganization.identifier;
    const res = await syntheticsService.get(org, monitorId.value, folderId.value);
    monitorType.value = (res.data as any)?.type ?? "browser";
  } catch {
    monitorType.value = "browser";
  }
}

// ── Action icon map ────────────────────────────────────────────────────────
const ACTION_META: Record<string, string> = {
  navigate: "open-in-browser",
  click: "ads-click",
  type: "keyboard",
  select: "checklist",
  press: "keyboard",
  hover: "touch-app",
  scroll: "swap-vert",
  wait: "hourglass-empty",
  assert: "fact-check",
  screenshot: "photo-camera",
};

function actionIcon(action: string): string {
  return ACTION_META[action] || "ads-click";
}

// ── StepRow — display model for step rows ──────────────────────────────────
interface StepRow {
  id: number;
  stepId: string;
  action: string;
  name: string;
  detail: string;
  url: string;
  duration: number;
  /**
   * Milliseconds from the start of the run to the start of this step — the
   * timeline column's x-position.
   *
   * Accumulated from the preceding steps' durations rather than read from the
   * record: `StepExecution` declares `start_time`/`end_time`, but the probe's
   * `toStepExecutionResults()` has never emitted them (see
   * `docs/synthetics/step-failure-evidence-design.md` §2.1), so there is no
   * wall-clock origin to read. Steps run sequentially, so the running sum is
   * the true ordering and the true relative cost; what it cannot show is a GAP
   * between steps — probe start-up, or a wait that belongs to neither side.
   * When the probe starts emitting `start_time`, this becomes a read of it.
   */
  offsetMs: number;
  status: StepRowStatus;
  /**
   * The locator the step acted on, from this run's recorded snapshot via
   * `effectiveSelector`. Null for actions without a locator (navigate, wait),
   * so the Selector row is omitted instead of showing the step ID.
   */
  selector: string | null;
  icon: string;
  statusIcon: string;
  durStr: string;
  durColor: string;
  error: string | null;
  screenshotKey: string | null;
  /** P5.4 items 3-5, present only on the step that actually failed. */
  evidence: FailureDetail | null;
  /** Browser-side evidence for this step, when the probe captured any. */
  appEvidence: StepEvidenceSummary | null;
  /** Bundle events attributed to this step, ranked worst-first. Empty until loaded. */
  bundleEvents: EvidenceEvent[];
}

/**
 * A step's outcome as shown. Skipped and unknown stay distinct: a skipped
 * optional step is neutral, not passed, and a status the UI does not know
 * must never be shown as a pass.
 */
type StepRowStatus = "pass" | "fail" | "skipped" | "unknown";

function stepRowStatus(raw: unknown): StepRowStatus {
  if (raw === "ok" || raw === "passed" || raw === "pass") return "pass";
  if (raw === "fail" || raw === "failed") return "fail";
  if (raw === "skipped" || raw === "skip") return "skipped";
  return "unknown";
}

const STEP_STATUS_ICON: Record<StepRowStatus, string> = {
  pass: "check-circle",
  fail: "cancel",
  skipped: "do-not-disturb-on",
  unknown: "help",
};

function fmtDur(ms: number): string {
  return ms >= 1000 ? (ms / 1000).toFixed(1) + "s" : ms + "ms";
}

/** Merge recorded_step definitions with last_attempt_step execution results. */
/**
 * @param attempt — the attempt being viewed. Its steps and failure detail are
 *   used in place of the record's top-level ones, so switching attempts
 *   re-renders the table instead of showing the deciding attempt's steps under
 *   another attempt's label.
 */
function buildSteps(
  detail: SyntheticRunDetail | null,
  attempt: AttemptView | null = null,
  /** step_id -> that step's bundle events, ranked. Empty before the bundle loads. */
  eventsByStep: Map<string, EvidenceEvent[]> = new Map(),
): StepRow[] {
  const steps = attempt?.steps ?? detail?.lastAttemptSteps ?? [];
  const failureDetail = attempt ? attempt.failureDetail : (detail?.failureDetail ?? null);
  if (!detail || !steps.length) return [];
  const recordedMap = new Map<string, RecordedStep>();
  for (const rs of detail.recordedSteps) {
    recordedMap.set(rs.id, rs);
  }
  let elapsedMs = 0;
  return steps.map((ex, idx) => {
    const recorded = recordedMap.get(ex.step_id);
    const status = stepRowStatus(ex.status);
    const isFail = status === "fail";
    const selector = recorded ? effectiveSelector(recorded) : null;
    const offsetMs = elapsedMs;
    elapsedMs += ex.duration_ms ?? 0;
    return {
      id: idx + 1,
      stepId: ex.step_id,
      action: recorded?.action ?? "step",
      name: recorded?.name || selector || recorded?.url || ex.step_id.slice(0, 8),
      // The step ID is shown only under "Step ID", never as the locator.
      detail: selector ?? recorded?.url ?? "",
      selector,
      url: recorded?.url ?? "",
      duration: ex.duration_ms,
      offsetMs,
      status,
      icon: recorded ? actionIcon(recorded.action) : "radio_button_checked",
      statusIcon: STEP_STATUS_ICON[status],
      durStr: fmtDur(ex.duration_ms),
      durColor: isFail ? "var(--color-status-error-text)" : "var(--color-text-secondary)",
      error: ex.error,
      // A superseded attempt's screenshots are uploaded under an attempt-scoped
      // key, so they are resolved from THAT attempt's refs. Falling back to the
      // record's key would show the surviving attempt's pixels under the
      // failing attempt's label.
      screenshotKey: attempt?.screenshotKeys.get(ex.step_id) ?? ex.screenshot_key,
      // Each step's OWN settle signals and locator candidates, not the run's.
      // `failure_detail.settle_signals` accumulates across the whole journey —
      // 13 signals on a live 16-step failure, none of them the failed step's —
      // so hanging it off the failing row credited that step with traffic from
      // steps 2 through 14 and left the stale signal invisible on the step that
      // actually produced it.
      // The authored bundle comes from THIS run's snapshot, so a later edit to
      // the check cannot rewrite what the run is shown to have tried.
      evidence: stepOwnDetail(ex, failureDetail, recorded?.locator?.candidates),
      // Per step, not per failure: the step that CAUSED the problem is often
      // not the one that failed, so evidence hangs off whichever step owns it.
      appEvidence: detail.evidenceByStep.find((e) => e.stepId === ex.step_id) ?? null,
      // Per step, from the shared bundle. Empty (not absent) before the fetch
      // resolves, so the block can distinguish "loading" from "nothing here".
      bundleEvents: eventsByStep.get(ex.step_id) ?? [],
    };
  });
}

/** Row 0 in the steps' own shape, so the table renders it with the same slots; never in `steps`. */
function buildStartRow(
  detail: SyntheticRunDetail,
  attempt: AttemptView | null,
  eventsByStep: Map<string, EvidenceEvent[]>,
): StepRow | null {
  const load = attempt?.startLoad ?? detail.startLoad;
  if (!load) return null;
  const isFail = load.status === "fail";
  const failureDetail = attempt ? attempt.failureDetail : detail.failureDetail;
  return {
    id: 0,
    stepId: START_LOAD_STEP_ID,
    action: "navigate",
    name: t("synthetics.runDetail.startLoadLabel", { url: load.url }),
    detail: load.url,
    selector: null,
    url: load.url,
    duration: load.duration_ms,
    offsetMs: 0,
    status: isFail ? "fail" : "pass",
    icon: actionIcon("navigate"),
    statusIcon: isFail ? "cancel" : "check-circle",
    durStr: fmtDur(load.duration_ms),
    durColor: "",
    error: load.error,
    screenshotKey: attempt?.screenshotKeys.get(START_LOAD_STEP_ID) ?? load.screenshot_key,
    evidence: stepOwnDetail(load, failureDetail),
    appEvidence: detail.evidenceByStep.find((e) => e.stepId === START_LOAD_STEP_ID) ?? null,
    bundleEvents: eventsByStep.get(START_LOAD_STEP_ID) ?? [],
  };
}

function capitalizeEngine(engine: string): string {
  if (!engine) return engine;
  return engine.charAt(0).toUpperCase() + engine.slice(1);
}

function fmtTimestamp(tsMs: number): string {
  return timestampToTimezoneDate(
    tsMs,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    "MMM dd, yyyy 'at' HH:mm ZZZ",
  );
}

function browserIcon(name: string): string {
  switch (name) {
    case "Chromium":
      return "img:" + chromiumSvgUrl;
    case "Firefox":
      return "img:" + firefoxSvgUrl;
    case "WebKit":
      return "img:" + webkitSvgUrl;
    default:
      return "open-in-browser";
  }
}

function locationIcon(region: string): string {
  const prefix = region.split("-")[0].toLowerCase();
  if (prefix === "aws") return "img:" + awsSvgUrl;
  if (prefix === "gcp") return "img:" + gcpSvgUrl;
  if (/^[a-z]{2}-[a-z]+-\d+$/.test(region)) return "img:" + awsSvgUrl;
  if (/^[a-z]+-[a-z]+\d*$/.test(region)) return "img:" + gcpSvgUrl;
  return "location-on";
}

function deviceIcon(name: string): string {
  // legacy ids (laptop_large/mobile_small) — records created before the rename
  if (name === "desktop" || name === "laptop_large") return "computer";
  if (name === "tablet") return "tablet";
  if (name === "mobile" || name === "mobile_small") return "smartphone";
  return "devices";
}

// ── Artifact URLs — batch-presigned per run ────────────────────────────────
// key → signed (or proxy) URL, populated once per run load. Backend decides
// mode from its storage config; both URL kinds work directly in <img src>.
const artifactUrls = ref<Record<string, string>>({});

async function presignRunArtifacts() {
  const detail = synthetics.runDetail.value;
  if (!detail) return;
  // Script artifacts are served only through the proxy, which sets nosniff and
  // attachment; a presigned object-storage link would bypass both.
  if (detail.script) return;
  // Every attempt's artifacts, not only the deciding one's: switching attempts
  // in the strip must not trigger a second presign round-trip, and a superseded
  // attempt's screenshots live under their own keys.
  const keys = [
    ...detail.lastAttemptSteps.map((s) => s.screenshot_key),
    detail.traceKey,
    detail.evidenceKey,
    // Evidence bundles as well as screenshots and traces, so opening the
    // Evidence tab and switching attempts inside it cost no further round-trip.
    ...detail.retryHistory.flatMap((a) => [
      ...a.screenshotKeys.values(),
      a.traceKey,
      a.evidenceKey,
    ]),
  ].filter((k): k is string => !!k);
  if (!keys.length) return;
  const orgId = store.state.selectedOrganization.identifier;
  try {
    const { data } = await syntheticsService.presignArtifacts(
      orgId,
      monitorId.value,
      keys,
      folderId.value,
    );
    const map: Record<string, string> = {};
    for (const entry of data.urls ?? []) {
      map[entry.key] = entry.url;
    }
    artifactUrls.value = map;
  } catch (e) {
    // Presign failed — screenshotUrl falls back to the proxy endpoint per key.
    console.error("[synthetics] presign artifacts failed:", e);
    artifactUrls.value = {};
  }
}

watch(
  () => synthetics.runDetail.value,
  (detail) => {
    artifactUrls.value = {};
    if (detail) presignRunArtifacts();
  },
);

function screenshotUrl(key: string | null): string {
  if (!key) return "";
  const signed = artifactUrls.value[key];
  if (signed) return signed;
  const orgId = store.state.selectedOrganization.identifier;
  return syntheticsService.artifactUrl(orgId, key, folderId.value);
}

// ── Evidence tab ──────────────────────────────────────────────────────────
//
// The panel reads the BUNDLE, not `evidence_by_step`: that field is an anomaly
// index and is empty whenever the network behaved, which is the common shape of
// a browser failure (a locator that never matched).
/** Which panel the drawer is showing. Steps first — it is what the run is. */
const detailTab = ref<"steps" | "evidence">("steps");

/** The SELECTED attempt's own bundle — attempt 0 bare, retries `attempt-N-`. */
/** `evidence_truncated` from the record, for both the step rows and the panel. */
const evidenceTruncated = computed(() => synthetics.runDetail.value?.evidenceTruncated ?? false);

const evidenceKey = computed(
  () => currentAttempt.value?.evidenceKey ?? synthetics.runDetail.value?.evidenceKey ?? null,
);

/** step_id -> definition, for naming groups. Reuses the run's own snapshot so a
 *  later edit to the check cannot relabel this run's history. */
const evidenceStepDefs = computed(() => {
  const m = new Map<string, { name: string; selector: string | null }>();
  const load = synthetics.runDetail.value?.startLoad;
  // Initial-load events are attributed to `_start`, which names no recorded step.
  if (load) {
    m.set(START_LOAD_STEP_ID, {
      name: t("synthetics.runDetail.startLoadLabel", { url: load.url }),
      selector: null,
    });
  }
  for (const rs of synthetics.runDetail.value?.recordedSteps ?? []) {
    m.set(rs.id, { name: rs.name || rs.id, selector: rs.selector });
  }
  return m;
});

// ── Display model for the current run (mapped from SyntheticRunDetail) ─────
interface DisplayRun {
  id: string;
  monitorName: string;
  status: "pass" | "fail" | "error";
  duration: number;
  browser: string;
  device: string;
  location: string;
  timestamp: string;
  url: string;
  hasReplay: boolean;
  errorType?: string;
  errorReason?: string;
  errorStack?: string;
  errorSource?: string;
  failedStepLabel?: string;
  failedStepId?: number;
}

function toDisplayRun(detail: SyntheticRunDetail | null): DisplayRun {
  if (!detail) {
    return {
      id: "",
      monitorName: "",
      status: "pass",
      duration: 0,
      browser: "",
      device: "",
      location: "",
      timestamp: "",
      url: "",
      hasReplay: false,
    };
  }

  const isFail = detail.status === "failed";
  const isError = detail.status === "error";
  const hasIssue = isFail || isError;
  return {
    id: detail.runId,
    monitorName: detail.monitorName,
    status: isFail ? ("fail" as const) : isError ? ("error" as const) : ("pass" as const),
    duration: detail.durationMs,
    browser: capitalizeEngine(detail.browserEngine),
    device: detail.device,
    location: detail.location,
    timestamp: fmtTimestamp(detail.timestamp),
    url: detail.recordedSteps[0]?.url ?? "",
    hasReplay: false,
    ...(hasIssue
      ? {
          errorType: detail.error ? errorHeadline(detail.error) : t("synthetics.results.error"),
          errorReason: detail.error || "",
          errorStack: detail.error || "",
          errorSource: detail.errorSource,
          failedStepLabel:
            detail.failedStep === START_LOAD_STEP_ID
              ? t("synthetics.runDetail.failedAtStartLoad")
              : detail.failedStep
                ? t("synthetics.runDetail.failedAtStep", { step: detail.failedStep })
                : undefined,
          failedStepId: 1,
        }
      : {}),
  };
}

/** Build the display row straight from an id-less error record (no fetch). */
function errorToDisplayRun(o: OverrideError): DisplayRun {
  return {
    id: "",
    // Raw prop, not displayMonitorName: that computed reads currentRun (built here) and would recurse.
    monitorName: props.overrideMonitorName,
    status: "error",
    duration: 0,
    browser: capitalizeEngine(o.browser),
    device: o.device,
    location: o.location,
    timestamp: fmtTimestamp(o.timestamp),
    url: "",
    hasReplay: false,
    errorType: o.message ? errorHeadline(o.message) : t("synthetics.results.error"),
    errorReason: o.message || "",
    errorStack: o.message || "",
    errorSource: o.errorSource,
  };
}

/** FE-authored label + (for quota) explanation, keyed on the record's source. */
const ERROR_SOURCE_LABEL_KEYS: Record<string, I18nKey> = {
  quota: "synthetics.runDetail.errorSourceQuota",
  dispatch: "synthetics.runDetail.errorSourceDispatch",
  queue: "synthetics.runDetail.errorSourceQueue",
  probe: "synthetics.runDetail.errorSourceProbe",
};

// ── Attempts (C2) ─────────────────────────────────────────────────────────
//
// One record carries every attempt the execution made. Switching between them
// is local state — `retry_history` is already on the row, so the strip costs no
// request.
const attemptViews = computed<AttemptView[]>(() =>
  synthetics.runDetail.value ? buildAttemptViews(synthetics.runDetail.value) : [],
);
const selectedAttempt = ref(0);
// The deciding attempt is the default: it is the one the run's verdict and the
// record's top-level fields describe. Reset on every new run, or the index
// would point into the previous run's (possibly shorter) list.
watch(attemptViews, (views) => {
  selectedAttempt.value = Math.max(0, views.length - 1);
});
const currentAttempt = computed<AttemptView | null>(
  () => attemptViews.value[selectedAttempt.value] ?? null,
);

/**
 * Options for the attempt selector.
 *
 * Labelled 1-based ("Attempt 2 of 3") while `attempt` on the record is 0-based;
 * displaying the raw index invites off-by-one bug reports. The deciding attempt
 * is marked, because that is the one the record's top-level fields describe —
 * and on a flaky run it is the attempt that PASSED while the run reads warning.
 */
const attemptOptions = computed(() =>
  attemptViews.value.map((a, i) => ({
    label: raw(
      `${t("synthetics.runDetail.attemptN", { n: a.attempt + 1 })} · ${fmtDur(a.durationMs)}`,
    ),
    value: String(i),
  })),
);

/** OSelect works in strings; the index is the identity. */
const selectedAttemptValue = computed({
  get: () => String(selectedAttempt.value),
  set: (v: string) => {
    selectedAttempt.value = Number(v);
  },
});

// ── State ─────────────────────────────────────────────────────────────────
const stackOpen = ref(true);

/** Multi-expand: set of expanded step IDs (strings — OTable composable uses string keys via getRowId().toString()). */
const expandedStepIds = ref(new Set<string>());
const expandedStepIdsArr = computed(() => Array.from(expandedStepIds.value));

function handleUpdateExpanded(ids: string[]) {
  expandedStepIds.value = new Set(ids);
}

// Declared here, not beside `evidenceKey`: `watch` evaluates its source once at
// setup to seed the old value, and `evidenceKey` reads `currentAttempt`, which
// is declared further up this file. Instantiating earlier is a TDZ crash.
/** The attempt's bundle, fetched once and shared by the tab and the step rows. */
const evidence = useSyntheticEvidence(
  evidenceKey,
  screenshotUrl,
  evidenceStepDefs,
  evidenceTruncated,
);

/** Which step the Evidence tab is scoped to. Null shows the whole run. */
const evidenceStepFilter = ref<string | null>(null);

/**
 * The step is a filter over the run log, not a second copy of it — so "view all"
 * scopes the existing panel rather than opening a second list.
 */
function openEvidenceForStep(stepId: string) {
  evidenceStepFilter.value = stepId;
  detailTab.value = "evidence";
}

// Two independent triggers, either of which may come first: a step expanding
// (failed steps auto-expand, so this is load-time on a failed run) and the tab
// opening. load() is idempotent, which is what makes that safe. An attempt
// switch resets the composable to idle, and this watcher re-fires on the key.
watch(
  [expandedStepIds, detailTab, evidenceKey],
  () => {
    if (expandedStepIds.value.size || detailTab.value === "evidence") evidence.load();
  },
  { immediate: true },
);

function stepDotState(row: any): StepDotState | undefined {
  switch (row.status as StepRowStatus) {
    case "fail":
      return "fail";
    case "pass":
      return "pass";
    case "skipped":
      return "skip";
    default:
      // Unknown: the neutral outline, never the pass colour.
      return undefined;
  }
}

/** Text label for the outcomes the dot colour alone cannot carry. */
function stepStatusBadge(row: any): { label: string; variant: "default" | "error" } | null {
  if (row.status === "skipped") {
    return { label: t("synthetics.runDetail.stepStatusSkipped"), variant: "default" };
  }
  if (row.status === "unknown") {
    return { label: t("synthetics.runDetail.stepStatusUnknown"), variant: "default" };
  }
  return null;
}

/**
 * The scale the timeline column is drawn against.
 *
 * Passed to `JourneySteps` as one number rather than stamped onto every row —
 * the run's duration is a property of the run, and copying it per step meant
 * rebuilding the whole array whenever it changed.
 */
const totalDurationMs = computed(() => currentRun.value.duration || 0);

/** Current step shown in the session-replay panel (first step for now). */
const selectedStep = computed<StepRow | null>(() => steps.value[0] ?? null);

// ── Screenshot lightbox ──────────────────────────────────────────────────────
const lightboxStepId = ref<number | null>(null);

const lightboxOpen = computed({
  get: () => lightboxStepId.value !== null,
  set: (v: boolean) => {
    if (!v) lightboxStepId.value = null;
  },
});

const lightboxStep = computed(() => {
  if (lightboxStepId.value === null) return null;
  return steps.value.find((s) => s.id === lightboxStepId.value) ?? null;
});

const lightboxTitle = computed(() => {
  const s = lightboxStep.value;
  return s ? t("synthetics.runDetail.lightboxTitle", { id: s.id, action: s.action }) : "";
});

function openLightbox(id: number) {
  lightboxStepId.value = id;
}

// ── Error fullscreen ─────────────────────────────────────────────────────────
const errorStepId = ref<number | null>(null);

const errorOpen = computed({
  get: () => errorStepId.value !== null,
  set: (v: boolean) => {
    if (!v) errorStepId.value = null;
  },
});

const errorStep = computed(() => {
  if (errorStepId.value === null) return null;
  return steps.value.find((s) => s.id === errorStepId.value) ?? null;
});

const errorTitle = computed(() => {
  const s = errorStep.value;
  return s ? t("synthetics.runDetail.errorFullscreenTitle", { id: s.id, action: s.action }) : "";
});

function openErrorFullscreen(id: number) {
  errorStepId.value = id;
}

// Computed: current run from composable data
const loading = computed(() => synthetics.loading.value);
const currentRun = computed<DisplayRun>(() => {
  if (synthetics.runDetail.value) return toDisplayRun(synthetics.runDetail.value);
  if (props.overrideError) return errorToDisplayRun(props.overrideError);
  return toDisplayRun(null);
});
// The empty display run defaults to "pass", so only real run data may drive the status badge.
const hasRunStatus = computed(() => !!synthetics.runDetail.value || !!props.overrideError);

const isFailed = computed(
  () => currentRun.value.status === "fail" || currentRun.value.status === "error",
);

const isErrorRun = computed(() => currentRun.value.status === "error");

// ── Re-run ───────────────────────────────────────────────────────────────────
const canRerun = computed(() => !isScriptRun.value || canAuthorScripts.value);
const rerunLoading = ref(false);

/** Queues a run of the check now; the run lands in the results later. */
async function rerun() {
  if (rerunLoading.value) return;
  rerunLoading.value = true;
  const name = displayMonitorName.value;
  try {
    await syntheticsService.run(
      store.state.selectedOrganization.identifier,
      monitorId.value,
      {},
      folderId.value,
    );
    toast({ variant: "success", message: t("synthetics.toast.triggerSuccessSingle", { name }) });
  } catch (err: any) {
    toast({
      variant: "error",
      message: err?.response?.data?.message
        ? raw(err.response.data.message)
        : t("synthetics.toast.triggerFailedSingle", { name }),
    });
  } finally {
    rerunLoading.value = false;
  }
}

// ── Playwright script run ────────────────────────────────────────────────────
const scriptInfo = computed(() => synthetics.runDetail.value?.script ?? null);
const isScriptRun = computed(() => !!scriptInfo.value);
const scriptRows = computed<ScriptRowRaw[]>(() => {
  const detail = synthetics.runDetail.value;
  if (!detail?.script) return [];
  const rows = (currentAttempt.value?.steps ??
    detail.lastAttemptSteps) as unknown as ScriptRowRaw[];
  return rows.filter((r) => r.kind === "test" || r.kind === "step");
});
const scriptTraceKey = computed(() =>
  isScriptRun.value
    ? (currentAttempt.value?.traceKey ?? synthetics.runDetail.value?.traceKey)
    : null,
);
const scriptSource = ref<ScriptSource | "forbidden" | "error" | null>(null);

function scriptArtifactUrl(key: string): string {
  const orgId = store.state.selectedOrganization.identifier;
  return syntheticsService.artifactUrl(orgId, key, folderId.value);
}
function openScriptArtifact(key: string | null | undefined) {
  if (key) window.open(scriptArtifactUrl(key), "_blank", "noopener");
}

/** The read view of the script; it needs check read permission, not write. */
async function loadScriptSource() {
  scriptSource.value = null;
  try {
    const org = store.state.selectedOrganization.identifier;
    const res = await syntheticsService.getScript(org, monitorId.value, folderId.value);
    const data = (res.data ?? {}) as Partial<ScriptSource>;
    scriptSource.value = {
      filename: String(data.filename ?? ""),
      source: String(data.source ?? ""),
      script_sha256: String(data.script_sha256 ?? ""),
      updated_at: Number(data.updated_at ?? 0),
    };
  } catch (err: any) {
    const status = err?.response?.status;
    scriptSource.value = status === 403 || status === 401 ? "forbidden" : "error";
  }
}

watch(isScriptRun, (script) => {
  if (script) void loadScriptSource();
  else scriptSource.value = null;
});

/** Friendly source label, and a full explanation for a quota skip. */
const errorSourceInfo = computed<{ label: string; description: string | null } | null>(() => {
  const src = currentRun.value.errorSource;
  if (!src) return null;
  const key = ERROR_SOURCE_LABEL_KEYS[src];
  return {
    label: key ? t(key) : src,
    description: src === "quota" ? t("synthetics.runDetail.errorSourceQuotaDesc") : null,
  };
});

// ── Display monitor name — prefers explicit prop, falls back to SQL result ──
const displayMonitorName = computed(
  () => props.overrideMonitorName || currentRun.value.monitorName,
);

const steps = computed<StepRow[]>(() => {
  if (synthetics.runDetail.value) {
    return buildSteps(
      synthetics.runDetail.value,
      currentAttempt.value,
      evidence.eventsByStep.value,
    );
  }
  return [];
});

const skippedStepCount = computed(() => steps.value.filter((s) => s.status === "skipped").length);

const startRow = computed<StepRow | null>(() => {
  const detail = synthetics.runDetail.value;
  if (!detail) return null;
  return buildStartRow(detail, currentAttempt.value, evidence.eventsByStep.value);
});

/**
 * Options for the evidence step select, sourced from `steps` — the EXECUTED
 * steps this attempt actually ran — not from `evidenceStepDefs`
 * (`recordedSteps`). `StepRow.id` (idx+1 over `steps`) is the number "Failed
 * at Step N" and the Steps tab badge both use; a journey often records more
 * steps than a given attempt executes, so numbering from `recordedSteps`
 * position would disagree with them on any run where the two diverge.
 */
const evidenceStepOptions = computed(() =>
  steps.value.map((row) => ({
    stepId: row.stepId,
    number: row.id,
    name: row.name || row.action || row.stepId,
  })),
);

/** Collapsible step error state (show-more / show-less for long Playwright logs). */
const expandedStepErrors = ref(new Set<number>());
function toggleStepError(id: number) {
  const next = new Set(expandedStepErrors.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedStepErrors.value = next;
}

/** Failed step info for the error banner — matched from detail.failedStep. */
const failedStepInfo = computed(() => {
  const detail = synthetics.runDetail.value;
  if (!detail?.failedStep || !steps.value.length) return null;
  const step = steps.value.find((s) => s.stepId === detail.failedStep);
  if (!step) return null;
  return {
    step,
    summary: step.error ? step.error.split("\n")[0] : "",
  };
});

/** Auto-expand any failed steps when the run data loads. */
watch(steps, (newSteps) => {
  const next = new Set(expandedStepIds.value);
  let changed = false;
  for (const st of newSteps) {
    if (st.status === "fail" && !next.has(String(st.id))) {
      next.add(String(st.id));
      changed = true;
    }
  }
  if (changed) expandedStepIds.value = next;

  // Scroll to the first failed step after layout settles
  const failedStep = newSteps.find((st) => st.status === "fail");
  if (failedStep) {
    nextTick(() => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const el = document.querySelector(
            `[data-test="synthetics-run-detail-step-row-${failedStep.id}"]`,
          );
          el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      });
    });
  }
});

const statusBadgeVariant = computed(() =>
  isErrorRun.value ? "error-soft" : isFailed.value ? "error" : "success",
);
const statusIcon = computed(() =>
  isErrorRun.value ? "error" : isFailed.value ? "cancel" : "check-circle",
);
const statusLabel = computed(() =>
  isErrorRun.value
    ? t("synthetics.results.error")
    : isFailed.value
      ? t("synthetics.results.failed")
      : t("synthetics.results.passed"),
);

const statusChip = computed(() => {
  if (isErrorRun.value) {
    return {
      label: t("synthetics.results.status"),
      value: t("synthetics.results.error"),
      icon: "error",
      colorClass: "text-status-error-text",
    };
  }
  if (currentRun.value.status === "fail") {
    const stepNum = failedStepInfo.value?.step?.id;
    const atStartLoad = synthetics.runDetail.value?.failedStep === START_LOAD_STEP_ID;
    return {
      label: t("synthetics.results.status"),
      value: stepNum
        ? t("synthetics.runDetail.failedAtStep", { step: stepNum })
        : atStartLoad
          ? t("synthetics.runDetail.failedAtStartLoad")
          : t("synthetics.results.failed"),
      icon: "cancel",
      colorClass: "text-status-error-text",
    };
  }
  return {
    label: t("synthetics.results.status"),
    value: t("synthetics.results.passed"),
    icon: "check-circle",
    colorClass: "text-status-success-text",
  };
});

interface InfoChip {
  label: I18nText;
  value: string;
  icon: string;
  colorClass?: string;
}

const infoChips = computed<InfoChip[]>(() => [
  statusChip.value,
  {
    label: t("synthetics.results.duration"),
    value: fmtDur(currentRun.value.duration),
    icon: "schedule",
  },
  {
    label: t("synthetics.results.steps.browser"),
    value: currentRun.value.browser,
    icon: browserIcon(currentRun.value.browser),
  },
  {
    label: t("synthetics.results.device"),
    value: currentRun.value.device,
    icon: deviceIcon(currentRun.value.device),
  },
  {
    label: t("synthetics.results.location"),
    value: locationLabel(currentRun.value.location),
    icon: locationIcon(currentRun.value.location),
  },
  ...(attemptViews.value.length > 1
    ? [
        {
          label: t("synthetics.runDetail.attempts"),
          value: `${attemptViews.value.length}`,
          icon: "replay",
          colorClass: "text-status-warning-text",
        },
      ]
    : []),
]);

// ── Emit status to parent (for drawer header-right badge) ──────────────────
watch(
  () => [synthetics.runDetail.value?.status ?? null, props.overrideError] as const,
  ([runStatus, override]) => {
    // An id-less override is always an error; the fetched row's status wins.
    const status = runStatus ?? (override ? "error" : null);
    if (!props.drawerMode || !status) return;
    const isErr = status === "error";
    const isF = status === "failed" || isErr;
    emit("update-status", {
      variant: isErr ? "error-soft" : isF ? "error" : "success",
      icon: isErr ? "error" : isF ? "cancel" : "check-circle",
      label: isErr
        ? t("synthetics.results.error")
        : isF
          ? t("synthetics.results.failed")
          : t("synthetics.results.passed"),
      url: currentRun.value.url,
      timestamp: currentRun.value.timestamp,
      environment: synthetics.runDetail.value?.environment ?? "",
    });
  },
  { immediate: true },
);

// ── Fetch data on mount / route change ────────────────────────────────────
async function loadRun() {
  if (!runIdParam.value || !executionIdParam.value) return;
  // Show the skeleton (rather than the empty browser layout) for as long as
  // the monitor type is unresolved, since we don't yet know which branch —
  // this one or ProtocolRunSummary — will end up rendering.
  synthetics.loading.value = true;
  // Resolve the monitor type first — protocol runs are rendered by
  // ProtocolRunSummary (which fetches its own row), so skip the browser
  // steps/screenshot query for them.
  if (monitorType.value === null) await resolveMonitorType();
  if (monitorType.value !== "browser") return;
  const endTime = Date.now() * 1000; // µs
  const startTime = endTime - 30 * 24 * 3600 * 1000 * 1000; // 30 days
  await synthetics.fetchRun(
    monitorId.value,
    runIdParam.value,
    executionIdParam.value,
    startTime,
    endTime,
  );
}

watch(
  () => [runIdParam.value, executionIdParam.value] as [string, string],
  ([newRunId, newExecId]) => {
    if (newRunId && newExecId) {
      expandedStepIds.value = new Set();
      lightboxStepId.value = null;
      errorStepId.value = null;
      loadRun();
    }
  },
  { immediate: true },
);
</script>
