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
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import McpOAuthAccessCell from "@/components/mcpOAuth/McpOAuthAccessCell.vue";
import McpOAuthTypeTag from "@/components/mcpOAuth/McpOAuthTypeTag.vue";
import McpRegionNote from "@/components/mcpOAuth/McpRegionNote.vue";
import McpRevokeAll from "./McpRevokeAll.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { useNow } from "@/composables/useNow";
import {
  orgGrantsQuery,
  revokeGrantMutation,
  revokeUserGrantsMutation,
  setGrantAccessMutation,
} from "@/services/mcp_oauth.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { McpGrantRow } from "@/types/mcpOAuth";
import { adminRows, grantColumns, groupRowsByApp, type McpAdminRow } from "@/utils/mcpOAuth";

type Confirm = { kind: "one" | "person" | "readOnly" | "allowFull"; row: McpGrantRow };

const props = defineProps<{ org: string; orgName: string; timezone?: string }>();

const { t } = useI18nTyped();
const now = useNow();

const search = ref("");
const grants = useInfiniteQuery(() =>
  Object.assign(orgGrantsQuery(props.org, search.value.trim()), { enabled: !!props.org }),
);
const revokeOne = useMutation(() => revokeGrantMutation(props.org));
const revokePerson = useMutation(() => revokeUserGrantsMutation(props.org));
const setAccess = useMutation(() => setGrantAccessMutation(props.org));

const loaded = computed<McpGrantRow[]>(
  () => grants.data.value?.pages.flatMap((page) => page.grants) ?? [],
);
const groups = computed(() => groupRowsByApp(loaded.value));
// Counts cover the loaded rows, as the footer says when more pages exist.
const headings = computed(
  () =>
    new Map(
      groups.value.map((group) => [
        group.key,
        {
          title: group.verified ? raw(group.domain) : t("mcpOAuth.app.unverified"),
          subtitle: group.verified
            ? t("mcpOAuth.app.callsItself", { name: group.name })
            : t("mcpOAuth.app.callsItselfAfterDot", { name: group.name }),
          count: t("mcpOAuth.admin.connections", { count: group.rows.length }, group.rows.length),
        },
      ]),
    ),
);
const expanded = ref(new Set<string>());
const sortBy = ref("");
const sortOrder = ref<"asc" | "desc">("asc");
const rows = computed<McpAdminRow[]>(() =>
  adminRows(groups.value, expanded.value, sortBy.value, sortOrder.value),
);

const status = computed<number | undefined>(
  () => (grants.error.value as { response?: { status?: number } } | null)?.response?.status,
);
const forbidden = computed(() => status.value === 403);

const failure = ref<I18nText | null>(null);
const confirm = ref<Confirm | null>(null);
const confirmOpen = ref(false);
const revoking = computed(() => confirm.value?.kind === "one" || confirm.value?.kind === "person");

const person = (row: McpGrantRow): string => row.name || row.email;

const ask = (next: Confirm): void => {
  failure.value = null;
  confirm.value = next;
  confirmOpen.value = true;
};

// The mutations follow the selected org, so a confirm opened in another org must not outlive it.
watch(
  () => props.org,
  () => {
    confirmOpen.value = false;
    confirm.value = null;
  },
);

const expand = (group: string): void => {
  expanded.value = new Set([...expanded.value, group]);
};

const gone = (error: unknown): boolean =>
  (error as { response?: { status?: number } })?.response?.status === 404;

const runConfirm = async (): Promise<void> => {
  const target = confirm.value;
  if (!target) return;
  const { user_id: userId, id: grantId } = target.row;
  try {
    if (target.kind === "one") await revokeOne.mutateAsync({ userId, grantId });
    else if (target.kind === "person") await revokePerson.mutateAsync(userId);
    else {
      const access = target.kind === "readOnly" ? "read" : "role";
      await setAccess.mutateAsync({ userId, grantId, access });
    }
  } catch (error) {
    // Someone else revoked it first: the refetch drops the row, nothing failed.
    if (gone(error)) {
      void grants.refetch();
      return;
    }
    const named = { app: target.row.client_name, person: person(target.row) };
    failure.value = {
      one: () => t("mcpOAuth.revokeFailed", named),
      person: () => t("mcpOAuth.admin.revokePersonFailed", named),
      readOnly: () => t("mcpOAuth.admin.makeReadOnlyFailed", named),
      allowFull: () => t("mcpOAuth.admin.allowFullFailed", named),
    }[target.kind]();
  }
};

const confirmCopy = computed(() => {
  const target = confirm.value;
  if (!target) return { title: raw(""), message: raw(""), ok: raw("") };
  if (target.kind === "one") {
    return {
      title: t("mcpOAuth.admin.confirmOneTitle"),
      message: t("mcpOAuth.admin.confirmOne", {
        app: target.row.client_name,
        person: person(target.row),
      }),
      ok: t("mcpOAuth.revoke"),
    };
  }
  if (target.kind === "readOnly") {
    return {
      title: t("mcpOAuth.makeReadOnly"),
      message: t("mcpOAuth.admin.confirmReadOnly", {
        person: person(target.row),
        org: props.orgName,
      }),
      ok: t("mcpOAuth.makeReadOnly"),
    };
  }
  if (target.kind === "allowFull") {
    return {
      title: t("mcpOAuth.admin.allowFull"),
      message: t("mcpOAuth.admin.confirmAllowFull", {
        person: person(target.row),
        org: props.orgName,
      }),
      ok: t("mcpOAuth.admin.allowFull"),
    };
  }
  return {
    title: t("mcpOAuth.admin.rowRevokePerson", { person: person(target.row) }),
    message: t("mcpOAuth.admin.confirmPerson", {
      person: person(target.row),
      org: props.orgName,
    }),
    ok: t("mcpOAuth.revokeAllOk"),
  };
});

const columns = computed<OTableColumnDef<McpAdminRow>[]>(() => [
  {
    id: "person",
    header: t("mcpOAuth.columns.person"),
    sortable: true,
    resizable: true,
    size: 280,
    minSize: 170,
    meta: { flex: true },
  },
  ...grantColumns<McpAdminRow>(t),
  {
    id: "actions",
    header: t("common.actions"),
    size: 80,
    isAction: true,
    pinned: "right",
    meta: { align: "center", actionCount: 1 },
  },
]);
</script>

<template>
  <OEmptyState
    v-if="forbidden"
    illustration="lock"
    variant="neutral"
    :title="t('mcpOAuth.admin.forbiddenTitle')"
    :description="t('mcpOAuth.admin.forbiddenDetail', { org: orgName })"
    :backdrop="false"
    data-test="mcp-admin-forbidden"
  />
  <OTable
    v-else
    :data="rows"
    :columns="columns"
    row-key="id"
    pagination="none"
    :show-global-filter="false"
    :loading="grants.isPending.value"
    :error="grants.isError.value ? t('mcpOAuth.loadFailed') : null"
    :row-section="(row: McpAdminRow) => row.group"
    v-model:sort-by="sortBy"
    v-model:sort-order="sortOrder"
    sorting="server"
    :default-columns="false"
    :enable-column-resize="true"
    :persist-columns="true"
    table-id="mcp-admin-connected-apps"
    class="@container min-h-0 flex-1"
    data-test="mcp-admin-table"
  >
    <template #toolbar>
      <div class="flex min-h-14.5 min-w-0 flex-1 items-center gap-3 max-md:contents">
        <OInput
          v-model="search"
          :debounce="300"
          clearable
          :placeholder="t('mcpOAuth.admin.search')"
          class="min-w-0 flex-1 max-md:min-w-40"
          data-test="mcp-admin-search"
        >
          <template #icon-left>
            <OIcon name="search" size="sm" />
          </template>
        </OInput>
        <OBanner
          v-if="failure"
          variant="error-soft"
          icon="error"
          dense
          :content="failure"
          preserve-whitespace
          class="min-w-0 flex-3"
          data-test="mcp-admin-revoke-failed"
        />
        <McpRegionNote
          v-else
          :region="grants.data.value?.pages[0]?.region"
          :org="org"
          page="admin"
          test-id="mcp-admin-region"
          class="min-w-0 flex-3"
        />
      </div>
    </template>
    <template #toolbar-trailing>
      <ORefreshButton
        layout="inline"
        variant="outline"
        :loading="grants.isFetching.value"
        :spinner="false"
        data-test="mcp-admin-refresh"
        @click="grants.refetch()"
      />
      <McpRevokeAll
        :org="org"
        :org-name="orgName"
        @failed="failure = t('mcpOAuth.revokeAllFailed')"
        @done="failure = null"
      />
    </template>
    <template #group-header="{ sectionKey }">
      <div
        v-if="headings.get(sectionKey)"
        class="px-page-edge sticky start-0 flex w-[100cqw] flex-wrap items-center gap-x-2 gap-y-1 py-1.5"
        :data-test="`mcp-admin-group-${sectionKey}`"
      >
        <span class="flex min-w-0 flex-wrap items-baseline gap-x-1">
          <span class="text-text-heading text-sm font-semibold">
            {{ headings.get(sectionKey)?.title }}
          </span>
          <span class="text-text-secondary text-sm">{{ headings.get(sectionKey)?.subtitle }}</span>
        </span>
        <span class="text-text-muted ms-auto text-xs" data-test="mcp-admin-group-count">
          {{ headings.get(sectionKey)?.count }}
        </span>
      </div>
    </template>
    <template #cell-person="{ row }">
      <OButton
        v-if="row.kind === 'more'"
        variant="ghost-primary"
        size="sm"
        :data-test="`mcp-admin-show-more-${row.group}`"
        @click.stop="expand(row.group)"
      >
        {{ t("mcpOAuth.admin.showMore", { count: row.hidden }) }}
      </OButton>
      <div v-else class="flex min-w-0 flex-col" :title="row.grant.email">
        <span class="text-text-body truncate text-sm">{{ person(row.grant) }}</span>
        <span v-if="row.grant.name" class="text-text-secondary truncate text-xs">
          {{ row.grant.email }}
        </span>
      </div>
    </template>
    <template #cell-type="{ row }">
      <McpOAuthTypeTag v-if="row.kind === 'grant'" :app-class="row.grant.app_class" />
    </template>
    <template #cell-access="{ row }">
      <McpOAuthAccessCell
        v-if="row.kind === 'grant'"
        :grant="row.grant"
        :data-test="`mcp-admin-access-${row.grant.user_id}-${row.grant.id}`"
      />
    </template>
    <template #cell-consented_at="{ row }">
      <OTimeCell
        v-if="row.kind === 'grant'"
        :value="row.grant.consented_at"
        unit="us"
        mode="absolute"
        :timezone="timezone"
      />
    </template>
    <template #cell-last_used_at="{ row }">
      <OTimeCell
        v-if="row.kind === 'grant'"
        :value="row.grant.last_used_at || null"
        unit="us"
        :now="now"
        :timezone="timezone"
        :empty-label="t('mcpOAuth.never')"
      />
    </template>
    <template #cell-actions="{ row }">
      <ODropdown v-if="row.kind === 'grant'" side="bottom" align="end">
        <template #trigger>
          <OButton
            icon-left="more-vert"
            :aria-label="t('dashboard.moreActions')"
            variant="ghost"
            size="icon-xs-sq"
            :data-test="`mcp-admin-row-${row.grant.user_id}-${row.grant.id}-menu`"
            @click.stop
          />
        </template>
        <ODropdownItem
          v-if="!row.grant.admin_read_only"
          icon-left="visibility"
          :data-test="`mcp-admin-make-read-only-${row.grant.user_id}-${row.grant.id}`"
          @select="ask({ kind: 'readOnly', row: row.grant })"
        >
          {{ t("mcpOAuth.admin.rowMakeReadOnly", { person: person(row.grant) }) }}
        </ODropdownItem>
        <ODropdownItem
          v-else
          icon-left="key"
          :data-test="`mcp-admin-allow-full-${row.grant.user_id}-${row.grant.id}`"
          @select="ask({ kind: 'allowFull', row: row.grant })"
        >
          {{ t("mcpOAuth.admin.rowAllowFull", { person: person(row.grant) }) }}
        </ODropdownItem>
        <ODropdownItem
          icon-left="link-off"
          variant="destructive"
          :data-test="`mcp-admin-revoke-${row.grant.user_id}-${row.grant.id}`"
          @select="ask({ kind: 'one', row: row.grant })"
        >
          {{ t("mcpOAuth.revoke") }}
        </ODropdownItem>
        <ODropdownItem
          icon-left="person"
          variant="destructive"
          :data-test="`mcp-admin-revoke-person-${row.grant.user_id}-${row.grant.id}`"
          @select="ask({ kind: 'person', row: row.grant })"
        >
          {{ t("mcpOAuth.admin.rowRevokePerson", { person: person(row.grant) }) }}
        </ODropdownItem>
      </ODropdown>
    </template>
    <template #error>
      <OEmptyState
        size="compact"
        preset="load-error"
        :title="t('mcpOAuth.loadFailed')"
        :backdrop="false"
        data-test="mcp-admin-error"
        @action="grants.refetch()"
      />
    </template>
    <template #empty>
      <OEmptyState
        size="compact"
        illustration="connect"
        variant="neutral"
        :filtered="!!search.trim()"
        :title="search.trim() ? undefined : t('mcpOAuth.admin.emptyTitle')"
        :description="search.trim() ? undefined : t('mcpOAuth.admin.emptyDetail', { org: orgName })"
        :backdrop="false"
        data-test="mcp-admin-empty"
        @action="search = ''"
      />
    </template>
  </OTable>
  <div
    v-if="!forbidden && grants.hasNextPage.value"
    class="flex items-center justify-between gap-3 py-3"
    data-test="mcp-admin-footer"
  >
    <span class="text-text-secondary text-sm">
      {{ t("mcpOAuth.admin.showingFirst", { count: loaded.length }) }}
    </span>
    <OButton
      variant="outline"
      size="sm-action"
      :loading="grants.isFetchingNextPage.value"
      data-test="mcp-admin-more"
      @click="grants.fetchNextPage()"
    >
      {{ t("mcpOAuth.loadMore") }}
    </OButton>
  </div>
  <ConfirmDialog
    v-model="confirmOpen"
    :title="confirmCopy.title"
    :message="confirmCopy.message"
    :ok-label="confirmCopy.ok"
    :ok-variant="revoking ? 'destructive' : 'primary'"
    :focus-cancel="revoking"
    @update:ok="runConfirm"
  />
</template>
