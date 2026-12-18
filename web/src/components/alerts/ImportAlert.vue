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
  <BaseImport
    ref="baseImportRef"
    :title="t('alerts.importAlertTitle')"
    test-prefix="alert"
    class="min-h-0 flex-1"
    :is-importing="isAlertImporting"
    @back="router.back()"
    @cancel="router.back()"
    @import="importJson"
  >
    <!-- The destination folder applies to both tabs, so it sits above the file and URL inputs -->
    <template #above-input>
      <div class="w-full max-w-sm" data-test="alert-folder-dropdown">
        <SelectFolderDropDown
          :type="'alerts'"
          @folder-selected="updateActiveFolderId"
          :activeFolderId="activeFolderId"
        />
      </div>
    </template>

    <template #url-input-section="{ url, updateUrl }">
      <div class="my-[0.725rem]">
        <OInput
          data-test="alert-import-url-input"
          :model-value="url"
          size="md"
          @update:model-value="updateUrl"
          :label="t('dashboard.addURL')"
        />
      </div>
    </template>

    <template #file-input-section="{ jsonFiles, updateFiles, clearRejectedJson }">
      <div class="mb-1">
        <OFile
          data-test="alert-import-json-file-input"
          :label="t('dashboard.selectFile')"
          :model-value="jsonFiles"
          @update:model-value="updateFiles"
          accept=".json"
          multiple
          :validate="validateJsonFile"
          @rejected="clearRejectedJson"
        />
      </div>
    </template>

    <!-- Output Section with Alert-specific Error Display -->
    <template #output-content>
      <div class="border-border-default flex h-full w-full flex-col border-s">
        <div
          v-if="alertErrorsToDisplay.length > 0"
          class="text-text-heading shrink-0 py-3 text-center text-sm font-semibold"
        >
          {{ t("dashboard.importDashboardPage.errorValidations") }}
        </div>
        <div v-else class="text-text-heading shrink-0 py-3 text-center text-sm font-semibold">
          {{ t("alerts.outputMessages") }}
        </div>
        <OSeparator class="mt-1 shrink-0" />
        <div class="error-report-container min-h-0 flex-1 resize-none overflow-auto">
          <!-- Alert Errors Section -->
          <div class="mb-2.5 p-2.5" v-if="alertErrorsToDisplay.length > 0">
            <div class="error-list">
              <!-- Iterate through the outer array -->
              <div
                v-for="(errorGroup, index) in alertErrorsToDisplay"
                :key="index"
                :data-test="`alert-import-error-${index}`"
              >
                <!-- Iterate through each inner array (the individual error message) -->
                <div
                  v-for="(errorMessage, errorIndex) in errorGroup"
                  :key="errorIndex"
                  class="px-0 py-1.25 text-sm"
                  :data-test="`alert-import-error-${index}-${errorIndex}`"
                >
                  <span
                    class="text-status-negative"
                    v-if="typeof errorMessage === 'object' && errorMessage.field == 'alert_name'"
                  >
                    {{ errorMessage.message }}

                    <div class="w-75">
                      <OInput
                        data-test="alert-import-name-input"
                        :model-value="userSelectedAlertName[index] || ''"
                        :label="raw(t('alerts.name') + ' *')"
                        :error="!userSelectedAlertName[index]?.toString().trim()"
                        :error-message="t('alerts.validation.fieldRequired')"
                        @update:model-value="
                          (val) => {
                            userSelectedAlertName[index] = val as string;
                            updateAlertName(val as string, alertErrorItems[index]);
                          }
                        "
                      />
                    </div>
                  </span>
                  <!-- Check if the errorMessage is an object, if so, display the 'message' property -->
                  <span
                    class="text-status-negative"
                    v-else-if="
                      typeof errorMessage === 'object' && errorMessage.field == 'stream_name'
                    "
                  >
                    {{ errorMessage.message }}
                    <div class="w-75">
                      <OSelect
                        data-test="alert-import-stream-name-input"
                        :model-value="userSelectedStreamName[index] || ''"
                        :options="streamList"
                        :label="raw(t('alerts.stream_name') + ' *')"
                        searchable
                        :error="!userSelectedStreamName[index]"
                        :error-message="t('alerts.validation.fieldRequired')"
                        @update:model-value="
                          (val) => {
                            userSelectedStreamName[index] = val as string;
                            updateStreamFields(val as string, alertErrorItems[index]);
                          }
                        "
                      />
                    </div>
                  </span>
                  <span
                    class="text-status-negative"
                    v-else-if="
                      typeof errorMessage === 'object' && errorMessage.field == 'destination_name'
                    "
                  >
                    {{ errorMessage.message }}
                    <div>
                      <OSelect
                        data-test="alert-import-destination-name-input"
                        :model-value="userSelectedDestinations[index] || []"
                        :options="filteredDestinations"
                        :label="t('alerts.destinationsLabel')"
                        :placeholder="t('alerts.summary.noDestination')"
                        :help-text="
                          userSelectedDestinations[index]?.length
                            ? undefined
                            : t('alerts.alertSettings.noDestinationNote')
                        "
                        multiple
                        searchable
                        @search="filterDestinations"
                        class="w-75!"
                        @update:model-value="
                          (val) => {
                            userSelectedDestinations[index] = val as string[];
                            updateUserSelectedDestinations(val as string[], alertErrorItems[index]);
                          }
                        "
                      />
                    </div>
                  </span>
                  <span
                    class="text-status-negative"
                    v-else-if="
                      typeof errorMessage === 'object' && errorMessage.field == 'stream_type'
                    "
                  >
                    {{ errorMessage.message }}
                    <div>
                      <OSelect
                        data-test="alert-import-stream-type-input"
                        :model-value="userSelectedStreamType[index] || ''"
                        :options="streamTypes"
                        :label="raw(t('alerts.streamType') + ' *')"
                        class="w-75!"
                        :error="!userSelectedStreamType[index]"
                        :error-message="t('alerts.validation.fieldRequired')"
                        @update:model-value="
                          (val) => {
                            userSelectedStreamType[index] = val as string;
                            updateStreams(val as string, alertErrorItems[index]);
                          }
                        "
                      />
                    </div>
                  </span>
                  <span
                    class="text-status-negative"
                    v-else-if="typeof errorMessage === 'object' && errorMessage.field == 'timezone'"
                  >
                    {{ errorMessage.message }}
                    <div>
                      <OSelect
                        data-test="alert-import-timezone-input"
                        :model-value="userSelectedTimezone[index] || ''"
                        :options="timezoneSelectOptions"
                        :label="t('alerts.timezoneRequiredLabel')"
                        searchable
                        @search="timezoneFilterFn"
                        class="w-75!"
                        :error="!userSelectedTimezone[index]"
                        :error-message="t('alerts.validation.fieldRequired')"
                        @update:model-value="
                          (val) => {
                            userSelectedTimezone[index] = val as string;
                            updateTimezone(val as string, alertErrorItems[index]);
                          }
                        "
                      />
                    </div>
                  </span>

                  <!-- Errors with no inline fix-up are pushed as plain strings, and must read as errors too. -->
                  <span v-else class="text-status-negative">{{ errorMessage }}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="mb-2.5 p-2.5" v-if="alertCreators.length > 0">
            <div class="text-primary mb-2.5 text-base" data-test="alert-import-creation-title">
              {{ t("alerts.alertCreationTitle") }}
            </div>
            <div
              class="error-list"
              v-for="(val, index) in alertCreators"
              :key="index"
              :data-test="`alert-import-creation-${index}`"
            >
              <div
                :class="{
                  'px-0 py-1.25 text-sm font-bold': true,
                  'text-green': val.success,
                  'text-status-negative': !val.success,
                }"
                :data-test="`alert-import-creation-${index}-message`"
              >
                <pre>{{ val.message }}</pre>
              </div>
            </div>
          </div>
        </div>
      </div>
    </template>
  </BaseImport>
</template>

<script lang="ts">
import { useTimezoneOptions } from "@/composables/useTimezoneOptions";
import { timezoneSearchText } from "@/utils/timezoneAliases";
import { defineComponent, ref, onMounted, computed, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import alertsService from "../../services/alerts";
import { saveAnomalyConfigMutation } from "@/services/anomaly_detection.queries";
import { useMutation } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query";
import { anomalyBandPayload, anomalySensitivityPayload } from "@/composables/useAlertForm";
import useStreams from "@/composables/useStreams";
import BaseImport from "../common/BaseImport.vue";
import SelectFolderDropDown from "../common/sidebar/SelectFolderDropDown.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OFile from "@/lib/forms/File/OFile.vue";
import { createJsonFileValidator } from "@/lib/forms/File/validateJsonFile";
import { toast } from "@/lib/feedback/Toast/useToast";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import {
  detectConditionsVersion,
  convertV0ToV2,
  convertV1ToV2,
  convertV1BEToV2,
  ensureUnaryConditionValues,
} from "@/utils/alerts/alertDataTransforms";
import { isUnaryOperator } from "@/utils/alerts/conditionsFormatter";
import { ALERT_LIST_ALL_STATES } from "@/utils/alerts/alertListLink";

export default defineComponent({
  name: "ImportAlert",
  components: {
    OSeparator,
    BaseImport,
    SelectFolderDropDown,
    OInput,
    OSelect,
    OFile,
  },
  props: {
    destinations: {
      type: Array,
      default: () => [],
    },
    templates: {
      type: Array,
      default: () => [],
    },
    alerts: {
      type: Array,
      default: () => [],
    },
    folderId: {
      type: String,
      default: "",
    },
  },
  emits: ["update:destinations", "update:templates", "update:alerts"],
  setup(props, { emit }) {
    type ErrorMessage = {
      field: string;
      message: I18nText;
    };
    type alertCreator = {
      message: I18nText;
      success: boolean;
    }[];

    type AlertErrors = (ErrorMessage | string)[][];
    const { t } = useI18nTyped();
    const validateJsonFile = createJsonFileValidator(t);
    const store = useStore();
    const router = useRouter();

    const { getStreams } = useStreams(t);

    const baseImportRef = ref<any>(null);
    const alertErrorsToDisplay = ref<AlertErrors>([]);
    // The JSON item each error group belongs to; groups skip the items that passed.
    const alertErrorItems = ref<number[]>([]);
    const templateErrorsToDisplay = ref<any>([]);
    const destinationErrorsToDisplay = ref<any>([]);
    const userSelectedDestinations = ref<string[][]>([]);
    const userSelectedAlertName = ref<string[]>([]);

    const alertCreators = ref<alertCreator>([]);
    const destinationCreators = ref<any>([]);
    const streamList = ref<any>([]);
    const streams = ref<any>({});
    const userSelectedStreamName = ref<string[]>([]);
    const userSelectedStreamType = ref<string[]>([]);
    const filteredDestinations = ref<string[]>([]);

    // Use computed to directly reference BaseImport's jsonArrayOfObj
    const jsonArrayOfObj = computed({
      get: () => baseImportRef.value?.jsonArrayOfObj || [],
      set: (val) => {
        if (baseImportRef.value) {
          baseImportRef.value.jsonArrayOfObj = val;
        }
      },
    });
    const streamTypes = ["logs", "metrics", "traces"];
    const anomalyOrgId = useOrgId();
    // The anomaly import branch is a create; the mutation drops the anomaly scope.
    const createAnomalyConfig = useMutation(() =>
      saveAnomalyConfigMutation(anomalyOrgId.value, () => undefined),
    );

    const selectedFolderId = ref<any>(
      props.folderId || router.currentRoute.value.query.folder || "default",
    );
    const activeFolderId = ref(
      props.folderId ||
        router.currentRoute.value.query.folder ||
        router.currentRoute.value.query?.folderId,
    );
    const activeFolderAlerts = ref<any>([]);
    const isAlertImporting = ref(false);

    const getFormattedDestinations: any = computed(() => {
      return props.destinations.map((destination: any) => {
        return destination.name;
      });
    });

    // Keep filteredDestinations in sync with the destinations prop so the
    // dropdown is pre-populated on first open (OSelect @search only fires
    // on user input, not on initial open).
    watch(
      () => props.destinations,
      () => {
        filteredDestinations.value = getFormattedDestinations.value;
      },
      { immediate: true, deep: true },
    );

    const userSelectedTimezone = ref<string[]>([]);

    const {
      browserTz,
      browserTimeValue: browserTime,
      zones: timezoneOptions,
    } = useTimezoneOptions({ browserEntry: true });
    const filteredTimezone = ref<any>([...timezoneOptions.value]);

    const timezoneSelectOptions = computed(() =>
      (filteredTimezone.value as string[]).map((tz: string) =>
        tz === browserTime
          ? { label: t("common.browserTimeWithZone", { zone: browserTz }), value: tz }
          : { label: raw(tz), value: tz, searchText: timezoneSearchText(tz) },
      ),
    );

    const updateUserSelectedDestinations = (destinations: string[], index: number) => {
      if (baseImportRef.value?.jsonArrayOfObj[index]) {
        baseImportRef.value.jsonArrayOfObj[index].destinations = destinations;
        // Directly update jsonStr without triggering editor re-render
        baseImportRef.value.jsonStr = JSON.stringify(baseImportRef.value.jsonArrayOfObj, null, 2);
      }
    };

    const updateStreamFields = (stream_name: string, index: number) => {
      if (baseImportRef.value?.jsonArrayOfObj[index]) {
        baseImportRef.value.jsonArrayOfObj[index].stream_name = stream_name;
        // Directly update jsonStr without triggering editor re-render
        baseImportRef.value.jsonStr = JSON.stringify(baseImportRef.value.jsonArrayOfObj, null, 2);
      }
    };

    const updateAlertName = (alertName: string, index: number) => {
      if (baseImportRef.value?.jsonArrayOfObj[index]) {
        baseImportRef.value.jsonArrayOfObj[index].name = alertName;
        // Directly update jsonStr without triggering editor re-render
        baseImportRef.value.jsonStr = JSON.stringify(baseImportRef.value.jsonArrayOfObj, null, 2);
      }
    };

    onMounted(() => {
      activeFolderId.value =
        props.folderId ||
        router.currentRoute.value.query?.folder ||
        router.currentRoute.value.query?.folderId;
      getActiveFolderAlerts(selectedFolderId.value);
    });

    const importJson = async ({ jsonStr: jsonString }: any) => {
      alertErrorsToDisplay.value = [];
      alertErrorItems.value = [];
      templateErrorsToDisplay.value = [];
      destinationErrorsToDisplay.value = [];
      alertCreators.value = [];
      destinationCreators.value = [];

      try {
        // A refused file leaves the editor empty too, so "empty" would misname a file that has content.
        if (!jsonString || jsonString.trim() === "") {
          throw new Error(t("alerts.import.nothingToImport"));
        }

        const parsedJson = JSON.parse(jsonString);
        // Convert single object to array if needed
        jsonArrayOfObj.value = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
        if (jsonArrayOfObj.value.length === 0) {
          throw new Error(t("alerts.import.jsonStringEmpty"));
        }
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.message || t("alerts.import.invalidJsonFormat"),
        });
        // Reset BaseImport's importing flag on validation error
        if (baseImportRef.value) {
          baseImportRef.value.isImportingLocal = false;
        }
        return;
      }

      let allAlertsCreated = true;
      isAlertImporting.value = true;
      // Fresh names for the target folder, so an import started before the mount fetch is still checked.
      await getActiveFolderAlerts(selectedFolderId.value);

      // Process each object in the array
      for (const [index, jsonObj] of jsonArrayOfObj.value.entries()) {
        const success = await processJsonObject(jsonObj, index + 1);
        if (!success) {
          allAlertsCreated = false;
        }
      }

      if (allAlertsCreated) {
        toast({
          variant: "success",
          message: t("toastMessages.alerts.alertsImportedSuccessfully", {
            count: jsonArrayOfObj.value.length,
          }),
        });

        // Delay navigation to allow Monaco editor to complete all debounced operations
        // Monaco has a 300ms debounce, so we wait 400ms to be safe
        setTimeout(() => {
          router.push({
            name: "alertList",
            query: {
              org_identifier: store.state.selectedOrganization.identifier,
              folder: selectedFolderId.value,
              state: ALERT_LIST_ALL_STATES,
            },
          });
        }, 400);
      }

      isAlertImporting.value = false;

      // Reset BaseImport's importing flag
      if (baseImportRef.value) {
        baseImportRef.value.isImportingLocal = false;
      }
    };

    const importAnomalyConfig = async (jsonObj: any, index: number) => {
      try {
        // Convert the exported anomaly config (GET format) back to the create (POST) format.
        const budgetPerDay = jsonObj.alert_budget_per_day ?? null;
        const payload: any = {
          alert_type: "anomaly_detection",
          name: jsonObj.name,
          description: jsonObj.description || undefined,
          stream_name: jsonObj.stream_name,
          stream_type: jsonObj.stream_type,
          // The flattened Alert reads an absent flag as false, which overrides create's default of on.
          enabled: jsonObj.enabled ?? true,
          priority: jsonObj.priority ?? undefined,
          tags: Array.isArray(jsonObj.tags) ? jsonObj.tags : [],
          // Destinations ride the flattened Alert; nested in anomaly_config they are dropped unread.
          destinations: jsonObj.alert_destinations ?? [],
          anomaly_config: {
            detection_function: jsonObj.detection_function,
            histogram_interval: jsonObj.histogram_interval,
            schedule_interval: jsonObj.schedule_interval,
            detection_window_seconds: jsonObj.detection_window_seconds,
            training_window_days: jsonObj.training_window_days,
            // Absent must mean the create path's default, not the operator's explicit "Never" (0).
            retrain_interval_days: jsonObj.retrain_interval_days ?? 7,
            ...anomalySensitivityPayload(budgetPerDay, jsonObj.threshold ?? 97),
            ...anomalyBandPayload(jsonObj, budgetPerDay !== null),
            query_mode: jsonObj.query_mode ?? "filters",
            filters: jsonObj.filters ?? [],
            custom_sql: jsonObj.custom_sql ?? "",
            alert_enabled: jsonObj.alert_enabled ?? true,
            template: jsonObj.template || null,
          },
        };
        // This branch returns before the regular path's refresh below, so it emits its own.
        await createAnomalyConfig.mutateAsync({
          payload,
          folderId: selectedFolderId.value || "default",
        });
        alertCreators.value.push({
          message: t("alerts.import.anomalyImportSuccess", { index, name: jsonObj.name }),
          success: true,
        });
        emit("update:alerts", store, selectedFolderId.value);
        rememberImportedName(jsonObj.name);
        return true;
      } catch (e: any) {
        alertCreators.value.push({
          message: t("alerts.import.anomalyImportFailed", {
            index,
            name: jsonObj.name,
            reason: e?.response?.data?.message || t("alerts.import.unknownError"),
          }),
          success: false,
        });
        return false;
      }
    };

    const processJsonObject = async (jsonObj: any, index: number) => {
      try {
        // Anomaly detection configs have anomaly_id — route to separate import path.
        // Regular alert flow is completely unchanged.
        if (jsonObj.anomaly_id !== undefined) {
          // The alert list shows anomaly configs beside alerts, so they share the name check.
          if (isNameTaken(jsonObj.name)) {
            alertErrorsToDisplay.value.push([nameTakenError(jsonObj.name, index)]);
            alertErrorItems.value.push(index - 1);
            return false;
          }
          return await importAnomalyConfig(jsonObj, index);
        }

        const isValidAlert = await validateAlertInputs(jsonObj, index);
        if (!isValidAlert) {
          return false;
        }

        if (alertErrorsToDisplay.value.length === 0 && isValidAlert) {
          return await createAlert(jsonObj, index, selectedFolderId.value);
        }
      } catch (e: any) {
        toast({
          variant: "error",
          message: t("toastMessages.alerts.errorImportingAlertPleaseCheck"),
        });
        return false;
      }
      return false;
    };

    // Mirrors the server's TZ_OFFSET_RANGE_MINUTES.
    const isValidTzOffset = (offset: unknown) =>
      Number.isInteger(offset) && Math.abs(offset as number) <= 1439;

    const validateAlertInputs = async (input: any, index: number) => {
      let alertErrors: (string | ErrorMessage)[] = [];

      // 1. Validate 'name' field
      if (!input.name || typeof input.name !== "string" || input.name.trim() === "") {
        alertErrors.push({
          message: t("alerts.import.nameRequired", { index }),
          field: "alert_name",
        });
      } else if (isNameTaken(input.name)) {
        // The server matches by id only, so a taken name would silently create a second alert.
        alertErrors.push(nameTakenError(input.name, index));
      }

      // 3. Validate 'stream_type' field
      const validStreamTypes = ["logs", "metrics", "traces"];
      if (!input.stream_type || !validStreamTypes.includes(input.stream_type)) {
        alertErrors.push({
          message: t("alerts.import.streamTypeInvalid", { index }),
          field: "stream_type",
        });
      }

      try {
        const streamResponse: any = await getStreams(input.stream_type, false);
        streamList.value = streamResponse.list.map((stream: any) => stream.name);
      } catch (e) {
        const err: any = {
          message: t("alerts.import.streamListFetchFailed", { index }),
          field: "stream_list",
        };
        alertErrors.push(err);
      }

      // 4. Validate 'stream_name' field
      if (
        !input.stream_name ||
        typeof input.stream_name !== "string" ||
        !streamList.value.includes(input.stream_name)
      ) {
        alertErrors.push({
          message: t("alerts.import.streamNameInvalid", { index }),
          field: "stream_name",
        });
      }

      // 5. Validate 'is_real_time' field
      if (typeof input.is_real_time !== "boolean") {
        alertErrors.push(t("alerts.import.isRealTimeBoolean", { index }));
      }

      // 6. Validate 'query_condition' field
      if (!input.query_condition || typeof input.query_condition !== "object") {
        alertErrors.push(t("alerts.import.queryConditionRequired", { index }));
      } else if (input.query_condition.conditions) {
        const validateV2Condition = (item: any): boolean => {
          if (item.filterType === "group") {
            // V2 group - validate it has conditions array
            if (!Array.isArray(item.conditions)) {
              alertErrors.push(t("alerts.import.v2GroupConditionsArray", { index }));
              return false;
            }
            // Recursively validate nested conditions
            return item.conditions.every((nestedItem: any) => validateV2Condition(nestedItem));
          } else if (item.filterType === "condition") {
            // V2 condition - validate required fields
            if (
              !item.column ||
              !item.operator ||
              (item.value === undefined && !isUnaryOperator(item.operator))
            ) {
              alertErrors.push(t("alerts.import.v2ConditionFieldsRequired", { index }));
              return false;
            }
            // Validate operator for custom type
            if (
              input.query_condition.type === "custom" &&
              ![
                "=",
                "!=",
                ">",
                "<",
                ">=",
                "<=",
                "Contains",
                "NotContains",
                "contains",
                "not_contains",
              ].includes(item.operator) &&
              !isUnaryOperator(item.operator)
            ) {
              alertErrors.push(
                t("alerts.import.invalidOperator", { index, operator: item.operator }),
              );
              return false;
            }
            return true;
          }
          return true;
        };

        const validateV1Condition = (condition: any) => {
          // Check if it's a simple condition (V0/V1 format)
          if (
            condition.column &&
            condition.operator &&
            (condition.value !== undefined || isUnaryOperator(condition.operator))
          ) {
            if (
              input.query_condition.type === "custom" &&
              ![
                "=",
                "!=",
                ">",
                "<",
                ">=",
                "<=",
                "Contains",
                "NotContains",
                "contains",
                "not_contains",
              ].includes(condition.operator) &&
              !isUnaryOperator(condition.operator)
            ) {
              alertErrors.push(t("alerts.import.invalidQueryConditionOperator", { index }));
            }
            return;
          }

          // Check if it's a nested condition with 'and' or 'or' (V1 format)
          if (condition.and || condition.or) {
            const conditions = condition.and || condition.or;
            if (!Array.isArray(conditions)) {
              alertErrors.push(t("alerts.import.andOrConditionsArray", { index }));
              return;
            }
            conditions.forEach(validateV1Condition);
            return;
          }

          // If neither a simple condition nor a nested condition
          alertErrors.push(t("alerts.import.invalidConditionFormat", { index }));
        };

        let conditionsToValidate = input.query_condition.conditions;

        // Check if conditions is wrapped with version field (new format from backend)
        if (conditionsToValidate.version !== undefined) {
          // Wrapped format: { version: 2, conditions: {...} }
          conditionsToValidate = conditionsToValidate.conditions;
        }

        // Determine format and validate accordingly
        if (Array.isArray(conditionsToValidate)) {
          // V0 format - flat array of conditions
          conditionsToValidate.forEach((condition: any) => {
            if (
              !condition.column ||
              !condition.operator ||
              (condition.value === undefined && !isUnaryOperator(condition.operator))
            ) {
              alertErrors.push(t("alerts.import.queryConditionFieldsRequired", { index }));
            }
          });
        } else if (conditionsToValidate.filterType === "group") {
          // V2 format - new structure with filterType
          validateV2Condition(conditionsToValidate);
        } else if (conditionsToValidate.and || conditionsToValidate.or) {
          // V1 format - nested conditions with and/or
          validateV1Condition(conditionsToValidate);
        } else {
          // Unknown format
          alertErrors.push(t("alerts.import.unrecognizedQueryConditionFormat", { index }));
        }
      }
      const queryCondition = input.query_condition ?? {};
      // 7. Validate 'sql' and 'promql'
      if (queryCondition.type === "sql" && typeof queryCondition.sql !== "string") {
        alertErrors.push(t("alerts.import.sqlRequired", { index }));
      }

      if (queryCondition.type === "promql" && typeof queryCondition.promql !== "string") {
        alertErrors.push(t("alerts.import.promqlRequired", { index }));
      }

      // 8. Validate 'vrl_function'
      if (queryCondition.vrl_function && typeof queryCondition.vrl_function !== "string") {
        alertErrors.push(t("alerts.import.vrlFunctionString", { index }));
      }

      // 9. Validate 'multi_time_range'
      if (
        queryCondition.type === "custom" &&
        queryCondition.multi_time_range !== null &&
        (!Array.isArray(queryCondition.multi_time_range) ||
          queryCondition.multi_time_range.length > 0)
      ) {
        alertErrors.push(t("alerts.import.multiTimeRangeEmpty", { index }));
      }

      // 10. Validate 'trigger_condition'
      const triggerCondition = input.trigger_condition;
      if (!triggerCondition || typeof triggerCondition !== "object") {
        alertErrors.push(t("alerts.import.triggerConditionRequired", { index }));
      } else {
        if (
          isNaN(Number(triggerCondition.period)) ||
          triggerCondition.period < 1 ||
          typeof triggerCondition.period !== "number"
        ) {
          alertErrors.push(t("alerts.import.periodPositiveNumber", { index }));
        }

        const validOperators = ["=", "!=", ">=", "<=", ">", "<", "Contains", "NotContains"];
        if (!validOperators.includes(triggerCondition.operator)) {
          alertErrors.push(t("alerts.import.triggerOperatorInvalid", { index }));
        }

        // The server checks frequency only for interval alerts; a cron schedule ignores it.
        if (
          triggerCondition.frequency_type !== "cron" &&
          (isNaN(Number(triggerCondition.frequency)) ||
            triggerCondition.frequency < 1 ||
            typeof triggerCondition.frequency !== "number")
        ) {
          alertErrors.push(t("alerts.import.frequencyPositiveNumber", { index }));
        }

        if (triggerCondition.cron && typeof triggerCondition.cron !== "string") {
          alertErrors.push(t("alerts.import.cronExpressionString", { index }));
        }

        if (!Number.isInteger(triggerCondition.threshold)) {
          alertErrors.push(t("alerts.import.thresholdWholeNumber", { index }));
        }

        if (
          isNaN(Number(triggerCondition.silence)) ||
          triggerCondition.silence < 0 ||
          typeof triggerCondition.silence !== "number"
        ) {
          alertErrors.push(t("alerts.import.silenceNonNegativeNumber", { index }));
        }

        if (
          (triggerCondition.frequency_type !== "minutes" &&
            triggerCondition.frequency_type !== "cron") ||
          typeof triggerCondition.frequency_type !== "string"
        ) {
          alertErrors.push(t("alerts.import.frequencyTypeInvalid", { index }));
        }

        if (
          triggerCondition.frequency_type === "cron" &&
          (typeof triggerCondition.cron !== "string" || triggerCondition.cron.trim() === "")
        ) {
          alertErrors.push(t("alerts.import.cronExpressionInvalid", { index }));
        }
      }

      // Absent, empty or null is valid; createAlert sends null as an empty list.
      if (input.destinations != null && !Array.isArray(input.destinations)) {
        alertErrors.push({
          message: t("alerts.import.destinationsArray", { index }),
          field: "destination_name",
        });
      }

      if (typeof input.enabled !== "boolean") {
        alertErrors.push(t("alerts.import.enabledBoolean", { index }));
      }

      if (input.tz_offset != null && !isValidTzOffset(input.tz_offset)) {
        alertErrors.push(t("alerts.import.tzOffsetNumber", { index }));
      }

      if (
        triggerCondition &&
        ((triggerCondition.frequency_type == "cron" &&
          !Object.prototype.hasOwnProperty.call(triggerCondition, "timezone")) ||
          triggerCondition.timezone === "")
      ) {
        alertErrors.push({
          message: t("alerts.import.timezoneRequiredForCron", { index }),
          field: "timezone",
        });
      }

      if (Array.isArray(input.destinations)) {
        input.destinations.forEach((destination: any) => {
          if (!checkDestinationInList(props.destinations, destination)) {
            alertErrors.push({
              message: t("alerts.import.destinationNotExist", { index, destination }),
              field: "destination_name",
            });
          }
        });
      }

      if (Array.isArray(input.recovery_destinations)) {
        input.recovery_destinations.forEach((destination: any) => {
          if (!checkDestinationInList(props.destinations, destination)) {
            alertErrors.push(t("alerts.import.destinationNotExist", { index, destination }));
          }
        });
      }

      if (Array.isArray(input.warning_destinations)) {
        input.warning_destinations.forEach((destination: any) => {
          if (!checkDestinationInList(props.destinations, destination)) {
            alertErrors.push(t("alerts.import.destinationNotExist", { index, destination }));
          }
        });
      }

      // This condition is added to avoid the error when the updated_at is not a number
      if (typeof input.updated_at !== "number") {
        input.updated_at = null;
      }

      // Log all alert errors at the end
      if (alertErrors.length > 0) {
        // Show in the picker what a retry will import: the names this org has, or none.
        // Otherwise the picker reads empty while the JSON still holds the failing value.
        if (alertErrors.some((e: any) => e?.field === "destination_name")) {
          const known = Array.isArray(input.destinations)
            ? input.destinations.filter((d: any) => checkDestinationInList(props.destinations, d))
            : [];
          userSelectedDestinations.value[alertErrorsToDisplay.value.length] = known;
          updateUserSelectedDestinations(known, index - 1);
        }
        alertErrorsToDisplay.value.push(alertErrors);
        alertErrorItems.value.push(index - 1);
        return false;
      }

      return true;
    };

    const checkDestinationInList = (destinations: any, destinationName: any) => {
      const destinationsList = destinations.map((destination: any) => destination.name);
      return destinationsList.includes(destinationName);
    };

    const createAlert = async (input: any, index: any, folderId: any) => {
      if (!Object.prototype.hasOwnProperty.call(input, "context_attributes")) {
        input.context_attributes = {};
      }
      if (!Object.prototype.hasOwnProperty.call(input.trigger_condition, "timezone")) {
        input.trigger_condition.timezone = store.state.timezone;
      }
      if (!Object.prototype.hasOwnProperty.call(input.trigger_condition, "tolerance_in_secs")) {
        input.trigger_condition.tolerance_in_secs = null;
      }
      input.folder_id = folderId;
      input.owner = store.state.userInfo.email;
      input.last_edited_by = store.state.userInfo.email;
      // The server reads null as a wrong type.
      if (input.destinations === null) input.destinations = [];
      if (input.recovery_destinations === null) input.recovery_destinations = [];
      if (input.warning_destinations === null) input.warning_destinations = [];
      if (Object.prototype.hasOwnProperty.call(input, "id")) delete input.id;

      // VERSION DETECTION AND CONVERSION
      // Convert V0 and V1 conditions to V2 format before creating alert
      if (input.query_condition && input.query_condition.conditions) {
        let convertedConditions = input.query_condition.conditions;

        // Check if it's already wrapped with version
        if (convertedConditions.version === 2 || convertedConditions.version === "2") {
          // Already wrapped, extract the inner conditions for detection
          convertedConditions = convertedConditions.conditions;
        }

        const version = detectConditionsVersion(convertedConditions);

        if (version === 0) {
          // V0: Flat array format - convert to V2
          convertedConditions = convertV0ToV2(convertedConditions);
        } else if (version === 1) {
          // V1: Tree-based format - convert to V2
          if (convertedConditions.and || convertedConditions.or) {
            // V1 Backend format
            convertedConditions = convertV1BEToV2(convertedConditions);
          } else if (convertedConditions.label && convertedConditions.items) {
            // V1 Frontend format
            convertedConditions = convertV1ToV2(convertedConditions);
          }
        }
        // For version === 2, convertedConditions is already in correct format

        // Backend expects: query_condition: { conditions: { version: 2, conditions: {...} } }
        input.query_condition.conditions = {
          version: 2,
          conditions: ensureUnaryConditionValues(convertedConditions),
        };
      }

      try {
        await alertsService.create_by_alert_id(
          store.state.selectedOrganization.identifier,
          input,
          folderId,
        );

        // Success
        alertCreators.value.push({
          message: t("alerts.import.createSuccess", { index, name: input.name }),
          success: true,
        });
        // Emit update after each successful creation
        emit("update:alerts", store, selectedFolderId.value);
        rememberImportedName(input.name);
        return true;
      } catch (error: any) {
        // Failure
        alertCreators.value.push({
          message: t("alerts.import.createFailed", {
            index,
            name: input.name,
            reason: error?.response?.data?.message || t("alerts.import.unknownError"),
          }),
          success: false,
        });
        return false;
      }
    };

    const updateStreams = async (streamType: string, index: number) => {
      if (baseImportRef.value?.jsonArrayOfObj[index]) {
        baseImportRef.value.jsonArrayOfObj[index].stream_type = streamType;
        // Directly update jsonStr without triggering editor re-render
        baseImportRef.value.jsonStr = JSON.stringify(baseImportRef.value.jsonArrayOfObj, null, 2);
      }

      try {
        const streamResponse: any = await getStreams(streamType, false);
        streamList.value = streamResponse.list.map((stream: any) => stream.name);
      } catch (error) {
        console.error("Error fetching streams:", error);
      }
    };

    const filterDestinations = (val: string) => {
      if (val === "") {
        filteredDestinations.value = getFormattedDestinations.value;
        return;
      }
      filteredDestinations.value = getFormattedDestinations.value.filter((destination: string) =>
        destination.toLowerCase().includes(val.toLowerCase()),
      );
    };

    const toggleDestination = (destination: string, index: number) => {
      if (!userSelectedDestinations.value[index]) {
        userSelectedDestinations.value[index] = [];
      }

      const destinations = userSelectedDestinations.value[index];
      const destinationIndex = destinations.indexOf(destination);

      if (destinationIndex === -1) {
        destinations.push(destination);
      } else {
        destinations.splice(destinationIndex, 1);
      }

      updateUserSelectedDestinations(destinations, index);
    };

    const updateTimezone = (timezone: string, index: number) => {
      if (baseImportRef.value?.jsonArrayOfObj[index]) {
        if (!baseImportRef.value.jsonArrayOfObj[index].trigger_condition) {
          baseImportRef.value.jsonArrayOfObj[index].trigger_condition = {};
        }
        baseImportRef.value.jsonArrayOfObj[index].trigger_condition.timezone = timezone;
        // Directly update jsonStr without triggering editor re-render
        baseImportRef.value.jsonStr = JSON.stringify(baseImportRef.value.jsonArrayOfObj, null, 2);
      }
    };

    const timezoneFilterFn = (val: string) => {
      if (val === "") {
        filteredTimezone.value = timezoneOptions.value;
        return;
      }
      const needle = val.toLowerCase();
      filteredTimezone.value = timezoneOptions.value.filter((timezone: string) =>
        (timezoneSearchText(timezone) ?? timezone).toLowerCase().includes(needle),
      );
    };

    const updateActiveFolderId = (newVal: any) => {
      selectedFolderId.value = newVal.value;
      getActiveFolderAlerts(selectedFolderId.value);
    };

    // Only the newest request may set the names, so a slow reply for a previous folder cannot win.
    let folderNamesRequest = 0;
    // Reads the first 1000 names; the server does not enforce unique names, so this check is the only guard.
    const getActiveFolderAlerts = async (folderId: string) => {
      const request = ++folderNamesRequest;
      let names: string[] = [];
      try {
        const response: any = await alertsService.listByFolderId(
          1,
          1000,
          "name",
          false,
          "",
          store.state.selectedOrganization.identifier,
          folderId,
          "",
        );
        names = (response?.data?.list ?? []).map((alert: any) => alert.name);
      } catch (e) {
        // An unreadable list leaves duplicates to the server rather than flag names from another folder.
        console.error("Error while reading the folder's alerts", e);
      }
      if (request === folderNamesRequest) activeFolderAlerts.value = names;
    };

    // The server trims names before it stores them, so compare trimmed.
    const isNameTaken = (name: unknown) =>
      typeof name === "string" &&
      !!name.trim() &&
      (activeFolderAlerts.value ?? []).some((n: string) => n?.trim() === name.trim());

    const nameTakenError = (name: string, index: number) => ({
      message: t("alerts.import.nameExists", { index, name: name.trim() }),
      field: "alert_name",
    });

    // Local, so a later entry of the same file with this name is caught without another fetch.
    const rememberImportedName = (name: string) => {
      activeFolderAlerts.value = [...(activeFolderAlerts.value ?? []), name];
    };

    // Additional helper functions for testing
    const checkAlertsInList = (alerts: string[], alertName: string) => {
      return alerts.includes(alertName);
    };

    const onSubmit = (event: any) => {
      if (event?.preventDefault) {
        event.preventDefault();
      }
    };

    return {
      validateJsonFile,
      t,
      raw,
      importJson,
      router,
      baseImportRef,
      alertErrorsToDisplay,
      alertErrorItems,
      templateErrorsToDisplay,
      destinationErrorsToDisplay,
      alertCreators,
      destinationCreators,
      userSelectedDestinations,
      getFormattedDestinations,
      jsonArrayOfObj,
      streamList,
      streams,
      userSelectedStreamName,
      updateStreamFields,
      updateAlertName,
      userSelectedAlertName,
      streamTypes,
      userSelectedStreamType,
      updateStreams,
      filterDestinations,
      filteredDestinations,
      updateUserSelectedDestinations,
      toggleDestination,
      userSelectedTimezone,
      filteredTimezone,
      timezoneSelectOptions,
      updateTimezone,
      timezoneFilterFn,
      activeFolderId,
      updateActiveFolderId,
      selectedFolderId,
      getActiveFolderAlerts,
      activeFolderAlerts,
      store,
      isAlertImporting,
      // Exposed validation functions for testing
      validateAlertInputs,
      checkDestinationInList,
      checkAlertsInList,
      createAlert,
      onSubmit,
    };
  },
});
</script>
