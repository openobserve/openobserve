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

<!--
  DataSourceSetupCard — the generic, slug-driven setup card for (non-AI) data
  sources whose content lives in this repo (see ./registry.ts, ./content/*).

  Drop it on any data-source detail page with a `slug`. If that slug has a
  registered card it renders the shared rich card (the same presentational
  component the AI integrations use); otherwise it falls back to the legacy
  CredentialCodeBlock + doc link so un-migrated data sources keep working unchanged.
-->
<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import { computed, inject, ref } from "vue";
import { useStore } from "vuex";
import { useRoute, useRouter } from "vue-router";
import { isPrimaryCloudWebUrl } from "@/utils/otelCollectorConfig";
import useIngestion from "@/composables/useIngestion";
import { useOrgCredential } from "@/composables/useOrgCredential";
import { basicIngestToken } from "@/composables/useCredentialSnippet";
import { importHostMetricsDashboard } from "@/composables/useHostMetricsDashboard";
import analytics from "@/services/product_analytics";
import {
  SETUP_DASHBOARD_BY_SLUG,
  importSetupDashboard,
} from "@/composables/useSetupDashboardImport";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useLicenseLock } from "@/composables/useFeatureLock";
import CredentialCodeBlock from "@/components/ingestion/CredentialCodeBlock.vue";
import IngestionDocLink from "@/components/ingestion/IngestionDocLink.vue";
import SetupCardRenderer from "./SetupCardRenderer.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { SETUP_CARD_ONBOARDING, type CardSubstitutions, type IngestTokenState } from "./types";
import type {
  FirstEventResult,
  FirstEventState,
} from "@/composables/firstEvent/useFirstEventWatch";
import { getDataSourceCard } from "./registry";
import { HOST_AGENT_SLUGS } from "./content/osAgent";

const props = defineProps<{
  /**
   * Data-source route slug, e.g. "sqlServer". Resolves card content from
   * setupCard/registry.ts; if the slug isn't registered, the legacy
   * fallbackContent/fallbackDocUrl is shown instead.
   */
  slug: string;
  /** Legacy snippet body, shown when the slug has no registered card. */
  fallbackContent?: string;
  /** Legacy doc link, shown alongside the fallback content. */
  fallbackDocUrl?: string;
}>();

const store = useStore();
const router = useRouter();
const route = useRoute();
const { t } = useI18nTyped();
const { endpoint } = useIngestion();
// Hosts and Kubernetes embed this card outside Ingestion, so it loads the credential itself.
const credential = useOrgCredential();

const subs = computed<CardSubstitutions>(() => {
  const email = store.state.userInfo?.email ?? "";
  const passcode = store.state.organizationData?.organizationPasscode ?? "";
  return {
    url: endpoint.value?.url ?? "",
    org: store.state.selectedOrganization?.identifier ?? "",
    token: basicIngestToken(email, passcode),
    isPrimaryCloud: isPrimaryCloudWebUrl(store.state.zoConfig?.web_url),
  };
});

// a settled read can still carry no token, so readiness alone does not make the commands usable
const tokenState = computed<IngestTokenState>(() => {
  if (!credential.ready.value) return "loading";
  return store.state.organizationData?.organizationPasscode ? "ready" : "unavailable";
});

// Inside onboarding, its tracing answer shapes the card (the Kubernetes tracing step).
const onboarding = inject(SETUP_CARD_ONBOARDING, null);
const { locked: dashboardsLocked, lockedReason: dashboardsLockedReason } =
  useLicenseLock("dashboards");
const { locked: hostsLocked } = useLicenseLock("host_monitoring");
const DASHBOARD_ACTIONS = new Set(["view-host-dashboard", "open-setup-dashboard"]);

const content = computed(() => {
  const card = getDataSourceCard(props.slug, subs.value, t, onboarding?.value);
  if (!card || !dashboardsLocked.value) return card;
  return {
    ...card,
    steps: card.steps.map((step) =>
      step.action && DASHBOARD_ACTIONS.has(step.action.id)
        ? {
            ...step,
            action: {
              ...step.action,
              icon: "lock" as const,
              disabled: true,
              disabledReason: dashboardsLockedReason.value,
            },
          }
        : step,
    ),
  };
});

const passcodeForbidden = computed(
  () => !!store.state.organizationData?.organizationPasscodeForbidden,
);

// Detection, the bar's state and its first-record result are forwarded so an embedding page
// (Hosts empty state, onboarding) can react to them.
const emit = defineEmits<{
  (e: "detected", count: number): void;
  (e: "state", state: FirstEventState): void;
  (e: "received", result: FirstEventResult): void;
}>();

// Host Metrics auto-import (design 4.2) — host-agent slugs only, so the AWS EC2 embed comes free.
const isHostAgentSlug = computed(() => HOST_AGENT_SLUGS.has(props.slug));
const importedDashboard = ref<{ org: string; id: string; folderId: string } | null>(null);

// Companion dashboard (e.g. NVIDIA GPU) — same auto-import-on-detect, never-overwrite contract.
const setupDashboard = computed(() => SETUP_DASHBOARD_BY_SLUG[props.slug]);
// Keyed by org so a cached id is never opened under a different org.
const importedSetupDashboard = ref<{ org: string; id: string; folderId: string } | null>(null);

const openDashboard = (org: string, target: { id: string; folderId: string }) =>
  router.push({
    path: "/dashboards/view",
    query: { org_identifier: org, dashboard: target.id, folder: target.folderId },
  });

const onSetupDashboardDetected = async () => {
  const dash = setupDashboard.value;
  if (!dash) return;
  const org = store.state.selectedOrganization?.identifier ?? "";
  const result = await importSetupDashboard(org, dash);
  // The user didn't invoke the import, so a failure here stays silent.
  if (result.status === "error") return;
  const target = { org, id: result.dashboardId, folderId: result.folderId };
  importedSetupDashboard.value = target;
  toast({
    variant: "success",
    message: t(
      result.status === "created"
        ? "ingestion.setupCard.setupDashboardImported"
        : "ingestion.setupCard.setupDashboardExists",
      { name: dash.title },
    ),
    timeout: 5000,
    action: {
      label: t("ingestion.setupCard.openDashboard"),
      handler: () => openDashboard(org, target),
    },
  });
};

const onOpenSetupDashboard = async () => {
  const dash = setupDashboard.value;
  if (!dash) return;
  const org = store.state.selectedOrganization?.identifier ?? "";
  let target = importedSetupDashboard.value?.org === org ? importedSetupDashboard.value : null;
  if (!target) {
    const result = await importSetupDashboard(org, dash);
    if (result.status === "error") {
      // User-invoked path: the failure must be visible and name its cause.
      toast({
        variant: "error",
        message: t(
          result.kind === "forbidden"
            ? "ingestion.setupCard.setupDashboardImportForbidden"
            : "ingestion.setupCard.setupDashboardImportFailed",
          { name: dash.title },
        ),
      });
      return;
    }
    target = { org, id: result.dashboardId, folderId: result.folderId };
    importedSetupDashboard.value = target;
  }
  openDashboard(org, target);
};

const onDetected = async (count: number) => {
  emit("detected", count);
  if (dashboardsLocked.value) return;
  if (setupDashboard.value) return onSetupDashboardDetected();
  if (!isHostAgentSlug.value) return;
  // Captured at detect time — an org switch before the toast click must not retarget.
  const org = store.state.selectedOrganization?.identifier ?? "";
  const result = await importHostMetricsDashboard(org);
  // The user didn't invoke the import, so a failure here stays silent.
  if (result.status === "error") return;
  importedDashboard.value = { org, id: result.dashboardId, folderId: result.folderId };
  toast({
    variant: "success",
    message: t(
      result.status === "created"
        ? "ingestion.setupCard.hostDashboardImported"
        : "ingestion.setupCard.hostDashboardExists",
    ),
    timeout: 5000,
    action: hostsLocked.value
      ? undefined
      : {
          label: t("ingestion.setupCard.viewHosts"),
          handler: () => router.push({ path: "/infra/hosts", query: { org_identifier: org } }),
        },
  });
};

// The renderer reads `?hosting=` on mount; replace (not push) keeps a tab switch out of the history stack.
const onHostingChange = (hostingId: string) =>
  router.replace({ query: { ...route.query, hosting: hostingId } });

const onStepAction = async (actionId: string) => {
  if (dashboardsLocked.value && DASHBOARD_ACTIONS.has(actionId)) return;
  if (actionId === "open-setup-dashboard") return onOpenSetupDashboard();
  if (actionId !== "view-host-dashboard" || !isHostAgentSlug.value) return;
  const org = store.state.selectedOrganization?.identifier ?? "";
  let target = importedDashboard.value?.org === org ? importedDashboard.value : null;
  if (!target) {
    const result = await importHostMetricsDashboard(org);
    if (result.status === "error") {
      // User-invoked path: the failure must be visible and name its cause.
      toast({
        variant: "error",
        message: t(
          result.kind === "forbidden"
            ? "ingestion.setupCard.hostDashboardImportForbidden"
            : "ingestion.setupCard.hostDashboardImportFailed",
        ),
      });
      return;
    }
    // Only this user-invoked path counts; the import in onDetected runs on its own.
    if (result.status === "created") analytics.track("dashboard_created");
    target = { org, id: result.dashboardId, folderId: result.folderId };
    importedDashboard.value = target;
  }
  openDashboard(org, target);
};
</script>

<template>
  <!-- Mirrors AIIntegrationDetail's wrapper padding so data-source cards and AI
       integration cards sit identically in their panels. -->
  <div class="p-2">
    <OBanner
      v-if="passcodeForbidden && content"
      variant="warning"
      data-test="data-source-setup-card-passcode-forbidden"
      :content="t('ingestion.passcodeForbiddenMessage')"
    />
    <template v-else-if="content">
      <OBanner
        v-if="tokenState === 'unavailable'"
        variant="warning"
        class="mb-2"
        data-test="data-source-setup-card-passcode-unavailable"
        :content="t('ingestion.passcodeUnavailableMessage')"
      />
      <SetupCardRenderer
        :content="content"
        :subs="subs"
        :token-state="tokenState"
        data-test="data-source-setup-card"
        @detected="onDetected"
        @state="emit('state', $event)"
        @received="emit('received', $event)"
        @step-action="onStepAction"
        @hosting-change="onHostingChange"
      >
        <template v-if="$slots['hero-under-title']" #hero-under-title>
          <slot name="hero-under-title" />
        </template>
      </SetupCardRenderer>
    </template>
    <template v-else>
      <CredentialCodeBlock v-if="fallbackContent" :slug="slug" :content="fallbackContent" />
      <IngestionDocLink v-if="fallbackDocUrl" :href="fallbackDocUrl" />
    </template>
  </div>
</template>
