<template>
  <ODrawer
    data-test="dashboard-json-editor-drawer"
    bleed
    :open="open"
    :width="70"
    persistent
    :title="t('dashboard.editJson')"
    :secondary-button-label="t('common.cancel')"
    :primary-button-label="t('common.save')"
    :primary-button-loading="saveJsonLoading"
    @update:open="$emit('update:open', $event)"
    @click:secondary="$emit('update:open', false)"
    @click:primary="saveChanges()"
  >
    <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
    <div
      data-test="dashboard-json-editor-container"
      class="bg-surface-base flex h-[calc(100vh-116px)] w-[70vw] flex-col"
    >
      <!-- eslint-enable local/no-hardcoded-px -->
      <!-- Monaco editor fills remaining space; flex-1 + min-h-0 lets it expand without overflow -->
      <div class="min-h-0 flex-1">
        <QueryEditor
          data-test="dashboard-json-editor"
          ref="queryEditorRef"
          editor-id="dashboard-json-editor"
          class="h-full"
          :debounceTime="300"
          v-model:query="jsonContent"
          language="json"
          @update:query="handleEditorChange"
        />
      </div>

      <!-- Display validation errors -->
      <div
        v-if="validationErrors.length > 0"
        data-test="dashboard-json-editor-validation-errors"
        class="text-status-error-text max-h-50 overflow-y-auto p-3"
      >
        <div class="mb-2 font-bold">{{ t("dashboard.dashboardJsonEditor.pleaseFixIssues") }}</div>
        <ul class="ms-3">
          <li v-for="(error, index) in validationErrors" :key="index">
            {{ error }}
          </li>
        </ul>
      </div>
    </div>
  </ODrawer>
</template>

<script lang="ts">
import { defineComponent, ref, onMounted, watch, computed, defineAsyncComponent } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
const QueryEditor = defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue"));
import { unsupportedChoiceEdits, validateDashboardJson } from "@/utils/dashboard/panelValidation";

export default defineComponent({
  name: "DashboardJsonEditor",
  components: {
    QueryEditor,
    ODrawer,
  },
  props: {
    dashboardData: {
      type: Object,
      required: true,
    },
    saveJsonDashboard: {
      type: Object,
      required: true,
    },
    open: {
      type: Boolean,
      default: false,
    },
  },
  emits: ["close", "update:open"],
  setup(props) {
    const { t } = useI18nTyped();
    const store = useStore();
    const jsonContent = ref("");
    const isValidJson = ref(true);
    const validationErrors = ref<string[]>([]);
    const queryEditorRef = ref();

    // Use the loading state from the parent component
    const saveJsonLoading = computed(() => props.saveJsonDashboard.isLoading.value);

    // Import stays lenient; here only an unsupported value the dashboard did not already hold blocks Save.
    const validateEdited = (json: any) => [
      ...validateDashboardJson(t, json),
      ...unsupportedChoiceEdits(t, json, props.dashboardData),
    ];

    const handleEditorChange = (value: string) => {
      try {
        const parsedJson = JSON.parse(value);
        isValidJson.value = true;

        // Validate the dashboard JSON structure
        validationErrors.value = validateEdited(parsedJson);

        // Check if dashboardId has been changed
        if (parsedJson.dashboardId && parsedJson.dashboardId !== props.dashboardData.dashboardId) {
          validationErrors.value.push(
            t("dashboard.dashboardJsonEditor.dashboardIdCannotBeModified"),
          );
        }

        // Check if owner has been changed
        if (parsedJson.owner && parsedJson.owner !== props.dashboardData.owner) {
          validationErrors.value.push(t("dashboard.dashboardJsonEditor.ownerCannotBeModified"));
        }

        // Check if created has been changed
        if (parsedJson.created && parsedJson.created !== props.dashboardData.created) {
          validationErrors.value.push(t("dashboard.dashboardJsonEditor.createdCannotBeModified"));
        }
      } catch (error) {
        isValidJson.value = false;
        validationErrors.value = [t("dashboard.dashboardJsonEditor.invalidJsonFormat")];
      }
    };

    const saveChanges = async () => {
      if (!isValidJson.value || saveJsonLoading.value) return;

      try {
        const updatedJson = JSON.parse(jsonContent.value);
        // Validate one more time before saving
        const errors = validateEdited(updatedJson);

        if (errors.length > 0) {
          // Show validation errors
          validationErrors.value = errors;
          return;
        }

        await props.saveJsonDashboard.execute(updatedJson);
        // A rejected save keeps the drawer open on the server's reason; the editor stays mounted, so a later save clears it.
        const rejection = props.saveJsonDashboard.error?.value;
        validationErrors.value = rejection
          ? [t("dashboard.dashboardJsonEditor.failedDuringJsonSave", { error: rejection.message })]
          : [];
      } catch (error) {
        console.error("Failed during JSON save:", error);
        validationErrors.value = [
          t("dashboard.dashboardJsonEditor.failedDuringJsonSave", {
            error:
              error instanceof Error
                ? error.message
                : t("dashboard.dashboardJsonEditor.unknownError"),
          }),
        ];
      }
    };

    onMounted(() => {
      jsonContent.value = JSON.stringify(props.dashboardData, null, 2);
    });

    watch(
      () => props.dashboardData,
      (newVal) => {
        jsonContent.value = JSON.stringify(newVal, null, 2);
      },
    );

    return {
      t,
      store,
      jsonContent,
      isValidJson,
      validationErrors,
      saveJsonLoading,
      queryEditorRef,
      handleEditorChange,
      saveChanges,
    };
  },
});
</script>
