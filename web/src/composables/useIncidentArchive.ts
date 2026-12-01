// Copyright 2026 OpenObserve Inc.

import { computed, reactive, shallowRef, toValue, type MaybeRefOrGetter } from "vue";
import { useStore } from "vuex";
import { useQueryClient, type MutationOptions } from "@tanstack/vue-query";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import type { ToastAction } from "@/lib/feedback/Toast/OToast.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { incidentArchiveError, restoreIncidentMutationOptions } from "@/services/incidents.queries";
import { useI18nTyped } from "@/types/i18n";

const deniedArchives = reactive(new Set<string>());

type ArchiveOperation = "archive" | "restore" | "bulk";

interface ArchiveRequest {
  org: string;
  actor: string;
  operation: ArchiveOperation;
  ids: readonly string[];
  displayId?: string;
}

const denialKey = (org: string, actor: string) => JSON.stringify([org, actor]);

export function useArchiveMutation<TData, TVariables, TOnMutateResult>(
  options: () => MutationOptions<TData, Error, TVariables, TOnMutateResult>,
) {
  const client = useQueryClient();
  const isPending = shallowRef(false);
  const variables = shallowRef<TVariables>();

  async function mutateAsync(input: TVariables) {
    isPending.value = true;
    variables.value = input;
    try {
      // Toast actions can run after the component and its mutation observer are gone.
      return await client.getMutationCache().build(client, options()).execute(input);
    } finally {
      isPending.value = false;
    }
  }

  return { isPending, variables, mutateAsync };
}

export function useIncidentArchive(
  org: MaybeRefOrGetter<string>,
  onRestored?: (org: string, id: string) => void,
) {
  const store = useStore();
  const { t } = useI18nTyped();
  const viewer = computed<string>(
    () => store.state.userInfo?.email ?? store.state.currentuser?.email ?? "",
  );
  const canArchive = computed(
    () =>
      !deniedArchives.has(denialKey(toValue(org), viewer.value)) &&
      ((fullConfigLoad.loadedOrg === toValue(org) && store.state.zoConfig?.is_org_admin === true) ||
        String(store.state.currentuser?.role ?? store.state.userInfo?.role ?? "").toLowerCase() ===
          "root"),
  );
  const restoreMutation = useArchiveMutation(() => restoreIncidentMutationOptions(toValue(org)));

  function archiveRequest(
    operation: ArchiveOperation,
    ids: readonly string[],
    displayId?: string,
  ): ArchiveRequest {
    return { org: toValue(org), actor: viewer.value, operation, ids, displayId };
  }

  function reportArchiveError(error: unknown, request: ArchiveRequest, retry?: () => void) {
    const { status, code } = incidentArchiveError(error);
    if (status === 403) {
      deniedArchives.add(denialKey(request.org, request.actor));
      toast({ variant: "error", message: t("alerts.incidents.archive.forbidden") });
      return;
    }
    if (status === 404) {
      toast({ variant: "error", message: t("alerts.incidents.archive.notFound") });
      return;
    }
    if (status === 409) {
      if (code === "not_resolved") {
        toast({
          variant: "error",
          message: t("alerts.incidents.archive.noLongerResolved", { id: request.displayId }),
        });
        return;
      }
      if (code === "already_archived" || code === "not_archived") {
        toast({
          variant: "info",
          message: t(
            code === "already_archived"
              ? "alerts.incidents.archive.alreadyArchived"
              : "alerts.incidents.archive.alreadyRestored",
          ),
        });
        return;
      }
      if (code === "v2_disabled") {
        toast({ variant: "error", message: t("alerts.incidents.archive.unavailable") });
        return;
      }
    }
    const action =
      retry && (status === undefined || status >= 500)
        ? {
            label: t("alerts.incidents.archive.retry"),
            handler: () => {
              if (
                viewer.value === request.actor &&
                toValue(org) === request.org &&
                store.state.selectedOrganization?.identifier === request.org
              ) {
                retry();
              }
            },
          }
        : undefined;
    const failureMessage = {
      archive: "alerts.incidents.archive.archiveFailed",
      restore: "alerts.incidents.archive.restoreFailed",
      bulk: "alerts.incidents.archive.requestFailed",
    } as const;
    toast({
      variant: "error",
      message: t(failureMessage[request.operation], { id: request.displayId }),
      dedupeKey: action
        ? JSON.stringify([request.org, request.actor, request.operation, request.ids])
        : undefined,
      action,
    });
  }

  async function restoreIncident(id: string, displayId: string, action?: ToastAction) {
    if (!canArchive.value || restoreMutation.isPending.value) return undefined;
    const request = archiveRequest("restore", [id], displayId);
    try {
      const incident = await restoreMutation.mutateAsync(id);
      toast({
        variant: "success",
        message: t("alerts.incidents.archive.restored", { id: displayId }),
        action,
      });
      onRestored?.(request.org, id);
      return incident;
    } catch (error) {
      reportArchiveError(error, request, () => void restoreIncident(id, displayId, action));
      return undefined;
    }
  }

  return { canArchive, restoreMutation, restoreIncident, archiveRequest, reportArchiveError };
}
