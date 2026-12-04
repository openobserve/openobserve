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
    :title="t('synthetics.tokens.title')"
    title-data-test="synthetics-tokens-title-text"
    icon="key"
    bleed
  >
    <template #title-trail>
      <span class="inline-flex items-center">
        <OIcon
          name="info-outline"
          size="sm"
          class="text-text-secondary cursor-help"
          data-test="synthetics-tokens-info-icon"
        />
        <OTooltip :content="t('synthetics.tokens.explanation')" max-width="22.5rem" />
      </span>
    </template>
    <template #subtitle>
      <span class="min-w-0 truncate leading-normal">{{ t("synthetics.tokens.summary") }}</span>
    </template>
    <template #actions>
      <OButton
        variant="outline"
        size="sm-action"
        icon-left="refresh"
        data-test="synthetics-tokens-rotate-default-btn"
        @click="rotateDefault"
      >
        {{ t("synthetics.tokens.rotateDefaultBtn") }}
      </OButton>
      <OButton
        variant="primary"
        size="sm-action"
        data-test="synthetics-tokens-create-btn"
        @click="showCreateForm = true"
      >
        {{ t("synthetics.tokens.createTokenBtn") }}
      </OButton>
    </template>

    <div v-if="preCutoverCount" class="px-page-edge shrink-0 pt-3">
      <OBanner
        variant="warning"
        icon="sync"
        :content="t('secrets.runner.rotateBanner', { count: preCutoverCount }, preCutoverCount)"
        data-test="synthetics-tokens-pre-cutover-banner"
      />
    </div>
    <div class="min-h-0 w-full flex-1 overflow-hidden">
      <div class="bg-card-glass-bg h-full">
        <OTable
          :frame="false"
          :data="tokens"
          :columns="columns"
          row-key="name"
          :row-actions="rowActions"
          :loading="loading"
          v-model:global-filter="filterQuery"
          :show-global-filter="false"
          :default-columns="false"
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="iam-synthetics-tokens"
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
                :placeholder="t('synthetics.tokens.searchPlaceholder')"
                class="flex-1"
                data-test="synthetics-tokens-search-input"
              />
            </div>
          </template>
          <template #toolbar-trailing>
            <ORefreshButton
              layout="inline"
              variant="outline"
              :last-run-at="lastUpdatedAt"
              :loading="fetching"
              shortcut-id="syntheticsTokensRefresh"
              data-test="synthetics-tokens-refresh-btn"
              @click="refreshTokens"
            />
          </template>
          <template #empty>
            <OEmptyState
              size="hero"
              illustration="browser-check"
              :filtered="!!filterQuery"
              :title="t('synthetics.tokens.empty.title')"
              :description="t('synthetics.tokens.empty.description')"
              data-test="synthetics-tokens-empty-state"
            />
          </template>

          <template #cell-name="{ row }">
            <div class="flex min-w-0 items-center gap-2">
              <OTruncatedText class="font-medium">{{ row.name }}</OTruncatedText>
              <OTag v-if="row.is_default" variant="primary-soft" size="xs" shape="rounded">
                {{ t("synthetics.tokens.default") }}
              </OTag>
              <OTag
                v-if="row.kind === 'script_agent'"
                variant="purple-soft"
                size="xs"
                shape="rounded"
                :data-test="`synthetics-token-${row.name}-kind-script-agent`"
              >
                {{ t("synthetics.script.tokens.kindScriptAgent") }}
              </OTag>
              <OTag
                v-if="row.pre_cutover"
                variant="warning-soft"
                size="xs"
                shape="rounded"
                :data-test="`synthetics-token-${row.name}-rotate-required`"
              >
                {{ t("secrets.runner.rotateRequired") }}
              </OTag>
            </div>
          </template>

          <template #cell-token="{ row }">
            <span
              v-if="row.kind === 'script_agent'"
              class="text-text-secondary text-xs"
              :data-test="`synthetics-token-${row.name}-hidden`"
              >{{ t("synthetics.script.tokens.hidden") }}</span
            >
            <div v-else class="flex min-w-0 items-center gap-1">
              <span class="text-text-secondary truncate font-mono text-xs">{{ row.token }}</span>
              <OButton
                variant="ghost"
                size="icon-sm"
                icon-left="content-copy"
                :title="t('synthetics.tokens.copyTokenBtn')"
                :data-test="`synthetics-token-${row.name}-copy`"
                @click.stop="copyToken(row.token)"
              />
            </div>
          </template>

          <template #cell-status="{ row }">
            <OTag type="featureStatus" :value="row.enabled ? 'enabled' : 'disabled'" />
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
      :title="t('synthetics.tokens.createTokenTitle')"
      :primary-button-label="t('common.create')"
      :secondary-button-label="t('common.cancel')"
      form-id="create-synthetics-token-form"
      @click:secondary="showCreateForm = false"
    >
      <OForm
        id="create-synthetics-token-form"
        :schema="createTokenSchema"
        :default-values="createTokenDefaults()"
        @submit="createToken"
      >
        <OFormInput
          name="name"
          :label="t('synthetics.tokens.tokenNameLabel')"
          :placeholder="t('synthetics.tokens.tokenNamePlaceholder')"
          required
          :maxlength="256"
          autofocus
          data-test="synthetics-token-name-input"
        />
        <p class="text-text-muted mt-2 text-xs">
          {{ t("synthetics.tokens.tokenNameHint") }}
        </p>
        <template v-if="canCreateScriptAgent">
          <OSelect
            v-model="createKind"
            :label="t('synthetics.script.tokens.kind')"
            :options="kindOptions"
            class="mt-3"
            data-test="synthetics-token-kind-select"
          />
          <p v-if="createKind === 'script_agent'" class="text-text-muted mt-2 text-xs">
            {{ t("synthetics.script.tokens.scriptAgentHint") }}
          </p>
        </template>
      </OForm>
    </ODialog>

    <!-- Revealed token dialog (shown once) -->
    <ODialog
      v-model:open="showRevealedDialog"
      :persistent="true"
      size="sm"
      :title="t('synthetics.tokens.newTokenRevealed')"
      :secondary-button-label="t('common.close')"
      @click:secondary="showRevealedDialog = false"
    >
      <div class="text-text-label mb-1 text-xs font-medium">
        {{ t("synthetics.tokens.rawTokenLabel") }}
      </div>
      <div
        class="rounded-default border-border-default bg-surface-subtle mb-3 border border-dashed p-2.5"
      >
        <code class="font-mono text-sm break-all">{{ revealedToken?.token }}</code>
      </div>
      <p
        v-if="revealedToken?.once"
        class="text-status-warning-text mb-3 text-xs"
        data-test="synthetics-token-shown-once"
      >
        {{ t("synthetics.script.tokens.valueOnce") }}
      </p>

      <!-- Ready-to-run install command with the named token baked in. -->
      <template v-if="installCommand">
        <div class="text-text-label mb-1 text-xs font-medium">
          {{ t("synthetics.tokens.installCmdLabel") }}
        </div>
        <div class="relative mb-1">
          <pre
            class="bg-surface-subtle border-border-default rounded-default overflow-x-auto border p-3 font-mono text-xs whitespace-pre"
            data-test="synthetics-token-install-cmd"
            >{{ installCommand }}</pre>
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="content-copy"
            class="absolute top-1 right-1"
            :title="t('common.copy')"
            data-test="synthetics-token-copy-cmd-btn"
            @click="copyCommand"
          />
        </div>
        <div class="text-text-secondary mb-3 text-xs">
          {{ t("synthetics.tokens.installCmdHint") }}
        </div>
      </template>
      <div v-else class="text-text-secondary mb-3 text-xs">
        {{ t("synthetics.tokens.installHint") }}
      </div>

      <div class="flex justify-end gap-2">
        <OButton
          :variant="installCommand ? 'outline' : 'primary'"
          size="sm-action"
          icon="content-copy"
          data-test="synthetics-token-copy-btn"
          @click="copyToken(revealedToken?.token || '')"
        >
          {{ t("synthetics.tokens.copyTokenBtn") }}
        </OButton>
        <OButton
          v-if="installCommand"
          variant="primary"
          size="sm-action"
          icon="content-copy"
          data-test="synthetics-token-copy-cmd-primary-btn"
          @click="copyCommand"
        >
          {{ t("synthetics.tokens.copyCmdBtn") }}
        </OButton>
      </div>
    </ODialog>
  </OPageLayout>
</template>

<script lang="ts">
import { useQuery } from "@tanstack/vue-query";
import {
  createAgentTokenMutation,
  rotateAgentTokenMutation,
  setAgentTokenEnabledMutation,
} from "@/services/synthetics.queries";
import { useOrgId } from "@/composables/query/useOrgId";
import { useMutation } from "@tanstack/vue-query";
import { agentTokensQuery } from "@/services/synthetics.queries";
import { ref, computed, defineComponent, onBeforeMount, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import {
  makeCreateTokenSchema,
  createTokenDefaults,
  type CreateTokenForm,
} from "./SyntheticsTokens.schema";
import { COL, type OTableColumnDef, type OTableRowAction } from "@/lib/core/Table/OTable.types";
import { toast } from "@/lib/feedback/Toast/useToast";
import { copyToClipboard } from "@/utils/clipboard";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { focusSearchInput, isInputFocused } from "@/utils/keyboardShortcuts";
import syntheticsService from "@/services/synthetics";
import analytics from "@/services/product_analytics";
import type { AgentSetup } from "@/types/synthetics";

interface AgentToken {
  name: string;
  token: string;
  is_default: boolean;
  enabled: boolean;
  agents: number;
  created_by: string;
  created_at: number;
  /** Created before agent tokens became admin-only; holders may no longer be allowed to see it. */
  pre_cutover?: boolean;
  /** `script_agent` tokens run Playwright scripts; their value is shown once, never in the list. */
  kind?: "probe" | "script_agent";
}

export default defineComponent({
  name: "SyntheticsTokens",
  components: {
    OPageLayout,
    OButton,
    OEmptyState,
    OIcon,
    OSearchInput,
    OTooltip,
    OTruncatedText,
    ORefreshButton,
    ODialog,
    OForm,
    OFormInput,
    OTable,
    OTag,
    OUserCell,
    OBanner,
    OSelect,
  },
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();

    const createTokenSchema = makeCreateTokenSchema(t);

    const orgIdForList = useOrgId();
    const tokensList = useQuery(() =>
      Object.assign(agentTokensQuery(orgIdForList.value), { enabled: !!orgIdForList.value }),
    );

    // The table is the query, not a copy of it: a token write invalidates the
    // scope and these rows repaint with no wiring here.
    const tokens = computed(() => {
      const data = tokensList.data.value;
      return (data as any)?.tokens ?? [];
    });
    const preCutoverCount = computed(
      () => (tokens.value as AgentToken[]).filter((tok) => tok.pre_cutover).length,
    );
    const loading = tokensList.isPending;
    // A request is in flight while rows stay on screen — the refresh button's
    // spinner. `loading` is the skeleton, which only a cold read wants.
    const fetching = tokensList.isFetching;
    // Epoch ms of the last successful read — drives the button's "1m ago" label.
    const lastUpdatedAt = tokensList.dataUpdatedAt;
    const filterQuery = ref("");
    const showCreateForm = ref(false);
    /** Org admins may create a `script_agent` token; the list says so. */
    const canCreateScriptAgent = computed(
      () => !!(tokensList.data.value as any)?.can_create_script_agent,
    );
    const createKind = ref<"probe" | "script_agent">("probe");
    const kindOptions = computed(() => [
      { label: t("synthetics.script.tokens.kindProbe"), value: "probe" },
      { label: t("synthetics.script.tokens.kindScriptAgent"), value: "script_agent" },
    ]);
    watch(showCreateForm, (open) => {
      if (open) createKind.value = "probe";
    });
    const showRevealedDialog = ref(false);
    const revealedToken = ref<{ name: string; token: string; once?: boolean } | null>(null);
    // Install-command ingredients (script/o2 url, org) — fetched once so a
    // freshly revealed token can ship as a ready-to-run command, not just a raw
    // string the operator has to splice into a setup flow themselves.
    const agentSetup = ref<AgentSetup | null>(null);

    // A ready-to-run docker install command with THIS token baked in. Empty
    // until the setup ingredients load (falls back to the plain paste hint).
    // `<location-name>` stays a placeholder — a token isn't tied to a location.
    const installCommand = computed(() => {
      const s = agentSetup.value;
      const tok = revealedToken.value?.token;
      if (!s || !s.script_url || !s.o2_url || !tok) return "";
      return [
        `curl -sSL ${s.script_url} | bash -s -- \\`,
        `  --platform=docker \\`,
        `  --o2-url=${s.o2_url} \\`,
        `  --org=${s.org} \\`,
        `  --token=${tok} \\`,
        `  --location="<location-name>"`,
      ].join("\n");
    });

    const columns: OTableColumnDef<AgentToken>[] = [
      {
        id: "name",
        header: t("synthetics.tokens.tokenNameLabel"),
        accessorKey: "name",
        sortable: true,
        resizable: true,
        hideable: true,
        size: COL.name,
        minSize: 160,
        meta: { align: "left", flex: true },
      },
      {
        id: "token",
        header: t("synthetics.tokens.tokenColumn"),
        accessorKey: "token",
        sortable: false,
        resizable: true,
        hideable: true,
        size: 240,
        meta: { align: "left", cellOverflowTooltip: false },
      },
      {
        id: "status",
        header: t("synthetics.table.status"),
        accessorKey: "enabled",
        sortable: true,
        hideable: true,
        size: 120,
        meta: { align: "left" },
      },
      {
        id: "agents",
        header: t("synthetics.tokens.agentsColumn"),
        accessorKey: "agents",
        sortable: true,
        hideable: true,
        size: 90,
        meta: { align: "right" },
      },
      {
        id: "created_by",
        header: t("synthetics.tokens.createdBy"),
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

    const rowActions: OTableRowAction<AgentToken>[] = [
      {
        id: "toggle",
        label: (row) => (row.enabled ? t("common.disable") : t("common.enable")),
        icon: (row) => (row.enabled ? "pause" : "play-arrow"),
        tone: (row) => (row.enabled ? "destructive" : "success"),
        onSelect: (row) => toggleEnabled(row.name, !row.enabled),
        disabled: (row) =>
          row.enabled && row.is_default
            ? t("synthetics.tokens.disableDefaultBlocked")
            : loading.value,
        dataTest: (row) => `synthetics-token-${row.name}-toggle`,
      },
    ];

    // The query owns its failure now, so this reports it once per error however
    // the read was triggered.
    watch(tokensList.error, (e: any) => {
      if (!e) return;
      toast({
        variant: "error",
        message: e.response?.data?.message || t("synthetics.tokens.fetchError"),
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

    const reveal = (name: string, token: string, once = false) => {
      revealedToken.value = { name, token, once };
      showRevealedDialog.value = true;
    };

    const createToken = async (value: CreateTokenForm) => {
      loading.value = true;
      try {
        const kind = canCreateScriptAgent.value ? createKind.value : "probe";
        const res = await createAgentToken.mutateAsync({ name: value.name.trim(), kind });
        analytics.track("synthetics_token_created");
        showCreateForm.value = false;
        reveal(res.data.name, res.data.token, kind === "script_agent");
        await fetchTokens();
        toast({ variant: "success", message: t("synthetics.tokens.createSuccess"), timeout: 4000 });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("synthetics.tokens.createError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    const orgIdForWrites = useOrgId();
    const createAgentToken = useMutation(() => createAgentTokenMutation(orgIdForWrites.value));
    const rotateAgentToken = useMutation(() => rotateAgentTokenMutation(orgIdForWrites.value));
    const setAgentTokenEnabled = useMutation(() =>
      setAgentTokenEnabledMutation(orgIdForWrites.value),
    );

    const rotateDefault = async () => {
      loading.value = true;
      try {
        const res = await rotateAgentToken.mutateAsync(undefined);
        analytics.track("synthetics_token_rotated");
        reveal(res.data.name, res.data.token);
        await fetchTokens();
        toast({ variant: "success", message: t("synthetics.tokens.rotateSuccess"), timeout: 4000 });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("synthetics.tokens.rotateError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    const toggleEnabled = async (name: string, enabled: boolean) => {
      loading.value = true;
      try {
        await setAgentTokenEnabled.mutateAsync({ name, enabled });
        analytics.track(enabled ? "synthetics_token_enabled" : "synthetics_token_disabled");
        await fetchTokens();
        toast({
          variant: "success",
          message: enabled
            ? t("synthetics.tokens.enabledSuccess")
            : t("synthetics.tokens.disabledSuccess"),
          timeout: 3000,
        });
      } catch (e: any) {
        toast({
          variant: "error",
          message: e.response?.data?.message || t("synthetics.tokens.updateError"),
          timeout: 5000,
        });
      } finally {
        loading.value = false;
      }
    };

    const copyToken = (token: string) => {
      if (!token) return;
      // Single toast: let the clipboard util own the notification with the
      // token-specific message, instead of firing a second generic one.
      copyToClipboard(token, t, { successMessage: t("synthetics.tokens.copiedToast") });
    };

    const copyCommand = () => {
      if (installCommand.value) copyToClipboard(installCommand.value, t);
    };

    const fetchAgentSetup = async () => {
      try {
        const res = await syntheticsService.getAgentSetup(
          store.state.selectedOrganization.identifier,
        );
        agentSetup.value = (res.data ?? null) as AgentSetup | null;
      } catch {
        // Non-fatal — the reveal dialog falls back to the plain token + hint.
        agentSetup.value = null;
      }
    };

    onBeforeMount(() => {
      fetchTokens();
      fetchAgentSetup();
    });

    // ── Keyboard shortcuts ────────────────────────────────────────────────
    useShortcuts([
      {
        id: "syntheticsTokensAdd",
        handler: () => {
          if (!isInputFocused()) showCreateForm.value = true;
        },
      },
      {
        id: "syntheticsTokensRefresh",
        handler: () => {
          if (!isInputFocused()) refreshTokens();
        },
      },
      {
        id: "syntheticsTokensFocusSearch",
        handler: () => {
          focusSearchInput("synthetics-tokens-search-input");
        },
      },
    ]);

    return {
      canCreateScriptAgent,
      createKind,
      kindOptions,
      preCutoverCount,
      t,
      tokens,
      loading,
      fetching,
      lastUpdatedAt,
      filterQuery,
      columns,
      rowActions,
      showCreateForm,
      showRevealedDialog,
      revealedToken,
      installCommand,
      copyCommand,
      fetchTokens,
      refreshTokens,
      createToken,
      createTokenSchema,
      createTokenDefaults,
      rotateDefault,
      toggleEnabled,
      copyToken,
    };
  },
});
</script>
