<template>
  <div data-test="llm-providers-settings" class="flex h-full min-h-0 flex-col">
    <ProviderFormPage
      v-if="formPage"
      :org-id="orgId"
      :mode="formPage.mode"
      :row="formPage.row"
      :provider-type="formPage.providerType"
      @saved="leaveForm"
      @cancel="leaveForm"
    />

    <OPageLayout v-else icon="smart-toy" bleed :scroll="false">
      <template #title>
        <span data-test="llm-providers-settings-title">{{ t("llmProviders.title") }}</span>
      </template>
      <template #actions>
        <OButton data-test="llm-providers-add-btn" variant="primary" size="sm" @click="openCreate">
          {{ t("llmProviders.newButton") }}
        </OButton>
      </template>

      <div v-if="isLoading" class="flex flex-1 items-center justify-center">
        <OSpinner size="md" />
      </div>

      <div v-else-if="forbidden" class="flex flex-1 items-center justify-center">
        <LicenseDeniedState
          v-if="Array.isArray(forbidden)"
          :features="forbidden"
          data-test="llm-providers-license-denied"
        />
        <OEmptyState v-else size="hero" preset="no-access" data-test="llm-providers-forbidden" />
      </div>

      <div v-else-if="!providers.length" class="flex flex-1 items-center justify-center">
        <!-- First-run state — uses the same `no-llm-providers` preset the
             OTable's #empty slot uses for the filtered case, so the empty
             surface in this page reads consistently with the rest of the
             app (matches Scorers' "Add a Provider First" treatment). -->
        <OEmptyState
          size="hero"
          preset="no-llm-providers"
          :title="t('llmProviders.empty.title')"
          :description="t('llmProviders.empty.description')"
          data-test="llm-providers-empty-state"
          @action="(id) => id === 'create' && openCreate()"
        />
      </div>

      <div v-else class="min-h-0 flex-1">
        <OTable
          ref="oTableRef"
          data-test="llm-providers-table"
          :data="filteredProviders"
          :columns="columns"
          row-key="id"
          :loading="isLoading"
          :forbidden="forbidden"
          :global-filter="searchQuery"
          :show-global-filter="false"
          :row-actions="rowActions"
          row-actions-more-data-test="llm-providers-row-more-actions"
          :default-columns="false"
          show-index
          :enable-column-resize="true"
          :persist-columns="true"
          table-id="settings-llm-providers"
          :page-size="pageSize"
          :page-size-options="[20, 50, 100]"
          :current-page="currentPage"
          :sort-by="sortBy"
          :sort-order="sortOrder"
          @update:page-size="pageSize = $event"
          @update:current-page="currentPage = $event"
          @update:sort-by="sortBy = $event"
          @update:sort-order="sortOrder = $event"
          width="100%"
          class="h-full w-full"
          @row-click="(row: any) => openEdit(row)"
        >
          <template #toolbar>
            <OSearchInput
              v-model="searchQuery"
              class="flex-1"
              :placeholder="t('llmProviders.searchPlaceholder')"
              data-test="llm-providers-search-input"
            />
          </template>
          <template #toolbar-trailing>
            <AiRefreshControls
              data-test="llm-providers-list"
              :is-loading="isFetching"
              :last-run-at="lastUpdatedAt"
              :cancellable="false"
              shortcut-id="llmProvidersRefresh"
              @refresh="() => loadProviders(true)"
            />
          </template>
          <template #empty>
            <OEmptyState
              size="hero"
              preset="no-llm-providers"
              :filtered="!!searchQuery"
              :hide-action="!searchQuery"
              @action="(id) => id === 'clear-filters' && (searchQuery = '')"
            />
          </template>
          <template #cell-type="{ row }">
            <OTag type="providerType" class="lowercase">{{ providerTypeOf(row) || "—" }}</OTag>
          </template>

          <template #cell-endpoint="{ row }">
            <OTruncatedText class="font-mono text-xs">{{
              resolvedEndpointOf(row) || "—"
            }}</OTruncatedText>
          </template>

          <template #cell-defaultModel="{ row }">
            <OTruncatedText class="font-mono text-xs">{{
              defaultModelOf(row) || "—"
            }}</OTruncatedText>
          </template>
        </OTable>
      </div>
    </OPageLayout>

    <ConfirmDialog
      v-model="confirmDeleteOpen"
      :title="t('onlineEvals.deleteTitle', { label: t('onlineEvals.singular.providers') })"
      message-keypath="onlineEvals.deleteConfirmMessage"
      :message-name="pendingDeleteRow?.name ?? ''"
      ok-variant="destructive"
      @update:ok="performDelete"
      @update:cancel="cancelDelete"
    />
  </div>
</template>

<script setup lang="ts">
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import { computed, onBeforeMount, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { type Provider } from "@/services/online-evals.service";
import { deleteProviderMutation, providersQuery } from "@/services/online-evals.service.queries";
import analytics from "@/services/product_analytics";
import { useMutation, useQuery } from "@tanstack/vue-query";
import {
  defaultModelOf,
  providerTypeOf,
  resolvedEndpointOf,
} from "@/enterprise/components/onlineEvals/utils/evalEntity";
import { showError } from "@/enterprise/components/onlineEvals/utils/evalFormat";
import ProviderFormPage from "@/enterprise/components/onlineEvals/forms/ProviderFormPage.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { COL, type OTableRowAction } from "@/lib/core/Table/OTable.types";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { forbiddenState } from "@/utils/featureGate";
import { useListViewState } from "@/composables/useListViewState";
import { isSameOriginRedirect } from "@/utils/safeUrl";

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
// A kept-alive page still sees the query of the page it was left for.
const ownRoute = route.name;

const viewState = useListViewState("llm-providers", {
  searchQuery: "",
  pageSize: 20,
  currentPage: 1,
  sortBy: "",
  sortOrder: "asc" as "asc" | "desc",
});
const searchQuery = ref(viewState.searchQuery);
const pageSize = ref(viewState.pageSize);
const currentPage = ref(viewState.currentPage);
const sortBy = ref(viewState.sortBy);
const sortOrder = ref(viewState.sortOrder);
const oTableRef = ref<any>(null);

watch([searchQuery, pageSize, currentPage, sortBy, sortOrder], () => {
  Object.assign(viewState, {
    searchQuery: searchQuery.value,
    pageSize: pageSize.value,
    currentPage: currentPage.value,
    sortBy: sortBy.value,
    sortOrder: sortOrder.value,
  });
});
const formPage = ref<{
  mode: "create" | "edit";
  row: Provider | null;
  providerType?: string;
} | null>(null);

const confirmDeleteOpen = ref(false);
const pendingDeleteRow = ref<Provider | null>(null);

const orgId = computed(() => store.state.selectedOrganization?.identifier);

// The same entry the Online Evals surfaces read, so a write on either page reaches both.
const providersList = useQuery(() =>
  Object.assign(providersQuery(orgId.value), { enabled: !!orgId.value }),
);
const providers = computed<Provider[]>(() => providersList.data.value ?? []);
const isLoading = providersList.isPending;
// setTimeout(0) runs after TanStack's deferred auto-reset-on-data-change, so the restored page wins.
watch(
  isLoading,
  (v) => {
    if (v) return;
    setTimeout(() => oTableRef.value?.restorePage?.(currentPage.value), 0);
  },
  { once: true, immediate: true },
);
const isFetching = providersList.isFetching;
// A 403 lands in the query's error rather than a loader's catch, so derive the no-access state from it.
const forbidden = computed(() => {
  const e: any = providersList.error.value;
  return forbiddenState(e) || e?.status === 403;
});
const lastUpdatedAt = providersList.dataUpdatedAt;
watch(providersList.error, (err: any) => {
  if (err && !forbidden.value) showError(err, t("llmProviders.loadError"));
});

const deleteProvider = useMutation(() => deleteProviderMutation(orgId.value));

const columns = computed(() => [
  {
    id: "name",
    header: t("llmProviders.columns.name"),
    accessorKey: "name",
    sortable: true,
    resizable: true,
    hideable: true,
    size: COL.name,
    minSize: 160,
    meta: { align: "left", flex: true, link: (row: Provider) => () => openEdit(row) },
  },
  {
    id: "type",
    header: t("llmProviders.columns.type"),
    accessorFn: (row: Provider) => providerTypeOf(row),
    sortable: true,
    resizable: true,
    hideable: true,
    size: COL.type,
    meta: { align: "left" },
  },
  {
    id: "endpoint",
    header: t("llmProviders.columns.endpoint"),
    accessorFn: (row: Provider) => resolvedEndpointOf(row),
    sortable: false,
    resizable: true,
    hideable: true,
    size: COL.url,
    meta: { align: "left" },
  },
  {
    id: "defaultModel",
    header: t("llmProviders.columns.defaultModel"),
    accessorFn: (row: Provider) => defaultModelOf(row),
    sortable: false,
    resizable: true,
    hideable: true,
    size: COL.defaultModel,
    meta: { align: "left" },
  },
  {
    id: "actions",
    header: t("onlineEvals.scoreConfig.columns.actions"),
    sortable: false,
    isAction: true,
    size: 100,
    meta: { cellClass: "actions-column" },
  },
]);

const rowActions = computed<OTableRowAction<Provider>[]>(() => [
  {
    id: "edit",
    label: t("onlineEvals.actions.edit"),
    icon: "edit",
    onSelect: openEdit,
    dataTest: (row) => `llm-providers-${row.name}-edit-btn`,
  },
  {
    id: "delete",
    label: t("onlineEvals.actions.delete"),
    icon: "delete",
    onSelect: confirmDelete,
    dataTest: (row) => `llm-providers-${row.name}-delete-btn`,
  },
]);

const filteredProviders = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  const filtered = !query
    ? providers.value
    : providers.value.filter((p) =>
        [p.name, providerTypeOf(p), resolvedEndpointOf(p)]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(query)),
      );
  return filtered;
});

onBeforeMount(async () => {
  await loadProviders();
  // An edit deep link pre-fills the form from this read, so it must not come from the disk copy.
  if (route.query.action === "update") await loadProviders(true);
  syncFromRoute();
});

watch(
  () => [route.query.action, route.query.id, route.query.palette_intent],
  () => {
    if (route.name === ownRoute) syncFromRoute();
  },
);

// The mount read is the query's own; only an explicit refresh forces the server.
async function loadProviders(force = false) {
  if (!orgId.value) return;
  if (force) await providersList.refetch();
  else await providersList.suspense();
}

function pushRouteAction(extra: Record<string, string | undefined>) {
  const query: Record<string, any> = { ...route.query };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete query[k];
    else query[k] = v;
  }
  router.push({ name: route.name as string, query }).catch(() => {});
}

function clearRouteAction() {
  const query: Record<string, any> = { ...route.query };
  delete query.action;
  delete query.id;
  delete query.provider_type;
  delete query.palette_intent;
  router.replace({ name: route.name as string, query }).catch(() => {});
}

// A picked type is read once; leaving it in the URL would seed every later Add the same way.
function consumePickedType(): string | undefined {
  const type = route.query.provider_type;
  if (type === undefined && route.query.palette_intent === undefined) return undefined;
  const { provider_type: _type, palette_intent: _intent, ...rest } = route.query;
  router.replace({ name: route.name as string, query: rest }).catch(() => {});
  return typeof type === "string" ? type : undefined;
}

function openCreate() {
  pushRouteAction({ action: "add", id: undefined });
}

function openEdit(row: Provider) {
  pushRouteAction({ action: "update", id: String(row.id) });
}

// Only an in-app `return_to` path is followed.
function returnTarget(): string | null {
  const to = route.query.return_to;
  return typeof to === "string" && to.startsWith("/") && isSameOriginRedirect(to) ? to : null;
}

function leaveForm() {
  formPage.value = null;
  const to = returnTarget();
  if (to) router.push(to).catch(() => {});
  else clearRouteAction();
}

function syncFromRoute() {
  const action = route.query.action;
  const id = route.query.id;

  // A pick made while the form is open must not reset what has been typed.
  if (action === "add" && formPage.value) {
    consumePickedType();
    return;
  }

  formPage.value = null;

  if (action === "add") {
    formPage.value = { mode: "create", row: null, providerType: consumePickedType() };
    return;
  }

  if (action === "update" && typeof id === "string") {
    const row = providers.value.find((p) => String(p.id) === id) ?? null;
    if (row) formPage.value = { mode: "edit", row };
  }
}

function confirmDelete(row: Provider) {
  pendingDeleteRow.value = row;
  confirmDeleteOpen.value = true;
}

function cancelDelete() {
  confirmDeleteOpen.value = false;
  pendingDeleteRow.value = null;
}

async function performDelete() {
  const row = pendingDeleteRow.value;
  if (!row) return;
  try {
    await deleteProvider.mutateAsync(row.id);
    analytics.track("llm_provider_deleted");
    toast({
      variant: "success",
      message: t("onlineEvals.deleted", { label: t("onlineEvals.singular.providers") }),
    });
  } catch (err: any) {
    showError(
      err,
      t("onlineEvals.deleteError", { label: t("onlineEvals.singular.providers").toLowerCase() }),
    );
  } finally {
    pendingDeleteRow.value = null;
  }
}

useShortcuts([
  {
    id: "llmProvidersRefresh",
    handler: () => {
      if (!isInputFocused()) loadProviders(true);
    },
  },
]);
</script>
