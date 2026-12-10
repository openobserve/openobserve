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
  <!-- Grouped left rail (prototype admin model): the rail is always present;
       the chosen section renders its own page (header + table) to the right. -->
  <OPageLayout bleed :sidebar-width="230" data-test="iam-page">
    <template #sidebar>
      <SectionRail :groups="sectionGroups" :active-key="activeSection" :title="t('menu.iam')" />
    </template>
    <section class="flex h-full min-h-0 min-w-0 flex-col">
      <OBanner
        v-if="configLoadFailed"
        variant="warning"
        icon="error"
        dense
        inline-actions
        class="m-2 shrink-0"
        :content="t('iam.configLoadFailed')"
        data-test="iam-config-load-failed"
      >
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            :loading="retryingConfig"
            data-test="iam-config-load-failed-retry"
            @click="retryConfig"
          >
            {{ t("common.retry") }}
          </OButton>
        </template>
      </OBanner>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <RouterView v-slot="{ Component }">
          <OAccessBoundary>
            <component :is="Component" />
          </OAccessBoundary>
        </RouterView>
      </div>
    </section>
  </OPageLayout>
</template>

<script setup lang="ts">
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import SectionRail from "@/components/common/SectionRail.vue";
import OAccessBoundary from "@/components/access/OAccessBoundary.vue";
import { type SectionHubGroup } from "@/components/common/SectionHub.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { computed, ref, watch } from "vue";
import { fullConfigLoad, reloadFullConfig } from "@/composables/useFullConfigLoad";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { useRouter, useRoute, RouterView } from "vue-router";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import { checkFeatureAccess, buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { withoutLockedFeatures } from "@/utils/withoutLockedFeatures";
import { featureState, menuState } from "@/utils/featureGate";

const store = useStore();
const { t } = useI18nTyped();
const router = useRouter();
const route = useRoute();
const { isMetaOrg } = useIsMetaOrg();

const orgQuery = computed(() => ({
  org_identifier: store.state.selectedOrganization?.identifier,
}));

// Route name → section key (drill-down editors map back to their section).
const routeToIamTab: Record<string, string> = {
  users: "users",
  serviceAccounts: "serviceAccounts",
  ingestionTokens: "ingestionTokens",
  syntheticsTokens: "syntheticsTokens",
  mcpServer: "mcpServer",
  groups: "groups",
  editGroup: "groups",
  roles: "roles",
  editRole: "roles",
  quota: "quota",
  organizations: "organizations",
  invitations: "invitations",
};
// Groups and Roles share one feature key, so the clicked item (`item` query) picks the lit entry.
const activeSection = computed(() => {
  if (route.name !== "iamFeatureLocked") return routeToIamTab[route.name as string] ?? "";
  const carriers = sectionGroups.value
    .flatMap((group) => group.items)
    .filter((item) => !!item.featureKey && item.featureKey === route.query.feature);
  return (carriers.find((item) => item.key === route.query.item) ?? carriers[0])?.key ?? "";
});

const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

// A failed load leaves the gates on their defaults or on another org's config, never on a real "RBAC off".
const configLoadFailed = computed(
  () => fullConfigLoad.failedOrg === orgId.value && fullConfigLoad.loadedOrg !== orgId.value,
);

const retryingConfig = ref(false);

const retryConfig = async () => {
  if (retryingConfig.value) return;
  retryingConfig.value = true;
  try {
    await reloadFullConfig();
  } finally {
    retryingConfig.value = false;
  }
};

const sectionGroups = computed<SectionHubGroup[]>(() => {
  const isCloud = config.isCloud == "true";
  const meta = isMetaOrg.value;
  const svc = store.state.zoConfig.service_account_enabled ?? true;
  const gateContext = buildFeatureGateContext(store.state.zoConfig);
  const rbacAccess = checkFeatureAccess("rbac", gateContext);
  const rateLimitAccess = checkFeatureAccess("rateLimiting", gateContext);
  const features = withoutLockedFeatures(store.state.zoConfig?.features, gateContext);
  const rbacLicense = featureState(features, "rbac");
  const syntheticsLicense = menuState(
    features,
    "synthetics",
    store.state.zoConfig?.synthetics_enabled !== false,
  );
  const mcpLicense = featureState(features, "mcp");
  const ratelimitLicense = featureState(features, "ratelimit");

  const groups: SectionHubGroup[] = [
    {
      label: t("iam.sectionAccess"),
      items: [
        {
          key: "users",
          label: t("iam.basicUsers"),
          description: t("iam.usersDesc"),
          icon: "person",
          to: { name: "users", query: orgQuery.value },
          dataTest: "iam-users-tab",
        },
        {
          key: "serviceAccounts",
          label: t("iam.serviceAccounts"),
          description: t("iam.serviceAccountsDesc"),
          icon: "manage-accounts",
          to: { name: "serviceAccounts", query: orgQuery.value },
          visible: svc,
          dataTest: "iam-service-accounts-tab",
        },
        {
          key: "ingestionTokens",
          label: t("iam.ingestionTokens"),
          description: t("iam.ingestionTokensDesc"),
          icon: "key",
          to: { name: "ingestionTokens", query: orgQuery.value },
          dataTest: "iam-ingestion-tokens-tab",
        },
        {
          key: "syntheticsTokens",
          label: t("iam.syntheticsTokens"),
          description: t("iam.syntheticsTokensDesc"),
          icon: "key",
          to: { name: "syntheticsTokens", query: orgQuery.value },
          visible: syntheticsLicense !== "hidden",
          licenseLocked: syntheticsLicense === "locked",
          dataTest: "iam-synthetics-tokens-tab",
        },
        {
          key: "mcpServer",
          label: t("iam.mcpServerLabel"),
          description: t("iam.mcpServerDesc", { product: raw("Model Context Protocol") }),
          icon: "mcp",
          to: { name: "mcpServer", query: orgQuery.value },
          // No edition gate (every edition serves MCP); only a hidden license removes it.
          visible: mcpLicense !== "hidden",
          licenseLocked: mcpLicense === "locked",
          dataTest: "iam-mcp-server-tab",
        },
        {
          key: "invitations",
          label: t("iam.invitations"),
          description: t("iam.invitationsDesc"),
          icon: "mail",
          to: { name: "invitations", query: orgQuery.value },
          visible: isCloud,
          dataTest: "iam-invitations-tab",
        },
      ],
    },
    {
      label: t("iam.sectionPermissions"),
      items: [
        {
          key: "groups",
          label: t("iam.groups"),
          description: t("iam.groupsDesc"),
          icon: "group",
          to: { name: "groups", query: orgQuery.value },
          visible: rbacLicense !== "hidden" && rbacAccess.visible,
          locked: !rbacAccess.allowed,
          featureKey: "rbac",
          lockedMessage: rbacAccess.message,
          lockedShowUpgradeCta: rbacAccess.ctaRelevant,
          licenseLocked: rbacLicense === "locked",
          dataTest: "iam-groups-tab",
        },
        {
          key: "roles",
          label: t("iam.roles"),
          description: t("iam.rolesDesc"),
          icon: "shield",
          to: { name: "roles", query: orgQuery.value },
          visible: rbacLicense !== "hidden" && rbacAccess.visible,
          locked: !rbacAccess.allowed,
          featureKey: "rbac",
          lockedMessage: rbacAccess.message,
          lockedShowUpgradeCta: rbacAccess.ctaRelevant,
          licenseLocked: rbacLicense === "locked",
          dataTest: "iam-roles-tab",
        },
        {
          key: "quota",
          label: t("iam.quota"),
          description: t("iam.quotaDesc"),
          icon: "speed",
          to: { name: "quota", query: orgQuery.value },
          // Meta-org is a cluster-topology restriction, not an edition
          // upsell — stays a hide, not a lock.
          visible: meta && ratelimitLicense !== "hidden" && rateLimitAccess.visible,
          locked: !rateLimitAccess.allowed,
          featureKey: "rateLimiting",
          lockedMessage: rateLimitAccess.message,
          lockedShowUpgradeCta: rateLimitAccess.ctaRelevant,
          licenseLocked: ratelimitLicense === "locked",
          dataTest: "iam-quota-tab",
        },
      ],
    },
    {
      label: t("iam.sectionOrganization"),
      items: [
        {
          key: "organizations",
          label: t("iam.organizations"),
          description: t("iam.organizationsDesc"),
          icon: "corporate-fare",
          to: { name: "organizations", query: orgQuery.value },
          dataTest: "iam-organizations-tab",
        },
      ],
    },
  ];
  return groups;
});

// Non-meta users can't use the quota section, so bounce them to Users.
watch(
  () => route.name,
  (name) => {
    if (name === "quota" && !isMetaOrg.value) {
      Promise.resolve(router.push({ name: "users", query: orgQuery.value })).catch(() => {});
    }
  },
  { immediate: true },
);
</script>
