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
    ref="sectionRef"
    class="flex h-full min-h-0 flex-col max-md:overflow-y-auto"
    data-test="settings-sign-in-methods"
  >
    <div v-if="listing.isPending.value" class="flex justify-center py-8">
      <OSpinner />
    </div>
    <OEmptyState
      v-else-if="forbidden"
      size="hero"
      preset="no-access"
      data-test="settings-sign-in-methods-forbidden"
    />
    <OEmptyState
      v-else-if="listing.isError.value"
      preset="load-error"
      data-test="settings-sign-in-methods-load-error"
      @action="refresh"
    />
    <OEmptyState
      v-else-if="domains.length === 0"
      size="hero"
      illustration="connect"
      variant="create"
      :title="
        t(
          allDomains
            ? 'settings.signInMethods.nobodyAnywhereTitle'
            : 'settings.signInMethods.noDomainTitle',
        )
      "
      :description="
        t(
          allDomains
            ? 'settings.signInMethods.nobodyAnywhereDesc'
            : 'settings.signInMethods.noDomainDesc',
        )
      "
      :actions="allDomains ? undefined : LINK_ACTIONS"
      data-test="settings-sign-in-methods-no-domain"
      @action="emit('go-to-linked')"
    />
    <template v-else-if="domain">
      <div class="px-page-edge flex shrink-0 flex-col gap-3 py-3">
        <!-- A fixed-height row: a notice comes and goes without moving the card below. -->
        <div
          class="flex h-14 items-center gap-2 max-lg:h-auto max-lg:flex-wrap @max-4xl/page:h-auto @max-4xl/page:flex-wrap"
        >
          <span class="text-text-secondary text-sm">{{
            t("settings.signInMethods.domainLabel")
          }}</span>
          <div class="w-80 max-w-full shrink-0 max-md:w-full">
            <OSelect
              :model-value="domain.domain"
              :options="domainOptions"
              :aria-label="t('settings.signInMethods.domainLabel')"
              data-test="settings-sign-in-methods-domain-select"
              @update:model-value="selectDomain(String($event))"
            />
          </div>
          <OBanner
            v-if="slotNotice"
            variant="warning"
            icon="warning"
            dense
            text-size="small"
            class="min-w-0 flex-1 max-lg:basis-full @max-4xl/page:basis-full"
            :data-test="`settings-sign-in-methods-${slotNotice.kind}-notice`"
          >
            {{ slotNotice.text }}
            <template v-if="slotNotice.kind === 'unbound'" #actions>
              <OButton
                variant="outline"
                size="xs"
                :disabled="!settingsReady"
                data-test="settings-sign-in-methods-unbound-choose"
                @click="openSetMethod"
              >
                {{ t("settings.signInMethods.chooseMethod") }}
              </OButton>
            </template>
          </OBanner>
        </div>
        <div
          class="rounded-surface bg-surface-overlay border-border-default flex flex-col gap-3 border p-4"
          data-test="settings-sign-in-methods-domain-card"
        >
          <div class="flex items-start gap-4 max-md:flex-col">
            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <div class="flex items-center gap-2">
                <span class="text-text-heading text-sm font-semibold">{{ domain.domain }}</span>
                <OBadge
                  v-if="!allDomains"
                  :variant="domainLost ? 'error-outline' : 'success-outline'"
                  size="sm"
                  data-test="settings-sign-in-methods-domain-state"
                >
                  {{
                    t(
                      domainLost
                        ? "settings.orgDomainMapping.state.failed"
                        : "settings.orgDomainMapping.state.verified",
                    )
                  }}
                </OBadge>
              </div>
              <span v-if="verifiedVia" class="text-text-secondary text-xs">{{ verifiedVia }}</span>
              <span
                class="text-text-secondary text-xs"
                data-test="settings-sign-in-methods-domain-method"
              >
                {{
                  domain.domain_method
                    ? t("settings.signInMethods.domainMethod", {
                        domain: domain.domain,
                        method: domain.domain_method.name,
                      })
                    : t("settings.signInMethods.noDomainMethod")
                }}
                <OButton
                  v-if="canSetMethod && domain.domain_method && !domainLost"
                  variant="link"
                  size="xs"
                  :disabled="!settingsReady"
                  data-test="settings-sign-in-methods-change-method"
                  @click="openSetMethod"
                >
                  {{ t("settings.signInMethods.change") }}
                </OButton>
              </span>
            </div>
            <div class="ms-auto flex shrink-0 items-center gap-2 max-md:ms-0">
              <OButton
                v-if="domainLost"
                variant="outline"
                size="sm"
                data-test="settings-sign-in-methods-open-linked"
                @click="emit('go-to-linked')"
              >
                {{ t("settings.signInMethods.openLinked") }}
              </OButton>
              <OButton
                v-else-if="canSetMethod && !domain.domain_method"
                variant="outline"
                size="sm"
                :disabled="!settingsReady"
                data-test="settings-sign-in-methods-set-method"
                @click="openSetMethod"
              >
                {{ t("settings.signInMethods.setMethod") }}
              </OButton>
              <ODropdown
                v-if="!domainLost && retirableForDomain.length > 0"
                side="bottom"
                align="end"
              >
                <template #trigger>
                  <OButton
                    variant="outline"
                    size="sm"
                    icon-right="arrow-drop-down"
                    data-test="settings-sign-in-methods-retire-domain"
                  >
                    {{ t("settings.signInMethods.retireForEveryone") }}
                  </OButton>
                </template>
                <ODropdownItem
                  v-for="method in retirableForDomain"
                  :key="method.id"
                  variant="destructive"
                  :data-test="`settings-sign-in-methods-retire-domain-${method.id}`"
                  @select="askRetireDomain(method)"
                >
                  <span>{{
                    t("settings.signInMethods.retireMethod", { method: method.name })
                  }}</span>
                </ODropdownItem>
              </ODropdown>
            </div>
          </div>
          <OStatStrip
            v-if="!domainLost"
            class="min-w-0"
            :items="tiles"
            selectable
            compact
            :row="false"
            :selected-key="tileKey"
            data-test="settings-sign-in-methods-tiles"
            @select="selectTile"
          />
        </div>
      </div>

      <OEmptyState
        v-if="domainLost"
        size="hero"
        illustration="connect"
        variant="neutral"
        :title="t('settings.signInMethods.lostTitle', { domain: domain.domain })"
        :description="
          domain.domain_method
            ? t('settings.signInMethods.lostDescBound', {
                domain: domain.domain,
                method: domain.domain_method.name,
              })
            : t('settings.signInMethods.lostDesc', { domain: domain.domain })
        "
        data-test="settings-sign-in-methods-domain-lost"
      />

      <div
        v-else
        class="bg-card-glass-bg min-h-0 flex-1 overflow-hidden max-md:min-h-104 max-md:shrink-0"
      >
        <OTable
          v-if="view === 'people'"
          :frame="false"
          data-test="settings-sign-in-methods-people"
          :data="people"
          :columns="peopleColumns"
          row-key="email"
          pagination="server"
          :current-page="page"
          :page-size="PAGE_SIZE"
          :page-size-options="[PAGE_SIZE]"
          :total-count="listing.data.value?.total ?? 0"
          sorting="none"
          selection="multiple"
          v-model:selected-ids="selected"
          :show-global-filter="false"
          :loading="listing.isFetching.value && !listing.data.value"
          @pagination-change="page = $event.page"
        >
          <template #toolbar>
            <div
              class="flex min-w-0 flex-1 items-center gap-2 max-lg:flex-wrap max-md:contents @max-4xl/page:flex-wrap"
            >
              <OToggleGroup
                :model-value="view"
                class="shrink-0"
                mobile-dropdown
                :aria-label="t('settings.signInMethods.viewLabel')"
                data-test="settings-sign-in-methods-view"
                @update:model-value="setView"
              >
                <OToggleGroupItem
                  value="people"
                  size="sm"
                  data-test="settings-sign-in-methods-view-people"
                >
                  {{ t("settings.signInMethods.viewPeople") }}
                  <span class="text-text-secondary ms-1.5 text-xs tabular-nums">{{
                    raw(formatCount(domain.counts.people, locale))
                  }}</span>
                </OToggleGroupItem>
                <OToggleGroupItem
                  value="refused"
                  size="sm"
                  data-test="settings-sign-in-methods-view-refused"
                >
                  {{ t("settings.signInMethods.viewRefused") }}
                  <span class="text-text-secondary ms-1.5 text-xs tabular-nums">{{
                    raw(formatCount(domain.counts.refused, locale))
                  }}</span>
                </OToggleGroupItem>
              </OToggleGroup>
              <OSearchInput
                v-model="search"
                class="min-w-0 flex-1 max-lg:min-w-40 max-md:min-w-32 @max-4xl/page:min-w-40"
                :debounce="300"
                :placeholder="t('settings.signInMethods.search')"
                data-test="settings-sign-in-methods-search"
              />
              <div class="w-48 shrink-0 max-md:w-auto max-md:min-w-32 max-md:flex-1">
                <OSelect
                  :model-value="filterKey"
                  :options="filterOptions"
                  :aria-label="t('settings.signInMethods.filterLabel')"
                  data-test="settings-sign-in-methods-filter"
                  @update:model-value="selectFilter(String($event ?? 'all'))"
                />
              </div>
            </div>
          </template>
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="listing.dataUpdatedAt.value || null"
              :loading="listing.isFetching.value"
              data-test="settings-sign-in-methods-refresh"
              @click="refresh"
            />
          </template>
          <template #selection-actions>
            <ODropdown side="top" align="start">
              <template #trigger>
                <OButton
                  variant="outline"
                  size="sm"
                  data-test="settings-sign-in-methods-bulk-retire-method"
                >
                  {{ t("settings.signInMethods.bulkRetireMethod") }}
                </OButton>
              </template>
              <ODropdownItem
                v-for="method in selectedMethods"
                :key="method.id"
                variant="destructive"
                :data-test="`settings-sign-in-methods-bulk-retire-${method.id}`"
                @select="askRetireSelected(method)"
              >
                <span>{{ t("settings.signInMethods.retireMethod", { method: method.name }) }}</span>
              </ODropdownItem>
            </ODropdown>
            <OButton
              variant="outline-destructive"
              size="sm"
              data-test="settings-sign-in-methods-bulk-retire-all"
              @click="askRetireAll(selectedPeople)"
            >
              {{ t("settings.signInMethods.bulkRetireAll") }}
            </OButton>
          </template>
          <template #empty>
            <OEmptyState
              size="hero"
              illustration="users"
              variant="neutral"
              :filtered="filtered"
              :title="
                filtered
                  ? undefined
                  : t('settings.signInMethods.nobodyTitle', { domain: domain.domain })
              "
              :description="
                filtered
                  ? undefined
                  : t('settings.signInMethods.nobodyDesc', { domain: domain.domain })
              "
              data-test="settings-sign-in-methods-nobody"
              @action="clearFilters"
            />
          </template>

          <template #cell-actions="{ row }">
            <ODropdown side="bottom" align="end">
              <template #trigger>
                <OButton
                  icon-left="more-vert"
                  variant="ghost"
                  size="icon-xs-sq"
                  :title="t('common.actions')"
                  :data-test="`settings-sign-in-methods-row-more-${row.email}`"
                  @click.stop
                />
              </template>
              <ODropdownItem
                v-for="method in activeMethods(row)"
                :key="`retire-${method.id}`"
                icon-left="block"
                variant="destructive"
                :data-test="`settings-sign-in-methods-retire-${method.id}-${row.email}`"
                @select="askRetireOne(row, method)"
              >
                <span>{{ t("settings.signInMethods.retireMethod", { method: method.name }) }}</span>
              </ODropdownItem>
              <ODropdownItem
                v-for="method in retiredMethods(row)"
                :key="`restore-${method.id}`"
                icon-left="undo"
                :data-test="`settings-sign-in-methods-restore-${method.id}-${row.email}`"
                @select="askRestore(row, [method])"
              >
                <span>{{
                  t("settings.signInMethods.restoreMethodEllipsis", { method: method.name })
                }}</span>
              </ODropdownItem>
              <ODropdownItem
                v-if="row.locked && retiredMethods(row).length === 0"
                icon-left="undo"
                :data-test="`settings-sign-in-methods-allow-again-${row.email}`"
                @select="askAllowAgain(row)"
              >
                <span>{{ t("settings.signInMethods.allowAgainEllipsis") }}</span>
              </ODropdownItem>
              <ODropdownSeparator v-if="row.methods.length > 0" />
              <ODropdownItem
                icon-left="lock"
                variant="destructive"
                :disabled="row.locked && activeMethods(row).length === 0"
                :data-test="`settings-sign-in-methods-retire-all-${row.email}`"
                @select="askRetireAll([row])"
              >
                <span>{{ t("settings.signInMethods.retireAllEllipsis") }}</span>
              </ODropdownItem>
            </ODropdown>
          </template>
          <template #cell-person="{ row }">
            <div class="flex min-w-0 flex-col">
              <div class="flex min-w-0 items-center gap-2">
                <OTruncatedText class="text-text-heading text-sm">{{
                  raw(personName(row))
                }}</OTruncatedText>
                <OBadge
                  v-if="!row.member && !allDomains"
                  variant="default-outline"
                  size="sm"
                  class="shrink-0"
                  :data-test="`settings-sign-in-methods-not-member-${row.email}`"
                >
                  {{ t("settings.signInMethods.notMember") }}
                </OBadge>
              </div>
              <OTruncatedText v-if="row.name" class="text-text-secondary text-xs">{{
                raw(row.email)
              }}</OTruncatedText>
            </div>
          </template>
          <template #cell-methods="{ row }">
            <div class="flex flex-wrap items-center gap-1">
              <OBadge
                v-if="row.password"
                variant="default-outline"
                size="sm"
                :data-test="`settings-sign-in-methods-native-${row.email}`"
              >
                {{ t("settings.signInMethods.nativeChip") }}
              </OBadge>
              <OBadge
                v-for="method in row.methods"
                :key="method.id"
                :variant="method.state === 'active' ? 'primary-outline' : 'default-outline'"
                size="sm"
                :data-test="`settings-sign-in-methods-chip-${row.email}-${method.id}`"
              >
                <OTruncatedText class="max-w-40">
                  <s v-if="method.state === 'retired'">{{ raw(method.name) }}</s>
                  <template v-else>{{ raw(method.name) }}</template>
                </OTruncatedText>
              </OBadge>
              <OBadge
                v-if="row.locked && !row.password"
                variant="default"
                size="sm"
                :data-test="`settings-sign-in-methods-locked-${row.email}`"
              >
                {{ t("settings.signInMethods.cantSignIn") }}
              </OBadge>
              <span v-if="row.methods.length === 0 && !row.password" class="text-text-muted">{{
                dash
              }}</span>
            </div>
          </template>
          <template #cell-since="{ row }">
            <OTimeCell v-if="newestSince(row)" :value="newestSince(row)" unit="us" />
            <span v-else class="text-text-muted">{{ dash }}</span>
          </template>
        </OTable>

        <OTable
          v-else
          :frame="false"
          data-test="settings-sign-in-methods-refused"
          :data="refusedShown"
          :columns="refusedColumns"
          row-key="key"
          pagination="client"
          sorting="none"
          :show-global-filter="false"
          :loading="refused.isPending.value"
          :error="refusedError"
        >
          <template #toolbar>
            <div
              class="flex min-w-0 flex-1 items-center gap-2 max-lg:flex-wrap max-md:contents @max-4xl/page:flex-wrap"
            >
              <OToggleGroup
                :model-value="view"
                class="shrink-0"
                mobile-dropdown
                :aria-label="t('settings.signInMethods.viewLabel')"
                data-test="settings-sign-in-methods-view"
                @update:model-value="setView"
              >
                <OToggleGroupItem
                  value="people"
                  size="sm"
                  data-test="settings-sign-in-methods-view-people"
                >
                  {{ t("settings.signInMethods.viewPeople") }}
                  <span class="text-text-secondary ms-1.5 text-xs tabular-nums">{{
                    raw(formatCount(domain.counts.people, locale))
                  }}</span>
                </OToggleGroupItem>
                <OToggleGroupItem
                  value="refused"
                  size="sm"
                  data-test="settings-sign-in-methods-view-refused"
                >
                  {{ t("settings.signInMethods.viewRefused") }}
                  <span class="text-text-secondary ms-1.5 text-xs tabular-nums">{{
                    raw(formatCount(domain.counts.refused, locale))
                  }}</span>
                </OToggleGroupItem>
              </OToggleGroup>
              <span class="text-text-secondary text-xs">{{
                t("settings.signInMethods.last30Days")
              }}</span>
              <OSearchInput
                v-model="search"
                class="min-w-0 flex-1 max-lg:min-w-40 max-md:min-w-32 @max-4xl/page:min-w-40"
                :debounce="300"
                :placeholder="t('settings.signInMethods.search')"
                data-test="settings-sign-in-methods-refused-search"
              />
            </div>
          </template>
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="refused.dataUpdatedAt.value || null"
              :loading="refused.isFetching.value"
              data-test="settings-sign-in-methods-refused-refresh"
              @click="refresh"
            />
          </template>
          <template #empty>
            <OEmptyState
              v-if="!refused.isPending.value"
              size="inline"
              icon="group"
              variant="neutral"
              :title="t('settings.signInMethods.noRefusedTitle')"
              data-test="settings-sign-in-methods-no-refused"
            />
          </template>
          <template #error="{ message }">
            <OEmptyState preset="load-error" :description="raw(message)" @action="refresh" />
          </template>
          <template v-if="droppedAttempts > 0" #footer-note>
            <span class="text-text-secondary text-xs" data-test="settings-sign-in-methods-dropped">
              {{
                t(
                  "settings.signInMethods.droppedAttempts",
                  {
                    count: formatCount(droppedAttempts, locale),
                    limit: formatCount(REFUSED_CAP, locale),
                  },
                  droppedAttempts,
                )
              }}
            </span>
          </template>

          <template #cell-person="{ row }">
            <div class="flex min-w-0 flex-col">
              <div class="flex min-w-0 items-center gap-2">
                <OTruncatedText class="text-text-heading text-sm">{{
                  raw(personName(row))
                }}</OTruncatedText>
                <OBadge
                  v-if="!row.member && !allDomains"
                  variant="default-outline"
                  size="sm"
                  class="shrink-0"
                >
                  {{ t("settings.signInMethods.notMember") }}
                </OBadge>
              </div>
              <OTruncatedText v-if="row.name" class="text-text-secondary text-xs">{{
                raw(row.email)
              }}</OTruncatedText>
            </div>
          </template>
          <template #cell-tried="{ row }">
            <OBadge variant="primary-outline" size="sm">
              <OTruncatedText class="max-w-40">{{ raw(row.tried.name) }}</OTruncatedText>
            </OBadge>
          </template>
          <template #cell-usual="{ row }">
            <div class="flex flex-wrap items-center gap-1">
              <OBadge
                v-if="row.password"
                variant="default-outline"
                size="sm"
                :data-test="`settings-sign-in-methods-native-${row.key}`"
              >
                {{ t("settings.signInMethods.nativeChip") }}
              </OBadge>
              <OBadge
                v-for="method in row.usual"
                :key="method.id"
                :variant="method.state === 'active' ? 'primary-outline' : 'default-outline'"
                size="sm"
              >
                <OTruncatedText class="max-w-40">
                  <s v-if="method.state === 'retired'">{{ raw(method.name) }}</s>
                  <template v-else>{{ raw(method.name) }}</template>
                </OTruncatedText>
              </OBadge>
              <span v-if="row.usual.length === 0 && !row.password" class="text-text-muted">{{
                dash
              }}</span>
            </div>
          </template>
          <template #cell-why="{ row }">
            <div v-if="shownFix(row) === 'email_link'" class="flex min-w-0 flex-col">
              <OTruncatedText class="text-text-secondary text-sm">{{
                whyText(row)
              }}</OTruncatedText>
              <OTruncatedText class="text-text-secondary text-xs">{{
                fixText(row)
              }}</OTruncatedText>
            </div>
            <span v-else class="text-text-secondary text-sm">{{ whyText(row) }}</span>
          </template>
          <template #cell-attempts="{ row }">
            <span class="text-text-secondary flex items-center gap-1 text-sm tabular-nums">
              {{ raw(row.attempts) }}<span aria-hidden="true">{{ dot }}</span>
              <OTimeCell :value="row.last_at" unit="us" />
            </span>
          </template>
          <template #cell-fix="{ row }">
            <OButton
              v-if="['restore', 'allow', 'allow_again'].includes(shownFix(row))"
              variant="outline"
              size="sm"
              :data-test="`settings-sign-in-methods-fix-${row.key}`"
              @click="fixRefused(row)"
            >
              {{ fixText(row) }}
            </OButton>
            <OButton
              v-else-if="shownFix(row) === 'email_link'"
              variant="ghost"
              size="sm"
              :data-test="`settings-sign-in-methods-fix-${row.key}`"
              @click="fixRefused(row)"
            >
              {{ t("settings.signInMethods.fix.allow") }}
            </OButton>
            <span v-else class="text-text-secondary text-sm">{{ fixText(row) }}</span>
          </template>
        </OTable>
      </div>
    </template>

    <ODialog
      :open="pending !== null"
      size="sm"
      :title="dialog.title"
      :secondary-button-label="t('common.cancel')"
      :primary-button-label="dialog.confirm"
      :primary-button-variant="dialog.destructive ? 'destructive' : 'primary'"
      :primary-button-disabled="dialog.disabled"
      :primary-button-loading="busy"
      primary-button-data-test="settings-sign-in-methods-dialog-confirm"
      data-test="settings-sign-in-methods-dialog"
      @update:open="!$event && closeDialog()"
      @click:secondary="closeDialog"
      @click:primary="confirmDialog"
    >
      <div class="flex flex-col gap-3 text-sm">
        <OBanner
          v-if="dialog.info"
          variant="info"
          icon="info"
          dense
          data-test="settings-sign-in-methods-dialog-info"
        >
          {{ dialog.info }}
        </OBanner>
        <template v-if="pending?.kind === 'setMethod'">
          <OSelect
            v-model="chosenMethod"
            :options="setMethodOptions"
            :aria-label="t('settings.signInMethods.setMethodLabel')"
            data-test="settings-sign-in-methods-dialog-method"
          />
          <span class="text-text-secondary text-xs">{{
            t("settings.signInMethods.setMethodHelp", { org: orgLabel })
          }}</span>
        </template>
        <template v-if="pending?.kind === 'restore' && pending.choices.length > 1">
          <OSelect
            v-model="chosenMethod"
            :options="pending.choices.map((m) => ({ label: raw(m.name), value: m.id }))"
            :aria-label="t('settings.signInMethods.restorePickLabel')"
            data-test="settings-sign-in-methods-dialog-restore-pick"
          />
        </template>
        <p v-for="(line, index) in dialog.body" :key="index">{{ line }}</p>
        <OBanner
          v-if="dialog.note"
          :variant="dialog.noteWarn ? 'warning' : 'info'"
          :icon="dialog.noteWarn ? 'warning' : 'info'"
          dense
          data-test="settings-sign-in-methods-dialog-note"
        >
          {{ dialog.note }}
        </OBanner>
        <span v-if="dialog.footnote" class="text-text-secondary text-xs">{{
          dialog.footnote
        }}</span>
        <OCheckbox
          v-if="pending?.kind === 'retireAll' && removableCount > 0"
          v-model="alsoRemove"
          :label="dialog.removeLabel"
          data-test="settings-sign-in-methods-dialog-remove"
        />
      </div>
    </ODialog>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import type { EmptyStateAction } from "@/lib/core/EmptyState/presets";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import { relativeTimeText } from "@/lib/core/Table/cells/relativeTime";
import { forbiddenState } from "@/utils/featureGate";
import { orgSettingsQuery, updateOrgSettingsMutation } from "@/services/organizations.queries";
import analytics from "@/services/product_analytics";
import type {
  MethodCount,
  NamedMethod,
  PersonMethod,
  RefusedSignIn,
  SignInPerson,
} from "@/services/signInMethods";
import {
  allowRefusedSignInMutation,
  allowSignInAgainMutation,
  refusedSignInsQuery,
  restoreSignInMethodMutation,
  retireSignInMethodsMutation,
  signInMethodsQuery,
} from "@/services/signInMethods.queries";
import { signInMethodsKeys } from "@/services/signInMethods.querykeys";
import usersService from "@/services/users";
import {
  activeMethods,
  busiestDomain,
  domainTiles,
  formatCount,
  filterFor,
  nameList,
  passwordKept,
  REFUSED_CAP,
  personName,
  retiredMethods,
  shownFix,
} from "./signInMethodsView";

type Pending =
  | { kind: "setMethod" }
  | { kind: "retireDomain"; method: MethodCount; onlyNames: string[] }
  | { kind: "retireOne"; person: SignInPerson; method: PersonMethod }
  | { kind: "retireAll"; people: SignInPerson[] }
  | { kind: "retireSelected"; people: SignInPerson[]; method: NamedMethod }
  | { kind: "restore"; person: { email: string; name: string | null }; choices: NamedMethod[] }
  | { kind: "allowAgain"; person: { email: string; name: string | null } }
  | { kind: "allow"; row: RefusedSignIn };

interface DialogCopy {
  title: I18nText;
  /** A neutral line above the body. */
  info?: I18nText;
  body: I18nText[];
  note?: I18nText;
  noteWarn?: boolean;
  confirm: I18nText;
  destructive: boolean;
  disabled?: boolean;
  removeLabel?: I18nText;
  /** A small line under everything else. */
  footnote?: I18nText;
}

const PAGE_SIZE = 50;

const props = defineProps<{
  orgId: string;
  /** Cloud only: the domain's method is an org setting there. */
  canSetMethod?: boolean;
  /** Self-hosted: the caller speaks for every domain, so none needs verifying. */
  everyDomain?: boolean;
}>();

const emit = defineEmits<{
  (_e: "go-to-linked"): void;
}>();

const { t, locale } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const store = useStore();
const queryClient = useQueryClient();

const dash = raw("—");
const dot = raw("·");
const LINK_ACTIONS: EmptyStateAction[] = [
  {
    id: "go-to-linked",
    icon: "link",
    titleKey: "settings.orgDomainMapping.goToLinked",
    descriptionKey: "settings.signInMethods.linkDomainDesc",
  },
];

// A deep link searching one email opens that email's domain.
const linkedDomain = () =>
  (route.query.domain as string) || String(route.query.q ?? "").split("@")[1] || null;
const selectedDomain = ref<string | null>(linkedDomain());
const view = ref<"people" | "refused">(route.query.view === "refused" ? "refused" : "people");
const search = ref((route.query.q as string) || "");
// The page is kept alive, so a later deep link must update the search it opened with.
watch(
  () => [route.query.q, route.query.view],
  ([q, next]) => {
    if (typeof q !== "string" || !q) return;
    search.value = q;
    selectedDomain.value = linkedDomain();
    if (next === "refused") view.value = "refused";
    revealPending.value = true;
  },
);
const filterKey = ref("all");
const tileKey = ref<string | null>(null);
const page = ref(1);
const selected = ref<string[]>([]);

const listParams = computed(() => ({
  domain: selectedDomain.value ?? undefined,
  q: search.value.trim() || undefined,
  ...filterFor(tileKey.value ?? filterKey.value),
  cursor: (page.value - 1) * PAGE_SIZE,
  limit: PAGE_SIZE,
}));

const listing = useQuery(() => ({
  ...signInMethodsQuery(props.orgId, listParams.value),
  placeholderData: keepPreviousData,
}));
const sectionRef = ref<HTMLElement | null>(null);
// Other SSO settings sit above this section, so a deep link scrolls it into view once its list loads.
const revealPending = ref(!!route.query.q);
watch(
  () => [revealPending.value, listing.data.value] as const,
  ([pending, data]) => {
    if (!pending || !data) return;
    revealPending.value = false;
    nextTick(() => sectionRef.value?.scrollIntoView?.({ block: "start" }));
  },
  { immediate: true },
);
const refused = useQuery(() => ({
  ...refusedSignInsQuery(props.orgId, selectedDomain.value),
  enabled: view.value === "refused" && !!selectedDomain.value,
}));
// The counters come from the summary, so a summary read that began before a list read finished
// is read again; one still in flight is read again once it settles.
let summaryStartedAt = 0;
watch(
  () => listing.isFetching.value,
  (fetching, was) => {
    if (fetching) summaryStartedAt = Date.now();
    else if (was && refused.dataUpdatedAt.value >= summaryStartedAt) listing.refetch();
  },
  { immediate: true, flush: "sync" },
);
watch(
  () => refused.dataUpdatedAt.value,
  (at) => {
    if (!listing.isFetching.value && at > listing.dataUpdatedAt.value) listing.refetch();
  },
);
const settings = useQuery(() => ({
  ...orgSettingsQuery(props.orgId),
  enabled: !!props.canSetMethod,
}));
const retire = useMutation(() => retireSignInMethodsMutation(props.orgId));
const restore = useMutation(() => restoreSignInMethodMutation(props.orgId));
const allow = useMutation(() => allowRefusedSignInMutation(props.orgId));
const allowAgain = useMutation(() => allowSignInAgainMutation(props.orgId));
const updateSettings = useMutation(() => updateOrgSettingsMutation(props.orgId));
// The write replaces every domain's bound method, so it waits for settings it can build on.
const settingsReady = computed(() => settings.isSuccess.value && !!settings.data.value);

const forbidden = computed(() =>
  listing.error.value ? forbiddenState(listing.error.value) : false,
);
const domains = computed(() => listing.data.value?.domains ?? []);
// Root's own domain can list no user, so a page with nothing picked opens on the busiest domain.
watch(domains, (list) => {
  const busiest = busiestDomain(list);
  if (!selectedDomain.value && busiest && busiest !== list[0])
    selectedDomain.value = busiest.domain;
});
const allDomains = computed(() => !!props.everyDomain);
const domain = computed(
  () => domains.value.find((d) => d.domain === selectedDomain.value) ?? domains.value[0] ?? null,
);
const domainLost = computed(() => domain.value?.state !== "verified");
const people = computed(() => listing.data.value?.people ?? []);
const refusedRows = computed(() => refused.data.value?.rows ?? []);
const refusedShown = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return refusedRows.value;
  return refusedRows.value.filter(
    (r) => r.email.toLowerCase().includes(q) || !!r.name?.toLowerCase().includes(q),
  );
});
// One notice for the tab while emailed links can't confirm a failed SSO sign-in.
const emailNotice = computed<I18nText | null>(() => {
  const data = listing.data.value;
  if (!data) return null;
  switch (data.email_link_issue) {
    case "off":
      return t("settings.signInMethods.emailOffNotice");
    case "not_loaded":
      return t("settings.signInMethods.emailNotLoadedNotice");
    case "failing":
      return data.email_link_failed_at
        ? t("settings.signInMethods.emailFailingNotice", {
            time: relativeTimeText(data.email_link_failed_at / 1000, Date.now()),
          })
        : t("settings.signInMethods.emailNotLoadedNotice");
    default:
      return null;
  }
});
// Until a method is bound, a mapped domain joins new users through any SSO option that auto-joins.
const unboundNotice = computed<I18nText | null>(() => {
  const d = domain.value;
  if (!props.canSetMethod || !d || domainLost.value || d.domain_method) return null;
  const mappings: { domain: string }[] = settings.data.value?.data?.domain_org_mappings ?? [];
  const mapped = mappings.some((m) => m.domain.toLowerCase() === d.domain.toLowerCase());
  return mapped ? t("settings.signInMethods.unboundNotice", { domain: d.domain }) : null;
});
// One notice beside Domain at a time, the one to act on first.
const slotNotice = computed<{ kind: "unbound" | "email"; text: I18nText } | null>(() => {
  if (unboundNotice.value) return { kind: "unbound", text: unboundNotice.value };
  if (emailNotice.value) return { kind: "email", text: emailNotice.value };
  return null;
});
const droppedAttempts = computed(() => refused.data.value?.dropped_attempts ?? 0);
const refusedError = computed(() => {
  const err: any = refused.error.value;
  return err ? err?.response?.data?.message || err?.message || t("common.error") : null;
});
const orgLabel = computed(() => store.state.selectedOrganization?.label || props.orgId);
const filtered = computed(
  () => !!search.value.trim() || filterKey.value !== "all" || !!tileKey.value,
);

watch(domains, (list) => {
  if (list.length > 0 && !list.some((d) => d.domain === selectedDomain.value)) {
    selectedDomain.value = list.find((d) => d.state === "verified")?.domain ?? list[0].domain;
  }
});
watch([selectedDomain, search, filterKey, tileKey], () => {
  page.value = 1;
  selected.value = [];
});
// Actions read the picks on the shown page only, so picks never span pages.
watch(page, () => {
  selected.value = [];
});

const verifiedVia = computed<I18nText | null>(() => {
  const via = domain.value?.verified_via;
  if (domainLost.value) return t("settings.signInMethods.notVerifiedAnymore");
  if (via === "dns") return t("settings.signInMethods.verifiedByDns");
  if (via === "openobserve") return t("settings.signInMethods.linkedByOpenObserve");
  return null;
});

const domainOptions = computed<SelectOption[]>(() =>
  domains.value.map((d) => ({
    label: t(
      "settings.signInMethods.domainOption",
      { domain: d.domain, people: formatCount(d.counts.people, locale.value) },
      d.counts.people,
    ),
    value: d.domain,
  })),
);

const tiles = computed(() => (domain.value ? domainTiles(t, domain.value, locale.value) : []));

const filterOptions = computed<SelectOption[]>(() => [
  { label: t("settings.signInMethods.filterAll"), value: "all" },
  ...(domain.value?.counts.by_method ?? []).map((m) => ({
    label: raw(m.name),
    value: `method:${m.id}`,
  })),
  { label: t("settings.signInMethods.tile.noMethod"), value: "none" },
  { label: t("settings.signInMethods.filterRetired"), value: "retired" },
]);

const retirableForDomain = computed(() =>
  (domain.value?.counts.by_method ?? []).filter((m) => m.people > 0),
);

const selectedPeople = computed(() => people.value.filter((p) => selected.value.includes(p.email)));
const selectedMethods = computed(() => {
  const found = new Map<string, NamedMethod>();
  for (const person of selectedPeople.value) {
    for (const m of activeMethods(person)) found.set(m.id, m);
  }
  return [...found.values()];
});

const newestSince = (person: SignInPerson) =>
  person.methods.reduce<number | null>(
    (max, m) => (max === null || m.since > max ? m.since : max),
    null,
  );

const peopleColumns: OTableColumnDef<SignInPerson>[] = [
  {
    id: "person",
    header: t("settings.signInMethods.colPerson"),
    accessorFn: (row) => personName(row),
    size: 320,
    meta: { isName: true, flex: true },
  },
  {
    id: "methods",
    header: t("settings.signInMethods.colMethods"),
    accessorFn: (row) => row.methods.map((m) => m.name).join(", "),
    size: 320,
  },
  {
    id: "since",
    header: t("settings.signInMethods.colSince"),
    accessorFn: (row) => newestSince(row),
    size: 160,
  },
  {
    id: "actions",
    header: t("common.actions"),
    isAction: true,
    pinned: "right",
    meta: { align: "center", actionCount: 1 },
  },
];

const refusedColumns: OTableColumnDef<RefusedSignIn>[] = [
  {
    id: "person",
    header: t("settings.signInMethods.colPerson"),
    accessorFn: (row) => personName(row),
    size: 260,
    meta: { isName: true, flex: true },
  },
  {
    id: "tried",
    header: t("settings.signInMethods.colTried"),
    accessorFn: (r) => r.tried.name,
    size: 120,
  },
  {
    id: "usual",
    header: t("settings.signInMethods.colUsual"),
    accessorFn: (r) => r.usual.map((m) => m.name).join(", "),
    size: 200,
  },
  { id: "why", header: t("settings.signInMethods.colWhy"), accessorFn: (r) => r.reason, size: 240 },
  {
    id: "attempts",
    header: t("settings.signInMethods.colAttempts"),
    accessorFn: (r) => r.last_at,
    size: 160,
  },
  { id: "fix", header: t("settings.signInMethods.colFix"), accessorFn: (r) => r.fix, size: 220 },
];

const whyText = (row: RefusedSignIn): I18nText => {
  const method = domain.value?.domain_method?.name ?? "";
  switch (row.reason) {
    case "domain_method":
      return t("settings.signInMethods.why.domainMethod", {
        domain: domain.value?.domain ?? "",
        method,
      });
    case "retired_method":
      return t("settings.signInMethods.why.retiredMethod", {
        method: row.tried.name,
        name: personName(row),
      });
    case "all_retired":
      return t("settings.signInMethods.why.allRetired");
    case "native_user":
      return t("settings.signInMethods.why.nativeUser");
    case "root_user":
      return t("settings.signInMethods.why.rootUser");
    default:
      return t("settings.signInMethods.why.otherMethod");
  }
};

const fixText = (row: RefusedSignIn): I18nText => {
  switch (shownFix(row)) {
    case "use_domain_method":
      return t("settings.signInMethods.fix.useDomainMethod", {
        method: domain.value?.domain_method?.name ?? "",
      });
    case "email_link":
      return t("settings.signInMethods.fix.emailed", {
        time: relativeTimeText((row.link_sent_at ?? 0) / 1000, Date.now()),
      });
    case "not_allowed":
      return t("settings.signInMethods.fix.cantAllow");
    case "allow_again":
      return t("settings.signInMethods.fix.allowAgain");
    case "restore":
      return row.reason === "all_retired"
        ? t("settings.signInMethods.fix.restoreAny")
        : t("settings.signInMethods.fix.restore", { method: row.tried.name });
    default:
      return t("settings.signInMethods.fix.allow");
  }
};

function selectDomain(next: string) {
  selectedDomain.value = next;
  tileKey.value = null;
}

function selectTile(key: string) {
  if (key === "refused") {
    setView("refused");
    return;
  }
  tileKey.value = tileKey.value === key ? null : key;
  filterKey.value = "all";
  view.value = "people";
}

function selectFilter(key: string) {
  filterKey.value = key;
  tileKey.value = null;
}

function setView(next: unknown) {
  view.value = next === "refused" ? "refused" : "people";
  router.replace({ query: { ...route.query, view: view.value } });
}

function clearFilters() {
  search.value = "";
  filterKey.value = "all";
  tileKey.value = null;
}

// A user refresh forces every read on the tab; in the refused view the summary follows the list.
function refresh() {
  if (view.value === "refused") refused.refetch();
  else listing.refetch();
  if (props.canSetMethod) settings.refetch();
}

const pending = ref<Pending | null>(null);
const busy = ref(false);
const alsoRemove = ref(true);
const chosenMethod = ref<string | null>(null);

const setMethodOptions = computed<SelectOption[]>(() =>
  (listing.data.value?.methods ?? []).map((m) => ({ label: raw(m.name), value: m.id })),
);

const removable = computed(() =>
  pending.value?.kind === "retireAll" && !allDomains.value
    ? pending.value.people.filter((p) => p.member)
    : [],
);
const removableCount = computed(() => removable.value.length);

function openSetMethod() {
  chosenMethod.value = domain.value?.domain_method?.id ?? null;
  pending.value = { kind: "setMethod" };
}

async function askRetireDomain(method: MethodCount) {
  let onlyNames: string[] = [];
  if (method.only > 0 && domain.value) {
    const params = { domain: domain.value.domain, method: method.id, state: "only", limit: 3 };
    try {
      const found = await queryClient.fetchQuery(signInMethodsQuery(props.orgId, params));
      onlyNames = found.people.map(personName);
    } catch (err) {
      toast({ variant: "error", message: errorMessage(err) || t("settings.signInMethods.failed") });
      return;
    }
  }
  pending.value = { kind: "retireDomain", method, onlyNames };
}

function askRetireOne(person: SignInPerson, method: PersonMethod) {
  pending.value = { kind: "retireOne", person, method };
}

function askRetireAll(list: SignInPerson[]) {
  alsoRemove.value = true;
  pending.value = { kind: "retireAll", people: list };
}

function askRetireSelected(method: NamedMethod) {
  pending.value = { kind: "retireSelected", people: selectedPeople.value, method };
}

function askRestore(person: { email: string; name: string | null }, choices: NamedMethod[]) {
  chosenMethod.value = choices[0]?.id ?? null;
  pending.value = { kind: "restore", person, choices };
}

function askAllowAgain(person: { email: string; name: string | null }) {
  pending.value = { kind: "allowAgain", person };
}

function fixRefused(row: RefusedSignIn) {
  if (row.fix === "allow" || row.fix === "email_link") {
    pending.value = { kind: "allow", row };
    return;
  }
  if (row.fix === "allow_again") {
    askAllowAgain(row);
    return;
  }
  const retired = row.usual.filter((m) => m.state === "retired");
  const tried = retired.find((m) => m.id === row.tried.id);
  askRestore(row, tried ? [tried] : retired);
}

function closeDialog() {
  if (!busy.value) pending.value = null;
}

const dialog = computed<DialogCopy>(() => dialogCopy(pending.value));

// A revoke ends the method in every org the user belongs to; the count never names them.
function retireAllBody(person: SignInPerson, who: string, methods: string[]): I18nText {
  const others = person.other_orgs;
  if (methods.length === 0) {
    return others > 0
      ? t("settings.signInMethods.retireAllBodyNoneOthers", { name: who, count: others }, others)
      : t("settings.signInMethods.retireAllBodyNone", { name: who });
  }
  const listed = nameList(t, methods, methods.length, locale.value);
  return others > 0
    ? t(
        "settings.signInMethods.retireAllBodyOthers",
        { name: who, methods: listed, count: others },
        others,
      )
    : t("settings.signInMethods.retireAllBody", { name: who, methods: listed });
}

// Of several users, only how many belong to other orgs is said, never which.
function inOtherOrgs(people: SignInPerson[]): number {
  return people.filter((person) => person.other_orgs > 0).length;
}

function retireAllSsoBody(person: SignInPerson, who: string): I18nText {
  const others = person.other_orgs;
  return others > 0
    ? t("settings.signInMethods.retireAllBodySsoOthers", { name: who, count: others }, others)
    : t("settings.signInMethods.retireAllBodySso", { name: who });
}

function dialogCopy(p: Pending | null): DialogCopy {
  const d = domain.value;
  const name = d?.domain ?? "";
  const bound = d?.domain_method ?? null;
  const empty: DialogCopy = { title: raw(""), body: [], confirm: raw(""), destructive: false };
  if (!p || !d) return empty;
  switch (p.kind) {
    case "setMethod": {
      const chosen = setMethodOptions.value.find((o) => o.value === chosenMethod.value);
      const method = String(chosen?.label ?? "");
      return {
        title: t("settings.signInMethods.setTitle", { domain: name }),
        body: chosen ? [t("settings.signInMethods.setBody", { domain: name, method })] : [],
        note: t("settings.signInMethods.setNote"),
        confirm: chosen
          ? t("settings.signInMethods.setConfirm", { domain: name, method })
          : t("settings.signInMethods.setMethod"),
        destructive: false,
        disabled: !chosen || chosen.value === bound?.id,
      };
    }
    case "retireDomain": {
      const { method } = p;
      const others = method.people - method.only;
      const body: I18nText[] = [
        t(
          "settings.signInMethods.retireDomainBody",
          { count: method.people, method: method.name },
          method.people,
        ),
      ];
      if (others > 0 && bound && bound.id !== method.id) {
        body.push(
          t(
            "settings.signInMethods.retireDomainAlso",
            { count: others, method: bound.name },
            others,
          ),
        );
      }
      if (method.only > 0) {
        const names = nameList(t, p.onlyNames, method.only, locale.value);
        body.push(
          bound && bound.id !== method.id
            ? t(
                "settings.signInMethods.retireDomainOnlyBound",
                { count: method.only, method: method.name, names, bound: bound.name, domain: name },
                method.only,
              )
            : t(
                "settings.signInMethods.retireDomainOnlyNone",
                { count: method.only, method: method.name, names },
                method.only,
              ),
        );
      }
      return {
        title: t("settings.signInMethods.retireDomainTitle", { method: method.name, domain: name }),
        body,
        confirm: t(
          "settings.signInMethods.retireDomainConfirm",
          { method: method.name, count: method.people },
          method.people,
        ),
        destructive: true,
      };
    }
    case "retireOne": {
      const who = personName(p.person);
      const only = activeMethods(p.person).length === 1;
      let note: I18nText | undefined;
      if (only) {
        note =
          bound && bound.id !== p.method.id
            ? t("settings.signInMethods.retireOneOnlyBound", {
                method: p.method.name,
                name: who,
                bound: bound.name,
                domain: name,
              })
            : t("settings.signInMethods.retireOneOnlyNone", { method: p.method.name, name: who });
      }
      return {
        title: t("settings.signInMethods.retireOneTitle", { method: p.method.name, name: who }),
        body: [
          p.person.other_orgs > 0
            ? t(
                "settings.signInMethods.retireOneBodyOthers",
                { method: p.method.name, name: who, count: p.person.other_orgs },
                p.person.other_orgs,
              )
            : t("settings.signInMethods.retireOneBody", { method: p.method.name, name: who }),
        ],
        note,
        noteWarn: only && !(bound && bound.id !== p.method.id),
        confirm: t("settings.signInMethods.retireMethodConfirm", { method: p.method.name }),
        destructive: true,
      };
    }
    case "retireAll": {
      const count = p.people.reduce((sum, person) => sum + activeMethods(person).length, 0);
      if (p.people.length === 1) {
        const [person] = p.people;
        const who = personName(person);
        const methods = activeMethods(person).map((m) => m.name);
        const kept = passwordKept(t, [person], locale.value);
        return {
          title: kept
            ? t("settings.signInMethods.retireAllTitleSso", { name: who })
            : t("settings.signInMethods.retireAllTitle", { name: who }),
          body: kept
            ? [retireAllSsoBody(person, who), kept]
            : [retireAllBody(person, who, methods)],
          confirm: t("settings.signInMethods.retireAllConfirm", { count }, count),
          destructive: true,
          removeLabel: t("settings.signInMethods.alsoRemove", { name: who, org: orgLabel.value }),
        };
      }
      const names = nameList(t, p.people.map(personName), p.people.length, locale.value);
      const kept = passwordKept(t, p.people, locale.value);
      const others = inOtherOrgs(p.people);
      let body: I18nText;
      if (others > 0 && kept) {
        body = t("settings.signInMethods.retireAllBulkBodySsoOthers", { count: others }, others);
      } else if (others > 0) {
        body = t("settings.signInMethods.retireAllBulkBodyOthers", { count: others }, others);
      } else if (kept) {
        body = t("settings.signInMethods.retireAllBulkBodySso", { names });
      } else {
        body = t("settings.signInMethods.retireAllBulkBody", { names });
      }
      return {
        title: t(
          kept
            ? "settings.signInMethods.retireAllBulkTitleSso"
            : "settings.signInMethods.retireAllBulkTitle",
          { count: p.people.length },
          p.people.length,
        ),
        body: kept ? [body, kept] : [body],
        confirm: t(
          "settings.signInMethods.retireAllBulkConfirm",
          { count: p.people.length },
          p.people.length,
        ),
        destructive: true,
        removeLabel: t(
          "settings.signInMethods.alsoRemoveBulk",
          { count: removableCount.value, org: orgLabel.value },
          removableCount.value,
        ),
      };
    }
    case "retireSelected": {
      const holders = p.people.filter((person) =>
        activeMethods(person).some((m) => m.id === p.method.id),
      );
      const names = nameList(t, holders.map(personName), holders.length, locale.value);
      const others = inOtherOrgs(holders);
      const method = p.method.name;
      return {
        title: t(
          "settings.signInMethods.retireSelectedTitle",
          { method: p.method.name, count: holders.length },
          holders.length,
        ),
        body: [
          others > 0
            ? t(
                "settings.signInMethods.retireSelectedBodyOthers",
                { method, count: others },
                others,
              )
            : t("settings.signInMethods.retireSelectedBody", { method, names }),
        ],
        confirm: t(
          "settings.signInMethods.retireDomainConfirm",
          { method: p.method.name, count: holders.length },
          holders.length,
        ),
        destructive: true,
      };
    }
    case "restore": {
      const who = personName(p.person);
      const chosen = p.choices.find((m) => m.id === chosenMethod.value) ?? p.choices[0];
      const method = chosen?.name ?? "";
      const foreign = bound && chosen && bound.id !== chosen.id;
      return {
        title: t("settings.signInMethods.restoreTitle", { method, name: who }),
        body: [t("settings.signInMethods.restoreBody", { method, name: who })],
        note: foreign
          ? t("settings.signInMethods.restoreNote", {
              method,
              domain: name,
              bound: bound.name,
              name: who,
            })
          : undefined,
        noteWarn: !!foreign,
        confirm: t("settings.signInMethods.fix.restore", { method }),
        destructive: false,
        disabled: !chosen,
      };
    }
    case "allowAgain": {
      const who = personName(p.person);
      return {
        title: t("settings.signInMethods.allowAgainTitle", { name: who }),
        body: [
          bound
            ? t("settings.signInMethods.allowAgainBodyBound", {
                name: who,
                domain: name,
                method: bound.name,
              })
            : t("settings.signInMethods.allowAgainBody", { name: who }),
        ],
        confirm: t("settings.signInMethods.fix.allowAgain"),
        destructive: false,
      };
    }
    case "allow": {
      const { row } = p;
      const who = personName(row);
      const method = row.tried.name;
      const body = [
        row.name
          ? t("settings.signInMethods.allowBody", { method, name: who, email: row.email })
          : t("settings.signInMethods.allowBodyEmail", { method, email: row.email }),
      ];
      if (row.password) body.push(t("settings.signInMethods.allowKeepsPassword", { method }));
      return {
        title: t("settings.signInMethods.allowTitle", { method, name: who }),
        info:
          shownFix(row) === "email_link" && row.link_sent_at != null
            ? t("settings.signInMethods.allowEmailedNote", {
                name: who,
                time: relativeTimeText(row.link_sent_at / 1000, Date.now()),
              })
            : undefined,
        body,
        note: t("settings.signInMethods.allowNote", { method, name: who, email: row.email }),
        noteWarn: true,
        footnote: t("settings.signInMethods.allowAudited"),
        confirm: t("settings.signInMethods.allowConfirm", { method }),
        destructive: false,
      };
    }
  }
}

const errorMessage = (err: any) => raw(err?.response?.data?.message || err?.message);

async function confirmDialog() {
  const p = pending.value;
  const d = domain.value;
  if (!p || !d || busy.value) return;
  busy.value = true;
  try {
    const message = await runAction(p, d.domain);
    toast({ variant: "success", message });
    pending.value = null;
    selected.value = [];
  } catch (err) {
    toast({ variant: "error", message: errorMessage(err) || t("settings.signInMethods.failed") });
  } finally {
    busy.value = false;
  }
}

async function runAction(p: Pending, domainName: string): Promise<I18nText> {
  switch (p.kind) {
    case "setMethod":
      return saveDomainMethod(domainName);
    case "retireDomain": {
      const out = await retire.mutateAsync({ domain: domainName, method: p.method.id, all: true });
      analytics.track("sign_in_method_retired", { scope: "domain", people: out.people });
      return t(
        "settings.signInMethods.retiredDomain",
        { method: p.method.name, count: out.people, domain: domainName },
        out.people,
      );
    }
    case "retireOne": {
      await retire.mutateAsync({
        domain: domainName,
        method: p.method.id,
        emails: [p.person.email],
      });
      analytics.track("sign_in_method_retired", { scope: "person", people: 1 });
      return t("settings.signInMethods.retiredOne", {
        method: p.method.name,
        name: personName(p.person),
      });
    }
    case "retireSelected": {
      const emails = p.people.map((person) => person.email);
      const out = await retire.mutateAsync({ domain: domainName, method: p.method.id, emails });
      analytics.track("sign_in_method_retired", { scope: "selection", people: out.people });
      return t(
        "settings.signInMethods.retiredSelected",
        { method: p.method.name, count: out.people },
        out.people,
      );
    }
    case "retireAll":
      return retireEverything(p.people, domainName);
    case "restore": {
      const method = p.choices.find((m) => m.id === chosenMethod.value) ?? p.choices[0];
      await restore.mutateAsync({ email: p.person.email, method: method.id });
      analytics.track("sign_in_method_restored");
      return t("settings.signInMethods.restored", {
        method: method.name,
        name: personName(p.person),
      });
    }
    case "allowAgain":
      await allowAgain.mutateAsync(p.person.email);
      analytics.track("sign_in_allowed_again");
      return t("settings.signInMethods.allowedAgain", { name: personName(p.person) });
    case "allow":
      await allow.mutateAsync(p.row.key);
      analytics.track("refused_sign_in_allowed");
      return t("settings.signInMethods.allowed", {
        method: p.row.tried.name,
        name: personName(p.row),
      });
  }
}

async function retireEverything(list: SignInPerson[], domainName: string): Promise<I18nText> {
  const emails = list.map((person) => person.email);
  await retire.mutateAsync({ domain: domainName, emails });
  analytics.track("sign_in_method_retired", { scope: "all", people: list.length });
  const remove = alsoRemove.value ? removable.value : [];
  const failed: string[] = [];
  for (const person of remove) {
    try {
      await usersService.delete(props.orgId, person.email);
    } catch {
      failed.push(personName(person));
    }
  }
  if (remove.length > 0)
    await queryClient.invalidateQueries({ queryKey: signInMethodsKeys.all(props.orgId) });
  if (failed.length > 0) {
    toast({
      variant: "error",
      message: t("settings.signInMethods.removeFailed", {
        names: nameList(t, failed, failed.length, locale.value),
        org: orgLabel.value,
      }),
    });
  }
  const removed = remove.length - failed.length;
  const native = list.some((person) => person.password);
  if (list.length === 1) {
    const params = { name: personName(list[0]), org: orgLabel.value };
    if (removed > 0)
      return native
        ? t("settings.signInMethods.retiredAllSsoRemoved", params)
        : t("settings.signInMethods.retiredAllRemoved", params);
    return native
      ? t("settings.signInMethods.retiredAllSso", params)
      : t("settings.signInMethods.retiredAll", params);
  }
  return native
    ? t("settings.signInMethods.retiredAllBulkSso", { count: list.length }, list.length)
    : t("settings.signInMethods.retiredAllBulk", { count: list.length }, list.length);
}

async function saveDomainMethod(domainName: string): Promise<I18nText> {
  // Read fresh: a cached copy would drop a domain another admin bound since.
  const fresh = await queryClient.fetchQuery({ ...orgSettingsQuery(props.orgId), staleTime: 0 });
  if (!fresh?.data) throw new Error();
  const current: { domain: string; connector_id: string }[] =
    fresh.data.sso_domain_connectors ?? [];
  const id = chosenMethod.value as string;
  const next = [
    ...current.filter((c) => c.domain.toLowerCase() !== domainName),
    { domain: domainName, connector_id: id },
  ];
  await updateSettings.mutateAsync({ sso_domain_connectors: next });
  await queryClient.invalidateQueries({ queryKey: signInMethodsKeys.all(props.orgId) });
  analytics.track("sign_in_domain_method_set");
  const method = setMethodOptions.value.find((o) => o.value === id)?.label ?? raw(id);
  return t("settings.signInMethods.domainMethodSaved", { domain: domainName, method });
}
</script>
