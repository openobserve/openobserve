// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { computed, ref, watch, type Ref } from "vue";
import { useMutation, useQueryClient } from "@tanstack/vue-query";
import type { InlineNoticeVariant } from "@/lib/feedback/InlineNotice/OInlineNotice.types";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorApprovers,
  autoresolveErrorConnection,
  autoresolveErrorMessage,
  autoresolveErrorStatus,
  isConnectionRemovedRefusal,
  type AutoResolveApprover,
  type AutoResolveReplanInput,
  type AutoResolveRun,
} from "@/services/autoresolve";
import {
  approveAutoResolveRunMutation,
  declineAutoResolveRunMutation,
  replanAutoResolveRunMutation,
} from "@/services/autoresolve.queries";
import { autoresolveKeys } from "@/services/autoresolve.querykeys";
import productAnalytics from "@/services/product_analytics";
import { useToast } from "@/lib/feedback/Toast/useToast";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

export type DecisionNotice = { variant: InlineNoticeVariant; text: I18nText };

/** Approve, decline and replan of one run, with the refusals each answer can carry. */
export function useAutoResolveDecisions(
  run: Ref<AutoResolveRun | null>,
  refresh: () => Promise<void>,
) {
  const { t } = useI18nTyped();
  const { toast } = useToast();
  const orgId = useOrgId();
  const approve = useMutation(() => approveAutoResolveRunMutation(orgId.value));
  const decline = useMutation(() => declineAutoResolveRunMutation(orgId.value));
  const replan = useMutation(() => replanAutoResolveRunMutation(orgId.value));
  const submitting = computed(
    () => approve.isPending.value || decline.isPending.value || replan.isPending.value,
  );

  const reread = () =>
    void refresh().catch((err: unknown) => console.error("AutoResolve run refresh failed:", err));
  const queryClient = useQueryClient();
  // A refused decision may still have met a run that moved on, so the panels read it again too.
  const rereadAll = () => {
    reread();
    void queryClient.invalidateQueries({ queryKey: autoresolveKeys.all(orgId.value) });
  };

  const serverMessage = (err: unknown) => raw(autoresolveErrorMessage(err));

  const refused = ref<{ optionId: string; approvers: AutoResolveApprover[] } | null>(null);
  watch(
    () => run.value?.plan?.fingerprint,
    () => (refused.value = null),
  );
  // Connections a refused approval named as removed, until the run's own snapshot marks them.
  const removedIds = ref<string[]>([]);

  // A failed decision is said where it was asked, in the button row, never in a toast.
  const actionNotice = ref<DecisionNotice | null>(null);
  watch(
    () => run.value?.state,
    () => (actionNotice.value = null),
  );

  const approveRefused = (err: unknown, optionId: string) => {
    const status = autoresolveErrorStatus(err);
    const removed = autoresolveErrorConnection(err);
    if (status === 403) {
      refused.value = { optionId, approvers: autoresolveErrorApprovers(err) };
    } else if (isConnectionRemovedRefusal(err) && removed) {
      if (!removedIds.value.includes(removed.id)) removedIds.value.push(removed.id);
    } else if (status === 409) {
      actionNotice.value = {
        variant: "warning",
        text: serverMessage(err) || t("autoresolve.run.planChanged"),
      };
    } else {
      actionNotice.value = {
        variant: "error",
        text: serverMessage(err) || t("autoresolve.run.approveFailed"),
      };
    }
  };

  const onApprove = (optionId: string, keepBlocking = false) => {
    const current = run.value;
    if (!current?.plan) return;
    const optionCount = current.plan.options.length;
    actionNotice.value = null;
    approve.mutate(
      { id: current.id, optionId, fingerprint: current.plan.fingerprint, keepBlocking },
      {
        onSuccess: (answer) => {
          productAnalytics.track("autoresolve_run_approved", { option_count: optionCount });
          // The request row is gone once the run proceeds, so this says it in a toast.
          if (keepBlocking && answer && answer.keep_blocking_applied === false) {
            toast({ variant: "warning", message: t("autoresolve.run.keepBlockingStopped") });
          }
          reread();
        },
        onError: (err: unknown) => {
          approveRefused(err, optionId);
          rereadAll();
        },
      },
    );
  };

  const onDecline = (reason?: string) => {
    const current = run.value;
    if (!current) return;
    actionNotice.value = null;
    decline.mutate(
      { id: current.id, fingerprint: current.plan?.fingerprint ?? null, reason },
      {
        onSuccess: reread,
        onError: (err: unknown) => {
          actionNotice.value = {
            variant: "error",
            text:
              serverMessage(err) ||
              t(
                current.state === "waiting_analysis"
                  ? "autoresolve.run.cancelFailed"
                  : "autoresolve.run.declineFailed",
              ),
          };
          rereadAll();
        },
      },
    );
  };

  const sendReplan = (
    body: AutoResolveReplanInput,
    onFailed: (text: I18nText) => void,
    onSent?: () => void,
  ) => {
    const current = run.value;
    if (!current) return;
    replan.mutate(
      { id: current.id, body },
      {
        onSuccess: () => {
          onSent?.();
          reread();
        },
        onError: (err: unknown) => {
          onFailed(serverMessage(err) || t("autoresolve.run.replanFailed"));
          reread();
        },
      },
    );
  };

  const replansSent = ref(0);
  const onReplan = (body: AutoResolveReplanInput) => {
    actionNotice.value = null;
    const kind = body.kind;
    sendReplan(
      body,
      (text) => (actionNotice.value = { variant: "error", text }),
      () => {
        replansSent.value += 1;
        if (kind) productAnalytics.track("autoresolve_plan_corrected", { kind });
      },
    );
  };

  return {
    approve,
    decline,
    replan,
    submitting,
    reread,
    serverMessage,
    refused,
    removedIds,
    actionNotice,
    onApprove,
    onDecline,
    sendReplan,
    replansSent,
    onReplan,
  };
}
