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

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useInfiniteQuery, useMutation } from "@tanstack/vue-query";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import McpOAuthAccessCell from "@/components/mcpOAuth/McpOAuthAccessCell.vue";
import McpOAuthAppIdentity from "@/components/mcpOAuth/McpOAuthAppIdentity.vue";
import McpOAuthTypeTag from "@/components/mcpOAuth/McpOAuthTypeTag.vue";
import McpRegionNote from "@/components/mcpOAuth/McpRegionNote.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useNow } from "@/composables/useNow";
import {
  myGrantsQuery,
  narrowMyGrantMutation,
  revokeMyGrantMutation,
} from "@/services/mcp_oauth.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import type { McpGrantRow } from "@/types/mcpOAuth";
import { grantColumns, groupKey, selectedOrgName } from "@/utils/mcpOAuth";

/** A connection to revoke and the org the confirm named, which a later org switch must not change. */
type Target = { row: McpGrantRow; org: string; orgName: string };
type Notice =
  | { kind: "gone" }
  | { kind: "notHere"; orgName: string }
  | { kind: "lookupFailed" }
  | { kind: "failed"; target: Target }
  | { kind: "narrowFailed"; target: Target };

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const now = useNow();
const { isMobile } = useBreakpoint();

const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const orgName = computed<string>(() => selectedOrgName(t, store.state));
const timezone = computed<string | undefined>(() => store.state.timezone || undefined);

const grants = useInfiniteQuery(() =>
  Object.assign(myGrantsQuery(org.value), { enabled: !!org.value }),
);
const rows = computed<McpGrantRow[]>(
  () => grants.data.value?.pages.flatMap((page) => page.grants) ?? [],
);
const revoke = useMutation(revokeMyGrantMutation());
const narrow = useMutation(narrowMyGrantMutation());

const busyRow = computed(() => {
  if (narrow.isPending.value) return narrow.variables.value?.grantId;
  return revoke.isPending.value ? revoke.variables.value?.grantId : undefined;
});

const notice = ref<Notice | null>(null);
// ConfirmDialog closes before it confirms, so the target outlives the open flag.
const pending = ref<Target | null>(null);
const confirmOpen = ref(false);

const askRevoke = (row: McpGrantRow): void => {
  pending.value = { row, org: org.value, orgName: orgName.value };
  confirmOpen.value = true;
};

const doRevoke = async (target: Target): Promise<void> => {
  notice.value = null;
  try {
    await revoke.mutateAsync({ org: target.org, grantId: target.row.id });
  } catch (error: any) {
    notice.value = error?.response?.status === 404 ? { kind: "gone" } : { kind: "failed", target };
  }
};

const doNarrow = async (target: Target): Promise<void> => {
  notice.value = null;
  try {
    await narrow.mutateAsync({ org: target.org, grantId: target.row.id });
  } catch (error: any) {
    notice.value =
      error?.response?.status === 404 ? { kind: "gone" } : { kind: "narrowFailed", target };
  }
};

const makeReadOnly = (row: McpGrantRow): void => {
  void doNarrow({ row, org: org.value, orgName: orgName.value });
};

const confirmRevoke = (): void => {
  if (pending.value) void doRevoke(pending.value);
};

// The email link carries only `?revoke={id}`, so it resolves in the selected org alone.
let lookupRun = 0;
const lookingUp = ref(false);
const lookUp = async (
  grantId: string,
  run: number,
): Promise<"found" | "notHere" | "failed" | "stale"> => {
  let row = rows.value.find((r) => r.id === grantId);
  while (!row && grants.hasNextPage.value) {
    const next = await grants.fetchNextPage();
    if (run !== lookupRun) return "stale";
    if (next.isError) return "failed";
    row = rows.value.find((r) => r.id === grantId);
  }
  if (!row) return "notHere";
  askRevoke(row);
  return "found";
};

const linkId = ref("");
let doneLink = "";
const dropLink = (grantId: string): void => {
  linkId.value = "";
  doneLink = grantId;
  if (route.query.revoke !== grantId) return;
  const { revoke: _handled, ...rest } = route.query;
  void router.replace({ query: rest });
};

// `?revoke` stays until the lookup resolves or is dismissed, so a retry or an org switch still has it.
const resolveLink = async (grantId: string): Promise<void> => {
  const run = ++lookupRun;
  const here = orgName.value;
  lookingUp.value = true;
  const outcome = await lookUp(grantId, run);
  if (run !== lookupRun) return;
  lookingUp.value = false;
  if (outcome === "failed") {
    notice.value = { kind: "lookupFailed" };
    return;
  }
  notice.value = outcome === "notHere" ? { kind: "notHere", orgName: here } : null;
  dropLink(grantId);
};

const dismissLink = (): void => {
  lookupRun += 1;
  lookingUp.value = false;
  notice.value = null;
  dropLink(linkId.value);
};

let seenOrg = "";
// Post flush: the list query has switched to the new org's data before this reads it.
watch(
  () => [grants.isSuccess.value, org.value, route.query.revoke] as const,
  ([loaded, current, wanted]) => {
    if (current !== seenOrg) {
      seenOrg = current;
      lookupRun += 1;
      lookingUp.value = false;
      notice.value = null;
    }
    if (typeof wanted !== "string" || !wanted) {
      doneLink = "";
      return;
    }
    if (wanted === doneLink) return;
    const changed = wanted !== linkId.value;
    linkId.value = wanted;
    if (loaded && (!lookingUp.value || changed)) void resolveLink(wanted);
  },
  { immediate: true, flush: "post" },
);

const columns = computed<OTableColumnDef<McpGrantRow>[]>(() => [
  {
    id: "app",
    header: t("mcpOAuth.columns.app"),
    accessorFn: groupKey,
    sortable: true,
    resizable: true,
    size: 280,
    minSize: 170,
    meta: { flex: true },
  },
  ...grantColumns<McpGrantRow>(t, isMobile.value),
  {
    id: "actions",
    header: t("common.actions"),
    size: 250,
    isAction: true,
    pinned: "right",
    meta: { align: "right", actionCount: 2 },
  },
]);

const noticeLine = computed(() => {
  const current = notice.value;
  if (current?.kind === "failed") {
    return t("mcpOAuth.revokeFailed", { app: current.target.row.client_name });
  }
  if (current?.kind === "narrowFailed") {
    return t("mcpOAuth.makeReadOnlyFailed", { app: current.target.row.client_name });
  }
  if (current?.kind === "notHere") return t("mcpOAuth.myApps.notHere", { org: current.orgName });
  if (current?.kind === "lookupFailed") return t("mcpOAuth.myApps.lookupFailed");
  if (current?.kind === "gone") return t("mcpOAuth.myApps.alreadyGone");
  return raw("");
});

const confirmMessage = computed(() =>
  t("mcpOAuth.myApps.confirmMessage", {
    app: pending.value?.row.client_name ?? "",
    org: pending.value?.orgName ?? "",
  }),
);

const failedNotice = computed(() =>
  ["failed", "narrowFailed", "lookupFailed"].includes(notice.value?.kind ?? ""),
);
const retrying = computed(() => {
  if (notice.value?.kind === "failed") return revoke.isPending.value;
  if (notice.value?.kind === "narrowFailed") return narrow.isPending.value;
  return lookingUp.value;
});

const retry = (): void => {
  const current = notice.value;
  if (current?.kind === "failed") void doRevoke(current.target);
  else if (current?.kind === "narrowFailed") void doNarrow(current.target);
  else if (current?.kind === "lookupFailed" && linkId.value) void resolveLink(linkId.value);
};

const identity = (row: McpGrantRow) => ({
  name: row.client_name,
  label: row.label,
  domain: row.client_domain,
});
</script>

<template>
  <OPageLayout
    :title="t('mcpOAuth.myApps.title')"
    :subtitle="t('mcpOAuth.myApps.subtitle', { org: orgName })"
    icon="apps"
    bleed
    data-test="connected-apps-page"
  >
    <template #actions>
      <OBanner
        v-if="notice"
        :variant="failedNotice ? 'error-soft' : 'default'"
        :icon="failedNotice ? 'error' : 'info'"
        dense
        :inline-actions="failedNotice"
        :content="noticeLine"
        class="max-w-2xl max-xl:max-w-lg @max-4xl/page:flex-1"
        :data-test="`connected-apps-notice-${notice.kind}`"
      >
        <template v-if="failedNotice" #actions>
          <OButton
            variant="outline"
            size="sm"
            :loading="retrying"
            data-test="connected-apps-retry"
            @click="retry"
          >
            {{ t("mcpOAuth.tryAgain") }}
          </OButton>
          <OButton
            v-if="notice.kind === 'lookupFailed'"
            variant="ghost"
            size="icon-sm"
            icon-left="close"
            :aria-label="t('common.dismiss')"
            data-test="connected-apps-dismiss"
            @click="dismissLink"
          />
        </template>
      </OBanner>
      <McpRegionNote
        v-else
        :region="grants.data.value?.pages[0]?.region"
        :org="org"
        page="mine"
        test-id="connected-apps-region"
        class="max-xl:max-w-lg @max-4xl/page:flex-1"
      />
      <ORefreshButton
        layout="inline"
        variant="outline"
        :loading="grants.isFetching.value"
        :spinner="false"
        data-test="connected-apps-refresh"
        @click="grants.refetch()"
      />
    </template>
    <OTable
      :data="rows"
      :columns="columns"
      row-key="id"
      pagination="none"
      :show-global-filter="false"
      :loading="grants.isPending.value"
      :error="grants.isError.value ? t('mcpOAuth.loadFailed') : null"
      :default-columns="false"
      :enable-column-resize="true"
      :persist-columns="true"
      table-id="mcp-my-connected-apps"
      class="min-h-0 flex-1"
      data-test="connected-apps-table"
    >
      <template #cell-app="{ row }">
        <McpOAuthAppIdentity :client="identity(row)" compact />
      </template>
      <template #cell-type="{ row }">
        <McpOAuthTypeTag :app-class="row.app_class" />
      </template>
      <template #cell-consented_at="{ row }">
        <OTimeCell :value="row.consented_at" unit="us" mode="absolute" :timezone="timezone" />
      </template>
      <template #cell-last_used_at="{ row }">
        <OTimeCell
          :value="row.last_used_at || null"
          unit="us"
          :now="now"
          :timezone="timezone"
          :empty-label="t('mcpOAuth.never')"
        />
      </template>
      <template #cell-access="{ row }">
        <McpOAuthAccessCell :grant="row" :data-test="`connected-apps-access-${row.id}`" />
      </template>
      <template #cell-actions="{ row }">
        <div class="flex items-center justify-end gap-2">
          <OButton
            v-if="row.access === 'role'"
            variant="outline"
            size="sm"
            class="max-md:hidden"
            :loading="narrow.isPending.value && narrow.variables.value?.grantId === row.id"
            :data-test="`connected-apps-make-read-only-${row.id}`"
            @click.stop="makeReadOnly(row)"
          >
            {{ t("mcpOAuth.makeReadOnly") }}
          </OButton>
          <OButton
            variant="outline-destructive"
            size="sm"
            class="max-md:hidden"
            :loading="revoke.isPending.value && revoke.variables.value?.grantId === row.id"
            :data-test="`connected-apps-revoke-${row.id}`"
            @click.stop="askRevoke(row)"
          >
            {{ t("mcpOAuth.revoke") }}
          </OButton>
          <ODropdown side="bottom" align="end">
            <template #trigger>
              <OButton
                icon-left="more-vert"
                :aria-label="t('common.moreActions')"
                variant="ghost"
                size="icon-xs-sq"
                class="md:hidden"
                :loading="busyRow === row.id"
                :data-test="`connected-apps-${row.id}-menu`"
                @click.stop
              />
            </template>
            <ODropdownItem
              v-if="row.access === 'role'"
              icon-left="visibility"
              :data-test="`connected-apps-make-read-only-${row.id}-menu`"
              @select="makeReadOnly(row)"
            >
              {{ t("mcpOAuth.makeReadOnly") }}
            </ODropdownItem>
            <ODropdownItem
              icon-left="link-off"
              variant="destructive"
              :data-test="`connected-apps-revoke-${row.id}-menu`"
              @select="askRevoke(row)"
            >
              {{ t("mcpOAuth.revoke") }}
            </ODropdownItem>
          </ODropdown>
        </div>
      </template>
      <template #error>
        <OEmptyState
          size="compact"
          preset="load-error"
          :title="t('mcpOAuth.loadFailed')"
          :backdrop="false"
          data-test="connected-apps-error"
          @action="grants.refetch()"
        />
      </template>
      <template #empty>
        <OEmptyState
          size="compact"
          illustration="connect"
          variant="neutral"
          :title="t('mcpOAuth.myApps.emptyTitle')"
          :description="t('mcpOAuth.myApps.emptyDetail', { org: orgName })"
          :backdrop="false"
          data-test="connected-apps-empty"
        />
      </template>
    </OTable>
    <div v-if="grants.hasNextPage.value" class="flex justify-center py-3">
      <OButton
        variant="outline"
        size="sm-action"
        :loading="grants.isFetchingNextPage.value"
        data-test="connected-apps-more"
        @click="grants.fetchNextPage()"
      >
        {{ t("mcpOAuth.loadMore") }}
      </OButton>
    </div>
    <ConfirmDialog
      v-model="confirmOpen"
      :title="t('mcpOAuth.myApps.confirmTitle')"
      :message="confirmMessage"
      :ok-label="t('mcpOAuth.revoke')"
      ok-variant="destructive"
      focus-cancel
      @update:ok="confirmRevoke"
    />
  </OPageLayout>
</template>
