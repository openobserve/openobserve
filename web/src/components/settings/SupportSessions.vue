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
    :title="t('supportSessions.title')"
    icon="shield"
    :subtitle="t('supportSessions.subtitle')"
    scroll
    data-test="support-sessions-page"
  >
    <div v-if="pageNotice" class="flex min-h-full items-center justify-center py-10">
      <OEmptyState
        size="block"
        :variant="pageNotice.variant"
        :illustration="pageNotice.illustration"
        :title="pageNotice.title"
        :description="pageNotice.text"
        :action-label="pageNotice.action?.label"
        :action-icon="pageNotice.action?.icon"
        :hide-action="!pageNotice.action"
        data-test="support-sessions-notice"
        @action="pageNotice.action?.run()"
      />
    </div>
    <div v-else class="flex flex-col gap-4 py-3">
      <SupportSessionRequestForm
        ref="requestForm"
        :orgs="orgOptions"
        :orgs-loading="orgs.isPending.value"
        :orgs-failed="orgs.isError.value"
        :send="send"
        @retry-orgs="orgs.refetch()"
      />

      <OFormSection
        variant="plain"
        bleed
        :title="t('supportSessions.open.title')"
        :description="
          listed ? t('supportSessions.open.descEveryone') : t('supportSessions.open.descOwn')
        "
        data-field="open_requests"
        data-test="support-sessions-open"
      >
        <template #title-suffix>
          <OBadge variant="default-outline" size="sm" data-test="support-sessions-open-count">
            {{ list.isPending.value ? dots : openRows.length }}
          </OBadge>
        </template>
        <template #actions>
          <ORefreshButton
            layout="inline"
            variant="outline"
            :last-run-at="list.dataUpdatedAt.value || null"
            :loading="list.isFetching.value"
            data-test="support-sessions-refresh"
            @click="refresh"
          />
        </template>
        <OTable
          :frame="false"
          horizontal-scroll
          :data="openRows"
          :columns="openColumns"
          row-key="id"
          pagination="none"
          sorting="none"
          :fill-height="false"
          :empty-floor="false"
          :default-columns="false"
          :show-global-filter="false"
          :loading="list.isPending.value"
          :skeleton-rows="2"
          data-test="support-sessions-open-table"
        >
          <template #empty>
            <OEmptyState
              size="slim"
              variant="neutral"
              :title="
                listed
                  ? t('supportSessions.open.emptyEveryone')
                  : t('supportSessions.open.emptyOwn')
              "
              hide-action
            />
          </template>
          <template #cell-email="{ row }">
            <span class="flex min-w-0 items-center gap-1.5">
              <OTruncatedText class="min-w-0">{{ row.email }}</OTruncatedText>
              <OBadge v-if="isMine(row.email)" variant="primary-outline" size="sm">
                {{ t("supportSessions.you") }}
              </OBadge>
            </span>
          </template>
          <template #cell-org="{ row }">
            <span class="flex min-w-0 items-baseline gap-1.5">
              <OTruncatedText class="max-w-full shrink-0">{{ orgName(row.org) }}</OTruncatedText>
              <OTruncatedText
                v-if="orgName(row.org) !== row.org"
                class="text-text-secondary text-2xs max-w-24 min-w-0 font-mono"
                >{{ row.org }}</OTruncatedText
              >
            </span>
          </template>
          <template #cell-state="{ row }">
            <OBadge
              :variant="STATE_BADGES[row.state as SupportRequestState]"
              size="sm"
              :data-test="`support-sessions-state-${row.id}`"
            >
              {{ stateLabel(row) }}
            </OBadge>
          </template>
          <template #cell-time="{ row }">
            <span class="whitespace-nowrap">
              {{ timeMain(row) }}
              <span
                :class="
                  isEndingSoon(row)
                    ? 'text-status-warning-text font-semibold'
                    : 'text-text-secondary'
                "
                >{{ timeNote(row) }}</span
              >
            </span>
          </template>
          <template #cell-action="{ row }">
            <div class="flex justify-end">
              <OButton
                v-if="row.state === 'approved' && isMine(row.email)"
                variant="primary"
                size="sm"
                :data-test="`support-sessions-start-${row.id}`"
                @click="openAction('start', row)"
              >
                {{ t("supportSessions.start") }}
              </OButton>
              <OButton
                v-else-if="row.state === 'pending' && list.data.value?.can_approve"
                variant="outline"
                size="sm"
                :data-test="`support-sessions-approve-${row.id}`"
                @click="openApprove(row)"
              >
                {{ t("supportSessions.approve") }}
              </OButton>
              <OButton
                v-else-if="row.state === 'active' && list.data.value?.can_end"
                variant="outline-destructive"
                size="sm"
                :data-test="`support-sessions-end-${row.id}`"
                @click="openAction('end', row)"
              >
                {{ t("supportSessions.end") }}
              </OButton>
            </div>
          </template>
        </OTable>
      </OFormSection>

      <OFormSection
        variant="plain"
        bleed
        :title="t('supportSessions.closed.title')"
        :description="
          listed ? t('supportSessions.closed.descEveryone') : t('supportSessions.closed.descOwn')
        "
        data-field="closed_requests"
        data-test="support-sessions-closed"
      >
        <template #title-suffix>
          <OBadge
            v-if="!closedError"
            variant="default-outline"
            size="sm"
            data-test="support-sessions-closed-count"
          >
            {{ closedLoading ? dots : closedRows.length }}
          </OBadge>
        </template>
        <template #actions>
          <OButton
            variant="ghost-primary"
            size="sm"
            icon-right="open-in-new"
            data-test="support-sessions-audit-link"
            @click="openAuditLog"
          >
            {{ t("supportSessions.closed.openAuditLog") }}
          </OButton>
        </template>
        <OTable
          :frame="false"
          horizontal-scroll
          :data="closedRows"
          :columns="closedColumns"
          row-key="id"
          pagination="none"
          sorting="none"
          :fill-height="false"
          :empty-floor="false"
          :default-columns="false"
          :show-global-filter="false"
          :loading="closedLoading"
          :skeleton-rows="1"
          :error="closedError"
          data-test="support-sessions-closed-table"
        >
          <template #empty>
            <OEmptyState
              size="slim"
              variant="neutral"
              :title="t('supportSessions.closed.empty')"
              hide-action
            />
          </template>
          <template #error>
            <OEmptyState
              size="slim"
              preset="load-error"
              :title="t('supportSessions.closed.loadFailed')"
              :action-label="t('supportSessions.notice.retry')"
              action-icon="refresh"
              action-id="retry"
              @action="audit.refetch()"
            />
          </template>
          <template #cell-email="{ row }">
            <OTruncatedText>{{ row.email }}</OTruncatedText>
          </template>
          <template #cell-org="{ row }">
            <span class="flex min-w-0 items-baseline gap-1.5">
              <OTruncatedText class="max-w-full shrink-0">{{ orgName(row.org) }}</OTruncatedText>
              <OTruncatedText
                v-if="orgName(row.org) !== row.org"
                class="text-text-secondary text-2xs max-w-24 min-w-0 font-mono"
                >{{ row.org }}</OTruncatedText
              >
            </span>
          </template>
          <template #cell-outcome="{ row }">
            <span class="flex min-w-0 items-center gap-1.5">
              <OBadge variant="default-outline" size="sm">
                {{
                  row.outcome === "ended"
                    ? t("supportSessions.closed.ended")
                    : t("supportSessions.closed.expired")
                }}
              </OBadge>
              <OTruncatedText class="text-text-secondary min-w-0">{{
                outcomeDetail(row)
              }}</OTruncatedText>
            </span>
          </template>
          <template #cell-action="{ row }">
            <div class="flex justify-end">
              <OButton
                variant="ghost-primary"
                size="sm"
                :data-test="`support-sessions-again-${row.id}`"
                @click="requestAgain(row)"
              >
                {{ t("supportSessions.closed.requestAgain") }}
              </OButton>
            </div>
          </template>
        </OTable>
      </OFormSection>
    </div>

    <SupportSessionApproveDialog
      v-model:open="approveOpen"
      :request="chosen"
      :org-name="chosen ? orgName(chosen.org) : ''"
      :submit="approve"
    />
    <SupportSessionActionDialog
      v-model:open="actionOpen"
      :kind="actionKind"
      :request="chosen"
      :org-name="chosen ? orgName(chosen.org) : ''"
      :submit="actionKind === 'start' ? start : end"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import type { IllustrationName } from "@/lib/core/EmptyState/illustrations";
import type { EmptyStateVariant } from "@/lib/core/EmptyState/presets";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useNow } from "@/composables/useNow";
import { adminOrgsQuery } from "@/services/organizations.queries";
import {
  approveSupportSessionMutation,
  createSupportSessionMutation,
  endSupportSessionMutation,
  startSupportSessionMutation,
  supportSessionAuditQuery,
  supportSessionListQuery,
} from "@/services/support_sessions.queries";
import {
  AUDIT_STREAM,
  SUPPORT_AUDIT_SQL,
  type SupportAudit,
  type SupportRequest,
  type SupportRequestState,
} from "@/services/support_sessions";
import {
  clockTime,
  closedRequests,
  DAY_US,
  durationText,
  orderOpen,
  refusalOf,
  rememberSessionOrg,
  sessionBanner,
  type ClosedRequest,
} from "@/utils/supportSession";
import { signOutThroughLeaveGuards } from "@/utils/drafts/signOutFlow";
import { getPath } from "@/utils/queryUtils";
import { b64EncodeUnicode } from "@/utils/formatters";
import SupportSessionRequestForm from "./SupportSessionRequestForm.vue";
import SupportSessionApproveDialog from "./SupportSessionApproveDialog.vue";
import SupportSessionActionDialog from "./SupportSessionActionDialog.vue";

const META = "_meta";
// Only a session this close to its end is called out in the list.
const SOON_MS = 10 * 60_000;
const NO_AUDIT: SupportAudit = { rows: [], lastActive: {} };

const STATE_BADGES: Record<SupportRequestState, BadgeVariant> = {
  pending: "warning-outline",
  approved: "success-outline",
  active: "info-outline",
};

const { t, locale } = useI18nTyped();
const store = useStore();
const router = useRouter();
const now = useNow();
const dots = raw("…");

const list = useQuery(supportSessionListQuery());
const audit = useQuery(supportSessionAuditQuery(() => list.isSuccess.value));
const orgs = useQuery(() => adminOrgsQuery(META));
const create = useMutation(createSupportSessionMutation());
const approveMutation = useMutation(approveSupportSessionMutation());
const endMutation = useMutation(endSupportSessionMutation());
const startMutation = useMutation(startSupportSessionMutation());

const requestForm = ref<InstanceType<typeof SupportSessionRequestForm> | null>(null);
const me = computed(() => String(store.state.userInfo?.email ?? ""));
const listed = computed(() => !!list.data.value?.can_end);
const isMine = (email: string) => email.toLowerCase() === me.value.toLowerCase();

const orgNames = computed(
  () => new Map((orgs.data.value ?? []).map((org) => [org.identifier, org.name])),
);
const orgName = (id: string) => orgNames.value.get(id) || id;
// The name is what people pick by; a generated identifier only tells same-named orgs apart.
const shortId = (id: string) => (id.length > 14 ? `${id.slice(0, 12)}…` : id);
const orgOptions = computed(() =>
  (orgs.data.value ?? []).map((org) => ({
    label: raw(org.name || org.identifier),
    value: org.identifier,
    suffix: org.name && org.name !== org.identifier ? raw(shortId(org.identifier)) : undefined,
    searchText: `${org.name} ${org.identifier}`,
  })),
);

const openRows = computed(() =>
  orderOpen(list.data.value?.requests ?? [], !!list.data.value?.can_approve),
);

// An end shows in Closed at once; the audit read confirms it on the next refetch.
const endedHere = ref<ClosedRequest[]>([]);
const closedRows = computed(() => {
  const openIds = new Set(openRows.value.map((row) => row.id));
  const nowUs = now.value * 1000;
  const fromAudit = closedRequests(
    audit.data.value ?? NO_AUDIT,
    openIds,
    me.value,
    listed.value,
    nowUs,
  );
  const known = new Set(fromAudit.map((row) => row.id));
  const fresh = (row: ClosedRequest) => row.closedAt >= nowUs - DAY_US;
  return [
    ...endedHere.value.filter((row) => fresh(row) && !known.has(row.id) && !openIds.has(row.id)),
    ...fromAudit,
  ];
});
const closedLoading = computed(() => list.isPending.value || audit.isPending.value);
const closedError = computed(() =>
  audit.isError.value ? t("supportSessions.closed.loadFailed") : null,
);

const clock = (us: number) => clockTime(us, now.value, locale.value);
const msLeft = (row: SupportRequest) => row.expires_at / 1000 - now.value;
const isEndingSoon = (row: SupportRequest) => row.state === "active" && msLeft(row) < SOON_MS;

const stateLabel = (row: SupportRequest): I18nText => {
  if (row.state === "pending") return t("supportSessions.state.pending");
  if (row.state === "approved")
    return t("supportSessions.state.approved", { hours: row.hours ?? 0 });
  return t("supportSessions.state.active");
};

const timeMain = (row: SupportRequest): I18nText =>
  row.state === "pending"
    ? t("supportSessions.time.pending", { time: clock(row.expires_at) })
    : t("supportSessions.time.ends", { time: clock(row.expires_at) });

const timeNote = (row: SupportRequest): I18nText => {
  if (row.state === "pending") return t("supportSessions.time.pendingNote");
  if (row.state === "approved") return t("supportSessions.time.notStarted");
  return t("supportSessions.time.left", { left: durationText(t, msLeft(row)) });
};

const outcomeDetail = (row: ClosedRequest): I18nText => {
  const time = clock(row.closedAt);
  if (row.lastActive) return t("supportSessions.closed.lastActive", { time });
  if (row.outcome === "expired_pending") return t("supportSessions.closed.notApproved", { time });
  if (row.outcome === "expired_approved") return t("supportSessions.closed.neverStarted", { time });
  if (row.endedBy && isMine(row.endedBy)) return t("supportSessions.closed.endedByYou", { time });
  if (row.endedBy && row.endedBy !== row.email) {
    return t("supportSessions.closed.endedBy", { who: row.endedBy, time });
  }
  return raw(time);
};

const sharedColumns = computed<OTableColumnDef<any>[]>(() => [
  ...(listed.value
    ? [
        {
          id: "email",
          header: t("supportSessions.column.requestedBy"),
          accessorKey: "email",
          size: 200,
        },
      ]
    : []),
  {
    id: "org",
    header: t("supportSessions.column.organization"),
    accessorKey: "org",
    size: listed.value ? 150 : 236,
  },
  {
    id: "reason",
    header: t("supportSessions.column.reason"),
    accessorKey: "reason",
    size: 96,
    minSize: 96,
    meta: { autoWidth: true, fillRemaining: true },
  },
]);
const actionColumn = (size: number): OTableColumnDef<any> => ({
  id: "action",
  header: raw(""),
  size,
  pinned: "right",
  meta: { align: "right" },
});

const openColumns = computed<OTableColumnDef<SupportRequest>[]>(() => [
  ...sharedColumns.value,
  { id: "state", header: t("supportSessions.column.state"), accessorKey: "state", size: 160 },
  {
    id: "time",
    header: t("supportSessions.column.time"),
    accessorKey: "expires_at",
    size: listed.value ? 216 : 236,
  },
  actionColumn(listed.value ? 104 : 140),
]);

const closedColumns = computed<OTableColumnDef<ClosedRequest>[]>(() => [
  ...sharedColumns.value,
  { id: "outcome", header: t("supportSessions.column.outcome"), accessorKey: "outcome", size: 380 },
  ...(listed.value ? [] : [actionColumn(140)]),
]);

type PageNotice = {
  variant: EmptyStateVariant;
  illustration: IllustrationName;
  title: I18nText;
  text: I18nText;
  action?: { label: I18nText; icon: IconName; run: () => void };
};

const signOut = () => void signOutThroughLeaveGuards(router, store);

// Every refusal of the list is one notice: a generic title and the server's own words.
const pageNotice = computed<PageNotice | null>(() => {
  if (!list.isError.value) return null;
  const refusal = refusalOf(list.error.value);
  if (refusal?.look !== "notice") {
    return {
      variant: "error",
      illustration: "broken-panel",
      title: t("supportSessions.notice.loadFailed"),
      text: t("supportSessions.notice.loadFailedText"),
      action: { label: t("supportSessions.notice.retry"), icon: "refresh", run: refresh },
    };
  }
  const exit =
    refusal.code === "SA-01"
      ? t("supportSessions.notice.signOut")
      : refusal.code === "SA-10" && sessionBanner(store.state.zoConfig)
        ? t("supportSessions.notice.endSession")
        : null;
  return {
    variant: "warning",
    illustration: "lock",
    title: t("supportSessions.notice.unavailable"),
    text: raw(refusal.message),
    action: exit ? { label: exit, icon: "logout", run: signOut } : undefined,
  };
});

function refresh() {
  void list.refetch();
  void audit.refetch();
  void orgs.refetch();
}

// A refused action says so in the server's words, and the list catches up behind it.
// A refused action stays refused on retry, so its dialog closes onto the refetched list.
function refused(err: unknown, fallback: I18nText): boolean {
  const refusal = refusalOf(err);
  toast({ variant: "error", message: refusal ? raw(refusal.message) : fallback });
  void list.refetch();
  return refusal !== null;
}

const failed = (err: any): I18nText =>
  raw(err?.response?.data?.message || err?.message || "") || t("supportSessions.actionFailed");

async function send(org: string, reason: string): Promise<boolean> {
  try {
    await create.mutateAsync({ org, reason });
  } catch (err) {
    void refused(err, failed(err));
    return false;
  }
  toast({ variant: "success", message: t("supportSessions.request.sent") });
  return true;
}

const chosen = ref<SupportRequest | null>(null);
const approveOpen = ref(false);
const actionOpen = ref(false);
const actionKind = ref<"start" | "end">("start");

function openApprove(row: SupportRequest) {
  chosen.value = row;
  approveOpen.value = true;
}

function openAction(kind: "start" | "end", row: SupportRequest) {
  chosen.value = row;
  actionKind.value = kind;
  actionOpen.value = true;
}

async function approve(hours: number): Promise<boolean> {
  const row = chosen.value;
  if (!row) return false;
  try {
    await approveMutation.mutateAsync({ id: row.id, hours });
  } catch (err) {
    return refused(err, failed(err));
  }
  const ends = (Date.now() + hours * 3_600_000) * 1000;
  toast({
    variant: "success",
    message: t("supportSessions.approveDialog.approved", { hours, time: clock(ends) }, hours),
  });
  return true;
}

async function start(): Promise<boolean> {
  const row = chosen.value;
  if (!row) return false;
  let org: string;
  try {
    org = (await startMutation.mutateAsync(row.id)).data.org;
  } catch (err) {
    return refused(err, failed(err));
  }
  rememberSessionOrg(org, orgName(org), row.expires_at);
  // The session cookie replaces this browser's sign-in, so the app loads again inside it.
  window.location.assign(`${getPath()}?org_identifier=${encodeURIComponent(org)}`);
  return true;
}

async function end(): Promise<boolean> {
  const row = chosen.value;
  if (!row) return false;
  try {
    await endMutation.mutateAsync(row.id);
  } catch (err) {
    return refused(err, failed(err));
  }
  endedHere.value = [
    {
      id: row.id,
      email: row.email,
      org: row.org,
      reason: row.reason,
      outcome: "ended",
      endedBy: me.value,
      closedAt: Date.now() * 1000,
    },
    ...endedHere.value,
  ];
  toast({
    variant: "success",
    message: t("supportSessions.endDialog.ended", { email: row.email }),
  });
  return true;
}

function requestAgain(row: ClosedRequest) {
  requestForm.value?.fill(row.org, row.reason);
}

function openAuditLog() {
  void router.push({
    path: "/logs",
    query: {
      stream_type: "logs",
      stream: AUDIT_STREAM,
      period: "1d",
      sql_mode: "true",
      query: b64EncodeUnicode(SUPPORT_AUDIT_SQL),
      org_identifier: META,
    },
  });
}
</script>
