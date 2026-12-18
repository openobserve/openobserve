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
  <div class="add-dashboard-form-card-section">
    <OForm
      id="add-dashboard-form"
      ref="addDashboardForm"
      :schema="addDashboardSchema"
      :default-values="addDashboardDefaults()"
      @submit="onSubmit"
    >
      <OFormInput
        name="name"
        :label="t('dashboard.name')"
        required
        data-test="add-dashboard-name"
      />
      <span>&nbsp;</span>
      <OFormInput
        name="description"
        :label="t('dashboard.typeDesc')"
        data-test="add-dashboard-description"
      />

      <span>&nbsp;</span>
      <!-- select folder or create new folder and select -->
      <SelectFolderDropdown
        v-if="showFolderSelection"
        :active-folder-id="selectedFolder.value"
        :loading="foldersLoading"
        @folder-selected="selectedFolder = $event"
      />
      <span>&nbsp;</span>
    </OForm>
  </div>
</template>

<script lang="ts">
import { defineComponent, onBeforeUnmount, ref, watch } from "vue";
import dashboardService from "../../services/dashboards";
import analytics from "@/services/product_analytics";
import { useI18nTyped, raw } from "@/types/i18n";
import { useStore } from "vuex";
import { getImageURL } from "../../utils/zincutils";
import { convertDashboardSchemaVersion } from "@/utils/dashboard/convertDashboardSchemaVersion";
import SelectFolderDropdown from "./SelectFolderDropdown.vue";
import { getAllDashboards, getFoldersList } from "@/utils/commons";
import useNotifications from "@/composables/useNotifications";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import {
  makeAddDashboardSchema,
  addDashboardDefaults,
  type AddDashboardForm,
} from "./AddDashboard.schema";

export default defineComponent({
  name: "ComponentAddDashboard",
  props: {
    activeFolderId: {
      validator: (value: any) => {
        return typeof value === "string" || value === null;
      },
      default: "default",
    },
    showFolderSelection: {
      type: Boolean,
      default: true,
    },
  },
  emits: ["updated", "close"],
  setup(props, { emit }) {
    const store: any = useStore();
    const addDashboardForm: any = ref(null);
    const disableColor: any = ref("");
    const isValidIdentifier: any = ref(true);
    const { t } = useI18nTyped();
    const addDashboardSchema = makeAddDashboardSchema(t);
    const { showPositiveNotification, showErrorNotification } = useNotifications();

    // A pseudo-folder such as Favorites holds no dashboards, so creating from one lands in default.
    const resolveFolder = () => {
      const folders: { folderId: string; name: string }[] = store.state.organizationData.folders;
      const folder =
        folders.find((item) => item.folderId === props.activeFolderId) ??
        folders.find((item) => item.folderId === "default");
      return { label: folder?.name, value: folder?.folderId ?? "default" };
    };
    const selectedFolder = ref(resolveFolder());
    // Opened before the folder list loads, the dialog follows the page's folder while its selection is still the one it followed.
    let autoFolder = selectedFolder.value.value;
    const followPageFolder = () => {
      if (selectedFolder.value.value !== autoFolder) return;
      selectedFolder.value = resolveFolder();
      autoFolder = selectedFolder.value.value;
    };
    watch(
      [() => props.activeFolderId, () => store.state.organizationData.folders],
      followPageFolder,
    );
    // Save waits for a folder list still on its way; if it fails, the folder shown is the one used.
    const foldersReady = store.state.organizationData.folders.length
      ? null
      : getFoldersList(store).catch(() => undefined);
    const foldersLoading = ref(!!foldersReady);
    foldersReady?.finally(() => (foldersLoading.value = false));
    let closed = false;
    onBeforeUnmount(() => (closed = true));

    //generate random integer number for dashboard Id
    function getRandInteger() {
      return Math.floor(Math.random() * (9999999999 - 100 + 1)) + 100;
    }

    // Plain async @submit handler — the validated `value` is the source of
    // truth (the schema already gated it). This is a DIALOG form, so we do NOT
    // reset on save: the overlay unmounts the body on close and remounts fresh
    // (seeded by `:default-values`) → a clean form for free.
    const onSubmit = async (value: AddDashboardForm) => {
      const baseObj = {
        title: value.name,
        // NOTE: the dashboard ID is generated at the server side,
        // in "Create a dashboard" request handler. The server
        // doesn't care what value we put here as long as it's
        // a string.
        dashboardId: "",
        description: value.description ?? "",
        variables: {
          list: [],
          showDynamicFilters: false,
        },
        defaultDatetimeDuration: {
          startTime: null,
          endTime: null,
          relativeTimePeriod: "15m",
          type: "relative",
        },
        role: "",
        owner: store.state.userInfo.name,
        created: new Date().toISOString(),
        tabs: [
          {
            panels: [],
            // Persisted into the saved dashboard document, not rendered copy —
            // translating it would bake the creating user's locale into data
            // every other member of the org then sees. Same reasoning as
            // convertDashboardSchemaVersion.ts.
            name: raw("Default"),
            tabId: "default",
          },
        ],
        version: 3,
      };

      try {
        if (foldersReady) {
          await foldersReady;
          // Closing the dialog while it waited cancels the save.
          if (closed) return;
          followPageFolder();
        }
        const folderId = selectedFolder.value.value;
        const res = await dashboardService.create(
          store.state.selectedOrganization.identifier,
          baseObj,
          folderId,
        );
        analytics.track("dashboard_created");

        const data = convertDashboardSchemaVersion(res?.data["v" + res?.data?.version]);

        //update store
        await getAllDashboards(store, folderId, true);
        emit("updated", data.dashboardId, folderId);

        showPositiveNotification(t("dashboard.addDashboardPage.addedSuccessfully"));
      } catch (err: any) {
        showErrorNotification(err?.message ?? t("dashboard.addDashboardPage.creationFailed"));
      }
    };

    return {
      t,
      addDashboardSchema,
      disableColor,
      isPwd: ref(true),
      status,
      addDashboardDefaults,
      addDashboardForm,
      store,
      getRandInteger,
      isValidIdentifier,
      getImageURL,
      selectedFolder,
      foldersLoading,
      onSubmit,
      // Submit through the form so the Zod schema gates it (validate() does not
      // run a form-level schema). Used by external callers / tests.
      submit: () => addDashboardForm.value?.submit(),
    };
  },
  methods: {
    onRejected(rejectedEntries: string | any[]) {
      toast({
        variant: "error",
        message: this.t("dashboard.addDashboardPage.filesFailedValidation", {
          count: rejectedEntries.length,
        }),
      });
    },
  },
  components: { SelectFolderDropdown, OForm, OFormInput },
});
</script>
