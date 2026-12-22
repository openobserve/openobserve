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
    :title="isMetaOrg ? t('secrets.platform.title') : t('secrets.title')"
    :subtitle="
      isMetaOrg
        ? t('secrets.platform.subtitle', { example: raw(PLATFORM_EXAMPLE) })
        : t('secrets.subtitle')
    "
    icon="lock"
    title-data-test="secrets-page-title"
    :tabs-below="!storeDisabled && !metaForbidden"
    bleed
  >
    <template v-if="!storeDisabled && !metaForbidden" #header-tabs>
      <OTabs v-model="tab" align="left" data-test="secrets-tabs">
        <OTab name="secrets" data-test="secrets-tab-secrets">{{
          isMetaOrg ? t("secrets.platform.title") : t("secrets.tabSecrets")
        }}</OTab>
        <OTab name="backends" data-test="secrets-tab-backends">{{ t("secrets.tabBackends") }}</OTab>
      </OTabs>
    </template>

    <OEmptyState
      v-if="storeDisabled"
      size="hero"
      preset="no-access"
      :title="t('secrets.storeDisabledTitle')"
      :description="t('secrets.storeDisabledDesc')"
      data-test="secrets-store-disabled"
    />
    <OEmptyState
      v-else-if="metaForbidden"
      size="hero"
      preset="no-access"
      :title="t('secrets.platform.forbiddenTitle')"
      :description="t('secrets.platform.forbiddenDesc')"
      data-test="secrets-platform-forbidden"
    />
    <div v-else class="bg-card-glass-bg h-full min-h-0 overflow-hidden">
      <SecretsTable
        v-if="tab === 'secrets'"
        :rows="secretRows"
        :loading="secrets.isPending.value"
        :forbidden="isForbidden(secrets.error.value)"
        :failed="failed(secrets.error.value)"
        :backends="readableBackends"
        :fetching="secrets.isFetching.value"
        :last-run-at="secrets.dataUpdatedAt.value"
        :can-create="canCreateSecret"
        @add="openSecret(null)"
        @edit="openSecret"
        @delete="(row: SecretItem) => (deletingSecret = row)"
        @retry="retrySecrets"
        @refresh="refreshAll"
      >
        <template v-if="canCreateSecret" #toolbar-actions>
          <OButton
            variant="primary"
            size="sm"
            data-test="secrets-add-btn"
            @click="openSecret(null)"
          >
            {{ t("secrets.addSecret") }}
          </OButton>
        </template>
      </SecretsTable>
      <SecretBackendsTable
        v-else
        :rows="backendRows"
        :loading="backends.isPending.value"
        :forbidden="!backendManage"
        :failed="failed(backends.error.value)"
        :testing="testingIds"
        :fetching="backends.isFetching.value"
        :last-run-at="backends.dataUpdatedAt.value"
        @add="openBackend(null)"
        @test="testFromRow"
        @edit="openBackend"
        @delete="(row: SecretBackend) => (deletingBackend = row)"
        @retry="retryBackends"
        @refresh="refreshAll"
      >
        <template v-if="backendManage" #toolbar-actions>
          <OButton
            variant="primary"
            size="sm"
            data-test="secret-backends-add-btn"
            @click="openBackend(null)"
          >
            {{ t("secrets.addBackend") }}
          </OButton>
        </template>
      </SecretBackendsTable>
    </div>

    <SecretDrawer
      v-if="secretDrawer.mounted"
      v-model:open="secretDrawer.open"
      :secret="secretDrawer.item"
      :backends="readableBackends"
      @closed="secretDrawer.mounted = false"
    />
    <SecretBackendDrawer
      v-if="backendDrawer.mounted"
      :key="backendDrawer.item?.id ?? 'new'"
      v-model:open="backendDrawer.open"
      :backend="backendDrawer.item"
      :start-provider="backendDrawer.provider"
      @closed="backendClosed"
      @created="openBackend"
    />
    <SecretDeleteDialog
      v-if="deletingSecret"
      :key="deletingSecret.id"
      :open="!!deletingSecret"
      :secret="deletingSecret"
      @update:open="(v: boolean) => !v && (deletingSecret = null)"
    />
    <SecretBackendDeleteDialog
      v-if="deletingBackend"
      :key="deletingBackend.id"
      :open="!!deletingBackend"
      :backend="deletingBackend"
      @update:open="(v: boolean) => !v && (deletingBackend = null)"
    />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, onDeactivated, onUnmounted, reactive, ref, watch, type Ref } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";

import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import type { BackendProvider, SecretBackend, SecretItem } from "@/services/secrets";
import {
  secretBackendsQuery,
  secretsListQuery,
  testBackendMutation,
} from "@/services/secrets.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import SecretBackendDeleteDialog from "./SecretBackendDeleteDialog.vue";
import SecretBackendDrawer from "./SecretBackendDrawer.vue";
import SecretBackendsTable from "./SecretBackendsTable.vue";
import SecretDeleteDialog from "./SecretDeleteDialog.vue";
import SecretDrawer from "./SecretDrawer.vue";
import SecretsTable from "./SecretsTable.vue";
import {
  isForbidden,
  isStoreDisabled,
  PROVIDERS,
  providerRefusal,
  providerVendor,
  storeFailure,
} from "./secretStore";

// One line an admin copies into a node's environment; it is code, so it never enters the catalogue.
const PLATFORM_EXAMPLE = "ZO_SMTP_PASSWORD={{secrets.smtp_password}}";

const { t } = useI18nTyped();
const orgId = useOrgId();
const { isMetaOrg } = useIsMetaOrg();
const tab = ref<"secrets" | "backends">("secrets");
const router = useRouter();

const secrets = useQuery(() =>
  Object.assign(secretsListQuery(orgId.value), { enabled: !!orgId.value }),
);
// Read on every visit: its 403 is the only signal of backend-manage (design §10 has no rights read).
const backends = useQuery(() =>
  Object.assign(secretBackendsQuery(orgId.value), { enabled: !!orgId.value }),
);

const storeDisabled = computed(
  () => isStoreDisabled(secrets.error.value) || isStoreDisabled(backends.error.value),
);
const backendManage = computed(() => !isForbidden(backends.error.value));
// In _meta the list is admin-only, so its 403 closes the whole page rather than one tab.
const metaForbidden = computed(() => isMetaOrg.value && isForbidden(secrets.error.value));
// A refetch that turns 403 keeps the old data; the tables show no-access only with no rows.
const secretRows = computed(() =>
  isForbidden(secrets.error.value) ? [] : (secrets.data.value?.secrets ?? []),
);
// Hidden until the list says yes, so a caller without create rights never sees the button flash.
const canCreateSecret = computed(() => secrets.data.value?.canCreate === true);
const backendRows = computed(() => (backendManage.value ? (backends.data.value ?? []) : []));
const readableBackends = computed<SecretBackend[] | null>(() =>
  backendManage.value ? backendRows.value : null,
);

const failed = (err: unknown) => !!err && storeFailure(err).status !== 403;
const retrySecrets = () => secrets.refetch();
const retryBackends = () => backends.refetch();
// Secret rows label their source from the backends list, so a refresh reads both.
const refreshAll = () => {
  void secrets.refetch();
  void backends.refetch();
};

const secretDrawer = reactive({ mounted: false, open: false, item: null as SecretItem | null });
const backendDrawer = reactive({
  mounted: false,
  open: false,
  item: null as SecretBackend | null,
  provider: undefined as BackendProvider | undefined,
});
const deletingSecret = ref<SecretItem | null>(null);
const deletingBackend = ref<SecretBackend | null>(null);

function openSecret(row: SecretItem | null) {
  Object.assign(secretDrawer, { mounted: true, open: true, item: row });
}

function openBackend(row: SecretBackend | null, provider?: BackendProvider) {
  Object.assign(backendDrawer, { mounted: true, open: true, item: row, provider });
}

let stopPendingPick: (() => void) | undefined;
function cancelPendingPick() {
  stopPendingPick?.();
  stopPendingPick = undefined;
}

// The route is kept alive, so an open form would keep a typed secret and later save to another org.
function discardForms() {
  cancelPendingPick();
  Object.assign(secretDrawer, { mounted: false, open: false, item: null });
  Object.assign(backendDrawer, { mounted: false, open: false, item: null });
  deletingSecret.value = null;
  deletingBackend.value = null;
}
onDeactivated(discardForms);
onUnmounted(cancelPendingPick);
watch(orgId, discardForms);

const pickRoute = router?.currentRoute.value.name;
function openPickedSecret() {
  if (storeDisabled.value || metaForbidden.value || isForbidden(secrets.error.value)) return;
  tab.value = "secrets";
  if (secretDrawer.open) return;
  openSecret(null);
}
function openPickedVault(provider: BackendProvider | undefined) {
  if (storeDisabled.value || !backendManage.value) return;
  tab.value = "backends";
  if (backendDrawer.open) return;
  openBackend(null, provider);
}
// The rights are read from the list's own 403, so a form opens only once that list has answered.
function openAfterLoad(pending: Ref<boolean>, open: () => void) {
  if (!pending.value) return open();
  cancelPendingPick();
  stopPendingPick = watch(pending, () => {
    cancelPendingPick();
    if (router?.currentRoute.value.name !== pickRoute) return;
    open();
  });
}
watch(
  () => router?.currentRoute.value.query.palette_intent,
  (intent) => {
    const current = router?.currentRoute.value;
    if (!current || typeof intent !== "string" || current.name !== pickRoute) return;
    const { tab: wanted, action, provider, palette_intent: _intent, ...rest } = current.query;
    void router?.replace({ query: rest });
    if (wanted === "secrets") {
      tab.value = "secrets";
      if (action === "add") openAfterLoad(secrets.isPending, openPickedSecret);
    }
    if (wanted !== "backends") return;
    tab.value = "backends";
    const vault = PROVIDERS.find((known) => known === provider);
    if (action === "add") openAfterLoad(backends.isPending, () => openPickedVault(vault));
  },
  { immediate: true },
);

// Reopening on a new backend remounts the drawer, and the old one reports closed as it goes.
function backendClosed() {
  if (!backendDrawer.open) backendDrawer.mounted = false;
}

const test = useMutation(() => testBackendMutation(orgId.value));
const testingIds = ref<string[]>([]);

async function testFromRow(row: SecretBackend) {
  testingIds.value = [...testingIds.value, row.id];
  try {
    const result = await test.mutateAsync(row.id);
    if (result?.ok) {
      toast({
        variant: "success",
        title: t("secrets.backends.test.okTitle", { name: raw(row.name) }),
        message: t("secrets.backends.test.okDetail", { provider: providerVendor(row.provider) }),
      });
      return;
    }
    const why = providerRefusal(t, row.provider, result?.error_class ?? "", row.auth_mode);
    const headline = t("secrets.backends.test.failedTitle", {
      name: raw(row.name),
      reason: why.lead,
    });
    toast(
      why.detail
        ? { variant: "error", title: headline, message: why.detail }
        : { variant: "error", message: headline },
    );
  } catch {
    toast({ variant: "error", message: t("secrets.backends.test.failedGeneric") });
  } finally {
    testingIds.value = testingIds.value.filter((id) => id !== row.id);
  }
}

defineExpose({ tab, openSecret, openBackend, testFromRow });
</script>
