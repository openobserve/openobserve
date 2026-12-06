import { ref } from "vue";
import useNotifications from "@/composables/useNotifications";
import queryService from "../../services/search";
import { useStore } from "vuex";
import type { TranslateFn } from "@/types/i18n";
import config from "@/aws-exports";

/**
 * Provides a composable to cancel running queries.
 *
 * @returns {{
 *   traceIdRef: Ref<any[]>,
 *   searchRequestTraceIds: (data: any) => void,
 * }}
 */
const useCancelQuery = (t: TranslateFn) => {
  const { showPositiveNotification, showErrorNotification } = useNotifications();
  const traceIdRef: any = ref([]);
  const store = useStore();

  /**
   * Sets the trace IDs of the running queries to cancel.
   *
   * @param {any} data trace IDs of the running queries
   */
  const searchRequestTraceIds = (data: any) => {
    traceIdRef.value = Array.isArray(data) ? data : [data];
  };

  /**
   * Cancels the running queries with trace IDs in `traceIdRef.value`.
   */
  const cancelQuery = () => {
    window.dispatchEvent(new Event("cancelQuery"));

    const traceIdArray = Array.isArray(traceIdRef.value) ? traceIdRef.value : [];

    if (traceIdArray.length === 0) {
      return;
    }

    // The query manager cancel route exists only in enterprise and cloud builds.
    // On OSS the request answers 401, which ends the session.
    if (config.isEnterprise !== "true" && config.isCloud !== "true") {
      traceIdRef.value = [];
      return;
    }

    const tracesIdsCopy = [...traceIdArray];

    queryService
      .delete_running_queries(store.state.selectedOrganization.identifier, traceIdArray)
      .then((res) => {
        const isCancelled = res.data.some((item: any) => item.is_success);

        if (isCancelled) {
          showPositiveNotification(t("toastMessages.dashboard.runningQueryCanceledSuccessfully"), {
            timeout: 3000,
          });
        }
      })
      .catch((error) => {
        console.error("delete running queries error", error);
        showErrorNotification(
          error.response?.data?.message || t("dashboard.failedToCancelRunningQuery"),
          {
            timeout: 3000,
          },
        );
      })
      .finally(() => {
        traceIdRef.value = traceIdRef.value.filter((id: any) => !tracesIdsCopy.includes(id));
      });
  };

  return {
    traceIdRef,
    searchRequestTraceIds,
    cancelQuery,
  };
};

export default useCancelQuery;
