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
<!-- TODO: remove the store.state.theme based styling on this page; theming is centralised in app.scss -->
<template>
  <OPageLayout
    class="quota-page text-left"
    :class="isDark ? 'dark-theme-page' : 'light-theme-page'"
    :title="t('quota.header')"
    title-data-test="user-title-text"
    :subtitle="t('iam.quotaPage.subtitle')"
    icon="speed"
    bleed
  >
    <div :style="{ marginTop: 0 }" class="app-table-container flex min-h-0 flex-1 flex-col">
      <div class="bg-card-glass-bg mt-2.5 mb-2.5 @max-4xl/page:my-0">
        <div
          class="px-3 py-2 @max-4xl/page:flex @max-4xl/page:flex-wrap @max-4xl/page:items-center @max-4xl/page:gap-2"
        >
          <div class="mb-2 flex w-full items-center justify-between @max-4xl/page:contents">
            <div class="flex items-center @max-4xl/page:contents">
              <div
                class="contents @max-4xl/page:block @max-4xl/page:min-w-0 @max-4xl/page:flex-1 @max-4xl/page:basis-48"
              >
                <OSelect
                  data-test="quota-org"
                  data-field="quota_org"
                  data-field-for="edit_quota quota_time_unit"
                  :loading="isOrgLoading"
                  :disabled="editTable || isOrgLoading"
                  :model-value="selectedOrganization?.value"
                  :options="organizationToDisplay"
                  searchable
                  :placeholder="t('iam.quotaPage.selectOrganization')"
                  class="no-case input-width org-select me-3 w-75 py-2 @max-4xl/page:me-0 @max-4xl/page:w-full @max-4xl/page:py-0"
                  labelKey="label"
                  valueKey="value"
                  @update:model-value="handleOrgSelect"
                />
              </div>
              <div
                class="app-tabs-container h-9 w-fit @max-4xl/page:order-2"
                data-field="quota_tabs"
              >
                <AppTabs
                  data-test="quota-tabs"
                  class="tabs-selection-container"
                  :tabs="tabs"
                  :active-tab="activeTab"
                  @update:active-tab="updateActiveTab"
                />
              </div>
            </div>
            <div class="flex items-center @max-4xl/page:order-1" v-if="selectedOrganization">
              <OButton
                v-if="!editTable"
                data-test="edit-table-btn"
                data-field="edit_quota"
                variant="outline"
                size="sm"
                :disabled="
                  activeTab == 'role-limits'
                    ? rolesDenied || !expandedRow || !roleLevelModuleRows.length
                    : !apiLimitsRows.length
                "
                @click="editTableWithInput"
              >
                {{ t("iam.quotaPage.editQuota") }}
                <template #icon-right>
                  <OIcon name="edit" size="sm" class="opacity-70" style="font-weight: 200" />
                </template>
              </OButton>
            </div>
          </div>
          <div class="mb-2 flex w-full items-center justify-between @max-4xl/page:contents">
            <div
              v-if="selectedOrganization && activeType == 'table' && !rolesDenied"
              class="flex items-center @max-4xl/page:contents"
            >
              <div
                class="w-50 @max-4xl/page:order-5 @max-4xl/page:w-auto @max-4xl/page:min-w-32 @max-4xl/page:flex-1 @max-4xl/page:basis-32 max-md:@max-4xl/page:order-4"
              >
                <OSearchInput
                  data-test="pipeline-list-search-input"
                  v-model="searchQuery"
                  class="w-full"
                  :placeholder="
                    {
                      'api-limits': t('quota.api-search'),
                      'role-limits': t('quota.role-search'),
                    }[activeTab]
                  "
                />
              </div>
              <div
                v-if="activeTab == 'role-limits'"
                class="contents @max-4xl/page:order-6 @max-4xl/page:block @max-4xl/page:min-w-0 @max-4xl/page:flex-1 @max-4xl/page:basis-48"
              >
                <OSelect
                  :loading="isApiCategoryLoading"
                  :model-value="selectedApiCategory?.value"
                  :options="apiCategories"
                  searchable
                  clearable
                  :placeholder="t('iam.quotaPage.selectApiCategory')"
                  class="no-case input-width category-select ms-3 me-3 w-75 p-0 @max-4xl/page:mx-0 @max-4xl/page:w-full"
                  labelKey="label"
                  valueKey="value"
                  @update:model-value="handleApiCategorySelect"
                />
              </div>
            </div>
            <div
              v-if="selectedOrganization && !rolesDenied"
              class="float-right ms-auto flex items-center @max-4xl/page:contents"
            >
              <div
                class="app-tabs-container me-3 h-9 w-fit @max-4xl/page:order-4 @max-4xl/page:me-0 max-md:@max-4xl/page:order-5"
                data-field="quota_time_unit"
              >
                <AppTabs
                  data-test="time-unit-tabs"
                  mobile-dropdown="narrow"
                  class="tabs-selection-container"
                  :tabs="timeUnitTabs"
                  :active-tab="activeTimeUnit"
                  @update:active-tab="updateTimeUnit"
                />
              </div>
              <div
                class="app-tabs-container h-9 w-fit @max-4xl/page:order-3 max-md:@max-4xl/page:ms-auto"
              >
                <AppTabs
                  data-test="table-json-type-selection-tabs"
                  mobile-dropdown="narrow"
                  class="tabs-selection-container"
                  :tabs="typeTabs"
                  :active-tab="activeType"
                  @update:active-tab="updateActiveType"
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      <!-- this table for api limits -->
      <div
        v-if="activeTab == 'api-limits' && activeType == 'table'"
        class="bg-card-glass-bg min-h-0 flex-1 overflow-hidden"
      >
        <OTable
          :data="apiLimitsRows"
          :columns="generateColumns()"
          row-key="module_name"
          :loading="isApiLimitsLoading"
          :forbidden="apiLimitsForbidden"
          :global-filter="searchQuery"
          pagination="client"
          :page-size="20"
          sorting="client"
          filter-mode="client"
          :default-columns="false"
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="iam-quota-api-limits"
          :show-global-filter="false"
        >
          <template #empty>
            <OEmptyState
              size="hero"
              preset="no-api-limits"
              :filtered="!!searchQuery"
              :hide-action="!searchQuery"
              @action="(id) => id === 'clear-filters' && (searchQuery = '')"
            />
          </template>
          <template
            v-for="col in apiLimitCrudColumnIds"
            :key="col"
            #[`cell-${col}`]="{ row, value }"
          >
            <div v-if="editTable" class="bg-surface-subtle">
              <div
                v-if="value != '-'"
                :contenteditable="!isSaving"
                role="textbox"
                tabindex="0"
                :aria-readonly="isSaving"
                :aria-label="`${row.module_name}: ${columnHeader(apiLimitsColumns, col)}`"
                debounce="500"
                v-editable-text="changedValues[row.module_name]?.[col] ?? value"
                :class="{
                  'editable-cell': editTable,
                  'px-2.5': editTable,
                  'py-0': editTable && !isDark,
                  'edited-input': isEdited(row.module_name, col),
                  'bg-table-row-selected-bg text-table-highlight-text font-medium': isEdited(
                    row.module_name,
                    col,
                  ),
                  'p-0!': isEdited(row.module_name, col) && isDark,
                }"
                @input="
                  (event: any) =>
                    handleInputChange('', row.module_name, value, col, event.target.innerText)
                "
                @keypress="restrictToNumbers"
                @paste="preventNonNumericPaste"
              />
              <div v-else>-</div>
            </div>
            <template v-else>
              {{ value }}
            </template>
          </template>
        </OTable>
      </div>

      <div
        class="bg-card-glass-bg min-h-0 flex-1 pb-2.5"
        v-if="activeTab == 'api-limits' && activeType == 'json'"
      >
        <QueryEditor
          data-test="json-view-roles-editor"
          ref="queryEditorRef"
          editor-id="json-view-roles-editor"
          :debounceTime="300"
          v-model:query="jsonStrToDisplay"
          language="json"
          class="h-full"
          :read-only="!editTable || isSaving"
        />
      </div>
      <LicenseDeniedState
        v-if="rolesDenied"
        :features="['rbac']"
        data-test="quota-role-limits-license-denied"
      />
      <!-- this table for role limits -->
      <div
        v-if="activeTab == 'role-limits' && activeType == 'table' && !rolesDenied"
        class="bg-card-glass-bg min-h-0 flex-1 overflow-hidden"
      >
        <OTable
          :data="rolesLimitRows"
          :columns="roleLimitsColumns"
          row-key="role_name"
          :expanded-ids="expandedRow ? [expandedRow] : []"
          :get-row-expansion-enabled="() => !isSaving"
          :loading="isRolesLoading"
          :forbidden="roleLimitsForbidden"
          :global-filter="searchQuery"
          pagination="client"
          :page-size="20"
          sorting="client"
          filter-mode="client"
          expansion="single"
          :default-columns="false"
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="iam-quota-role-limits"
          :show-global-filter="false"
          @update:expanded-ids="handleExpandedChange"
        >
          <template #empty>
            <OEmptyState
              size="hero"
              preset="no-role-limits"
              :filtered="!!searchQuery"
              :hide-action="!searchQuery"
              @action="(id) => id === 'clear-filters' && (searchQuery = '')"
            />
          </template>
          <template #cell-role_name="{ row }">
            {{ row.role_name }}
          </template>
          <template #expansion="{ row }: { row: any }">
            <template v-for="(moduleRow, index) in filteredRoleLevelModuleRows" :key="index">
              <div
                v-if="!editTable"
                class="border-table-row-divider flex items-center border-b px-6 py-1 text-sm"
              >
                <span class="w-50">{{ moduleRow.module_name }}</span>
                <span v-for="col in roleLimitCrudColumnIds" :key="col" class="flex-1 text-center">
                  <template v-if="moduleRow[col] == '-'">-</template>
                  <template v-else>{{ moduleRow[col] }}</template>
                </span>
              </div>
              <div
                v-else
                class="border-table-row-divider flex items-center border-b px-6 py-1 text-sm"
              >
                <span class="w-50">{{ moduleRow.module_name }}</span>
                <span v-for="col in roleLimitCrudColumnIds" :key="col" class="flex-1 text-center">
                  <template v-if="moduleRow[col] == '-'">-</template>
                  <div
                    v-else
                    :contenteditable="!isSaving"
                    role="textbox"
                    tabindex="0"
                    :aria-readonly="isSaving"
                    :aria-label="`${moduleRow.module_name}: ${columnHeader(roleLimitsColumns, col)}`"
                    debounce="500"
                    v-editable-text="changedValues[moduleRow.module_name]?.[col] ?? moduleRow[col]"
                    :class="{
                      'editable-cell': true,
                      'px-2.5': true,
                      'py-0': !isDark,
                      'bg-surface-subtle': !isEdited(moduleRow.module_name, col),
                      'edited-input': isEdited(moduleRow.module_name, col),
                      'bg-table-row-selected-bg text-table-highlight-text font-medium': isEdited(
                        moduleRow.module_name,
                        col,
                      ),
                      'p-0!': isEdited(moduleRow.module_name, col) && isDark,
                    }"
                    @input="
                      (event: any) =>
                        handleInputChange(
                          row.role_name,
                          moduleRow.module_name,
                          moduleRow[col],
                          col,
                          event.target.innerText,
                        )
                    "
                    @keypress="restrictToNumbers"
                    @paste="preventNonNumericPaste"
                    class="inline-block px-2 py-0.5"
                  />
                </span>
              </div>
            </template>
            <div v-if="isRoleLimitsLoading" class="flex h-[50vh] items-center justify-center">
              <OSpinner size="md" />
            </div>
          </template>
        </OTable>
      </div>
      <div
        class="bg-card-glass-bg min-h-0 flex-1"
        v-if="activeTab == 'role-limits' && activeType == 'json' && !rolesDenied"
      >
        <QueryEditor
          data-test="json-view-roles-editor"
          ref="queryEditorRef"
          editor-id="json-view-roles-editor"
          :debounceTime="300"
          v-model:query="jsonStrToDisplay"
          language="json"
          class="h-full"
          :read-only="!editTable || isSaving"
        />
      </div>
      <div v-if="activeTab == 'api-limits' && !loading && !selectedOrganization">
        <NoOrganizationSelected />
      </div>
      <div v-else-if="activeTab == 'role-limits' && !loading && !selectedOrganization">
        <NoOrganizationSelected />
      </div>

      <div
        class="border-border-default bg-surface-base sticky top-0 bottom-0 z-1 ms-auto mt-auto flex w-full justify-end gap-2 border-t py-2 pe-3"
        v-if="editTable && activeType == 'table'"
      >
        <OButton variant="outline" size="sm-action" :disabled="isSaving" @click="cancelChanges">
          {{ t("iam.quotaPage.cancel") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          :disabled="isSaving || Object.keys(changedValues).length === 0"
          @click="saveChanges"
        >
          {{ t("iam.quotaPage.save") }}
        </OButton>
      </div>
      <div
        class="border-border-default bg-surface-base sticky top-0 bottom-0 z-1 ms-auto mt-auto flex w-full justify-end gap-2 border-t pe-3"
        v-if="editTable && activeType == 'json'"
      >
        <OButton variant="outline" size="sm-action" @click="cancelChanges" :disabled="isSaving">
          {{ t("iam.quotaPage.cancel") }}
        </OButton>
        <OButton variant="primary" size="sm-action" @click="saveChanges" :disabled="isSaving">
          {{ isSaving ? t("iam.quotaPage.savingChanges") : t("iam.quotaPage.saveChanges") }}
        </OButton>
      </div>
    </div>

    <ConfirmDialog
      :title="t('iam.quotaPage.unsavedChangesDetected')"
      :message="t('iam.quotaPage.saveBeforeSwitchingTabs')"
      @update:ok="saveChangesAndTabSwitch"
      @update:cancel="discardChangesTabSwitch"
      v-model="showConfirmDialogTabSwitch"
    />
    <ConfirmDialog
      :title="t('iam.quotaPage.unsavedChangesDetected')"
      :message="t('iam.quotaPage.saveBeforeExpandingRow')"
      @update:ok="saveChangesAndRoleSwitch"
      @update:cancel="discardChangesRoleSwitch"
      v-model="showConfirmDialogRowSwitch"
    />
    <ConfirmDialog
      :title="t('iam.quotaPage.unsavedChangesDetected')"
      :message="t('iam.quotaPage.saveBeforeSwitchingType')"
      @update:ok="saveChangesAndTypeSwitch"
      @update:cancel="discardChangesTypeSwitch"
      v-model="showConfirmDialogTypeSwitch"
    />
  </OPageLayout>
</template>

<script lang="ts">
import { useQuery } from "@tanstack/vue-query";
import { quotaRolesQuery } from "@/services/iam.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  computed,
  defineComponent,
  type DirectiveBinding,
  type ObjectDirective,
  onScopeDispose,
  reactive,
  ref,
  watch,
  defineAsyncComponent,
  h,
} from "vue";
import NoOrganizationSelected from "@/components/shared/grid/NoOrganizationSelected.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { COL } from "@/lib/core/Table/OTable.types";
import { useStore } from "vuex";
import { useTheme } from "@/composables/useTheme";
import useNarrowPage from "@/composables/useNarrowPage";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import { adminOrgsQuery } from "@/services/organizations.queries";
import AppTabs from "@/components/common/AppTabs.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ratelimitService from "@/services/rate_limit";
import { useRouter } from "vue-router";
import { watchPaletteOption } from "@/utils/paletteIntent";
import { getImageURL } from "@/utils/zincutils";
import ConfirmDialog from "@/components/ConfirmDialog.vue";

import useRateLimiter from "@/composables/useRateLimiter";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { featureState, forbiddenState } from "@/utils/featureGate";
import { useLicenseLocks } from "@/composables/useFeatureLock";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
const LockedTabIcon = () => h(OIcon, { name: "lock", size: "sm", class: "text-icon-locked" });

// The quota API interprets global_rules case-insensitively and stores it as the .* wildcard.
const GLOBAL_RULES = "global_rules";
const editableValues = new WeakMap<HTMLElement, string>();

// Vue re-patching the text node of a focused contenteditable resets its caret to the start.
const syncEditableText = (el: HTMLElement, { value }: DirectiveBinding) => {
  editableValues.set(el, String(value));
  if (document.activeElement !== el && el.textContent !== String(value)) {
    el.textContent = String(value);
  }
};
// The model stores the parsed number, so a focused cell showing "007" is rewritten to "7" on blur.
const editableText: ObjectDirective = {
  mounted(el, binding) {
    syncEditableText(el, binding);
    el.addEventListener("blur", () => {
      const stored = editableValues.get(el);
      if (stored !== undefined && el.textContent !== stored) el.textContent = stored;
    });
  },
  updated: syncEditableText,
};

export default defineComponent({
  name: "Quota",
  directives: { editableText },
  components: {
    NoOrganizationSelected,
    LicenseDeniedState,
    OButton,
    OSelect,
    OSearchInput,
    AppTabs,
    OPageLayout,
    ConfirmDialog,
    QueryEditor: defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue")),
    OEmptyState,
    OSpinner,
    OIcon,
    OTable,
  },
  setup() {
    const { t } = useI18nTyped();
    const selectedOrganization = ref<any>(null);
    const store = useStore();
    const { isDark } = useTheme();
    const { isMetaOrg } = useIsMetaOrg();
    // The IAM shell redirects other orgs away only after this mounts, so no _meta read may start first.
    const directory = useQuery(() => ({ ...adminOrgsQuery("_meta"), enabled: isMetaOrg.value }));
    const organizations = computed(() =>
      directory.isError.value
        ? []
        : (directory.data.value ?? [])
            .filter(
              ({ identifier }) => identifier.toLowerCase() !== GLOBAL_RULES && identifier !== ".*",
            )
            .map(({ name, identifier }) => ({
              label: t("settings.userManagementPage.orgOption", { name, id: identifier }),
              listLabel: raw(name),
              suffix: raw(identifier),
              value: identifier,
            })),
    );
    watch(directory.error, (error) => {
      if (error)
        toast({
          variant: "error",
          message: t("settings.organizationManagementPage.fetchDataError"),
        });
    });
    const {
      getApiLimitsByOrganization,
      getRoleLimitsByOrganization,
      getModulesToDisplay,
      isRoleLimitsLoading,
      isApiLimitsLoading,
      apiLimitsForbidden,
    } = useRateLimiter();
    const activeType = ref("table");
    const activeTimeUnit = ref<string>("second");

    const { lockedReason } = useLicenseLocks();
    const rbacState = computed(() => featureState(store.state.zoConfig?.features, "rbac"));
    const rbacLocked = computed(() => rbacState.value === "locked");

    const tabs = computed(() => [
      {
        label: t("iam.quotaPage.apiLimits"),
        value: "api-limits",
        icon: "speed",
      },
      // Role limits list custom roles, an API the rbac license gates.
      ...(rbacState.value === "hidden"
        ? []
        : [
            {
              label: t("iam.quotaPage.roleLimits"),
              value: "role-limits",
              icon: rbacLocked.value ? LockedTabIcon : "shield",
              tooltipLabel: rbacLocked.value ? lockedReason("rbac") : undefined,
            },
          ]),
    ]);

    const timeUnitTabs = ref<any[]>([
      {
        label: t("iam.quotaPage.perSecond"),
        value: "second",
        icon: "timer",
      },
      {
        label: t("iam.quotaPage.perMinute"),
        value: "minute",
        icon: "schedule",
      },
      {
        label: t("iam.quotaPage.perHour"),
        value: "hour",
        icon: "hourglass-empty",
      },
    ]);

    const typeTabs = computed(() => [
      {
        label: t("iam.quotaPage.table"),
        value: "table",
        icon: "table-chart",
      },
      {
        label: raw("JSON"),
        value: "json",
        icon: "data-object",
        disabled: activeTab.value === "role-limits" && !expandedRow.value,
      },
    ]);

    // The rate unit the column headers are quoted in. Untranslated: "Req/s" is the
    // conventional symbol for a rate, and it is interpolated INTO the header message
    // (`quota.listLimit` = "List {unit}") rather than concatenated onto it, so a
    // locale that wants it somewhere else in the phrase can move it.
    const getTimeUnitLabel = () => {
      // Translated: this lands inside `quota.*Limit` as {unit}, so it is user
      // copy, not a token. Keeping it as a TS literal moved text out of the
      // catalogue where no translator can reach it.
      const unitMap: Record<string, string> = {
        second: t("quota.unitPerSecond"),
        minute: t("quota.unitPerMinute"),
        hour: t("quota.unitPerHour"),
      };
      return unitMap[activeTimeUnit.value] || t("quota.unitPerSecond");
    };

    const columnHeader = (columns: OTableColumnDef[], id: string) =>
      columns.find((c) => c.id === id)?.header;

    const apiLimitCrudColumnIds = computed(() =>
      apiLimitsColumns.value.filter((c) => c.id !== "module_name").map((c) => c.id),
    );

    const roleLimitCrudColumnIds = computed(() =>
      roleLimitsColumns.value.filter((c) => c.id !== "role_name").map((c) => c.id),
    );

    const narrowPage = useNarrowPage();
    const limitColumnSize = computed(() => (narrowPage.value ? 140 : 200));

    const apiLimitsColumns = computed<OTableColumnDef[]>(() => {
      const unitLabel = getTimeUnitLabel();
      return [
        {
          id: "module_name",
          header: t("quota.moduleName"),
          accessorKey: "module_name",
          sortable: true,
          resizable: true,
          hideable: true,
          size: COL.name,
          minSize: 160,
          meta: { align: "left", flex: true },
        },
        {
          id: "list",
          header: t("quota.listLimit", { unit: unitLabel }),
          accessorKey: "list",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "get",
          header: t("quota.getLimit", { unit: unitLabel }),
          accessorKey: "get",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "create",
          header: t("quota.createLimit", { unit: unitLabel }),
          accessorKey: "create",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "update",
          header: t("quota.updateLimit", { unit: unitLabel }),
          accessorKey: "update",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "delete",
          header: t("quota.deleteLimit", { unit: unitLabel }),
          accessorKey: "delete",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
      ];
    });
    const roleLimitsColumns = computed<OTableColumnDef[]>(() => {
      const unitLabel = getTimeUnitLabel();
      return [
        {
          id: "role_name",
          header: t("quota.roleName"),
          accessorKey: "role_name",
          sortable: true,
          resizable: true,
          hideable: true,
          cell: (info: any) => info.getValue(),
          size: COL.role,
          minSize: 160,
          meta: { align: "left", flex: true },
        },
        {
          id: "list",
          header: t("quota.listLimit", { unit: unitLabel }),
          accessorKey: "list",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "get",
          header: t("quota.getLimit", { unit: unitLabel }),
          accessorKey: "get",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "create",
          header: t("quota.createLimit", { unit: unitLabel }),
          accessorKey: "create",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "update",
          header: t("quota.updateLimit", { unit: unitLabel }),
          accessorKey: "update",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
        {
          id: "delete",
          header: t("quota.deleteLimit", { unit: unitLabel }),
          accessorKey: "delete",
          sortable: true,
          resizable: true,
          hideable: true,
          size: limitColumnSize.value,
          meta: { align: "right" },
        },
      ];
    });
    const activeTab = ref<string>("api-limits");
    const rolesDenied = computed(() => activeTab.value === "role-limits" && rbacLocked.value);
    const searchQuery = ref<string>("");
    const apiLimitsRows = ref<any[]>([]);
    const editTable = ref<boolean>(false);
    const changedValues = ref<any>({});
    const router = useRouter();
    const loading = ref<boolean>(false);
    const isBulkUpdate = ref<boolean>(false);
    const uploadedRules = ref<any>(null);
    const fileListToDisplay = ref<string>("");
    const uploadingRules = ref<boolean>(false);
    const uploadError = ref<string>("");
    const expandedRow = ref<string | null>(null);
    const roleLevelModuleRows = ref<any[]>([]);

    const selectedApiCategory = ref<any>(null);
    const isApiCategoryLoading = ref<boolean>(false);
    const filteredRoleLevelModuleRows = ref<any[]>([]);
    const showConfirmDialogTabSwitch = ref(false);
    const showConfirmDialogRowSwitch = ref(false);
    const nextTab = ref<string | null>(null);
    const toBeExpandedRow = ref<{ role_name: string } | null>(null);
    const jsonStrToDisplay = ref<string>("");
    const queryEditorRef = ref<{ getValue?: () => string | undefined } | null>(null);
    const nextType = ref<string | null>(null);
    const showConfirmDialogTypeSwitch = ref(false);
    const isSaving = ref<boolean>(false);
    const apiCategories = ref<any[]>([]);

    const roleTarget = computed(() =>
      activeTab.value === "role-limits" && rbacState.value === "enabled"
        ? (selectedOrganization.value?.value ?? "")
        : "",
    );
    const roles = useQuery(() => ({
      ...quotaRolesQuery(roleTarget.value),
      enabled: !!roleTarget.value && roleTarget.value !== GLOBAL_RULES,
    }));
    const rolesLimitRows = computed(() =>
      roles.isError.value ? [] : (roles.data.value ?? []).map((role) => ({ role_name: role })),
    );
    watch(roles.error, (error) => {
      if (error) toast({ variant: "error", message: t("iam.user.failedToLoadCustomRoles") });
    });

    watch(
      () => uploadedRules.value,
      (newVal) => {
        if (!newVal || newVal.length == 0) {
          fileListToDisplay.value = "";
          return;
        }
        fileListToDisplay.value = "";
        if (newVal.length > 1) {
          newVal.forEach((file: any) => {
            fileListToDisplay.value += file.name + ",";
          });
        } else {
          fileListToDisplay.value = newVal[0].name;
        }
      },
    );
    watch(selectedOrganization, async (target) => {
      apiCategories.value = [];
      if (!target) return;
      const cached = Object.hasOwn(store.state.modulesToDisplay, target.value)
        ? store.state.modulesToDisplay[target.value]
        : undefined;
      const modules = cached ?? (await getModulesToDisplay(target.value));
      if (target === selectedOrganization.value) apiCategories.value = modules ?? [];
    });

    const organizationToDisplay = computed(() =>
      activeTab.value === "api-limits"
        ? [{ label: t("iam.quotaPage.globalRules"), value: GLOBAL_RULES }, ...organizations.value]
        : organizations.value,
    );

    // A previous organization, role or interval can still be loading when the target changes.
    let latestRead = 0;
    const loadLimits = async () => {
      const read = ++latestRead;
      const org = selectedOrganization.value?.value;
      const role = activeTab.value === "role-limits" ? expandedRow.value : null;
      if (!org || (activeTab.value === "role-limits" && !role)) return;
      const rows = role
        ? await getRoleLimitsByOrganization(org, role, activeTimeUnit.value)
        : await getApiLimitsByOrganization(org, activeTimeUnit.value);
      if (read !== latestRead) return;
      if (!rows) toast({ variant: "error", message: t("common.errorLoadingData") });
      if (role) {
        roleLevelModuleRows.value = rows ?? [];
        filterModulesBasedOnCategory();
      } else {
        apiLimitsRows.value = rows ?? [];
      }
      if (activeType.value === "json") jsonStrToDisplay.value = currentJson.value;
    };

    const hasChanges = () => {
      if (activeType.value === "table") return Object.keys(changedValues.value).length > 0;
      if (!editTable.value) return false;
      return editorText() !== currentJson.value;
    };

    const updateActiveTab = (tab: string) => {
      if (isSaving.value || tab === activeTab.value) return;
      if (hasChanges()) {
        nextTab.value = tab;
        showConfirmDialogTabSwitch.value = true;
      } else {
        switchTab(tab);
      }
    };
    let targetRevision = 0;
    onScopeDispose(() => {
      latestRead++;
      targetRevision++;
    });
    const resetTarget = () => {
      targetRevision++;
      isSaving.value = false;
      activeType.value = "table";
      editTable.value = false;
      changedValues.value = {};
      jsonStrToDisplay.value = "";
      expandedRow.value = null;
      showConfirmDialogRowSwitch.value = false;
      showConfirmDialogTabSwitch.value = false;
      showConfirmDialogTypeSwitch.value = false;
      toBeExpandedRow.value = null;
      nextTab.value = null;
      nextType.value = null;
      roleLevelModuleRows.value = [];
      filteredRoleLevelModuleRows.value = [];
      selectedApiCategory.value = null;
      apiLimitsRows.value = [];
    };

    const switchTab = async (tab: string) => {
      activeTab.value = tab;
      resetTarget();
      if (tab === "role-limits" && selectedOrganization.value?.value === GLOBAL_RULES) {
        await handleOrgSelect(organizations.value[0]?.value);
        return;
      }
      await loadLimits();
    };
    const saveChangesAndTabSwitch = async () => {
      const tab = nextTab.value;
      if (!tab) return;
      nextTab.value = null;
      showConfirmDialogTabSwitch.value = false;
      if (await saveChanges()) await switchTab(tab);
    };

    const discardChangesTabSwitch = () => {
      const tab = nextTab.value;
      if (!tab) return;
      nextTab.value = null;
      showConfirmDialogTabSwitch.value = false;
      switchTab(tab);
    };
    const editTableWithInput = () => {
      editTable.value = true;
    };
    const restrictToNumbers = (event: any) => {
      const char = String.fromCharCode(event.keyCode);

      // Allow numbers, backspace, delete, tab, enter, and decimal point
      if (!/[0-9.]/.test(char) && ![8, 46, 9, 13].includes(event.keyCode)) {
        event.preventDefault();
      }
    };
    //this is used for handling the input changes for both api limits and row limits
    const handleInputChange = (
      _roleName: any = "",
      moduleName: string,
      row: any,
      operation: string,
      value: any,
    ) => {
      let cleanedValue = value.replace(/[^0-9.]/g, "");

      // Prevent multiple dots
      const parts = cleanedValue.split(".");
      if (parts.length > 2) {
        cleanedValue = parts[0] + "." + parts.slice(1).join("");
      }

      // Ensure empty string is stored instead of NaN
      if (cleanedValue === ".") {
        cleanedValue = "";
      }

      // Update value in changedValues
      if (!changedValues.value[moduleName]) {
        changedValues.value[moduleName] = reactive({});
      }
      changedValues.value[moduleName][operation] = cleanedValue;

      let valueToUpdate;

      if (isNaN(parseInt(value))) {
        valueToUpdate = "";
      } else {
        valueToUpdate = parseInt(value);
      }
      changedValues.value[moduleName][operation] = valueToUpdate;
    };

    // Monaco can still have an uncommitted edit during its change debounce.
    const editorText = () => queryEditorRef.value?.getValue?.() ?? jsonStrToDisplay.value;

    const saveChanges = async () => {
      const revision = targetRevision;
      const org = selectedOrganization.value?.value;
      const role = activeTab.value === "role-limits" ? expandedRow.value : null;
      if (isSaving.value || !org || (activeTab.value === "role-limits" && !role)) return false;
      try {
        const payload =
          activeType.value === "json" ? JSON.parse(editorText()) : { ...changedValues.value };
        if (
          !payload ||
          typeof payload !== "object" ||
          Array.isArray(payload) ||
          !Object.keys(payload).length
        ) {
          toast({ variant: "error", message: t("iam.quotaPage.someValuesEmpty") });
          return false;
        }
        if (!validateChanges(payload)) return false;
        isSaving.value = true;
        const response = await ratelimitService.update_batch(
          org,
          payload,
          role ? "role" : "module",
          role ?? undefined,
          activeTimeUnit.value,
        );
        if (revision !== targetRevision) return false;
        uploadError.value = "";
        uploadedRules.value = [];
        isBulkUpdate.value = false;
        toast({ variant: "success", message: response.data.message });
        await loadLimits();
        if (revision !== targetRevision) return false;
        editTable.value = false;
        changedValues.value = {};
        return true;
      } catch (error: any) {
        if (revision === targetRevision) {
          toast({
            variant: "error",
            message: error?.response?.data?.message || t("iam.quotaPage.errorUpdatingRateLimits"),
          });
        }
        return false;
      } finally {
        if (revision === targetRevision) isSaving.value = false;
      }
    };

    const cancelChanges = () => {
      changedValues.value = {};
      editTable.value = false;
      jsonStrToDisplay.value = activeType.value === "json" ? currentJson.value : "";
    };

    const isEdited = (moduleName: string, operation: string) => {
      return (
        changedValues.value[moduleName] && changedValues.value[moduleName][operation] !== undefined
      );
    };

    // The header is drawn before an organization is chosen, so the table never mounts without columns.
    const generateColumns = () => apiLimitsColumns.value;

    const uploadTemplate = async () => {
      const combinedJson = await convertUploadRulesToJson(uploadedRules.value);
      try {
        const dismiss = toast({
          variant: "loading",
          message: t("iam.quotaPage.uploadingRules"),
          timeout: 0,
        });
        uploadingRules.value = true;
        const response = await ratelimitService.upload_template(
          selectedOrganization.value.value,
          combinedJson,
        );
        if (response.status === 200) {
          toast({
            variant: "success",
            message: response.data.message,
          });
        }
        uploadingRules.value = false;
        isBulkUpdate.value = false;
        uploadedRules.value = null;
        await loadLimits();
        dismiss();
      } catch (error) {
        uploadingRules.value = false;
        uploadError.value = t("iam.quotaPage.errorUploadingRules");
      } finally {
        uploadingRules.value = false;
      }
    };

    const convertUploadRulesToJson = async (files: any) => {
      let combinedJson: any[] = [];

      for (const file of files) {
        try {
          const result: any = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = (e: any) => {
              try {
                const parsedJson = JSON.parse(e.target.result);
                // Convert to array if it's a single object
                const jsonArray = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
                resolve(jsonArray);
              } catch (error) {
                toast({
                  message: t("iam.quotaPage.errorParsingJson", { name: file.name }),
                  variant: "error",
                });
                resolve([]);
              }
            };
            reader.readAsText(file);
          });

          combinedJson = [...combinedJson, ...result];
        } catch (error) {
          console.error("Error reading file:", error);
        }
      }
      return combinedJson;
    };

    const selectRole = async (name: string) => {
      targetRevision++;
      expandedRow.value = name === expandedRow.value ? null : name;
      roleLevelModuleRows.value = [];
      filteredRoleLevelModuleRows.value = [];
      cancelChanges();
      await loadLimits();
    };

    const triggerExpand = async (row: { role_name: string }) => {
      if (isSaving.value) return;
      if (hasChanges()) {
        showConfirmDialogRowSwitch.value = true;
        toBeExpandedRow.value = row;
        return;
      }
      await selectRole(row.role_name);
    };

    const preventNonNumericPaste = (event: any) => {
      const clipboardData = event.clipboardData.getData("text");

      // Allow only positive integers (no negatives, no decimals)
      if (!/^\d+$/.test(clipboardData)) {
        event.preventDefault();
      }
    };

    const validateChanges = (changedValues: any) => {
      let isEmpty = false;
      Object.keys(changedValues).forEach((moduleName: any) => {
        Object.keys(changedValues[moduleName]).forEach((operation: any) => {
          if (changedValues[moduleName][operation] === "") {
            toast({
              variant: "error",
              message: t("iam.quotaPage.someValuesEmpty"),
            });
            isEmpty = true;
          }
        });
      });
      if (isEmpty) {
        return false;
      }
      return true;
    };
    const saveChangesAndRoleSwitch = async () => {
      const pending = toBeExpandedRow.value;
      if (!pending) return;
      showConfirmDialogRowSwitch.value = false;
      toBeExpandedRow.value = null;
      if (await saveChanges()) await selectRole(pending.role_name);
    };

    const discardChangesRoleSwitch = async () => {
      const pending = toBeExpandedRow.value;
      if (!pending) return;
      showConfirmDialogRowSwitch.value = false;
      toBeExpandedRow.value = null;
      await selectRole(pending.role_name);
    };

    const transformData = (data: any) => {
      return data.reduce((acc: any, item: any) => {
        // Convert module_name to snake_case
        const key = item.module_name;

        // Remove keys with "-" values
        const filteredItem = Object.fromEntries(
          Object.entries(item).filter(([k, v]) => k !== "module_name" && v !== "-"),
        );

        // Assign the cleaned object to the transformed key
        acc[key] = filteredItem;
        return acc;
      }, {});
    };
    const currentJson = computed(() =>
      JSON.stringify(
        transformData(
          activeTab.value === "api-limits"
            ? apiLimitsRows.value
            : filteredRoleLevelModuleRows.value,
        ),
        null,
        2,
      ),
    );

    const switchType = (type: string) => {
      activeType.value = type;
      cancelChanges();
    };

    const updateActiveType = (type: string) => {
      if (isSaving.value || type === activeType.value) return;
      if (hasChanges()) {
        nextType.value = type;
        showConfirmDialogTypeSwitch.value = true;
      } else {
        switchType(type);
      }
    };

    const saveChangesAndTypeSwitch = async () => {
      const type = nextType.value;
      if (!type) return;
      nextType.value = null;
      showConfirmDialogTypeSwitch.value = false;
      if (await saveChanges()) switchType(type);
    };

    const discardChangesTypeSwitch = () => {
      const type = nextType.value;
      if (!type) return;
      nextType.value = null;
      showConfirmDialogTypeSwitch.value = false;
      switchType(type);
    };
    const handleExpandedChange = (ids: string[]) => {
      const target = ids[0] ?? expandedRow.value;
      const row = rolesLimitRows.value.find((role) => role.role_name === target);
      if (row) triggerExpand(row);
    };
    const handleOrgSelect = (val: unknown) =>
      router.push({
        query: {
          ...router.currentRoute.value.query,
          quota_org: typeof val === "string" ? val : undefined,
        },
      });

    watch(
      [() => router.currentRoute.value.query.quota_org, organizations],
      async ([requested, options]) => {
        if (!isMetaOrg.value || directory.isPending.value) return;
        if (requested === GLOBAL_RULES) activeTab.value = "api-limits";
        const val = requested ?? options[0]?.value;
        const target = organizationToDisplay.value.find((org) => org.value === val);
        if (target?.value === selectedOrganization.value?.value) return;
        resetTarget();
        selectedOrganization.value = target ?? null;
        await loadLimits();
      },
      { immediate: true },
    );
    // Command K opens a tab through ?quota_tab=, read once and dropped so a reload or org switch keeps none.
    // Role Limits waits for the org list: with none, the org watcher above would undo or race the switch.
    const pickedTab = ref<string | null>(null);
    const applyPickedTab = () => {
      const tab = pickedTab.value;
      if (!tab || (tab === "role-limits" && !organizations.value.length)) return;
      pickedTab.value = null;
      updateActiveTab(tab);
    };
    watchPaletteOption(
      undefined,
      () => router.currentRoute.value.query,
      "quota_tab",
      (value) => {
        if (value === undefined) return;
        const { quota_tab: _tab, ...rest } = router.currentRoute.value.query;
        void router.replace({ query: rest });
        const allowed =
          value === "api-limits" || (value === "role-limits" && rbacState.value !== "hidden");
        pickedTab.value = allowed ? (value as string) : null;
        applyPickedTab();
      },
      { immediate: true, routeName: () => router.currentRoute.value.name },
    );
    watch(organizations, applyPickedTab);
    const handleApiCategorySelect = (val: any) => {
      selectedApiCategory.value = apiCategories.value.find((o: any) => o.value === val) ?? null;
      filterModulesBasedOnCategory();
    };
    //here we are filtering the modules based on the selected api category
    const filterModulesBasedOnCategory = () => {
      //here we filter based upon selectedapicategory so we only user can able to see one module at a time
      //if they apply filter
      if (selectedApiCategory.value?.value) {
        filteredRoleLevelModuleRows.value = roleLevelModuleRows.value.filter(
          (row: any) =>
            row.module_name.toLowerCase() === selectedApiCategory.value?.value.toLowerCase(),
        );
      } else {
        filteredRoleLevelModuleRows.value = roleLevelModuleRows.value;
      }
    };
    const updateTimeUnit = async (newTimeUnit: string) => {
      if (isSaving.value || newTimeUnit === activeTimeUnit.value) return;
      if (hasChanges()) {
        toast({
          variant: "warning",
          message: t("iam.quotaPage.saveBeforeSwitchingTimeUnits"),
        });
        return;
      }

      activeTimeUnit.value = newTimeUnit;
      editTable.value = false;
      jsonStrToDisplay.value = "";
      apiLimitsRows.value = [];
      roleLevelModuleRows.value = [];
      filteredRoleLevelModuleRows.value = [];
      // A save can finish after its originating view is gone, leaving earlier interval values stale.
      await loadLimits();
    };

    return {
      isDark,
      t,
      selectedOrganization,
      organizations,
      isOrgLoading: directory.isPending,
      activeTab,
      updateActiveTab,
      tabs,
      rolesDenied,
      typeTabs,
      editTable,
      searchQuery,
      rolesLimitRows,
      apiLimitsRows,
      editTableWithInput,
      store,
      handleInputChange,
      changedValues,
      cancelChanges,
      saveChanges,
      isEdited,
      generateColumns,
      loading,
      uploadedRules,
      getImageURL,
      uploadTemplate,
      uploadingRules,
      apiLimitsColumns,
      roleLimitsColumns,
      triggerExpand,
      expandedRow,
      roleLevelModuleRows,
      getRoleLimitsByOrganization,
      selectedApiCategory,
      handleOrgSelect,
      handleApiCategorySelect,
      isApiCategoryLoading,
      filteredRoleLevelModuleRows,
      restrictToNumbers,
      preventNonNumericPaste,
      showConfirmDialogTabSwitch,
      showConfirmDialogRowSwitch,
      nextTab,
      saveChangesAndTabSwitch,
      discardChangesTabSwitch,
      saveChangesAndRoleSwitch,
      discardChangesRoleSwitch,
      toBeExpandedRow,
      activeType,
      updateActiveType,
      jsonStrToDisplay,
      nextType,
      showConfirmDialogTypeSwitch,
      saveChangesAndTypeSwitch,
      discardChangesTypeSwitch,
      queryEditorRef,
      isSaving,
      organizationToDisplay,
      // Expose internals for unit tests
      apiCategories,
      isRoleLimitsLoading,
      isApiLimitsLoading,
      apiLimitsForbidden,
      roleLimitsForbidden: computed(() => forbiddenState(roles.error.value)),
      isRolesLoading: roles.isFetching,
      activeTimeUnit,
      timeUnitTabs,
      updateTimeUnit,
      columnHeader,
      apiLimitCrudColumnIds,
      roleLimitCrudColumnIds,
      handleExpandedChange,
    };
  },
});
</script>

<style scoped>
/* keep(lib-override): hide number-input spinners + center non-first OTable sort-trigger headers (child DOM) */
.quota-page :deep(input[type="number"]::-webkit-outer-spin-button),
.quota-page :deep(input[type="number"]::-webkit-inner-spin-button) {
  -webkit-appearance: none;
  margin: 0;
}

.quota-page
  :deep(
    th:not([data-test="o2-table-th-module_name"]):not([data-test="o2-table-th-role_name"])
      [data-test="o2-table-th-sort-trigger"]
  ) {
  justify-content: center;
}
</style>
