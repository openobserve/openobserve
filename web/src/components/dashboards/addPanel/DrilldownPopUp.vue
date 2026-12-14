<!-- Copyright 2026 OpenObserve Inc.

 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

     http:www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
-->

<!-- eslint-disable vue/no-unused-components -->
<template>
  <ODialog
    :open="open"
    :title="isEditMode ? t('dashboard.editDrilldown') : t('dashboard.createDrilldown')"
    :primary-button-label="isEditMode ? t('dashboard.update') : t('common.add')"
    :secondary-button-label="t('confirmDialog.cancel')"
    size="md"
    form-id="drilldown-popup-form"
    data-test="dashboard-drilldown-popup"
    @update:open="
      (v) => {
        if (!v) $emit('close');
      }
    "
    @click:secondary="$emit('close')"
  >
    <template #header-right>
      <DrilldownUserGuide />
    </template>
    <OForm id="drilldown-popup-form" :form="form">
      <OFormInput
        name="name"
        :label="t('dashboard.nameOfVariable')"
        required
        data-test="dashboard-config-panel-drilldown-name"
      />
      <div class="mt-3">
        <OFormToggleGroup name="type" :label="t('dashboard.goTo')">
          <OToggleGroupItem
            value="byDashboard"
            size="sm"
            icon-left="dashboard"
            data-test="dashboard-drilldown-by-dashboard-btn"
          >
            {{ t("menu.dashboard") }}
          </OToggleGroupItem>
          <OToggleGroupItem
            value="byUrl"
            size="sm"
            icon-left="link"
            data-test="dashboard-drilldown-by-url-btn"
          >
            {{ t("common.url") }}
          </OToggleGroupItem>
          <OToggleGroupItem
            value="logs"
            size="sm"
            icon-left="search"
            data-test="dashboard-drilldown-by-logs-btn"
          >
            {{ t("common.logs") }}
          </OToggleGroupItem>
        </OFormToggleGroup>
      </div>

      <div class="mt-2.5" v-if="drilldownData.type === 'logs'">
        <div>
          <OFormToggleGroup name="data.logsMode" :label="t('dashboard.selectLogsMode')">
            <OToggleGroupItem value="auto" size="sm">{{ t("common.auto") }}</OToggleGroupItem>
            <OToggleGroupItem value="custom" size="sm">{{ t("common.custom") }}</OToggleGroupItem>
          </OFormToggleGroup>
        </div>
        <component
          :is="form.Field"
          name="data.logsQuery"
          v-if="drilldownData.data.logsMode === 'custom'"
        >
          <template #default="{ field }">
            <div class="mt-2.5">
              <label
                class="o-input-label text-compact text-input-label-text leading-tight font-medium"
                >{{ t("dashboard.enterCustomQuery") }}</label
              >
              <!-- Fixed-height wrapper: CodeQueryEditor's root is h-full, so it
                 fills this box. Putting h-20 on the editor itself collides with
                 that h-full and collapses the editor. -->
              <div class="mt-1 h-20">
                <QueryEditor
                  class="h-full"
                  data-test="scheduled-alert-sql-editor"
                  ref="queryEditorRef"
                  editor-id="alerts-query-editor"
                  :debounceTime="300"
                  :query="drilldownData.data.logsQuery"
                  @update:query="updateQueryValue"
                />
              </div>
              <span
                v-if="field.state.meta.errors.length > 0"
                class="text-input-error-text mt-1 block text-xs leading-none"
                role="alert"
                data-test="dashboard-drilldown-logs-query-error"
              >
                {{ firstFieldError(field.state.meta.errors) }}
              </span>
            </div>
          </template>
        </component>
      </div>
      <div v-if="drilldownData.type == 'byUrl'">
        <div class="mt-2.5 flex flex-col">
          <OFormTextarea
            name="data.url"
            :label="t('dashboard.enterUrl')"
            required
            data-test="dashboard-drilldown-url-textarea"
          />
        </div>
      </div>

      <div v-if="drilldownData.type == 'byDashboard'">
        <div class="mt-2.5">
          <div class="my-2.5 flex w-full items-center">
            <OFormSelect
              name="data.folder"
              :options="folderList"
              :label="t('dashboard.selectFolderDrilldown')"
              required
              class="w-full"
              :disabled="getFoldersListLoading.isLoading.value"
              data-test="dashboard-drilldown-folder-select"
            >
              <template v-if="drilldownData.data.folder" #icon-left>
                <FolderIcon :token="selectedFolderIcon" class="text-select-text" />
              </template>
            </OFormSelect>
          </div>
          <div class="my-2.5 flex w-full items-center" v-if="drilldownData.data.folder">
            <OFormSelect
              name="data.dashboard"
              :options="dashboardList"
              :label="t('dashboard.selectDashboardDrilldown')"
              required
              class="w-full"
              :disabled="getDashboardListLoading.isLoading.value"
              data-test="dashboard-drilldown-dashboard-select"
            />
          </div>
          <div class="my-2.5 flex w-full items-center" v-if="drilldownData.data.dashboard">
            <OFormSelect
              name="data.tab"
              :options="tabList"
              :label="t('dashboard.selectTabDrilldown')"
              required
              class="w-full"
              :disabled="getTabListLoading.isLoading.value"
              data-test="dashboard-drilldown-tab-select"
            />
          </div>

          <!-- array of variables name and its values -->
          <div class="mt-7.5">
            <div class="mb-2.5 flex items-center justify-between">
              <span
                class="o-input-label text-compact text-input-label-text leading-tight font-medium"
                >{{ t("dashboard.variables") }}</span
              >
              <OButton
                variant="primary"
                size="sm"
                @click="addVariableRow"
                data-test="dashboard-drilldown-add-variable"
                icon-left="add"
              >
                {{ t("common.add") }}
              </OButton>
            </div>
            <div v-for="(variable, index) in drilldownData.data.variables" :key="index">
              <div
                class="mb-2.5 flex items-center gap-2.5"
                :key="JSON.stringify(variableNamesFn ?? {})"
              >
                <OFormCombobox
                  :name="`data.variables[${index}].name`"
                  :placeholder="t('dashboard.name')"
                  search-regex="(.*)"
                  :items="variableNamesFn"
                />
                <OFormCombobox
                  :name="`data.variables[${index}].value`"
                  :placeholder="t('panel.value')"
                  search-regex="(.*)"
                  :items="options.selectedValue"
                />

                <OIcon
                  class="shrink-0 cursor-pointer"
                  size="sm"
                  name="close"
                  @click="() => removeVariableRow(index)"
                  :data-test="`dashboard-drilldown-variable-remove-${index}`"
                />
              </div>
            </div>
          </div>
        </div>
        <!-- radio button for new tab -->
        <div class="mt-2.5">
          <OFormSwitch
            name="data.passAllVariables"
            :label="t('dashboard.passAllCurrentVariables')"
            labelPosition="left"
            data-test="dashboard-drilldown-pass-all-variables"
            size="lg"
          />
        </div>
      </div>

      <!-- radio button for new tab -->
      <div class="mt-2.5">
        <OFormSwitch
          name="targetBlank"
          :label="t('dashboard.openInNewTab')"
          labelPosition="left"
          data-test="dashboard-drilldown-open-in-new-tab"
          size="lg"
        />
      </div>
    </OForm>
  </ODialog>
</template>

<script lang="ts">
import {
  defineAsyncComponent,
  inject,
  nextTick,
  reactive,
  ref,
  defineComponent,
  watch,
  computed,
  onMounted,
  type Ref,
} from "vue";
import OFormToggleGroup from "@/lib/core/ToggleGroup/OFormToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { useRoute } from "vue-router";
import { getAllDashboardsByFolderId, getDashboard, getFoldersList } from "../../../utils/commons";
import useDashboardPanelData from "../../../composables/dashboard/useDashboardPanel";
import { getFieldLabel } from "@/utils/dashboard/fieldLabel";
import DrilldownUserGuide from "@/components/dashboards/addPanel/DrilldownUserGuide.vue";
import OFormCombobox from "@/lib/forms/Combobox/OFormCombobox.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { firstFieldError } from "@/lib/forms/Form/fieldError";
import { useLoading } from "@/composables/useLoading";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormTextarea from "@/lib/forms/Input/OFormTextarea.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import OFormSwitch from "@/lib/forms/Switch/OFormSwitch.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { makeDrilldownPopUpSchema, type DrilldownPopUpForm } from "./DrilldownPopUp.schema";
import { useFolderIcons } from "@/composables/useFolderIcons";
import { folderIconOption } from "@/components/common/sidebar/folderIconOption";
import FolderIcon from "@/components/common/sidebar/FolderIcon.vue";
import { isFlowChart, isRowTimeline } from "@/utils/dashboard/chartTypeGroups";
import { hostmapLabelNames } from "@/utils/dashboard/convertHostmapData";
const QueryEditor = defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue"));

export default defineComponent({
  name: "DrilldownPopUp",
  components: {
    FolderIcon,
    ODialog,
    OForm,
    OFormInput,
    OFormTextarea,
    OFormSelect,
    OFormSwitch,
    OFormToggleGroup,
    OToggleGroupItem,
    DrilldownUserGuide,
    OFormCombobox,
    QueryEditor,
    OButton,
    OIcon,
  },
  props: {
    open: {
      type: Boolean,
      default: false,
    },
    isEditMode: {
      type: Boolean,
      default: false,
    },
    drilldownDataIndex: {
      type: Number,
      default: -1,
    },
    variablesData: {
      type: Object,
      default: () => {
        return {};
      },
    },
  },
  emits: ["close"],
  setup(props, { emit }) {
    const { t } = useI18nTyped();
    const store = useStore();
    const route = useRoute();
    // This dropdown lists dashboard folders, so it reads the dashboards icon scope.
    const { iconFor } = useFolderIcons();
    const dashboardPanelDataPageKey = inject("dashboardPanelDataPageKey", "dashboard");
    const { dashboardPanelData } = useDashboardPanelData(dashboardPanelDataPageKey, t);

    // Inject variablesManager to access all dashboard variables
    const variablesManager = inject<any>("variablesManager", null);

    // Get current dashboard data to access tabs
    const currentDashboardData = inject<any>("currentDashboardData", null);

    const getDefaultDrilldownData = () => ({
      name: "",
      type: "byDashboard",
      targetBlank: false,
      findBy: "name",
      data: {
        logsMode: "auto",
        logsQuery: "",
        url: "",
        folder: "",
        dashboard: "",
        tab: "",
        passAllVariables: true,
        variables: [
          {
            name: "",
            value: "",
          },
        ],
      },
    });

    // Source of the form's seed values: the record in edit mode, blank defaults
    // otherwise. Used both for the working mirror (drilldownData) and the OForm
    // `:default-values`, so they always start in sync.
    const getRecordData = () =>
      props?.isEditMode
        ? JSON.parse(
            JSON.stringify(dashboardPanelData.data.config.drilldown[props?.drilldownDataIndex]),
          )
        : getDefaultDrilldownData();

    // OForm wiring: the form is the sole source (no mirror). Every scalar
    // control is `name=`-only (no v-model). `data.variables[]` is a form-owned
    // field-array (indexed OFormCombobox names). `type`/`logsMode` are
    // OFormToggleGroup (name=-owned); only `logsQuery` (Monaco) is a non-OForm*
    // widget bridged into the schema via setFieldValue. This component creates
    // the form with useOForm and reads it reactively via form.useStore to drive
    // the v-if (type/logsMode/folder/dashboard), the cascades, and the async
    // loaders.
    const drilldownPopUpSchema = makeDrilldownPopUpSchema(t);
    const form = useOForm<DrilldownPopUpForm>({
      defaultValues: getRecordData(),
      schema: drilldownPopUpSchema,
      // forward to the onSubmit defined below (avoids a TDZ ref at setup time)
      onSubmit: (value) => onSubmit(value),
    });

    // Bridge the Monaco logsQuery + cascade resets + array-row mutations into the
    // single form.
    const setField = form.setFieldValue as (name: string, val: unknown) => void;
    const setFormField = (name: string, val: unknown) => {
      setField(name, val);
    };
    // Casts: array-field helpers need real array paths; this facade writes by
    // field keys don't survive DeepKeysOfType and resolve to `never`.
    const addVariableRow = () =>
      (form.pushFieldValue as (field: string, value: unknown) => void)("data.variables", {
        name: "",
        value: "",
      });
    const removeVariableRow = (index: number | string) =>
      (form.removeFieldValue as (field: string, index: number) => void)(
        "data.variables",
        Number(index),
      );

    // Reactive read of the form values (form.useStore) — drives the v-if
    // (type/logsMode/folder/dashboard), the cascades, and the async loaders.
    const drilldownData = form.useStore((s: any) => s.values);
    const dashboardList: any = ref([]);
    const tabList: any = ref([]);

    const getFoldersListLoading = useLoading(async () => {
      await getFoldersList(store);
    });

    // Latest call wins: useLoading drops calls made mid-flight, leaving the list on the old pick.
    const useLatestListLoader = (load: () => Promise<any[]>, list: Ref<any[]>) => {
      const isLoading = ref(false);
      let latestCallId = 0;
      const execute = async () => {
        const callId = ++latestCallId;
        isLoading.value = true;
        let result: any[] = [];
        try {
          result = await load();
        } catch {
          result = [];
        }
        if (callId !== latestCallId) return false;
        list.value = result;
        isLoading.value = false;
        return true;
      };
      return { isLoading, execute };
    };

    const getDashboardListLoading = useLatestListLoader(() => getDashboardList(), dashboardList);
    const getTabListLoading = useLatestListLoader(() => getTabList(), tabList);

    // Sticky so a pick still applies when a later load (e.g. onMounted's) supersedes the watcher's.
    let selectFirstDashboardOnLoad = false;
    let selectFirstTabOnLoad = false;

    const loadTabs = async (selectFirst = false) => {
      if (selectFirst) selectFirstTabOnLoad = true;
      if (!(await getTabListLoading.execute()) || !selectFirstTabOnLoad) return;
      selectFirstTabOnLoad = false;
      setFormField("data.tab", tabList.value[0]?.value ?? "");
    };

    const loadDashboards = async (selectFirst = false) => {
      if (selectFirst) selectFirstDashboardOnLoad = true;
      if (!(await getDashboardListLoading.execute()) || !selectFirstDashboardOnLoad) return;
      selectFirstDashboardOnLoad = false;
      const previousDashboard = drilldownData.value?.data?.dashboard;
      const firstDashboard = dashboardList.value[0]?.value ?? "";
      setFormField("data.dashboard", firstDashboard);
      // Same dashboard name in the new folder does not trigger the dashboard watcher.
      if (firstDashboard === previousDashboard) await loadTabs(true);
    };

    onMounted(async () => {
      await getFoldersListLoading.execute();

      // get dashboard list
      // get tab list
      await loadDashboards();
      await loadTabs();

      // get variables list
      await getvariableNames();
    });

    // on folder change, pick the new folder's first dashboard (its tab follows via the dashboard watcher)
    watch(
      () => drilldownData.value?.data?.folder,
      async (newVal, oldVal) => {
        if (newVal !== oldVal) await loadDashboards(true);
      },
    );

    // on dashboard change, reset tab value (cross-field setFieldValue)
    watch(
      () => drilldownData.value?.data?.dashboard,
      async (newVal, oldVal) => {
        if (newVal !== oldVal) await loadTabs(true);
      },
    );

    // `data.folder` holds the folder NAME here, not its id — see folderList below.
    const selectedFolderIcon = computed(() =>
      iconFor(
        store.state.organizationData.folders?.find(
          (folder: any) => folder.name === drilldownData.value?.data?.folder,
        ),
      ),
    );

    const folderList = computed(() => {
      // if no folders in organization, return []
      if (!store.state.organizationData.folders) {
        return [];
      }
      // make list of options from folders list
      return (
        store.state.organizationData.folders?.map((folder: any) => {
          return {
            label: folder.name,
            value: folder.name,
            // Same FolderIcon the rail and the other folder dropdowns render.
            iconComponent: folderIconOption(iconFor(folder)),
          };
        }) ?? []
      );
    });

    const getDashboardList = async (): Promise<any[]> => {
      // get folder data
      // by using folder name, find folder data
      const folderData = store.state.organizationData.folders?.find(
        (folder: any) => folder.name === drilldownData.value.data.folder,
      );

      // if no folder with same forder name found, return
      if (!folderData) return [];

      // get all dashboards from folder
      const allDashboardList = await getAllDashboardsByFolderId(store, folderData?.folderId);

      // make list of dashboards
      return (
        allDashboardList?.map((dashboard: any) => {
          return {
            label: dashboard.title,
            value: dashboard.title,
          };
        }) ?? []
      );
    };

    const getTabList = async (): Promise<any[]> => {
      // get folder data
      // by using folder name, find folder data
      const folderData = store.state.organizationData.folders?.find(
        (folder: any) => folder.name === drilldownData.value.data.folder,
      );

      // if no folder with same forder name found, return
      if (!folderData) return [];
      const dashboardName = drilldownData.value.data.dashboard;
      // want dashboardId from dashboard name
      // by using dashboard name, find dashboard data
      // get all dashboards from folder
      const allDashboardList = await getAllDashboardsByFolderId(store, folderData?.folderId);

      // get dashboardId from allDashboardList by dashboard name
      const dashboardId = allDashboardList?.find(
        (dashboard: any) => dashboard.title === dashboardName,
      )?.dashboardId;

      if (!dashboardId) return [];

      // get dashboard data
      // by using dashboard name, find dashboard data
      const dashboardData = await getDashboard(store, dashboardId, folderData?.folderId);

      // if no dashboard with same dashboard name found, return
      if (!dashboardData) return [];

      // make list of tabs
      return (
        dashboardData?.tabs?.map((tab: any) => {
          return {
            label: tab.name,
            value: tab.name,
          };
        }) ?? []
      );
    };

    // @submit fires only after the Zod schema passes (name required +
    // type-conditional url/logsQuery/folder/dashboard/tab rules). The validated
    // `value` carries every field, including the form-owned `data.variables[]`
    // rows.
    const onSubmit = async (value: DrilldownPopUpForm) => {
      const record = JSON.parse(JSON.stringify(value));
      // if editmode then made changes
      // else add new drilldown
      if (props?.isEditMode) {
        dashboardPanelData.data.config.drilldown[props?.drilldownDataIndex] = record;
      } else {
        dashboardPanelData.data.config.drilldown.push(record);
      }
      emit("close");
    };

    const options: any = reactive({
      selectedValue: [],
      selectedName: [],
    });

    //want label for dropdown in input and value for its input value
    const selectedValue = computed(() => {
      let selectedValues: any = [];

      // Get only visible variables (global, current tab, current panel) from variablesManager
      // If manager is not available, fall back to props.variablesData
      let allVariables: any[] = [];

      if (variablesManager && variablesManager.variablesData) {
        // Get the current panel ID and tab ID
        const currentPanelId = dashboardPanelData.data.id;
        // Get current tab ID from route query or first tab in dashboard
        const currentTabId =
          (route.query.tab as string) || currentDashboardData?.data?.tabs?.[0]?.tabId || "";

        // Use getAllVisibleVariables to get only global + current tab + current panel variables
        if (variablesManager.getAllVisibleVariables) {
          allVariables = variablesManager.getAllVisibleVariables(currentTabId, currentPanelId);
        } else {
          // Fallback: manually merge global + current tab + current panel
          const globalVars = variablesManager.variablesData.global || [];
          const tabVars =
            (currentTabId && variablesManager.variablesData.tabs?.[currentTabId]) || [];
          const panelVars =
            (currentPanelId && variablesManager.variablesData.panels?.[currentPanelId]) || [];

          allVariables = [...globalVars, ...tabVars, ...panelVars];
        }
      } else {
        // Fallback to props.variablesData
        allVariables = props?.variablesData?.values || [];
      }

      const variableListName =
        allVariables
          ?.filter((variable: any) => variable.type !== "dynamic_filters")
          ?.map((variable: any) => ({
            label: variable.name,
            value: "${" + variable.name + "}",
          })) ?? [];

      if (isFlowChart(dashboardPanelData.data.type)) {
        selectedValues = [
          { label: t("dashboard.edgeSource"), value: "${edge.__source}" },
          { label: t("dashboard.edgeTarget"), value: "${edge.__target}" },
          { label: t("dashboard.edgeValue"), value: "${edge.__value}" },
          { label: t("dashboard.nodeName"), value: "${node.__name}" },
          { label: t("dashboard.nodeValue"), value: "${node.__value}" },
          ...variableListName,
        ];
      } else if (dashboardPanelData.data.type === "table") {
        dashboardPanelData.data.queries.forEach((query: any) => {
          const panelFields = [
            ...query.fields.x,
            ...query.fields.y,
            ...query.fields.z,
            ...variableListName,
          ];
          panelFields.forEach((field) => {
            const displayName =
              getFieldLabel(field, dashboardPanelData.data.config, query.customQuery) ||
              field.alias;
            selectedValues.push({
              label: displayName,
              value: '${row.field["' + displayName + '"]}',
            });
          });
        });
      } else if (dashboardPanelData.data.type === "treemap") {
        selectedValues = [
          { label: t("dashboard.seriesName"), value: "${series.__name}" },
          { label: t("dashboard.seriesValue"), value: "${series.__value}" },
          { label: t("dashboard.treemapTilePath"), value: "${series.__path}" },
          ...variableListName,
        ];
      } else if (
        ["pie", "donut", "gauge", "bar-gauge", "sunburst", "funnel", "boxplot"].includes(
          dashboardPanelData.data.type,
        )
      ) {
        selectedValues = [
          { label: t("dashboard.seriesName"), value: "${series.__name}" },
          { label: t("dashboard.seriesValue"), value: "${series.__value}" },
          ...variableListName,
        ];
      } else if (isRowTimeline(dashboardPanelData.data.type)) {
        selectedValues = [
          { label: t("dashboard.seriesName"), value: "${series.__name}" },
          { label: t("dashboard.seriesValue"), value: "${series.__value}" },
          { label: t("dashboard.segmentStart"), value: "${series.__start}" },
          { label: t("dashboard.segmentEnd"), value: "${series.__end}" },
          ...variableListName,
        ];
      } else if (dashboardPanelData.data.type === "hostmap") {
        selectedValues = [
          { label: t("dashboard.hostmapCellName"), value: "${series.__name}" },
          { label: t("dashboard.seriesValue"), value: "${series.__value}" },
          { label: t("dashboard.hostmapCellGroup"), value: "${series.__group}" },
          ...hostmapLabelNames(dashboardPanelData.data).map((label) => ({
            label,
            value: "${series.labels." + label + "}",
          })),
          ...variableListName,
        ];
      } else if (dashboardPanelData.data.type === "metric") {
        selectedValues = [
          { label: t("dashboard.seriesValue"), value: "${series.__value}" },
          ...variableListName,
        ];
      } else {
        selectedValues = [
          { label: t("dashboard.seriesName"), value: "${series.__name}" },
          { label: t("dashboard.seriesValue"), value: "${series.__value}" },
          { label: t("dashboard.axisValue"), value: "${series.__axisValue}" },
          ...variableListName,
        ];
      }
      return selectedValues;
    });

    // Assign selectedValue to options object
    options.selectedValue = selectedValue;

    const variableNamesFn = ref([]);

    const getvariableNames = async () => {
      if (drilldownData.value.data.folder && drilldownData.value.data.dashboard) {
        const folder = store.state.organizationData.folders.find(
          (folder: any) => folder.name === drilldownData.value.data.folder,
        );

        const allDashboardData = await getAllDashboardsByFolderId(store, folder.folderId);

        const dashboardId = allDashboardData?.find(
          (dashboard: any) => dashboard.title === drilldownData.value.data.dashboard,
        )?.dashboardId;

        if (!dashboardId) {
          variableNamesFn.value = [];
          return;
        }
        const dashboardData = await getDashboard(store, dashboardId, folder?.folderId);

        if (dashboardData) {
          const optionsList = dashboardData.variables.list.map((variable: any) => ({
            label: variable.name,
            value: variable.name,
          }));
          variableNamesFn.value = optionsList;
        } else {
          variableNamesFn.value = [];
        }
      }
    };

    watch(
      drilldownData,
      async (newData) => {
        if (newData.data.folder && newData.data.dashboard) {
          await getvariableNames();
        } else {
          variableNamesFn.value = [];
        }
      },
      { deep: true },
    );

    watch(
      () => props.open,
      async (isOpen) => {
        if (!isOpen) {
          // This component is NOT v-if'd (parent only toggles `:open`), so the
          // useOForm form is created once and PERSISTS across opens. Reset it on
          // CLOSE to clear submit-state + errors — otherwise a failed submit's
          // errors linger when the dialog is reopened (the on-open reset alone
          // races with the dialog body remounting and doesn't refresh the
          // already-rendered errors). Resetting on close has no remount race.
          form.reset(getRecordData());
          return;
        }

        // Re-baseline the OForm to the freshly-seeded record on each open.
        // `:default-values` is read once at mount; the overlay may keep the body
        // mounted, so reset here (clears submit-state → no post-open "required"
        // flash). The read-only projection picks the values back up.
        await nextTick();
        form.reset(getRecordData());

        // NOTE: dependent lists are loaded in onMounted + refreshed by the
        // folder / dashboard / drilldownData watches — do NOT re-fetch them
        // here. Refreshing on every open resets the selected org when
        // navigating away.
      },
    );

    // bare Monaco editor → bridge into the form for superRefine
    const updateQueryValue = (value: string) => {
      setFormField("data.logsQuery", value);
    };

    return {
      t,
      form,
      firstFieldError,
      dashboardPanelData,
      drilldownData,
      delete: "delete",
      store,
      folderList,
      selectedFolderIcon,
      dashboardList,
      tabList,
      options,
      variableNamesFn,
      updateQueryValue,
      addVariableRow,
      removeVariableRow,
      getFoldersListLoading,
      getDashboardListLoading,
      getTabListLoading,
    };
  },
});
</script>
