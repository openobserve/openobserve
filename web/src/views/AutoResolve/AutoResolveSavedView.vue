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
  <OPageLayout
    :title="title"
    icon="bolt"
    :back="back"
    constrained
    content-size="lg"
    content-align="start"
    data-test="autoresolve-saved-page"
  >
    <template #title-trail>
      <BetaBadge stage="alpha" />
    </template>
    <template v-if="saved && !editing" #actions>
      <OButton
        variant="primary"
        size="sm-action"
        :loading="runNow.isPending.value"
        data-test="autoresolve-saved-run-now"
        @click="onRunNow"
      >
        {{ t("autoresolve.saved.runNow") }}
      </OButton>
    </template>
    <template v-if="saved && !editing" #actions-overflow>
      <OButton
        variant="outline"
        size="sm-action"
        icon-left="edit"
        data-test="autoresolve-saved-edit"
        @click="editing = true"
      >
        {{ t("common.edit") }}
      </OButton>
      <!-- A disabled button takes no pointer events, so the reason hangs off the wrapper. -->
      <span class="inline-flex" data-test="autoresolve-saved-delete-wrap">
        <OTooltip v-if="deleteHeld" side="bottom" :content="deleteHeld" />
        <OButton
          variant="outline-destructive"
          size="sm-action"
          icon-left="delete"
          :disabled="!!deleteHeld"
          data-test="autoresolve-saved-delete"
          @click="confirmDelete = true"
        >
          {{ t("common.delete") }}
        </OButton>
      </span>
    </template>

    <div class="flex flex-col gap-6 py-6">
      <OEmptyState
        v-if="loadForbidden"
        preset="no-access"
        :description="loadRefusal"
        data-test="autoresolve-saved-forbidden"
      />
      <OEmptyState
        v-else-if="loadError"
        preset="load-error"
        :title="loadError"
        :description="loadStatus === 404 ? t('autoresolve.saved.notFoundHint') : undefined"
        data-test="autoresolve-saved-load-error"
        @action="retry"
      />
      <div v-else-if="loading" class="flex flex-col gap-3" data-test="autoresolve-saved-loading">
        <OSkeleton class="h-6 w-1/2" />
        <OSkeleton class="h-24 w-full" />
        <OSkeleton class="h-40 w-full" />
      </div>

      <AutoResolveSavedForm
        v-else-if="isNew || editing"
        :saved="saved"
        :from-run="sourceRun"
        :max-connections="maxConnections"
        @saved="onSaved"
        @cancel="onCancel"
      />

      <template v-else-if="saved">
        <ODescriptionList label-width="narrow" data-test="autoresolve-saved-details">
          <ODescriptionItem :label="t('autoresolve.saved.field.goal')">
            <span class="wrap-anywhere whitespace-pre-wrap" data-test="autoresolve-saved-goal">{{
              saved.goal
            }}</span>
          </ODescriptionItem>
          <ODescriptionItem :label="t('autoresolve.saved.field.connections')">
            <div class="flex flex-col gap-2" data-test="autoresolve-saved-connections">
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span v-if="liveConnections.length" class="wrap-anywhere">{{
                  connectionNames
                }}</span>
                <AutoResolveRemovedConnection
                  v-for="name in removedConnections"
                  :key="name"
                  :name="name"
                />
              </div>
              <OInlineNotice
                v-if="removedConnections.length"
                variant="error"
                wrap
                :text="
                  t(
                    'autoresolve.saved.connectionsRemoved',
                    { mcps: theMcpsStart(removedConnections, t) },
                    removedConnections.length,
                  )
                "
                data-test="autoresolve-saved-connections-removed"
              />
            </div>
          </ODescriptionItem>
          <ODescriptionItem :label="t('autoresolve.saved.field.startsFrom')" :stacked="isMobile">
            <AutoResolveSavedStartsFrom :key="saved.id" :saved="saved" :add-hint="addAlertHint" />
          </ODescriptionItem>
          <ODescriptionItem
            v-if="saved.triggers.length && (approvalLine || canApproveLine)"
            :label="t('autoresolve.saved.field.approval')"
          >
            <div class="flex flex-col gap-1" data-test="autoresolve-saved-approval">
              <span v-if="approvalLine" data-test="autoresolve-saved-approval-asked">{{
                approvalLine
              }}</span>
              <span
                v-if="canApproveLine"
                class="wrap-anywhere"
                data-test="autoresolve-saved-approvers"
              >
                {{ canApproveLine }}
              </span>
            </div>
          </ODescriptionItem>
          <ODescriptionItem
            v-if="saved.standing?.length"
            :label="t('autoresolve.saved.field.standing')"
          >
            <AutoResolveStandingBanner
              :org-id="orgId"
              :autoresolve-id="saved.id"
              :grants="saved.standing"
              variant="list"
            />
          </ODescriptionItem>
          <ODescriptionItem :label="t('autoresolve.saved.field.savedBy')">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span class="wrap-anywhere" data-test="autoresolve-saved-by">{{ savedByLine }}</span>
              <OButton
                v-if="saved.from_run_id"
                variant="ghost-primary"
                size="sm"
                data-test="autoresolve-saved-source-run"
                @click="openRun(saved.from_run_id)"
              >
                {{ t("autoresolve.saved.openSourceRun") }}
              </OButton>
            </div>
          </ODescriptionItem>
        </ODescriptionList>

        <!-- Corrections sit above the runs, so both mount once the corrections are known. -->
        <template v-if="correctionsKnown">
          <AutoResolveSavedCorrections :org="orgId" :autoresolve-id="saved.id" />
          <AutoResolveRunsTable :org="orgId" compact :autoresolve-id="saved.id" />
        </template>
        <OSkeleton v-else class="h-40 w-full" data-test="autoresolve-saved-below-loading" />
      </template>
    </div>

    <ConfirmDialog
      v-model="confirmDelete"
      :title="t('autoresolve.saved.deleteTitle')"
      :message="t('autoresolve.saved.deleteMessage')"
      :ok-label="t('common.delete')"
      ok-variant="destructive"
      focus-cancel
      @update:ok="onDelete"
      @update:cancel="confirmDelete = false"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import BetaBadge from "@/components/common/BetaBadge.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import AutoResolveRemovedConnection from "@/components/autoresolve/AutoResolveRemovedConnection.vue";
import AutoResolveRunsTable from "@/components/autoresolve/AutoResolveRunsTable.vue";
import AutoResolveSavedCorrections from "@/components/autoresolve/AutoResolveSavedCorrections.vue";
import AutoResolveSavedForm from "@/components/autoresolve/AutoResolveSavedForm.vue";
import AutoResolveSavedStartsFrom from "@/components/autoresolve/AutoResolveSavedStartsFrom.vue";
import AutoResolveStandingBanner from "@/components/autoresolve/AutoResolveStandingBanner.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorMessage,
  autoresolveErrorStatus,
  autoresolveForbiddenMessage,
  DEFAULT_MAX_CONNECTIONS,
  type AutoResolveSaved,
} from "@/services/autoresolve";
import {
  autoresolveCorrectionsQuery,
  autoresolveRunDetailQuery,
  autoresolveSavedQuery,
  autoresolveSummaryQuery,
  deleteAutoResolveSavedMutation,
  runAutoResolveSavedMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { approvalAskedIn, mcpsNotApprovable } from "@/utils/autoresolve/alertAutoResolve";
import {
  approversSentence,
  autoresolveTime,
  namesSentence,
  theMcps,
  theMcpsStart,
} from "@/utils/autoresolve/autoresolveText";

const SLACK = raw("Slack");
const DATE_TIME = "MMM d, HH:mm";

const { t } = useI18nTyped();
const { isMobile } = useBreakpoint();
const route = useRoute();
const router = useRouter();
const orgId = useOrgId();

const savedId = computed(() =>
  route.name === "autoresolveSavedNew" ? "" : String(route.params.id ?? ""),
);
const isNew = computed(() => !savedId.value);
const fromRunId = computed(() => (isNew.value ? String(route.query.from_run ?? "") : ""));
const editing = ref(false);
const deleting = ref(false);
watch(savedId, () => (editing.value = false));

const savedQuery = useQuery(() =>
  Object.assign(autoresolveSavedQuery(orgId.value, savedId.value), {
    enabled: !!orgId.value && !!savedId.value && !deleting.value,
  }),
);
const runQuery = useQuery(() =>
  Object.assign(autoresolveRunDetailQuery(orgId.value, fromRunId.value), {
    enabled: !!orgId.value && !!fromRunId.value,
  }),
);
const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const corrections = useQuery(() =>
  Object.assign(autoresolveCorrectionsQuery(orgId.value, savedId.value), {
    enabled: !!orgId.value && !!savedId.value && !deleting.value,
  }),
);
const correctionsKnown = computed(() => !corrections.isPending.value);

const saved = computed(() => savedQuery.data.value ?? null);
const sourceRun = computed(() => runQuery.data.value ?? null);
const askedIn = computed(() => approvalAskedIn(summary.data.value));
const approvalLine = computed<I18nText | null>(() => {
  if (askedIn.value === "slack") return t("autoresolve.saved.approval", { slack: SLACK });
  return askedIn.value === "runPage" ? t("autoresolve.approval.onRunPage") : null;
});
// With alerts attached the Approval row says it, so Starts from says it only before the first.
const addAlertHint = computed(() =>
  askedIn.value === "runPage" && !saved.value?.triggers.length
    ? t("autoresolve.approval.onRunPage")
    : null,
);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);

const activeError = computed(() =>
  isNew.value ? (runQuery.error.value ?? summary.error.value) : savedQuery.error.value,
);
const loadStatus = computed(() => autoresolveErrorStatus(activeError.value));
const loadForbidden = computed(() => !!activeError.value && loadStatus.value === 403);
const loadRefusal = computed(() => {
  const message = autoresolveForbiddenMessage(activeError.value);
  return message ? raw(message) : undefined;
});
const loadError = computed<I18nText | null>(() => {
  if (!activeError.value || loadForbidden.value) return null;
  const message = autoresolveErrorMessage(activeError.value);
  if (message) return raw(message);
  return isNew.value ? t("autoresolve.saved.runNotLoaded") : t("autoresolve.saved.loadFailed");
});
// Where approval is asked depends on the summary, so the details wait for it.
const loading = computed(() => {
  if (!isNew.value) {
    return savedQuery.isPending.value || (!editing.value && summary.isPending.value);
  }
  return summary.isPending.value || (!!fromRunId.value && runQuery.isPending.value);
});

const retry = () => {
  if (isNew.value) {
    void summary.refetch();
    if (fromRunId.value) void runQuery.refetch();
  } else void savedQuery.refetch();
};

const title = computed(() => {
  if (isNew.value) {
    return fromRunId.value ? t("autoresolve.saved.newTitle") : t("autoresolve.saved.newBlankTitle");
  }
  return saved.value ? raw(saved.value.name) : t("autoresolve.savedTitle");
});
const back = computed(() => ({
  label: t("autoresolve.saved.back"),
  to: { name: "autoresolve", query: { tab: "saved", org_identifier: orgId.value } },
}));

const liveConnections = computed(() =>
  (saved.value?.connections ?? []).filter((c) => !c.removed).map((c) => c.name),
);
const removedConnections = computed(() =>
  (saved.value?.connections ?? []).filter((c) => c.removed).map((c) => c.name),
);
const connectionNames = computed(() => namesSentence(liveConnections.value, t, 5));

const approvers = computed(() => saved.value?.approvers ?? []);
const canApproveLine = computed(() =>
  approvers.value.length
    ? t("autoresolve.approval.canApprove", { names: approversSentence(approvers.value, t) })
    : null,
);

const savedByLine = computed(() =>
  saved.value
    ? t("autoresolve.saved.savedBy", {
        name: raw(saved.value.created_by),
        time: autoresolveTime(saved.value.created_at_us, DATE_TIME),
      })
    : raw(""),
);

const runNow = useMutation(() => runAutoResolveSavedMutation(orgId.value));
const openRun = (id: string) =>
  void router.push({
    name: "autoresolveRun",
    params: { id },
    query: { org_identifier: orgId.value },
  });

const onRunNow = () => {
  const current = saved.value;
  if (!current) return;
  runNow.mutate(current.id, {
    onSuccess: ({ run_id }) => {
      productAnalytics.track("autoresolve_run_started", { source: "saved" });
      openRun(run_id);
    },
    onError: (err: unknown) =>
      toast({
        variant: "error",
        message: raw(autoresolveErrorMessage(err)) || t("autoresolve.saved.runFailed"),
      }),
  });
};

const onSaved = (view: AutoResolveSaved) => {
  if (isNew.value) {
    void router.replace({
      name: "autoresolveSaved",
      params: { id: view.id },
      query: { org_identifier: orgId.value },
    });
    return;
  }
  editing.value = false;
};

const onCancel = () => {
  if (!isNew.value) {
    editing.value = false;
    return;
  }
  if (fromRunId.value) openRun(fromRunId.value);
  else void router.push(back.value.to);
};

const confirmDelete = ref(false);
const remove = useMutation(() => deleteAutoResolveSavedMutation(orgId.value));
// The server asks for both; an alert the person can read but not update is refused only there.
const deleteHeld = computed<I18nText | null>(() => {
  const current = saved.value;
  if (!current) return null;
  const mcps = mcpsNotApprovable(current, summary.data.value);
  if (mcps.length) return t("autoresolve.saved.deleteNeedsMcps", { mcps: theMcps(mcps, t) });
  return current.triggers.some((link) => link.alert_hidden)
    ? t("autoresolve.saved.deleteNeedsAlerts")
    : null;
});

const onDelete = () => {
  const current = saved.value;
  confirmDelete.value = false;
  if (!current) return;
  deleting.value = true;
  remove.mutate(current.id, {
    onSuccess: () => {
      toast({ variant: "success", message: t("autoresolve.saved.deleted") });
      void router.push(back.value.to);
    },
    onError: (err: unknown) => {
      deleting.value = false;
      toast({
        variant: "error",
        message: raw(autoresolveErrorMessage(err)) || t("autoresolve.saved.deleteFailed"),
      });
    },
  });
};
</script>
