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
    :title="t('iam.ingestionTokens')"
    title-data-test="ingestion-tokens-title-text"
    icon="key"
    bleed
  >
    <!-- Full explanation lives in this info tooltip; the subtitle below is a
           truncated preview so neither overruns the Create action button. -->
    <template #title-trail>
      <span class="inline-flex items-center">
        <OIcon
          name="info-outline"
          size="sm"
          class="text-text-secondary cursor-help"
          data-test="ingestion-tokens-info-icon"
        />
        <OTooltip :content="t('ingestion.orgLevelExplanation')" max-width="22.5rem" />
      </span>
    </template>
    <!-- Short summary subtitle; the full explanation is in the title info tooltip. -->
    <template #subtitle>
      <span class="min-w-0 truncate leading-normal">{{ t("ingestion.orgLevelSummary") }}</span>
    </template>
    <template #actions>
      <OButton
        variant="primary"
        size="sm-action"
        data-test="add-ingestion-token"
        @click="showCreateForm = true"
      >
        {{ t("ingestion.createTokenBtn") }}
      </OButton>
    </template>

    <div class="min-h-0 w-full flex-1 overflow-hidden">
      <div class="bg-card-glass-bg h-full">
        <OTable
          :frame="false"
          :data="tokens"
          :columns="columns"
          row-key="name"
          :row-actions="rowActions"
          :loading="loading"
          :forbidden="forbidden"
          v-model:global-filter="filterQuery"
          :show-global-filter="false"
          :default-columns="false"
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="iam-ingestion-tokens"
          filter-mode="client"
          pagination="client"
          :page-size="20"
          :page-size-options="[20, 50, 100, 250, 500]"
          sorting="client"
          show-index
        >
          <template #toolbar>
            <div class="flex flex-1 items-center gap-2 max-md:contents">
              <OSearchInput
                v-model="filterQuery"
                :placeholder="t('ingestion.searchToken')"
                class="flex-1"
                data-test="ingestion-tokens-search-input"
              />
            </div>
          </template>
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="lastUpdatedAt"
              :loading="fetching"
              shortcut-id="ingestionTokensRefresh"
              data-test="ingestion-tokens-refresh-btn"
              @click="refreshTokens"
            />
          </template>
          <template #empty>
            <OEmptyState
              size="hero"
              preset="no-ingestion-tokens"
              :filtered="!!filterQuery"
              @action="
                (id) => (id === 'clear-filters' ? (filterQuery = '') : (showCreateForm = true))
              "
            />
          </template>

          <template #cell-name="{ row }">
            <span
              v-if="isSystemIngestionToken(row)"
              class="inline-flex max-w-full min-w-0 items-center gap-2"
            >
              <span class="min-w-0 truncate font-medium">
                {{ row.name }}
                <OTooltip overflow-only />
              </span>
              <span
                class="inline-flex shrink-0 items-center gap-1"
                :data-test="`ingestion-token-${row.name}-system`"
              >
                <OTag variant="default-soft" size="sm" :label="t('ingestion.systemTokenTag')" />
                <OIcon name="info-outline" size="sm" class="text-text-secondary cursor-help" />
                <OTooltip :content="t('ingestion.systemTokenHint')" />
              </span>
            </span>
            <span v-else class="font-medium">{{ row.name }}</span>
          </template>

          <template #cell-description="{ row }">
            <span
              class="text-text-body block min-w-0 truncate"
              :data-test="`ingestion-token-${row.name}-description`"
            >
              {{ row.description || "—" }}
              <OTooltip v-if="row.description" overflow-only />
            </span>
          </template>

          <!-- Keyed on `fetching` so a refresh re-masks even when the value is unchanged. -->
          <!-- Copy yields the full ready-to-paste "Basic base64(name:token)" credential
               even while the cell is masked, so no manual base64 step is needed. -->
          <template #cell-token="{ row }">
            <OCodeCell
              :key="`token-${fetching}`"
              :value="
                isReservedIngestionTokenName(row.name) ? null : toBasicAuth(row.name, row.token)
              "
              secret
              :tooltip="false"
            />
          </template>

          <template #cell-splunk_token="{ row }">
            <OCodeCell
              :key="`splunk-${fetching}`"
              :value="row.splunk_token"
              :empty-label="t('ingestion.splunkTokenNone')"
              secret
              :tooltip="false"
            />
          </template>

          <template #cell-status="{ row }">
            <span
              v-if="row.deleted_at"
              class="inline-flex items-center gap-1"
              :data-test="`ingestion-token-${row.name}-deleted`"
            >
              <OTag variant="error-soft" size="sm" :label="t('ingestion.deletedTokenTag')" />
              <OIcon name="info-outline" size="sm" class="text-text-secondary cursor-help" />
              <OTooltip :content="t('ingestion.deletedTokenHint', { date: removalDate(row) })" />
            </span>
            <OTag v-else type="featureStatus" :value="row.enabled ? 'enabled' : 'disabled'" />
          </template>

          <template #cell-created_by="{ row }">
            <OUserCell :value="row.created_by" />
          </template>
        </OTable>
      </div>
    </div>

    <!-- Create token dialog -->
    <ODialog
      v-model:open="showCreateForm"
      size="sm"
      :title="t('ingestion.createTokenTitle')"
      :primary-button-label="t('common.create')"
      :secondary-button-label="t('common.cancel')"
      form-id="create-token-form"
      @click:secondary="showCreateForm = false"
    >
      <OForm
        id="create-token-form"
        :schema="createTokenSchema"
        :default-values="createTokenDefaults()"
        @submit="createToken"
      >
        <OFormInput
          name="name"
          :label="t('ingestion.tokenNameLabel')"
          required
          :maxlength="256"
          autofocus
          data-test="ingestion-token-name-input"
        />
        <OFormInput
          name="description"
          :label="t('ingestion.tokenDescriptionLabel')"
          class="mt-4"
          data-test="ingestion-token-description-input"
        />
        <OFormCheckbox
          name="splunk_token"
          :label="t('ingestion.splunkTokenCreateLabel')"
          class="mt-4"
          data-test="ingestion-token-splunk-checkbox"
        />
        <div class="text-text-secondary mt-1 text-xs">
          {{ t("ingestion.splunkTokenCreateHint") }}
        </div>
      </OForm>
    </ODialog>

    <!-- Revealed token dialog -->
    <ODialog
      v-model:open="showRevealedDialog"
      :persistent="true"
      size="sm"
      :title="t('ingestion.newTokenRevealed')"
      :secondary-button-label="t('common.close')"
      @click:secondary="showRevealedDialog = false"
    >
      <!-- Primary: the ready-to-paste Authorization credential. -->
      <div class="text-text-label mb-1 text-xs font-medium">
        {{ t("ingestion.authHeaderLabel") }}
      </div>
      <div
        class="rounded-default border-border-default bg-surface-subtle mb-1 border border-dashed p-2.5"
      >
        <code class="font-mono text-sm break-all">{{ revealedBasicAuth }}</code>
      </div>
      <div class="text-text-secondary mb-3 text-xs">
        {{ t("ingestion.authHeaderHelp") }}
      </div>
      <template v-if="revealedToken?.splunk_token">
        <div class="text-text-label mb-1 text-xs font-medium">
          {{ t("ingestion.splunkTokenColumn") }}
        </div>
        <div
          class="rounded-default border-border-default bg-surface-subtle mb-3 border border-dashed p-2.5"
        >
          <code class="font-mono text-sm break-all">{{ revealedToken.splunk_token }}</code>
        </div>
        <div class="text-text-label mb-1 text-xs font-medium">
          {{ t("ingestion.splunkHecUrlLabel") }}
        </div>
        <div
          class="rounded-default border-border-default bg-surface-subtle mb-1 border border-dashed p-2.5"
        >
          <code class="font-mono text-sm break-all">{{ hecUrl }}</code>
        </div>
        <div class="text-text-secondary mb-3 text-xs">
          {{ t("ingestion.splunkHecUrlHelp") }}
        </div>
      </template>
      <div class="flex justify-end gap-2">
        <OButton
          v-if="revealedToken?.splunk_token"
          variant="outline"
          size="sm-action"
          icon="content-copy"
          data-test="copy-splunk-token-btn"
          @click="copyToken(revealedToken?.splunk_token || '')"
        >
          {{ t("ingestion.splunkTokenColumn") }}
        </OButton>
        <OButton
          variant="outline"
          size="sm-action"
          icon="content-copy"
          @click="copyToken(revealedToken?.token || '')"
        >
          {{ t("ingestion.copyRawTokenBtn") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          icon="content-copy"
          @click="copyToken(revealedBasicAuth)"
        >
          {{ t("ingestion.copyAuthHeaderBtn") }}
        </OButton>
      </div>
    </ODialog>
  </OPageLayout>
</template>

<script lang="ts">
import { useQuery } from "@tanstack/vue-query";
import {
  createIngestionTokenMutation,
  deleteIngestionTokenMutation,
  restoreIngestionTokenMutation,
  setIngestionSplunkTokenMutation,
  setIngestionTokenEnabledMutation,
} from "@/services/organizations.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation } from "@tanstack/vue-query";
import { ingestionTokensQuery } from "@/services/organizations.queries";
import analytics from "@/services/product_analytics";
import { ref, computed, defineComponent, onBeforeMount, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OFormCheckbox from "@/lib/forms/Checkbox/OFormCheckbox.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { timestampToTimezoneDate } from "@/utils/timezone";
import OCodeCell from "@/lib/core/Table/cells/OCodeCell.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import {
  makeCreateTokenSchema,
  createTokenDefaults,
  type CreateTokenForm,
} from "./IngestionTokens.schema";
import { COL, type OTableColumnDef, type OTableRowAction } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { copyToClipboard } from "@/utils/clipboard";
import { getBasicAuth } from "@/utils/auth";
import {
  isReservedIngestionTokenName,
  isSystemIngestionToken,
  pickableIngestionTokens,
} from "@/utils/ingestionTokens";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import { forbiddenState } from "@/utils/featureGate";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { useConfirmDialog } from "@/composables/useConfirmDialog";

/** Days a deleted token can be restored; the server's `RESTORE_DAYS`. */
const RESTORE_DAYS = 30;

interface Token {
  name: string;
  token: string;
  description: string;
  is_default: boolean;
  enabled: boolean;
  created_by: string;
  created_at: number;
  splunk_token?: string | null;
  deleted_at?: number | null;
}

export default defineComponent({
  name: "IngestionTokens",
  components: {
    OPageLayout,
    OButton,
    OEmptyState,
    OIcon,
    OSearchInput,
    OTooltip,
    ORefreshButton,
    ODialog,
    OForm,
    OFormInput,
    OFormCheckbox,
    OTable,
    OTag,
    OCodeCell,
    OUserCell,
  },
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();

    // Create-token dialog is an OForm — the schema (name required + max 256) and
    // its defaults factory MUST be returned from setup() (Options-API), else
    // :schema/:default-values resolve to undefined.
    const createTokenSchema = makeCreateTokenSchema(t);

    const orgIdForList = useOrgId();
    const tokensList = useQuery(() =>
      Object.assign(ingestionTokensQuery(orgIdForList.value), { enabled: !!orgIdForList.value }),
    );

    // The table is the query, not a copy of it: a token write invalidates the
    // scope and these rows repaint with no wiring here.
    const tokens = computed(() => {
      const data = tokensList.data.value;
      return (data as any)?.data ?? [];
    });
    const loading = tokensList.isPending;
    // A request is in flight while rows stay on screen — the refresh button's
    // spinner. `loading` is the skeleton, which only a cold read wants.
    const fetching = tokensList.isFetching;
    // Epoch ms of the last successful read — drives the button's "1m ago" label.
    const lastUpdatedAt = tokensList.dataUpdatedAt;
    // A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
    const forbidden = computed(() => {
      const e: any = tokensList.error.value;
      return forbiddenState(e) || e?.status === 403;
    });
    const filterQuery = ref("");
    const showCreateForm = ref(false);
    const showRevealedDialog = ref(false);
    const revealedToken = ref<{ name: string; token: string; splunk_token?: string } | null>(null);
    const { confirm } = useConfirmDialog();

    // Splunk forwarders take a bare host, so the collector is always at the
    // server root — never under a base URI.
    const hecUrl = computed(() => `${window.location.origin}/services/collector`);

    // Ready-to-paste "Basic base64(name:token)" credential shown in the
    // "New Token Generated" dialog (restored — the merge auto-drop lost it).
    const revealedBasicAuth = computed(() =>
      revealedToken.value ? getBasicAuth(revealedToken.value.name, revealedToken.value.token) : "",
    );

    const columns: OTableColumnDef<Token>[] = [
      {
        id: "name",
        header: t("ingestion.tokenNameLabel"),
        accessorKey: "name",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.name,
        minSize: 160,
        meta: { align: "left", flex: true },
      },
      {
        id: "description",
        header: t("ingestion.tokenDescriptionLabel"),
        accessorKey: "description",
        sortable: false,
        resizable: true,
        hideable: true,
        size: 240,
        minSize: 80,
        meta: { align: "left", flex: true },
      },
      {
        id: "token",
        header: t("ingestion.tokenAuthHeader"),
        accessorKey: "token",
        sortable: false,
        resizable: true,
        hideable: true,
        size: 240,
        minSize: 96,
        meta: { align: "left", flex: true, cellOverflowTooltip: false },
      },
      {
        id: "splunk_token",
        header: t("ingestion.splunkTokenColumn"),
        accessorKey: "splunk_token",
        sortable: false,
        resizable: true,
        hideable: true,
        size: 200,
        minSize: 96,
        meta: { align: "left", flex: true, cellOverflowTooltip: false },
      },
      {
        id: "status",
        header: t("ingestion.tokenStatus"),
        accessorKey: "enabled",
        sortable: true,
        hideable: true,
        size: 120,
        meta: { align: "left" },
      },
      {
        id: "created_by",
        header: t("ingestion.createdBy"),
        accessorKey: "created_by",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.owner,
        meta: { align: "left" },
      },
      {
        id: "actions",
        header: t("common.actions"),
        accessorKey: "actions",
        sortable: false,
        isAction: true,
      },
    ];

    // The server refuses Delete on `default` and system tokens; a deleted token offers only Restore.
    const canDelete = (row: Token) =>
      !row.deleted_at && row.name !== "default" && !isSystemIngestionToken(row);

    const rowActions: OTableRowAction<Token>[] = [
      {
        id: "splunk",
        label: (row) =>
          row.splunk_token ? t("ingestion.splunkTokenRevoke") : t("ingestion.splunkTokenGenerate"),
        icon: (row) => (row.splunk_token ? "link-off" : "link"),
        tone: (row) => (row.splunk_token ? "destructive" : undefined),
        onSelect: (row) => setSplunkToken(row.name, !row.splunk_token),
        visible: (row) => !row.deleted_at && !isReservedIngestionTokenName(row.name),
        disabled: () => loading.value,
        dataTest: (row) => `ingestion-token-${row.name}-splunk`,
      },
      {
        id: "toggle",
        label: (row) => (row.enabled ? t("common.disable") : t("common.enable")),
        icon: (row) => (row.enabled ? "pause" : "play-arrow"),
        tone: (row) => (row.enabled ? "destructive" : "success"),
        onSelect: (row) => toggleEnabled(row.name, !row.enabled),
        visible: (row) => !row.deleted_at,
        disabled: () => loading.value,
        dataTest: (row) => `ingestion-token-${row.name}-toggle`,
      },
      {
        id: "restore",
        label: t("ingestion.restoreToken"),
        icon: "undo",
        onSelect: (row) => restoreToken(row.name),
        visible: (row) => !!row.deleted_at,
        disabled: () => loading.value,
        dataTest: (row) => `ingestion-token-${row.name}-restore`,
      },
      {
        id: "delete",
        label: t("common.delete"),
        icon: "delete",
        onSelect: (row) => deleteToken(row.name),
        visible: canDelete,
        disabled: () => loading.value,
        dataTest: (row) => `ingestion-token-${row.name}-delete`,
      },
    ];

    // The query owns its failure now, so this reports it once per error however
    // the read was triggered.
    watch(tokensList.error, (e: any) => {
      if (!e || forbidden.value) return;
      toast({
        variant: "error",
        message: e.response?.data?.message || t("ingestion.tokenFetchError"),
        timeout: 5000,
      });
    });

    // Only an explicit call reads: refresh, post-write reload, search. Mount and
    // invalidation-driven repaints come from the query itself.
    const fetchTokens = async (force = false) => {
      if (force) await tokensList.refetch();
    };

    // Named handler: binding fetchTokens straight to @click puts the DOM event
    // in `force`, and without it the button is a no-op while the entry is fresh.
    const refreshTokens = () => fetchTokens(true);

    // Plain async @submit handler — fires only after the schema passes (name
    // required + max 256). Awaited by OForm, so the footer Save spinner spans the
    // request automatically (no disabled gate). The dialog unmounts its body on
    // close, so there's no model to reset.
    const orgIdForWrites = useOrgId();
    const createIngestionToken = useMutation(() =>
      createIngestionTokenMutation(orgIdForWrites.value),
    );
    const setIngestionTokenEnabled = useMutation(() =>
      setIngestionTokenEnabledMutation(orgIdForWrites.value),
    );
    const setIngestionSplunkToken = useMutation(() =>
      setIngestionSplunkTokenMutation(orgIdForWrites.value),
    );
    const restoreIngestionToken = useMutation(() =>
      restoreIngestionTokenMutation(orgIdForWrites.value),
    );
    const deleteIngestionToken = useMutation(() =>
      deleteIngestionTokenMutation(orgIdForWrites.value),
    );

    const createToken = async (value: CreateTokenForm) => {
      loading.value = true;
      try {
        const res = await createIngestionToken.mutateAsync({
          name: value.name.trim(),
          description: (value.description ?? "").trim(),
          splunk_token: value.splunk_token ?? false,
        });
        revealedToken.value = {
          name: value.name.trim(),
          token: res.data.data.token,
          splunk_token: res.data.data.splunk_token ?? undefined,
        };
        showCreateForm.value = false;
        showRevealedDialog.value = true;
        await fetchTokens();
        store.dispatch("setOrgTokens", pickableIngestionTokens(tokens.value));
        toast({
          variant: "success",
          message: t("ingestion.tokenCreatedSuccess"),
          timeout: 5000,
        });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("ingestion.tokenCreateError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    const toggleEnabled = async (name: string, enabled: boolean) => {
      loading.value = true;
      try {
        await setIngestionTokenEnabled.mutateAsync({ name, enabled });
        analytics.track(enabled ? "ingestion_token_enabled" : "ingestion_token_disabled");
        await fetchTokens();
        store.dispatch("setOrgTokens", pickableIngestionTokens(tokens.value));
        toast({
          variant: "success",
          message: enabled
            ? t("iam.ingestionTokensPage.tokenEnabledSuccess")
            : t("iam.ingestionTokensPage.tokenDisabledSuccess"),
          timeout: 3000,
        });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("iam.ingestionTokensPage.tokenUpdateError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    const setSplunkToken = async (name: string, generate: boolean) => {
      if (!generate) {
        const confirmed = await confirm({
          title: t("ingestion.splunkTokenRevokeTitle"),
          messageKeypath: "ingestion.splunkTokenRevokeMessage",
          messageName: name,
          confirmLabel: t("ingestion.splunkTokenRevoke"),
          cancelLabel: t("common.cancel"),
          confirmVariant: "destructive",
        });
        if (!confirmed) return;
      }
      loading.value = true;
      try {
        await setIngestionSplunkToken.mutateAsync({
          name,
          action: generate ? "generate" : "revoke",
        });
        analytics.track(
          generate ? "ingestion_splunk_token_generated" : "ingestion_splunk_token_revoked",
        );
        await fetchTokens();
        toast({
          variant: "success",
          message: generate
            ? t("ingestion.splunkTokenGenerated")
            : t("ingestion.splunkTokenRevoked"),
          timeout: 3000,
        });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("ingestion.splunkTokenError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    const restoreToken = async (name: string) => {
      loading.value = true;
      try {
        await restoreIngestionToken.mutateAsync(name);
        analytics.track("ingestion_token_restored");
        await fetchTokens();
        store.dispatch("setOrgTokens", pickableIngestionTokens(tokens.value));
        toast({
          variant: "success",
          message: t("ingestion.tokenRestoredSuccess"),
          timeout: 3000,
        });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("ingestion.tokenRestoreError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    // The server removes a deleted token for good 30 days after `deleted_at` (µs).
    const removalDate = (row: Token) =>
      timestampToTimezoneDate(
        (row.deleted_at ?? 0) + RESTORE_DAYS * 86_400_000_000,
        store.state.timezone || "UTC",
        "MMM d, yyyy",
      );

    const deleteToken = async (name: string) => {
      const confirmed = await confirm({
        title: t("ingestion.deleteTokenTitle"),
        messageKeypath: "ingestion.deleteTokenMessage",
        messageName: name,
        confirmLabel: t("common.delete"),
        cancelLabel: t("common.cancel"),
        confirmVariant: "destructive",
      });
      if (!confirmed) return;
      loading.value = true;
      try {
        await deleteIngestionToken.mutateAsync(name);
        analytics.track("ingestion_token_deleted");
        await fetchTokens();
        store.dispatch("setOrgTokens", pickableIngestionTokens(tokens.value));
        toast({
          variant: "success",
          message: t("ingestion.tokenDeletedSuccess"),
          timeout: 3000,
        });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("ingestion.tokenDeleteError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    // Build a ready-to-paste Authorization value: "Basic base64(name:token)".
    // The username part is the TOKEN NAME (not a user email): org ingestion
    // tokens are org-scoped and the backend ignores the username, so using the
    // token name keeps the credential person-independent (never goes stale when
    // a user leaves) and gives meaningful ingestion-log attribution.
    const toBasicAuth = (name: string, token: string) => getBasicAuth(name, token);

    const copyToken = (token: string) => {
      copyToClipboard(token, t);
    };

    onBeforeMount(() => {
      fetchTokens();
    });

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    useShortcuts([
      {
        id: "ingestionTokensAdd",
        handler: () => {
          if (!isInputFocused()) showCreateForm.value = true;
        },
      },
      {
        id: "ingestionTokensRefresh",
        handler: () => {
          if (!isInputFocused()) refreshTokens();
        },
      },
      {
        id: "ingestionTokensFocusSearch",
        handler: () => {
          focusSearchInput("ingestion-tokens-search-input");
        },
      },
    ]);

    return {
      store,
      t,
      tokens,
      loading,
      fetching,
      lastUpdatedAt,
      forbidden,
      filterQuery,
      columns,
      rowActions,
      showCreateForm,
      showRevealedDialog,
      revealedToken,
      revealedBasicAuth,
      fetchTokens,
      refreshTokens,
      createToken,
      createTokenSchema,
      createTokenDefaults,
      toggleEnabled,
      setSplunkToken,
      restoreToken,
      removalDate,
      deleteToken,
      hecUrl,
      copyToken,
      toBasicAuth,
      isSystemIngestionToken,
      isReservedIngestionTokenName,
    };
  },
});
</script>
