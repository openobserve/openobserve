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
  <div class="h-full max-h-full overflow-hidden">
    <AlertFormSkeleton v-if="isLoadingAlert" :bars="skeletonBars" @cancel="handleCancel" />
    <AddAlert
      v-else-if="!loadFailed"
      ref="addAlertRef"
      :key="formKey"
      :modelValue="editedAlert"
      :isUpdated="isUpdated"
      :draftKept="arrivedWithDraft || formKey > 0"
      :destinations="destinations"
      :templates="templates"
      @update:list="handleUpdateList"
      @cancel:hideform="handleCancel"
      @refresh:destinations="refreshDestinations"
      @refresh:templates="refreshTemplates"
    />
  </div>
</template>

<script lang="ts">
import { alertDetailQuery } from "@/services/alerts.queries";
import { alertKeys } from "@/services/alerts.querykeys";
import { fetchAlertRead } from "@/services/alerts.readFence";
import { destinationKeys } from "@/services/alert_destination.querykeys";
import { destinationsQuery } from "@/services/alert_destination.queries";
import { templatesQuery } from "@/services/alert_templates.queries";
import { queryClient } from "@/composables/query/queryClient";
import { defineComponent, ref, watch, onBeforeMount, onBeforeUnmount } from "vue";
import { useStore } from "vuex";
import { useRouter, useRoute } from "vue-router";
import AddAlert from "@/components/alerts/AddAlert.vue";
import AlertFormSkeleton from "@/components/alerts/AlertFormSkeleton.vue";
import { useDelayedFlag } from "@/composables/shared/useDelayedFlag";
import { MIN_SKELETON_MS } from "@/lib/styles/motion";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useI18nTyped } from "@/types/i18n";
import {
  consumeDraftKeptOnArrival,
  formPrefillRevision,
} from "@/composables/alerts/useAlertCreation";
import { clearAlertPrefill, readAlertReturnTo } from "@/utils/alerts/alertPrefillStorage";
import { ALERT_LIST_ALL_STATES } from "@/utils/alerts/alertListLink";
import { ALERT_LIST_SAVED_NEW } from "@/utils/alerts/alertListLanding";
import {
  dropDraftOfMissingAlert,
  isNotFoundError,
  type AlertSavedOptions,
} from "@/utils/alerts/alertEditorDraft";

export default defineComponent({
  name: "AddAlertView",
  components: {
    AddAlert,
    AlertFormSkeleton,
  },
  setup() {
    const { t } = useI18nTyped();
    const store = useStore();
    const router = useRouter();
    const route = useRoute();
    const destinations = ref([]);
    const templates = ref<unknown[]>([]);
    const isUpdated = ref(false);

    /**
     * False once this view is gone. An async continuation that outlives the
     * component must not route the app somewhere on its behalf.
     */
    let isViewActive = true;

    // Edit mode: the alert to seed the form with, fetched here rather than
    // handed over by the list, so editing no longer has to route through it.
    const editedAlert = ref<Record<string, any> | undefined>(undefined);
    const isLoadingAlert = ref(false);
    // Kept off screen while the view redirects, so an empty form never offers the new-alert draft.
    const loadFailed = ref(false);
    // The outline paints at once; its bars wait out the loader delay, then hold so they never blink.
    const skeletonBars = useDelayedFlag(isLoadingAlert);
    let barsShownAt = 0;
    watch(skeletonBars, (shown) => {
      if (shown) barsShownAt = Date.now();
    });
    const holdSkeleton = async () => {
      const left = barsShownAt ? MIN_SKELETON_MS - (Date.now() - barsShownAt) : 0;
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
    };

    /**
     * Fetch the alert being edited. The form takes its edit prefill from
     * `modelValue` (the same path the list used to feed), so nothing inside
     * useAlertForm needs to know this route exists.
     */
    const loadAlertForEdit = async () => {
      const alertId = route.params.alert_id as string | undefined;
      if (!alertId) return;

      isLoadingAlert.value = true;
      try {
        const org = store.state.selectedOrganization.identifier;
        editedAlert.value = await fetchAlertRead(
          queryClient,
          org,
          alertDetailQuery(
            org,
            alertId,
            typeof route.query.folder === "string" ? route.query.folder : undefined,
          ),
        );
        isUpdated.value = true;
      } catch (error) {
        loadFailed.value = true;
        const draftDropped =
          isNotFoundError(error) &&
          dropDraftOfMissingAlert({
            org: String(store.state.selectedOrganization?.identifier ?? ""),
            entityId: alertId,
            userEmail: String(store.state.userInfo?.email ?? ""),
          });
        toast(
          draftDropped
            ? {
                variant: "info",
                message: t("common.editorDraft.itemDeleted", {
                  entity: t("common.editorDraft.entities.alert"),
                }),
              }
            : { variant: "error", message: t("toastMessages.views.errorWhileLoadingAlert") },
        );
        // Nothing to edit — send them somewhere that works rather than leaving
        // an empty form that would save as a NEW alert. Unless the user has
        // already moved on, in which case this page has no say in where they are.
        if (!isViewActive) return;
        router.replace({
          name: "alertList",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
            folder: (route.query.folder as string) || "default",
          },
        });
      } finally {
        await holdSkeleton();
        isLoadingAlert.value = false;
      }
    };

    const getDestinations = async () => {
      try {
        destinations.value = (await queryClient.fetchQuery(
          destinationsQuery(store.state.selectedOrganization.identifier, "alert"),
        )) as any;
      } catch (error) {
        toast({
          variant: "error",
          message: t("toastMessages.views.errorWhilePullingDestinations"),
        });
      }
    };

    // Explicit refresh from the alert form (a destination was just created or
    // edited) — drop the cached list so this is a real refetch.
    const refreshDestinations = async () => {
      await queryClient.invalidateQueries({
        queryKey: destinationKeys.all(store.state.selectedOrganization.identifier),
      });
      await getDestinations();
    };

    // The mount read stays cache-first; only the form's refresh button forces a server read.
    const getTemplates = async (force = false) => {
      const options = templatesQuery(store.state.selectedOrganization.identifier);
      try {
        if (force) {
          await queryClient.invalidateQueries({
            queryKey: options.queryKey,
            exact: true,
            refetchType: "none",
          });
        }
        templates.value = await queryClient.fetchQuery(options);
      } catch (error: unknown) {
        if ((error as { response?: { status?: number } })?.response?.status === 403) return;
        toast({
          variant: "error",
          message: t("toastMessages.alerts.errorWhileFetchingTemplates"),
        });
      }
    };

    const refreshTemplates = () => getTemplates(true);

    // Unfiltered, so the alert just saved or edited is in view rather than hidden by the list's Firing default.
    const openAlertList = (folder: string, saved?: string) =>
      router.push({
        name: "alertList",
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
          folder,
          tab: route.query.tab || "all",
          state: ALERT_LIST_ALL_STATES,
          saved,
        },
      });

    const handleUpdateList = (folderId?: string, options?: AlertSavedOptions) => {
      const resolvedFolder = folderId || (route.query.folder as string) || "default";

      // The prefill has been consumed into a saved alert — retiring it here
      // stops a later visit to this page inheriting a stale query.
      clearAlertPrefill();

      // Drop the cached alerts (list and any search) so AlertList refetches on
      // mount instead of rendering the pre-save rows.
      queryClient.invalidateQueries({
        queryKey: alertKeys.all(store.state.selectedOrganization.identifier),
      });

      // AlertList still renders this folder from Vuex, so the query invalidation
      // above does not reach it — drop the folder's entry as well.
      const cached = store.state.organizationData.allAlertsListByFolderId;
      if (cached && cached[resolvedFolder]) {
        const { [resolvedFolder]: _, ...rest } = cached;
        store.dispatch("setAllAlertsListByFolderId", rest);
      }

      // The leave dialog's Save is already on its way somewhere else.
      if (options?.navigate === false) return;

      const editedId = route.params.alert_id || route.params.anomaly_id;
      openAlertList(resolvedFolder, editedId ? String(editedId) : ALERT_LIST_SAVED_NEW);
    };

    // An edit link may carry no ?folder=; the loaded alert names its own.
    const handleCancel = () => {
      // A prefill only seeds a new alert, and only on the URL that names it.
      const returnTo = !isUpdated.value && route.query.prefill ? readAlertReturnTo() : null;
      if (returnTo) return router.push(returnTo);
      return openAlertList(
        (route.query.folder as string) ||
          editedAlert.value?.folder_id ||
          editedAlert.value?.folderId ||
          "default",
      );
    };

    // A prefill picked from this form's own starter stays on this route, so the form is remade, after its leave question.
    const formKey = ref(0);
    const arrivedWithDraft = consumeDraftKeptOnArrival();
    const addAlertRef = ref<{ confirmLeave: () => Promise<boolean> } | null>(null);
    watch(formPrefillRevision, async () => {
      if (isUpdated.value || !addAlertRef.value) return;
      if (await addAlertRef.value.confirmLeave()) {
        formKey.value += 1;
        return;
      }
      // Stay: forget the declined alert, or a reload would swap the user's edits for it.
      clearAlertPrefill();
      const { prefill: _declined, ...query } = route.query;
      void router.replace({ query });
    });

    // The add and edit routes share this view, so a move between them keeps it mounted:
    // a save that opens its new alert to edit, or New alert from an edit.
    watch(
      () => route.params.alert_id,
      (alertId, was) => {
        if (alertId === was) return;
        if (alertId) void loadAlertForEdit();
        else if (route.name === "addAlert") {
          editedAlert.value = undefined;
          isUpdated.value = false;
          formKey.value += 1;
        }
      },
    );

    onBeforeMount(() => {
      // In parallel: the form needs destinations and templates either way, and edit mode
      // needs the alert. Sequencing them would make editing feel slower than
      // the list-hosted editor it replaces.
      void Promise.all([getDestinations(), getTemplates(), loadAlertForEdit()]);
    });

    // Leaving without saving retires the prefill too — otherwise re-opening the
    // form later would silently inherit the abandoned query.
    onBeforeUnmount(() => {
      isViewActive = false;
      clearAlertPrefill();
    });

    return {
      destinations,
      templates,
      isUpdated,
      editedAlert,
      isLoadingAlert,
      skeletonBars,
      loadFailed,
      getDestinations,
      refreshDestinations,
      refreshTemplates,
      handleUpdateList,
      handleCancel,
      formKey,
      arrivedWithDraft,
      addAlertRef,
    };
  },
});
</script>
