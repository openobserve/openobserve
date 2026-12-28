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
  <div class="flex h-full flex-col p-0">
    <OPageLayout
      :title="t('settings.organizationManagement')"
      icon="lan"
      :subtitle="t('settings.organizationManagementPage.subtitle')"
      bleed
    >
      <OContent
        v-if="contractStatus?.sync_active"
        class="mt-2.5 flex flex-col gap-2 text-sm"
        data-test="org-management-contract-sync-status"
      >
        <div class="text-text-secondary" data-test="org-management-contract-last-sync">
          {{
            contractStatus.last_success
              ? t("settings.organizationManagementPage.lastContractSync", {
                  time: formatMicrosToDateTime(contractStatus.last_success),
                })
              : t("settings.organizationManagementPage.contractsNeverSynced")
          }}
        </div>
        <OBanner
          v-if="contractStatus.last_error"
          variant="error"
          icon="error"
          data-test="org-management-contract-last-error"
          :content="
            t('settings.organizationManagementPage.lastContractSyncError', {
              time: formatMicrosToDateTime(contractStatus.last_error.at),
              error: contractStatus.last_error.message,
            })
          "
        />
        <OBanner
          v-if="contractStatus.blocked.length || contractStatus.usage_blocks?.length"
          variant="warning"
          icon="warning"
          data-test="org-management-contract-notices"
        >
          <div class="flex flex-col gap-2">
            <div v-if="contractStatus.blocked.length" data-test="org-management-contract-blocked">
              <div class="font-semibold">
                {{ t("settings.organizationManagementPage.blockedContractsTitle") }}
              </div>
              <ul>
                <li
                  v-for="contract in contractStatus.blocked"
                  :key="contract.contract_id"
                  class="flex flex-wrap items-center gap-x-2"
                  :data-test="`org-management-contract-blocked-${contract.org_id}`"
                >
                  <span>
                    {{
                      t("settings.organizationManagementPage.blockedContractLine", {
                        org: orgLabel(contract.org_id),
                        reason: contract.reason ?? "—",
                      })
                    }}
                  </span>
                  <OButton
                    variant="outline"
                    size="xs"
                    icon-left="sync"
                    :loading="syncingOrg === contract.org_id"
                    :disabled="!!syncingOrg"
                    :data-test="`org-management-contract-blocked-sync-${contract.org_id}`"
                    @click="
                      syncContract(orgRow(contract.org_id) ?? { identifier: contract.org_id })
                    "
                  >
                    {{ t("settings.organizationManagementPage.syncContract") }}
                  </OButton>
                </li>
              </ul>
            </div>
            <div v-if="contractStatus.usage_blocks?.length" data-test="org-management-usage-blocks">
              <div class="font-semibold">
                {{ t("settings.organizationManagementPage.usageBlocksTitle") }}
              </div>
              <ul>
                <li
                  v-for="block in contractStatus.usage_blocks"
                  :key="block.org_id"
                  :data-test="`org-management-usage-block-${block.org_id}`"
                >
                  <i18n-t
                    keypath="settings.organizationManagementPage.usageBlockLine"
                    tag="span"
                    scope="global"
                  >
                    <template #org>
                      <OButton
                        v-if="orgRow(block.org_id)"
                        variant="link"
                        size="xs"
                        type="button"
                        :data-test="`org-management-usage-block-link-${block.org_id}`"
                        @click="showOrgRow(block.org_id)"
                        >{{ orgLabel(block.org_id) }}</OButton
                      >
                      <template v-else>{{ block.org_id }}</template>
                    </template>
                    <template #meters>{{ meterLabels(block.meters, t) }}</template>
                    <template #until>{{ usageBlockEnd(block.until) }}</template>
                  </i18n-t>
                  <span v-if="!block.applied">
                    {{ t("settings.organizationManagementPage.usageBlockNotApplied") }}
                  </span>
                </li>
              </ul>
            </div>
          </div>
        </OBanner>
      </OContent>
      <div class="bg-card-glass-bg mt-2.5 min-h-0 flex-1 overflow-hidden">
        <OTable
          :frame="false"
          data-test="org-management-list-table"
          :data="visibleRows"
          :columns="columns"
          row-key="id"
          pagination="client"
          :page-size="20"
          :page-size-options="[5, 10, 20, 50, 100]"
          sorting="client"
          filter-mode="client"
          :default-columns="false"
          show-index
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="org-management-list"
          :show-global-filter="false"
          :loading="loading"
          :forbidden="forbidden"
          :row-rail-tone="overAllowanceTone"
        >
          <template #toolbar>
            <OSearchInput
              data-test="org-management-search-input"
              v-model="filterQuery"
              class="no-border o2-search-input min-w-0 flex-1 max-md:min-w-32"
              :placeholder="t('settings.searchOrgs')"
            />
          </template>
          <template #toolbar-trailing>
            <OButton
              variant="outline"
              size="icon-sm"
              icon-left="refresh"
              :loading="loading"
              data-test="org-management-list-refresh-btn"
              @click="getData"
            >
              <OTooltip
                side="bottom"
                :content="t('common.refresh')"
                shortcut-id="orgManagementRefresh"
              />
            </OButton>
          </template>
          <template #empty>
            <OEmptyState
              size="hero"
              preset="no-organizations"
              :filtered="!!filterQuery"
              :hide-action="!filterQuery"
              @action="(id) => id === 'clear-filters' && (filterQuery = '')"
            />
          </template>
          <template #cell-ai_credits_used="{ row }">
            {{ formatCredits(row.credits_used) }}
          </template>
          <template #cell-ai_credits_total="{ row }">
            {{ formatCredits(row.credits_limit) }}
          </template>
          <template #cell-browser_steps_used="{ row }">
            {{ formatCredits(row.browser_steps_used) }}
          </template>
          <template #cell-browser_steps_total="{ row }">
            {{ formatCredits(row.browser_steps_limit) }}
          </template>
          <template #cell-protocol_steps_used="{ row }">
            {{ formatCredits(row.protocol_steps_used) }}
          </template>
          <template #cell-protocol_steps_total="{ row }">
            {{ formatCredits(row.protocol_steps_limit) }}
          </template>
          <template #cell-status_steps_used="{ row }">
            {{ formatCredits(row.status_steps_used) }}
          </template>
          <template #cell-status_steps_total="{ row }">
            {{ formatCredits(row.status_steps_limit) }}
          </template>
          <template #cell-status="{ row }">
            <OBadge
              v-if="usageBlockOf(row)"
              variant="error-soft"
              size="sm"
              :data-test="`org-management-usage-blocked-${row.identifier}`"
            >
              {{ t("settings.organizationManagementPage.statusUsageBlocked") }}
              <OTooltip
                :content="
                  t('settings.organizationManagementPage.statusUsageBlockedUntil', {
                    meters: meterLabels(usageBlockOf(row)!.meters, t),
                    until: usageBlockEnd(usageBlockOf(row)!.until),
                  })
                "
              />
            </OBadge>
            <OBadge v-else :variant="statusVariant(row)" size="sm">
              {{ statusLabel(row) }}
            </OBadge>
          </template>
          <template #cell-actions="{ row }">
            <div class="flex items-center justify-center gap-1">
              <OButton
                variant="ghost"
                size="icon-xs-circle"
                icon-left="paid"
                class="max-md:hidden"
                :aria-label="t('settings.organizationManagementPage.setUsageLimits')"
                data-test="org-management-set-usage-limits-btn"
                @click.stop="toggleUsageLimitsDialog(row)"
              >
                <OTooltip :content="t('settings.organizationManagementPage.setUsageLimits')" />
              </OButton>
              <OButton
                variant="ghost"
                size="icon-xs-circle"
                icon-left="event"
                class="max-md:hidden"
                data-test="otg-management-extend-trial-btn"
                @click.stop="toggleExtendTrialDialog(row)"
              >
                <OTooltip :content="t('settings.extendTrial')" />
              </OButton>
              <OButton
                v-if="contractSyncActive && canSyncContract(row)"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="sync"
                class="max-md:hidden"
                :loading="syncingOrg === row.identifier"
                :disabled="!!syncingOrg"
                data-test="org-management-sync-contract-btn"
                @click.stop="syncContract(row)"
              >
                <OTooltip :content="t('settings.organizationManagementPage.syncContract')" />
              </OButton>
              <OButton
                v-if="contractSyncActive && isContractOrg(row)"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="receipt-long"
                class="max-md:hidden"
                data-test="org-management-contract-invoices-btn"
                @click.stop="viewContractInvoices(row)"
              >
                <OTooltip :content="t('settings.organizationManagementPage.contractInvoices')" />
              </OButton>
              <OButton
                v-if="!contractSyncActive && row.billing_provider === '-'"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="note-add"
                class="max-md:hidden"
                data-test="org-management-add-contract-btn"
                @click.stop="toggleContractDialog(row, 'create')"
              >
                <OTooltip :content="t('settings.organizationManagementPage.addContract')" />
              </OButton>
              <OButton
                v-if="!contractSyncActive && row.billing_provider === 'no_op'"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="event"
                class="max-md:hidden"
                data-test="org-management-extend-contract-btn"
                @click.stop="toggleContractDialog(row, 'extend')"
              >
                <OTooltip :content="t('settings.organizationManagementPage.extendContract')" />
              </OButton>
              <OButton
                v-if="!contractSyncActive && row.billing_provider === 'no_op'"
                variant="ghost-destructive"
                size="icon-xs-circle"
                icon-left="block"
                class="max-md:hidden"
                data-test="org-management-revoke-contract-btn"
                @click.stop="confirmRevokeContract(row)"
              >
                <OTooltip :content="t('settings.organizationManagementPage.revoke')" />
              </OButton>
              <OTooltip v-if="!row.org_storage_enabled && byobLocked" :content="byobLockedReason">
                <span class="inline-flex max-md:hidden">
                  <OButton
                    variant="ghost"
                    size="icon-xs-circle"
                    icon-left="lock"
                    disabled
                    :aria-label="t('settings.organizationManagementPage.enableStorage')"
                    data-test="org-management-storage-enable-btn"
                  />
                </span>
              </OTooltip>
              <OButton
                v-else-if="!row.org_storage_enabled"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="cloud-upload"
                class="max-md:hidden"
                data-test="org-management-storage-enable-btn"
                @click.stop="toggleOrgStorage(row)"
              >
                <OTooltip :content="t('settings.organizationManagementPage.enableStorage')" />
              </OButton>
              <OButton
                v-else
                variant="ghost"
                size="icon-xs-circle"
                icon-left="cloud-done"
                disabled
                class="text-status-positive"
                data-test="org-management-storage-enabled-btn"
              >
                <OTooltip :content="t('settings.organizationManagementPage.storageEnabled')" />
              </OButton>
              <OButton
                v-if="row.status === 'deleting'"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="history"
                class="max-md:hidden"
                data-test="org-management-cleanup-tasks-btn"
                @click.stop="viewCleanupTasks(row)"
              >
                <OTooltip :content="t('iam.listOrganizations.viewDeletionProgress')" />
              </OButton>
              <OButton
                v-if="row.status === 'pending_deletion'"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="undo"
                class="max-md:hidden"
                data-test="org-management-resurrect-btn"
                @click.stop="resurrectOrganization(row)"
              >
                <OTooltip :content="t('organization.resurrect')" />
              </OButton>
              <OButton
                v-if="isBlockable(row)"
                variant="ghost-destructive"
                size="icon-xs-circle"
                icon-left="do-not-disturb-on"
                class="max-md:hidden"
                :aria-label="t('organization.block')"
                data-test="org-management-block-btn"
                @click.stop="confirmBlockOrganization(row)"
              >
                <OTooltip :content="t('organization.block')" />
              </OButton>
              <OButton
                v-if="row.status === 'blocked'"
                variant="ghost"
                size="icon-xs-circle"
                icon-left="check-circle-outline"
                class="max-md:hidden"
                :aria-label="t('organization.unblock')"
                data-test="org-management-unblock-btn"
                @click.stop="unblockOrganization(row)"
              >
                <OTooltip :content="t('organization.unblock')" />
              </OButton>
              <ODropdown side="bottom" align="end">
                <template #trigger>
                  <OButton
                    :aria-label="t('common.moreActions')"
                    icon-left="more-vert"
                    variant="ghost"
                    size="icon-xs-sq"
                    class="md:hidden"
                    data-test="org-management-row-more-actions"
                    @click.stop
                  />
                </template>
                <ODropdownItem
                  icon-left="paid"
                  class="md:hidden"
                  data-test="org-management-set-usage-limits-btn-menu"
                  @select="toggleUsageLimitsDialog(row)"
                >
                  <span>{{ t("settings.organizationManagementPage.setUsageLimits") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  icon-left="event"
                  class="md:hidden"
                  data-test="otg-management-extend-trial-btn-menu"
                  @select="toggleExtendTrialDialog(row)"
                >
                  <span>{{ t("settings.extendTrial") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="contractSyncActive && canSyncContract(row)"
                  icon-left="sync"
                  :disabled="!!syncingOrg"
                  class="md:hidden"
                  data-test="org-management-sync-contract-btn-menu"
                  @select="syncContract(row)"
                >
                  <span>{{ t("settings.organizationManagementPage.syncContract") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="contractSyncActive && isContractOrg(row)"
                  icon-left="receipt-long"
                  class="md:hidden"
                  data-test="org-management-contract-invoices-btn-menu"
                  @select="viewContractInvoices(row)"
                >
                  <span>{{ t("settings.organizationManagementPage.contractInvoices") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="!contractSyncActive && row.billing_provider === '-'"
                  icon-left="note-add"
                  class="md:hidden"
                  data-test="org-management-add-contract-btn-menu"
                  @select="toggleContractDialog(row, 'create')"
                >
                  <span>{{ t("settings.organizationManagementPage.addContract") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="!contractSyncActive && row.billing_provider === 'no_op'"
                  icon-left="event"
                  class="md:hidden"
                  data-test="org-management-extend-contract-btn-menu"
                  @select="toggleContractDialog(row, 'extend')"
                >
                  <span>{{ t("settings.organizationManagementPage.extendContract") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="!contractSyncActive && row.billing_provider === 'no_op'"
                  icon-left="block"
                  variant="destructive"
                  class="md:hidden"
                  data-test="org-management-revoke-contract-btn-menu"
                  @select="confirmRevokeContract(row)"
                >
                  <span>{{ t("settings.organizationManagementPage.revoke") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="!row.org_storage_enabled"
                  :icon-left="byobLocked ? 'lock' : 'cloud-upload'"
                  :disabled="byobLocked"
                  :focusable-unavailable="byobLocked"
                  :description="byobLocked ? byobLockedReason : null"
                  class="md:hidden"
                  data-test="org-management-storage-enable-btn-menu"
                  @select="toggleOrgStorage(row)"
                >
                  <span>{{ t("settings.organizationManagementPage.enableStorage") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="row.status === 'deleting'"
                  icon-left="history"
                  class="md:hidden"
                  data-test="org-management-cleanup-tasks-btn-menu"
                  @select="viewCleanupTasks(row)"
                >
                  <span>{{ t("iam.listOrganizations.viewDeletionProgress") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="row.status === 'pending_deletion'"
                  icon-left="undo"
                  class="md:hidden"
                  data-test="org-management-resurrect-btn-menu"
                  @select="resurrectOrganization(row)"
                >
                  <span>{{ t("organization.resurrect") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="isBlockable(row)"
                  icon-left="do-not-disturb-on"
                  variant="destructive"
                  class="md:hidden"
                  data-test="org-management-block-btn-menu"
                  @select="confirmBlockOrganization(row)"
                >
                  <span>{{ t("organization.block") }}</span>
                </ODropdownItem>
                <ODropdownItem
                  v-if="row.status === 'blocked'"
                  icon-left="check-circle-outline"
                  class="md:hidden"
                  data-test="org-management-unblock-btn-menu"
                  @select="unblockOrganization(row)"
                >
                  <span>{{ t("organization.unblock") }}</span>
                </ODropdownItem>
              </ODropdown>
            </div>
          </template>
        </OTable>
      </div>
    </OPageLayout>

    <!-- Extend Trial Dialog -->
    <ODialog
      data-test="organization-management-extend-trial-dialog"
      v-model:open="extendTrialPrompt"
      size="sm"
      :title="
        t('settings.organizationManagementPage.extendTrialTitle', {
          name: extendTrialDataRow?.name,
        })
      "
      :sub-title="t('settings.organizationManagementPage.extendTrialSubtitle')"
      :secondary-button-label="t('common.cancel')"
      :primary-button-label="
        t('settings.organizationManagementPage.extendTrialByWeeks', { n: extendedTrial })
      "
      form-id="org-extend-trial-form"
      @click:secondary="extendTrialPrompt = false"
    >
      <OForm
        id="org-extend-trial-form"
        ref="extendTrialFormRef"
        :schema="extendTrialSchema"
        :default-values="extendTrialDefaults"
        @submit="onExtendTrialSubmit"
      >
        <div class="flex flex-col gap-3">
          <div class="font-bold">{{ t("settings.organizationManagementPage.weeks") }}</div>
          <div
            role="group"
            :aria-label="t('settings.organizationManagementPage.weeks')"
            class="flex gap-1"
          >
            <span
              v-for="page in 4"
              :key="page"
              @click="extendedTrial = page"
              role="button"
              tabindex="0"
              :aria-pressed="extendedTrial === page"
              @keydown.enter.prevent="extendedTrial = page"
              @keydown.space.prevent="extendedTrial = page"
              :class="[
                'focus-visible:ring-focus-ring-accent border-border-default cursor-pointer border px-2 py-1 focus-visible:ring-2 focus-visible:ring-inset',
                extendedTrial === page
                  ? 'bg-button-primary text-button-primary-foreground border-button-primary'
                  : 'bg-surface-base text-text-body border-border-default',
              ]"
            >
              {{ page }}
            </span>
          </div>
        </div>
      </OForm>
    </ODialog>

    <!-- Usage Allowance Dialog — one tab per quota pool, so a new pool becomes a
         new tab rather than another glyph in the Actions column. -->
    <ODialog
      data-test="organization-management-usage-limits-dialog"
      v-model:open="usageLimitsPrompt"
      size="sm"
      :title="usageLimitsTitle"
      :sub-title="usageLimitsSubtitle"
      :secondary-button-label="t('common.cancel')"
      :primary-button-label="usageLimitsPrimaryLabel"
      :form-id="usageLimitsFormId"
      @click:secondary="usageLimitsPrompt = false"
    >
      <div class="flex flex-col gap-3">
        <OTabs v-model="usageLimitsTab" dense bordered data-test="org-management-usage-limits-tabs">
          <OTab
            name="ai_credits"
            :label="t('settings.organizationManagementPage.aiCreditsTab')"
            data-test="org-management-set-ai-credits-btn"
          />
          <OTab
            name="synthetics_browser_steps"
            :label="t('settings.organizationManagementPage.syntheticsBrowserStepsTab')"
            data-test="org-management-set-synthetics-browser-steps-btn"
          />
          <OTab
            name="synthetics_protocol_steps"
            :label="t('settings.organizationManagementPage.syntheticsProtocolStepsTab')"
            data-test="org-management-set-synthetics-protocol-steps-btn"
          />
          <OTab
            name="synthetics_status_protocol"
            :label="t('settings.organizationManagementPage.syntheticsStatusStepsTab')"
            data-test="org-management-set-synthetics-status-steps-btn"
          />
        </OTabs>

        <!-- One OForm per pool (own schema, own submit). v-if, so only the active
             tab's form is mounted and the dialog's form-id has a single target. -->
        <OForm
          v-if="usageLimitsTab === 'ai_credits'"
          id="org-ai-credits-form"
          :schema="aiCreditsSchema"
          :default-values="aiCreditsFormDefaults"
          @submit="submitAiCredits"
        >
          <div class="flex flex-col gap-3">
            <OFormInput
              name="creditsLimit"
              type="number"
              data-test="ai-credits-limit-input"
              :label="t('settings.organizationManagementPage.totalAiCredits')"
              :input-attrs="
                aiBelowUsage ? { 'aria-describedby': ALLOWANCE_FLOOR_WARNING_ID } : undefined
              "
              required
            />
            <AssistantAllowanceFloor
              :org="usageLimitsRow?.identifier ?? ''"
              :used="Number(usageLimitsRow?.credits_used ?? 0)"
              field="creditsLimit"
              @update:below="aiBelowUsage = $event"
            />
            <div class="text-text-secondary text-xs">
              {{ t("settings.organizationManagementPage.currentlyUsedLabel") }}
              {{ formatCredits(usageLimitsRow?.credits_used) }}
              {{ t("settings.organizationManagementPage.credits") }}
            </div>
          </div>
        </OForm>

        <OForm
          v-else
          id="org-synthetics-steps-form"
          :schema="syntheticsStepsSchema"
          :default-values="syntheticsStepsFormDefaults"
          @submit="submitSyntheticsSteps"
        >
          <div class="flex flex-col gap-3">
            <OFormInput
              name="stepsLimit"
              type="number"
              data-test="synthetics-steps-limit-input"
              :label="stepsInputLabel"
              required
            />
            <div class="text-text-secondary text-xs">
              {{ t("settings.organizationManagementPage.currentlyUsedLabel") }}
              {{ formatCredits(stepsUsed) }}
              {{ t("settings.organizationManagementPage.steps") }}
            </div>
          </div>
        </OForm>
      </div>
    </ODialog>

    <!-- External Contract Dialog -->
    <ODialog
      data-test="organization-management-contract-dialog"
      v-model:open="contractPrompt"
      size="sm"
      :title="
        contractMode === 'create'
          ? t('settings.organizationManagementPage.createContractTitle', {
              name: contractDataRow?.name,
            })
          : t('settings.organizationManagementPage.extendContractTitle', {
              name: contractDataRow?.name,
            })
      "
      :secondary-button-label="t('common.cancel')"
      :primary-button-label="
        contractMode === 'create'
          ? t('settings.organizationManagementPage.createContract')
          : t('settings.organizationManagementPage.extendContract')
      "
      form-id="org-contract-form"
      @click:secondary="contractPrompt = false"
    >
      <OForm
        id="org-contract-form"
        :schema="contractSchema"
        :default-values="contractDefaults()"
        @submit="submitContract"
      >
        <div class="mb-3">
          <OFormInput
            name="contractEndDate"
            type="date"
            data-test="contract-end-date-input"
            :label="
              contractMode === 'create'
                ? t('settings.organizationManagementPage.endDate')
                : t('settings.organizationManagementPage.newEndDate')
            "
            required
          />
        </div>
        <div
          v-if="contractMode === 'extend' && contractDataRow?.contract_end_date"
          class="text-text-secondary text-xs"
        >
          {{
            t("settings.organizationManagementPage.currentEndDate", {
              date: formatLastDay(contractDataRow.contract_end_date),
            })
          }}
        </div>
      </OForm>
    </ODialog>

    <OrgCleanupTasksDialog
      :open="showCleanupDialog"
      :org-id="cleanupTargetOrg.id"
      :org-name="cleanupTargetOrg.name"
      @update:open="showCleanupDialog = $event"
    />

    <OrgContractInvoicesDialog
      v-if="invoicesTargetOrg.id"
      :open="showInvoicesDialog"
      :org-id="invoicesTargetOrg.id"
      :org-name="invoicesTargetOrg.name"
      @update:open="showInvoicesDialog = $event"
    />
  </div>
</template>
<script lang="ts">
import { ref, onMounted, watch, defineComponent, computed } from "vue";
import { useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import { usageBlockEnd } from "@/utils/featureGate";
import { meterLabels } from "@/enterprise/components/billings/contractMeters";
import OrgCleanupTasksDialog from "@/components/iam/organizations/OrgCleanupTasksDialog.vue";
import OrgContractInvoicesDialog from "./OrgContractInvoicesDialog.vue";
import { timestampToTimezoneDate, getImageURL } from "@/utils/zincutils";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import OrganizationServices from "@/services/organizations";
import { useLicenseLock } from "@/composables/useFeatureLock";
import OButton from "@/lib/core/Button/OButton.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";
import orgStorageService from "@/services/org_storage";
import analytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import {
  makeContractSchema,
  aiCreditsDefaults,
  makeAiCreditsSchema,
  contractDefaults,
  makeExtendTrialSchema,
  makeSyntheticsStepsSchema,
  syntheticsStepsDefaults,
  type AiCreditsForm,
  type SyntheticsStepsForm,
  type ContractForm,
  type ExtendTrialForm,
} from "./OrganizationManagement.schema";
import AssistantAllowanceFloor, {
  ALLOWANCE_FLOOR_WARNING_ID,
} from "./assistant/AssistantAllowanceFloor.vue";
import { formatCount } from "@/utils/formatters";
import { belowUsageOf } from "@/services/assistant_settings.queries";

interface ContractSyncStatus {
  sync_active: boolean;
  last_success: number | null;
  last_error: { at: number; message: string } | null;
  blocked: { contract_id: string; org_id: string; ends_at: number; reason: string | null }[];
  usage_blocks?: {
    org_id: string;
    contract_id: string;
    meters: string[];
    until: number;
    applied: boolean;
  }[];
}

type ContractSyncOutcome =
  "created" | "updated" | "unchanged" | "removed" | "legacy_kept" | "nothing";

const CONTRACT_SYNC_MESSAGES: Record<ContractSyncOutcome, I18nKey> = {
  created: "settings.organizationManagementPage.contractSyncCreated",
  updated: "settings.organizationManagementPage.contractSyncUpdated",
  unchanged: "settings.organizationManagementPage.contractSyncUnchanged",
  removed: "settings.organizationManagementPage.contractSyncRemoved",
  legacy_kept: "settings.organizationManagementPage.contractSyncLegacyKept",
  nothing: "settings.organizationManagementPage.contractSyncNothing",
};

/** Backend TrialQuotaPool keys — also the usage-allowance dialog's tab names. */
type QuotaPool =
  | "ai_credits"
  | "synthetics_browser_steps"
  | "synthetics_protocol_steps"
  | "synthetics_status_protocol";

// The server refuses to block these, so they never offer the action.
const UNBLOCKABLE_ORG_IDS = ["_meta", "default"];

export default defineComponent({
  name: "PageAlerts",
  components: {
    OPageLayout,
    OEmptyState,
    OBadge,
    OBanner,
    OContent,
    OrgCleanupTasksDialog,
    OrgContractInvoicesDialog,
    OButton,
    ODialog,
    ODropdown,
    ODropdownItem,
    OTooltip,
    OForm,
    OFormInput,
    OSearchInput,
    OTable,
    OTab,
    OTabs,
    AssistantAllowanceFloor,
  },
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    const router = useRouter();
    const { confirm } = useConfirmDialog();
    const { locked: byobLocked, lockedReason: byobLockedReason } = useLicenseLock("byob");

    const extendTrialDataRow = ref();
    const extendedTrial = ref(1);
    const loading = ref(false);
    const forbidden = ref(false);
    const extendTrialPrompt = ref(false);
    const tabledata = ref<any>([]);
    const resultTotal = ref(0);
    const filterQuery = ref("");
    const showCleanupDialog = ref(false);
    const cleanupTargetOrg = ref({ id: "", name: "" });
    const showInvoicesDialog = ref(false);
    const invoicesTargetOrg = ref({ id: "", name: "" });

    // Usage allowance state — one dialog for every quota pool, the active tab
    // naming the pool. Tab names are the backend TrialQuotaPool keys.
    const usageLimitsPrompt = ref(false);
    const usageLimitsRow = ref<any>({});
    const usageLimitsTab = ref<QuotaPool>("ai_credits");
    const isAiCreditsTab = computed(() => usageLimitsTab.value === "ai_credits");
    // The three step grants are independent, so the tabs differ only in which pair
    // of row fields they read and write, and in their wording.
    const isBrowserStepsTab = computed(() => usageLimitsTab.value === "synthetics_browser_steps");
    const isStatusStepsTab = computed(() => usageLimitsTab.value === "synthetics_status_protocol");
    const STEP_FIELDS: Record<string, { used: string; limit: string }> = {
      synthetics_browser_steps: { used: "browser_steps_used", limit: "browser_steps_limit" },
      synthetics_protocol_steps: { used: "protocol_steps_used", limit: "protocol_steps_limit" },
      synthetics_status_protocol: { used: "status_steps_used", limit: "status_steps_limit" },
    };
    const stepFields = computed(
      () => STEP_FIELDS[usageLimitsTab.value] ?? STEP_FIELDS.synthetics_protocol_steps,
    );
    const stepsInputLabel = computed(() => {
      if (isBrowserStepsTab.value) {
        return t("settings.organizationManagementPage.totalBrowserSteps");
      }
      return isStatusStepsTab.value
        ? t("settings.organizationManagementPage.totalStatusSteps")
        : t("settings.organizationManagementPage.totalProtocolSteps");
    });
    const stepsUsed = computed(() => usageLimitsRow.value?.[stepFields.value.used] ?? 0);
    const stepsTitleKey = computed((): I18nKey => {
      if (isBrowserStepsTab.value) {
        return "settings.setSyntheticsBrowserStepsFor";
      }
      return isStatusStepsTab.value
        ? "settings.setSyntheticsStatusStepsFor"
        : "settings.setSyntheticsProtocolStepsFor";
    });
    const aiCreditsFormDefaults = computed(() =>
      aiCreditsDefaults(usageLimitsRow.value?.credits_limit ?? 0),
    );

    // Contract management state
    const contractPrompt = ref(false);
    const contractDataRow = ref<any>({});
    const contractMode = ref<"create" | "extend">("create");
    const contractStatus = ref<ContractSyncStatus | null>(null);
    const contractSyncActive = computed(() => !!contractStatus.value?.sync_active);

    // ── Form schemas (Options-API: MUST be returned from setup() or :schema
    //    resolves to undefined and validation silently no-ops). ───────────────
    // The contract message is mode-aware; the dialog body remounts on open
    // (reka-ui), so a freshly-mounted <OForm> always reads the current schema.
    const contractSchema = computed(() => makeContractSchema(t, contractMode.value));
    const extendTrialSchema = makeExtendTrialSchema(t);
    const aiCreditsSchema = makeAiCreditsSchema(t);

    const syntheticsStepsFormDefaults = computed(() =>
      syntheticsStepsDefaults(usageLimitsRow.value?.[stepFields.value.limit] ?? 0),
    );
    const syntheticsStepsSchema = makeSyntheticsStepsSchema(t);

    // Title, subtitle, save label and submit target all follow the active tab,
    // so each pool keeps the exact wording it had as a standalone dialog.
    const usageLimitsTitle = computed(() =>
      isAiCreditsTab.value
        ? t("settings.setAiCreditsFor", { name: usageLimitsRow.value?.name })
        : t(stepsTitleKey.value, { name: usageLimitsRow.value?.name }),
    );
    const usageLimitsSubtitle = computed(() => {
      if (isAiCreditsTab.value) {
        return t("settings.organizationManagementPage.setAiCreditsSubtitle");
      }
      // The status grant is the one pool that resets, so it cannot borrow the
      // lifetime wording the other two share.
      return isStatusStepsTab.value
        ? t("settings.organizationManagementPage.setSyntheticsStatusStepsSubtitle")
        : t("settings.organizationManagementPage.setSyntheticsStepsSubtitle");
    });
    const aiBelowUsage = ref(false);
    const usageLimitsPrimaryLabel = computed(() => {
      if (!isAiCreditsTab.value) return t("settings.organizationManagementPage.saveSteps");
      return aiBelowUsage.value
        ? t("assistant.billing.allowance.setAnyway")
        : t("settings.organizationManagementPage.saveCredits");
    });
    // Calm signal: an org at or past its allowance gets the rail, never a red cell.
    const overAllowanceTone = (row: any) =>
      Number(row?.credits_limit) > 0 && Number(row?.credits_used) >= Number(row?.credits_limit)
        ? ("warning" as const)
        : null;
    const usageLimitsFormId = computed(() =>
      isAiCreditsTab.value ? "org-ai-credits-form" : "org-synthetics-steps-form",
    );

    // Extend-trial week count is bridged from the pill grid into the form below.
    // Dynamic defaults (project the current pill value) → a typed computed.
    const extendTrialFormRef = ref<any>(null);
    const extendTrialDefaults = computed((): ExtendTrialForm => ({
      extendedTrial: extendedTrial.value,
    }));

    // Keep the form's copy of the bridged pill value in sync (the pill grid is a
    // custom control, not an <input>, so it is bridged via setFieldValue — the
    // documented sanctioned exception, as CreateDestinationForm does).
    watch(extendedTrial, (v) => {
      extendTrialFormRef.value?.form?.setFieldValue("extendedTrial", Number(v));
    });

    onMounted(() => {
      if (store.state.zoConfig.meta_org == store.state.selectedOrganization.identifier) {
        getData();
        getContractStatus();
      } else {
        router.replace({
          name: "general",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
      }
    });

    const columns: OTableColumnDef[] = [
      {
        id: "name",
        header: t("settings.org_name"),
        accessorKey: "name",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.name,
        minSize: 200,
        meta: { align: "left", flex: true },
      },
      {
        id: "identifier",
        header: t("settings.org_identifier"),
        accessorKey: "identifier",
        resizable: true,
        hideable: true,
        size: COL.name,
        meta: { align: "left" },
      },
      {
        id: "subscription_status",
        header: t("settings.subscription_status"),
        accessorKey: "plan",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.status,
        meta: { align: "left" },
      },
      {
        id: "status",
        header: t("iam.listOrganizations.status"),
        accessorKey: "status",
        sortable: true,
        resizable: true,
        hideable: true,
        // wide enough for the "Usage blocked" badge, which the shared status width cuts off
        size: COL.status + 20,
        meta: { align: "left" },
      },
      {
        id: "billing_provider",
        header: t("settings.organizationManagementPage.provider"),
        accessorKey: "billing_provider",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.type,
        meta: { align: "left" },
      },
      {
        id: "ai_credits_used",
        header: t("assistant.billing.allowance.used"),
        accessorKey: "credits_used",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "ai_credits_total",
        header: t("assistant.billing.allowance.limit"),
        accessorKey: "credits_limit",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "browser_steps_used",
        header: t("settings.organizationManagementPage.browserStepsUsed"),
        accessorKey: "browser_steps_used",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "browser_steps_total",
        header: t("settings.organizationManagementPage.browserStepsTotal"),
        accessorKey: "browser_steps_limit",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "protocol_steps_used",
        header: t("settings.organizationManagementPage.protocolStepsUsed"),
        accessorKey: "protocol_steps_used",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "protocol_steps_total",
        header: t("settings.organizationManagementPage.protocolStepsTotal"),
        accessorKey: "protocol_steps_limit",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "status_steps_used",
        header: t("settings.organizationManagementPage.statusStepsUsed"),
        accessorKey: "status_steps_used",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "status_steps_total",
        header: t("settings.organizationManagementPage.statusStepsTotal"),
        accessorKey: "status_steps_limit",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.count,
        meta: { align: "right" },
      },
      {
        id: "created_on",
        header: t("settings.created_on"),
        accessorKey: "created_at",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.date,
        meta: { align: "left" },
      },
      {
        id: "trial_expiry",
        header: t("settings.trial_expiry"),
        accessorKey: "trial_expires_at",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.date,
        meta: { align: "left" },
      },
      {
        id: "contract_end_date",
        header: t("settings.organizationManagementPage.contractEnd"),
        accessorKey: "contract_end_date_display",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.date,
        meta: { align: "left" },
      },
      {
        id: "actions",
        header: t("settings.actions"),
        isAction: true,
        pinned: "right",
        size: 300,
        meta: { align: "center", actionCount: 5 },
      },
    ];

    const subscriptionPlans: any = {
      "0": t("settings.organizationManagementPage.planFree"),
      "1": t("settings.organizationManagementPage.planPayAsYouGo"),
      "2": t("settings.organizationManagementPage.planEnterprise"),
      "3": t("settings.organizationManagementPage.planExternalContract"),
    };

    // A synced contract ends at 00:00 of the day after its last (exclusive); a legacy one at 23:59:59
    // of its last day. One microsecond back lands on the last day for both.
    const formatLastDay = (micros: number): string => {
      if (!micros || micros <= 0) return "-";
      return timestampToTimezoneDate(micros - 1, "UTC", "yyyy-MM-dd");
    };

    const FREE_PLAN = 0;
    const EXTERNAL_CONTRACT_PLAN = 3;
    const isContractOrg = (row: any): boolean => row.plan_code === EXTERNAL_CONTRACT_PLAN;
    // A free org may have a contract waiting to apply; a paying Stripe org never takes one.
    const canSyncContract = (row: any): boolean =>
      row.plan_code === FREE_PLAN || isContractOrg(row);

    const orgRow = (orgId: string) => tabledata.value.find((row: any) => row.identifier === orgId);

    const orgLabel = (orgId: string): string => orgRow(orgId)?.name || orgId;

    // Filtering, not scrolling: the table pages client-side, so the row may be on another page.
    const showOrgRow = (orgId: string) => {
      filterQuery.value = orgId;
    };

    const usageBlockOf = (row: any) =>
      contractStatus.value?.usage_blocks?.find(
        (block) => block.org_id === row.identifier && block.applied,
      );

    const formatMicrosToDateTime = (micros: number): string =>
      `${timestampToTimezoneDate(micros, "UTC", "yyyy-MM-dd HH:mm:ss")} UTC`;

    const formatCredits = (credits: number | undefined): string =>
      Number(credits ?? 0).toLocaleString();

    const dateToMicros = (dateStr: string): number => {
      // Treat the picked date as end-of-day UTC so selecting today is still in the future.
      const d = new Date(dateStr);
      d.setUTCHours(23, 59, 59, 999);
      return d.getTime() * 1000;
    };

    const getData = () => {
      loading.value = true;
      forbidden.value = false;
      const dismiss = toast({
        variant: "loading",
        message: t("settings.organizationManagementPage.loadingData"),
        timeout: 0,
      });

      OrganizationServices.get_admin_org(store.state.selectedOrganization.identifier)
        .then((response) => {
          const data = [];
          const responseData = response.data.data;
          for (let i = 0; i < responseData.length; i++) {
            data.push({
              id: responseData[i].id,
              name: responseData[i].name,
              identifier: responseData[i].identifier,
              plan: subscriptionPlans[responseData[i].plan],
              plan_code: Number(responseData[i].plan),
              billing_provider: responseData[i].billing_provider || "-",
              credits_used: Number(responseData[i].credits_used ?? 0),
              credits_limit: Number(responseData[i].credits_limit ?? 0),
              browser_steps_used: Number(responseData[i].browser_steps_used ?? 0),
              browser_steps_limit: Number(responseData[i].browser_steps_limit ?? 0),
              protocol_steps_used: Number(responseData[i].protocol_steps_used ?? 0),
              protocol_steps_limit: Number(responseData[i].protocol_steps_limit ?? 0),
              status_steps_used: Number(responseData[i].status_steps_used ?? 0),
              status_steps_limit: Number(responseData[i].status_steps_limit ?? 0),
              created_at: timestampToTimezoneDate(responseData[i].created_at, "UTC", "yyyy-MM-dd"),
              trial_expires_at: timestampToTimezoneDate(
                responseData[i].trial_expires_at,
                "UTC",
                "yyyy-MM-dd",
              ),
              contract_end_date: responseData[i].contract_end_date || 0,
              contract_end_date_display: formatLastDay(responseData[i].contract_end_date),
              org_storage_enabled: responseData[i].org_storage_enabled || false,
              status: responseData[i].status ?? "active",
              deleted_at: responseData[i].deleted_at ?? null,
              grace_period_days: responseData[i].grace_period_days ?? null,
            });
          }

          tabledata.value = data;
          resultTotal.value = responseData.length;
          loading.value = false;
          dismiss();
        })
        .catch((error) => {
          loading.value = false;
          dismiss();
          forbidden.value = error?.status === 403 || error?.response?.status === 403;
          if (!forbidden.value) {
            toast({
              variant: "error",
              message:
                error.response?.data?.message ||
                t("settings.organizationManagementPage.fetchDataError"),
              timeout: 5000,
            });
          }
        });
    };

    const viewCleanupTasks = (row: any) => {
      cleanupTargetOrg.value = { id: row.identifier, name: row.name };
      showCleanupDialog.value = true;
    };

    const statusLabel = (row: any): string => {
      if (row.status === "pending_deletion") return pendingLabel(row);
      if (row.status === "deleting") return t("organization.statusDeleting");
      if (row.status === "active") return t("organization.statusActive");
      if (row.status === "blocked") return t("organization.statusBlocked");
      return row.status;
    };

    const statusVariant = (row: any) => {
      if (row.status === "pending_deletion" || row.status === "deleting") return "warning";
      if (row.status === "blocked") return "error-soft";
      return "success-soft";
    };

    const isBlockable = (row: any): boolean =>
      row.status === "active" && !UNBLOCKABLE_ORG_IDS.includes(row.identifier);

    const pendingLabel = (row: any): string => {
      if (!row.deleted_at || !row.grace_period_days) return t("organization.pendingDeletion");
      // deleted_at is micros → ms
      const deletedAtMs = row.deleted_at / 1000;
      const windowMs = row.grace_period_days * 86400 * 1000;
      const msLeft = deletedAtMs + windowMs - Date.now();
      const daysLeft = Math.max(0, Math.ceil(msLeft / 86400000));
      return `${t("organization.pendingDeletion")} — ${t("organization.daysLeft", { n: daysLeft })}`;
    };

    const resurrectOrganization = async (row: any) => {
      try {
        await OrganizationServices.resurrect_org(store.state.zoConfig.meta_org, row.identifier);
        analytics.track("org_management_org_resurrected");
        toast({ variant: "success", message: t("iam.listOrganizations.organizationResurrected") });
        getData();
      } catch (e: any) {
        toast({
          variant: "error",
          message: e?.response?.data?.message || t("iam.listOrganizations.failedToResurrect"),
        });
      }
    };

    const confirmBlockOrganization = async (row: any) => {
      const ok = await confirm({
        title: t("organization.block"),
        messageKeypath: "organization.blockConfirmMessage",
        messageName: row.name,
        confirmLabel: t("organization.blockConfirmLabel"),
        confirmVariant: "destructive",
        focusCancel: true,
      });
      if (!ok) return;
      try {
        await OrganizationServices.block_org(store.state.zoConfig.meta_org, row.identifier);
        analytics.track("org_management_org_blocked");
        toast({ variant: "success", message: t("iam.listOrganizations.organizationBlocked") });
        getData();
      } catch (e: any) {
        toast({
          variant: "error",
          message: e?.response?.data?.message || t("iam.listOrganizations.failedToBlock"),
        });
      }
    };

    const unblockOrganization = async (row: any) => {
      try {
        await OrganizationServices.unblock_org(store.state.zoConfig.meta_org, row.identifier);
        analytics.track("org_management_org_unblocked");
        toast({ variant: "success", message: t("iam.listOrganizations.organizationUnblocked") });
        getData();
      } catch (e: any) {
        toast({
          variant: "error",
          message: e?.response?.data?.message || t("iam.listOrganizations.failedToUnblock"),
        });
      }
    };

    const toggleExtendTrialDialog = (row: any) => {
      extendTrialPrompt.value = true;
      extendTrialDataRow.value = row;
    };

    const toggleUsageLimitsDialog = (row: any, pool: QuotaPool = "ai_credits") => {
      usageLimitsRow.value = row;
      usageLimitsTab.value = pool;
      usageLimitsPrompt.value = true;
    };

    // The two pools differ only in which field the form carries, which row
    // fields the response updates, and the copy. Everything else — the loading
    // toast, the request, the close, the error path — is the same, so it lives
    // here once.
    // Below current usage blocks the org at once, so it is confirmed and then sent with `force`.
    const confirmBelowUsage = (limit: number, used: number) =>
      confirm({
        title: t("assistant.billing.allowance.confirmTitle"),
        message: t("assistant.billing.allowance.confirmMessage", {
          org: usageLimitsRow.value?.name ?? usageLimitsRow.value?.identifier ?? "",
          limit: formatCount(limit),
          used: formatCount(used),
        }),
        confirmLabel: t("assistant.billing.allowance.confirm"),
        confirmVariant: "destructive",
        focusCancel: true,
      });

    const submitUsageLimit = async (
      pool: QuotaPool,
      limit: number,
      apply: (used: number, granted: number) => void,
      copy: { pending: I18nText; success: I18nText; failure: I18nText },
      force = false,
    ): Promise<void> => {
      const used = Number(usageLimitsRow.value?.credits_used ?? 0);
      if (pool === "ai_credits" && !force && limit < used) {
        if (!(await confirmBelowUsage(limit, used))) return;
        force = true;
      }
      loading.value = true;
      const dismiss = toast({ variant: "loading", message: copy.pending, timeout: 0 });
      let floor: ReturnType<typeof belowUsageOf> = null;

      try {
        const response = await OrganizationServices.set_quota_usage_limit(
          store.state.selectedOrganization.identifier,
          pool,
          {
            org_id: usageLimitsRow.value.identifier,
            limit,
            ...(force ? { force: true } : {}),
          },
        );
        analytics.track("org_management_usage_limit_updated", { pool });
        apply(response.data.used, response.data.limit);
        usageLimitsPrompt.value = false;
        toast({ variant: "success", message: copy.success });
      } catch (error: any) {
        floor = pool === "ai_credits" && !force ? belowUsageOf(error) : null;
        if (!floor)
          toast({
            variant: "error",
            message: error.response?.data?.message || copy.failure,
            timeout: 5000,
          });
      } finally {
        loading.value = false;
        dismiss();
      }
      // The forced retry runs after this attempt's cleanup, so `loading` covers its whole request.
      if (floor && (await confirmBelowUsage(limit, floor.used)))
        await submitUsageLimit(pool, limit, apply, copy, true);
    };

    const submitAiCredits = (value: AiCreditsForm) =>
      submitUsageLimit(
        "ai_credits",
        Number(value.creditsLimit),
        (used, granted) => {
          usageLimitsRow.value.credits_used = used;
          usageLimitsRow.value.credits_limit = granted;
        },
        {
          pending: t("toastMessages.settings.updatingAiCredits"),
          success: t("toastMessages.settings.aiCreditsUpdatedSuccessfully"),
          failure: t("settings.updateAiCreditsFailed"),
        },
      );

    const submitSyntheticsSteps = (value: SyntheticsStepsForm) =>
      submitUsageLimit(
        usageLimitsTab.value,
        Number(value.stepsLimit),
        (used, granted) => {
          // Written through the active tab's field pair: applying one grant's
          // response to the other would overstate it and strand the real one.
          usageLimitsRow.value[stepFields.value.used] = used;
          usageLimitsRow.value[stepFields.value.limit] = granted;
        },
        {
          pending: t("toastMessages.settings.updatingSyntheticsSteps"),
          success: t("toastMessages.settings.syntheticsStepsUpdatedSuccessfully"),
          failure: t("settings.updateSyntheticsStepsFailed"),
        },
      );

    const getTimestampInMicroseconds = (weeks: number) =>
      (Date.now() + weeks * 7 * 24 * 60 * 60 * 1000) * 1000;

    const getContractStatus = async () => {
      try {
        const res = await OrganizationServices.get_contract_sync_status(
          store.state.selectedOrganization.identifier,
        );
        contractStatus.value = res.data;
      } catch {
        // the old buttons stay, and the server answers them with 410 if sync is on
        contractStatus.value = null;
      }
    };

    const viewContractInvoices = (row: any) => {
      invoicesTargetOrg.value = { id: row.identifier, name: row.name };
      showInvoicesDialog.value = true;
    };

    const syncingOrg = ref("");
    const syncContract = async (row: any) => {
      if (syncingOrg.value) return;
      syncingOrg.value = row.identifier;
      const dismiss = toast({
        variant: "loading",
        message: t("settings.organizationManagementPage.syncingContract"),
        timeout: 0,
      });
      try {
        const res = await OrganizationServices.sync_org_contract(
          store.state.selectedOrganization.identifier,
          row.identifier,
        );
        const result = res.data;
        // a contract that wasn't stored leaves reconcile reading the old one, so the outcome may be stale
        const incomplete = result.store_failures > 0 || result.skipped > 0;
        const nothing = !incomplete && result.outcome === "nothing";
        toast({
          variant:
            incomplete || result.outcome === "blocked" ? "warning" : nothing ? "info" : "success",
          message: incomplete
            ? t("settings.organizationManagementPage.contractSyncIncomplete")
            : result.outcome === "blocked"
              ? t("settings.organizationManagementPage.contractSyncBlocked", {
                  reason: result.blocked_reason,
                })
              : nothing
                ? t("settings.organizationManagementPage.contractSyncNothingFor", {
                    org: row.name || row.identifier,
                  })
                : t(CONTRACT_SYNC_MESSAGES[result.outcome as ContractSyncOutcome]),
          timeout: 5000,
        });
        getData();
      } catch (error: any) {
        toast({
          variant: "error",
          message:
            error.response?.data?.message ||
            t("settings.organizationManagementPage.syncContractError"),
          timeout: 5000,
        });
      } finally {
        dismiss();
        syncingOrg.value = "";
        getContractStatus();
      }
    };

    const toggleContractDialog = (row: any, mode: "create" | "extend") => {
      contractDataRow.value = row;
      contractMode.value = mode;
      // No contractEndDate reset needed: the dialog body remounts on open and
      // <OForm :default-values> re-seeds the field to blank.
      contractPrompt.value = true;
    };

    // @submit handler — fires only once the schema passes (contractEndDate
    // required), so the old toast required-guards are gone. Awaited by OForm, so
    // the footer Save spinner spans the POST automatically.
    const submitContract = async (value: ContractForm) => {
      const metaOrg = store.state.selectedOrganization.identifier;

      if (contractMode.value === "create") {
        const payload = {
          org_id: contractDataRow.value.identifier,
          end_date: dateToMicros(value.contractEndDate),
        };

        loading.value = true;
        const dismiss = toast({
          variant: "loading",
          message: t("settings.organizationManagementPage.creatingContract"),
          timeout: 0,
        });
        return OrganizationServices.create_external_contract(metaOrg, payload)
          .then(() => {
            analytics.track("org_management_contract_created");
            toast({
              variant: "success",
              message: t("settings.organizationManagementPage.contractCreatedSuccess"),
            });
            contractPrompt.value = false;
            getData();
            loading.value = false;
            dismiss();
          })
          .catch((error) => {
            loading.value = false;
            dismiss();
            toast({
              variant: "error",
              message:
                error.response?.data?.message ||
                t("settings.organizationManagementPage.createContractError"),
              timeout: 5000,
            });
          });
      } else {
        const payload = {
          org_id: contractDataRow.value.identifier,
          new_end_date: dateToMicros(value.contractEndDate),
        };

        loading.value = true;
        const dismiss = toast({
          variant: "loading",
          message: t("settings.organizationManagementPage.extendingContract"),
          timeout: 0,
        });
        return OrganizationServices.extend_external_contract(metaOrg, payload)
          .then(() => {
            analytics.track("org_management_contract_extended");
            toast({
              variant: "success",
              message: t("settings.organizationManagementPage.contractExtendedSuccess"),
            });
            contractPrompt.value = false;
            getData();
            loading.value = false;
            dismiss();
          })
          .catch((error) => {
            loading.value = false;
            dismiss();
            toast({
              variant: "error",
              message:
                error.response?.data?.message ||
                t("settings.organizationManagementPage.extendContractError"),
              timeout: 5000,
            });
          });
      }
    };

    const confirmRevokeContract = async (row: any) => {
      const ok = await confirm({
        title: t("settings.organizationManagementPage.revokeConfirmTitle"),
        messageKeypath: "settings.organizationManagementPage.revokeConfirmMessage",
        messageName: row.name,
        confirmVariant: "destructive",
      });
      if (ok) {
        const metaOrg = store.state.selectedOrganization.identifier;
        loading.value = true;
        const dismiss = toast({
          variant: "loading",
          message: t("settings.organizationManagementPage.revokingContract"),
          timeout: 0,
        });
        OrganizationServices.revoke_external_contract(metaOrg, row.identifier)
          .then(() => {
            analytics.track("org_management_contract_revoked");
            toast({
              variant: "success",
              message: t("settings.organizationManagementPage.contractRevokedSuccess"),
            });
            getData();
            loading.value = false;
            dismiss();
          })
          .catch((error) => {
            loading.value = false;
            dismiss();
            toast({
              variant: "error",
              message:
                error.response?.data?.message ||
                t("settings.organizationManagementPage.revokeContractError"),
              timeout: 5000,
            });
          });
      }
    };

    const toggleOrgStorage = async (row: any) => {
      if (byobLocked.value) return;
      const ok = await confirm({
        title: t("settings.organizationManagementPage.enableByobTitle"),
        message: t("settings.organizationManagementPage.enableByobMessage", { name: row.name }),
      });
      if (ok) {
        loading.value = true;
        const dismiss = toast({
          variant: "loading",
          message: t("settings.organizationManagementPage.enablingStorage"),
          timeout: 0,
        });
        orgStorageService
          .enable(row.identifier)
          .then(() => {
            toast({
              variant: "success",
              message: t("settings.organizationManagementPage.storageEnabledSuccess"),
            });
            getData();
            loading.value = false;
            dismiss();
          })
          .catch((error) => {
            loading.value = false;
            dismiss();
            toast({
              variant: "error",
              message:
                error.response?.data?.message ||
                t("settings.organizationManagementPage.enableStorageError"),
              timeout: 5000,
            });
          });
      }
    };

    const updateTrialPeriod = (org_id: string, extended_week: number) => {
      const payload = {
        new_end_date: getTimestampInMicroseconds(extended_week),
        org_id,
      };

      loading.value = true;
      const dismiss = toast({
        variant: "loading",
        message: t("settings.organizationManagementPage.processingTrialExtension"),
        timeout: 0,
      });
      return OrganizationServices.extend_trial_period(
        store.state.selectedOrganization.identifier,
        payload,
      )
        .then((response) => {
          if (response.data) {
            analytics.track("org_management_trial_extended");
            toast({
              variant: "success",
              message: t("settings.organizationManagementPage.trialExtendedSuccess"),
            });
            extendTrialPrompt.value = false;
            extendTrialDataRow.value = {};
            extendedTrial.value = 1;
            getData();
          }
          loading.value = false;
          dismiss();
        })
        .catch((error) => {
          loading.value = false;
          dismiss();
          if (error.status != 403) {
            toast({
              variant: "error",
              message:
                error.response?.data?.message ||
                t("settings.organizationManagementPage.extendTrialError"),
              timeout: 5000,
            });
          }
        });
    };

    // @submit handler for the extend-trial dialog — awaited by OForm so the
    // footer Save spinner spans the POST. The week count comes from the
    // schema-validated form value (bridged from the pill grid).
    const onExtendTrialSubmit = async (value: ExtendTrialForm) => {
      return updateTrialPeriod(extendTrialDataRow.value?.identifier, Number(value.extendedTrial));
    };

    const filterData = (rows: string | any[], terms: string) => {
      var filtered = [];
      terms = terms.toLowerCase();
      for (var i = 0; i < rows.length; i++) {
        if (
          rows[i]["name"].toLowerCase().includes(terms) ||
          rows[i]["identifier"].toLowerCase().includes(terms) ||
          rows[i]["plan"].toLowerCase().includes(terms)
        ) {
          filtered.push(rows[i]);
        }
      }
      return filtered;
    };

    const visibleRows = computed(() => {
      if (!filterQuery.value) return tabledata.value || [];
      return filterData(tabledata.value || [], filterQuery.value);
    });

    useShortcuts([
      {
        id: "orgManagementRefresh",
        handler: () => {
          if (!isInputFocused()) getData();
        },
      },
    ]);

    return {
      aiBelowUsage,
      overAllowanceTone,
      ALLOWANCE_FLOOR_WARNING_ID,
      t,
      columns,
      getImageURL,
      resultTotal,
      tabledata,
      loading,
      forbidden,
      extendedTrial,
      extendTrialPrompt,
      toggleExtendTrialDialog,
      extendTrialDataRow,
      usageLimitsPrompt,
      usageLimitsRow,
      usageLimitsTab,
      usageLimitsTitle,
      usageLimitsSubtitle,
      usageLimitsPrimaryLabel,
      usageLimitsFormId,
      toggleUsageLimitsDialog,
      aiCreditsFormDefaults,
      aiCreditsSchema,
      submitAiCredits,
      stepsInputLabel,
      stepsUsed,
      syntheticsStepsFormDefaults,
      syntheticsStepsSchema,
      submitSyntheticsSteps,
      updateTrialPeriod,
      getData,
      getTimestampInMicroseconds,
      contractPrompt,
      contractDataRow,
      contractMode,
      contractStatus,
      contractSyncActive,
      syncContract,
      showInvoicesDialog,
      invoicesTargetOrg,
      viewContractInvoices,
      formatMicrosToDateTime,
      toggleContractDialog,
      submitContract,
      confirmRevokeContract,
      toggleOrgStorage,
      byobLocked,
      byobLockedReason,
      formatLastDay,
      isContractOrg,
      canSyncContract,
      orgLabel,
      orgRow,
      showOrgRow,
      usageBlockOf,
      usageBlockEnd,
      meterLabels,
      syncingOrg,
      formatCredits,
      filterQuery,
      filterData,
      visibleRows,
      showCleanupDialog,
      cleanupTargetOrg,
      viewCleanupTasks,
      statusLabel,
      statusVariant,
      isBlockable,
      resurrectOrganization,
      confirmBlockOrganization,
      unblockOrganization,
      store,
      // Form wiring (Options-API: schemas/defaults MUST be returned so :schema
      // resolves and validation runs).
      contractSchema,
      contractDefaults,
      extendTrialSchema,
      extendTrialDefaults,
      extendTrialFormRef,
      onExtendTrialSubmit,
    };
  },
});
</script>
