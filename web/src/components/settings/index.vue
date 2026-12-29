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
  <!-- Grouped left rail (prototype admin model) — same shell as IAM. The rail is
       always present; the chosen section renders to the right. -->
  <OPageLayout bleed :sidebar-width="230">
    <template #sidebar>
      <SectionRail
        :groups="sectionGroups"
        :active-key="activeSection"
        :title="t('settings.header')"
      />
    </template>

    <!-- Form-style sections (general, org params, license, domain): a section
         header above a centered reading column. -->
    <div v-if="isConstrainedSection" class="flex h-full min-h-0 flex-col">
      <OPageHeader
        :title="raw(activeSectionItem?.label || '')"
        :title-data-test="`settings-${activeSectionItem?.key}-page-title`"
        :subtitle="raw(pageSubtitles[activeSection] || activeSectionItem?.description || '')"
        :icon="activeSectionItem?.icon as any"
        content-size="lg"
        class="border-border-default shrink-0 border-b"
      >
        <template v-if="HEADER_ACTION_SECTIONS.has(activeSection)" #actions>
          <div :id="PAGE_ACTIONS_SLOT_ID" class="flex items-center gap-2"></div>
        </template>
      </OPageHeader>
      <ConstrainedPage
        size="lg"
        align="left"
        :padded="false"
        class="px-page-edge min-h-0 flex-1 py-3"
      >
        <router-view title="" />
      </ConstrainedPage>
      <!-- Outside the scroller and its reading column, so a page's save bar spans the pane at its bottom. -->
      <div :id="SAVE_BAR_SLOT_ID" class="shrink-0"></div>
    </div>
    <!-- Table/list sections render their own header (OPageLayout) inside. Do NOT
         pass a `title` attr here: these children are OPageLayout-rooted, so a
         fallthrough `title` would clobber their own `:title` prop and blank the
         header (regression seen on Query Management / Nodes). -->
    <section v-else class="h-full min-h-0 min-w-0 overflow-x-hidden overflow-y-auto">
      <router-view />
    </section>
  </OPageLayout>
</template>

<script lang="ts">
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import ConstrainedPage from "@/components/common/ConstrainedPage.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import SectionRail from "@/components/common/SectionRail.vue";
import { type SectionHubGroup, type SectionHubItem } from "@/components/common/SectionHub.vue";
import { defineComponent, ref, onBeforeMount, onActivated, onUpdated, computed } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter, useRoute } from "vue-router";
import config from "@/aws-exports";
import useIsMetaOrg from "@/composables/useIsMetaOrg";
import { isOrgAdmin } from "@/utils/orgAdmin";
import { menuState } from "@/utils/featureGate";
import { settingsSectionAccess, slackSettingsVisible } from "@/utils/settingsAccess";
import { orgDisplayName } from "@/composables/assistant/pure";
import { useFieldFocus } from "@/composables/useFieldFocus";
import { PAGE_ACTIONS_SLOT_ID } from "./pageActionsSlot";
import { SAVE_BAR_SLOT_ID } from "./saveBarSlot";

export default defineComponent({
  name: "AppSettings",
  components: {
    OPageHeader,
    ConstrainedPage,
    OPageLayout,
    SectionRail,
  },
  setup() {
    const { t } = useI18nTyped();
    const store = useStore();
    const router: any = useRouter();
    const route = useRoute();
    useFieldFocus("settings");

    // Maps a route name → the section key used by the hub/switcher.
    const routeToSettingsTab: Record<string, string> = {
      general: "general",
      organizationSettings: "organization",
      nodes: "nodes",
      query_management: "queryManagement",
      domainManagement: "domain_management",
      orgDomainMapping: "org_domain_mapping",
      passwordPolicy: "password_policy",
      supportSessions: "support_sessions",
      announcementBanners: "announcements",
      announcementBannerEditor: "announcements",
      pipelineDestinations: "pipeline_destinations",
      telephonySettings: "telephony",
      storageSettings: "storageSettings",
      cipherKeys: "cipher-keys",
      secrets: "secrets",
      aiToolsets: "ai_toolsets",
      aiMemory: "ai_memory",
      license: "license",
      orgnizationManagement: "organization_management",
      userManagement: "user_management",
      regexPatterns: "regex_patterns",
      syntheticsLocations: "synthetics_locations",
      correlationSettings: "correlation_settings",
      slack: "slack",
    };

    const settingsTab = ref(
      routeToSettingsTab[router.currentRoute.value.name as string] ?? "general",
    );
    const { isMetaOrg } = useIsMetaOrg();

    const activeSection = computed(() => routeToSettingsTab[route.name as string] ?? "");

    // Form-style sections render in a centered reading column (ConstrainedPage);
    // table/list sections (nodes, destinations, templates, …) stay full-width.
    const CONSTRAINED_SECTIONS = new Set([
      "general",
      "organization",
      "license",
      "domain_management",
      "password_policy",
      "slack",
    ]);
    const isConstrainedSection = computed(() => CONSTRAINED_SECTIONS.has(activeSection.value));
    // Pages without a header of their own that put buttons in the shell's header.
    const HEADER_ACTION_SECTIONS = new Set(["slack"]);

    const slackVisible = computed(() => slackSettingsVisible(store.state.zoConfig));

    const handleSettingsRouting = () => {
      const name = router.currentRoute.value.name;
      const toGeneral = () => {
        settingsTab.value = "general";
        router.push({
          path: "/settings/general",
          query: { org_identifier: store.state.selectedOrganization?.identifier },
        });
      };
      // License, Password policy, Support sessions, Query Management and Announcements are enterprise-only meta-org pages.
      const notMeta =
        store.state.zoConfig.meta_org && (!isMetaOrg.value || config.isEnterprise === "false");
      if (
        (name === "license" ||
          name === "passwordPolicy" ||
          name === "supportSessions" ||
          name === "query_management" ||
          name === "announcementBanners" ||
          name === "announcementBannerEditor") &&
        notMeta
      ) {
        toGeneral();
        return;
      }
      // Nodes is meta-org-only but NOT enterprise-only: OSS clusters too, and the
      // node list API serves the _meta org in every edition.
      if (name === "nodes" && store.state.zoConfig.meta_org && !isMetaOrg.value) {
        toGeneral();
        return;
      }
      // Synthetics locations is meta-org-only but NOT enterprise-only: synthetics
      // ships in OSS, and the public location registry is the one venue an OSS
      // deployment has — there is no agent-served pool to fall back on. It follows
      // the same backend flag the rest of synthetics does.
      const syntheticsBlocked =
        (store.state.zoConfig.meta_org && !isMetaOrg.value) ||
        menuState(
          store.state.zoConfig?.features,
          "synthetics",
          store.state.zoConfig?.synthetics_enabled !== false,
        ) === "hidden";
      if (name === "syntheticsLocations" && syntheticsBlocked) {
        toGeneral();
        return;
      }
      if (name === "orgDomainMapping" && config.isCloud !== "true") {
        toGeneral();
        return;
      }
      // A cold load has no org config yet; redirecting then would bounce a valid deep link.
      const slackConfigLoaded = typeof store.state.zoConfig?.slack_enabled === "boolean";
      if (name === "slack" && slackConfigLoaded && !slackVisible.value) {
        toGeneral();
      }
    };

    onBeforeMount(handleSettingsRouting);
    onActivated(handleSettingsRouting);
    onUpdated(handleSettingsRouting);

    // Order the section groups appear in (hub + switcher).
    const settingsGroupOrder = [
      "General",
      "Access & Security",
      "Destinations",
      "Integrations",
      "Assistant",
      "Data",
      "Operations",
      "Synthetics",
      "Account",
    ];

    // Every section, with its group + a one-line description for the hub cards.
    // Feature-flag visibility stays declarative here (one array, not per-tab v-ifs).
    const settingsItems = computed<SectionHubItem[]>(() => {
      const org = store.state.selectedOrganization?.identifier;
      const access = settingsSectionAccess({
        zoConfig: store.state.zoConfig,
        isEnterprise: config.isEnterprise == "true",
        isCloud: config.isCloud == "true",
        isMeta: isMetaOrg.value,
        isOrgAdmin: isOrgAdmin(store.state),
        orgStorageEnabled:
          store.state.organizationData?.organizationSettings?.org_storage_enabled === true,
      });

      const items: (SectionHubItem & { group: string })[] = [
        {
          key: "general",
          label: t("settings.generalLabel"),
          description: t("settings.generalDesc"),
          icon: "settings",
          to: `/settings/general?org_identifier=${org}`,
          dataTest: "general-settings-tab",
          group: "General",
        },
        {
          key: "organization",
          label: t("settings.orgLabel"),
          description: t("settings.orgDesc"),
          icon: "business",
          to: `/settings/organization?org_identifier=${org}`,
          dataTest: "organization-settings-tab",
          group: "General",
        },
        {
          key: "cipher-keys",
          ...access["cipher-keys"],
          label: t("settings.cipherKeys"),
          description: t("settings.cipherKeysDesc"),
          icon: "key",
          to: { name: "cipherKeys", query: { org_identifier: org } },
          dataTest: "management-cipher-key-tab",
          group: "Access & Security",
        },
        {
          key: "secrets",
          ...access.secrets,
          label: isMetaOrg.value ? t("secrets.platform.title") : t("secrets.title"),
          description: isMetaOrg.value ? t("secrets.platform.navDesc") : t("secrets.navDesc"),
          icon: "lock",
          to: { name: "secrets", query: { org_identifier: org } },
          dataTest: "management-secrets-tab",
          group: "Access & Security",
        },
        {
          key: "regex_patterns",
          ...access.regex_patterns,
          label: t("regex_patterns.title"),
          description: t("settings.regexPatternsDesc"),
          icon: "pattern",
          to: { name: "regexPatterns", query: { org_identifier: org } },
          dataTest: "regex-patterns-tab",
          group: "Access & Security",
        },
        {
          key: "domain_management",
          ...access.domain_management,
          label: t("settings.ssoDomainRestrictions"),
          description: t("settings.domainManagementDesc"),
          icon: "dns",
          to: { name: "domainManagement", query: { org_identifier: org } },
          dataTest: "domain-management-tab",
          group: "Access & Security",
        },
        {
          key: "org_domain_mapping",
          ...access.org_domain_mapping,
          label: t("settings.orgDomainMapping.tabLabel"),
          description: t("settings.orgDomainMapping.tabDesc"),
          icon: "domain",
          to: { name: "orgDomainMapping", query: { org_identifier: org } },
          dataTest: "org-domain-mapping-tab",
          group: "Access & Security",
        },
        {
          key: "announcements",
          ...access.announcements,
          label: t("announcements.settings.label"),
          description: t("announcements.settings.description"),
          icon: "campaign",
          to: { name: "announcementBanners", query: { org_identifier: org } },
          dataTest: "announcement-banners-tab",
          group: "General",
        },
        {
          key: "password_policy",
          ...access.password_policy,
          label: t("settings.passwordPolicy"),
          description: t("settings.passwordPolicyDesc"),
          icon: "lock",
          to: { name: "passwordPolicy", query: { org_identifier: org } },
          dataTest: "password-policy-tab",
          group: "Access & Security",
        },
        {
          key: "support_sessions",
          ...access.support_sessions,
          label: t("supportSessions.title"),
          description: t("supportSessions.navDesc"),
          icon: "shield",
          to: { name: "supportSessions", query: { org_identifier: org } },
          dataTest: "support-sessions-tab",
          group: "Access & Security",
        },
        // Notification Destinations and Templates are alerting configuration and
        // now live under Reliability (/alert-destinations, /alert-templates).
        // Pipeline Destinations stays here — it belongs to pipelines, not
        // alerting — so the group is just "Destinations" now.
        {
          key: "pipeline_destinations",
          ...access.pipeline_destinations,
          label: t("pipeline_destinations.header"),
          description: t("settings.pipelineDestinationsDesc"),
          icon: "person-pin-circle",
          to: { name: "pipelineDestinations", query: { org_identifier: org } },
          dataTest: "pipeline-destinations-tab",
          group: "Destinations",
        },
        {
          key: "telephony",
          ...access.telephony,
          label: t("telephony.title"),
          description: t("telephony.subtitle"),
          icon: "call",
          to: { name: "telephonySettings", query: { org_identifier: org } },
          dataTest: "telephony-settings-tab",
          group: "Destinations",
        },
        {
          key: "slack",
          ...access.slack,
          label: t("settings.slackApp"),
          icon: "slack",
          to: { name: "slack", query: { org_identifier: org } },
          dataTest: "slack-settings-tab",
          description: t("settings.slackAppDesc"),
          group: "Integrations",
        },
        {
          key: "storageSettings",
          ...access.storageSettings,
          label: t("storage_settings.tabLabel"),
          description: t("settings.storageSettingsDesc"),
          icon: "cloud",
          to: { name: "storageSettings", query: { org_identifier: org } },
          dataTest: "storage-settings-tab",
          group: "Data",
        },
        {
          key: "correlation_settings",
          ...access.correlation_settings,
          label: t("settings.correlationSettings"),
          description: t("settings.correlationSettingsDesc"),
          icon: "group-work",
          to: { name: "correlationSettings", query: { org_identifier: org } },
          dataTest: "correlation-settings-tab",
          group: "Data",
        },
        {
          key: "queryManagement",
          ...access.queryManagement,
          label: t("settings.queryManagement"),
          description: t("settings.queryManagementDesc"),
          icon: "query-stats",
          to: `/settings/query_management?org_identifier=${org}`,
          dataTest: "query-management-tab",
          group: "Operations",
        },
        {
          key: "nodes",
          ...access.nodes,
          label: t("settings.nodes"),
          description: t("settings.nodesDesc"),
          icon: "hub",
          to: { name: "nodes", query: { org_identifier: org } },
          dataTest: "nodes-tab",
          group: "Operations",
        },
        {
          key: "synthetics_locations",
          ...access.synthetics_locations,
          label: t("synthetics.locations.title"),
          description: t("synthetics.locations.description"),
          icon: "location-on",
          to: { name: "syntheticsLocations", query: { org_identifier: org } },
          dataTest: "synthetics-locations-tab",
          group: "Synthetics",
        },
        {
          key: "license",
          ...access.license,
          label: t("settings.license"),
          description: t("settings.licenseDesc"),
          icon: "card-membership",
          to: { name: "license", query: { org_identifier: org } },
          dataTest: "license-tab",
          group: "Account",
        },
        {
          key: "organization_management",
          ...access.organization_management,
          label: t("settings.organizationManagement"),
          description: t("settings.organizationManagementDesc"),
          icon: "lan",
          to: { name: "orgnizationManagement", query: { org_identifier: org } },
          dataTest: "organization-management-tab",
          group: "Account",
        },
        {
          key: "ai_toolsets",
          ...access.ai_toolsets,
          label: t("aiToolset.header"),
          description: t("settings.aiToolsetsDesc"),
          icon: "build",
          to: { name: "aiToolsets", query: { org_identifier: org } },
          dataTest: "ai-toolsets-tab",
          group: "Assistant",
        },
        {
          key: "ai_memory",
          ...access.ai_memory,
          label: t("aiMemory.header"),
          description: t("aiMemory.subtitle"),
          icon: "psychology",
          to: { name: "aiMemory", query: { org_identifier: org } },
          dataTest: "ai-memory-tab",
          group: "Assistant",
        },
        {
          key: "user_management",
          ...access.user_management,
          label: t("settings.userManagement"),
          description: t("settings.userManagementDesc"),
          icon: "manage-accounts",
          to: { name: "userManagement", query: { org_identifier: org } },
          dataTest: "user-management-tab",
          group: "Account",
        },
      ];
      return items;
    });

    // The active section's metadata (label + description) — drives the shell-owned
    // full-width header for constrained form sections.
    const activeSectionItem = computed(() =>
      settingsItems.value.find((i) => i.key === activeSection.value),
    );

    // The header describes the page for this organization; the rail keeps its shorter description.
    const pageSubtitles = computed<Record<string, string>>(() => {
      const selected = store.state.selectedOrganization;
      const org = selected?.identifier
        ? orgDisplayName(selected.identifier, selected, store.state.organizations)
        : "";
      return {
        general: t("settings.generalSubtitle", { org }),
        organization: t("settings.orgSubtitle", { org }),
        password_policy: t("settings.passwordPolicySubtitle"),
      };
    });

    // Bucket the sections into ordered groups for SectionHub / the breadcrumb switcher.
    const sectionGroups = computed<SectionHubGroup[]>(() => {
      const buckets = new Map<string, SectionHubItem[]>();
      for (const item of settingsItems.value) {
        const g = (item as any).group ?? "";
        if (!buckets.has(g)) buckets.set(g, []);
        buckets.get(g)!.push(item);
      }
      const rank = (label: string) => {
        const i = settingsGroupOrder.indexOf(label);
        return i === -1 ? Number.MAX_SAFE_INTEGER : i;
      };
      // Internal group keys stay English (used for bucketing + rank); only the
      // displayed label is translated so sorting/ranking is unaffected.
      const groupLabels: Record<string, I18nText> = {
        General: t("settings.groupGeneral"),
        "Access & Security": t("settings.groupAccessSecurity"),
        Destinations: t("settings.groupDestinations"),
        Integrations: t("settings.groupIntegrations"),
        Assistant: t("settings.groupAssistant"),
        Data: t("settings.groupData"),
        Operations: t("settings.groupOperations"),
        Synthetics: t("settings.groupSynthetics"),
        Account: t("settings.groupAccount"),
      };
      return [...buckets.keys()]
        .sort((a, b) => rank(a) - rank(b))
        .map((label) => ({ label: groupLabels[label] ?? raw(label), items: buckets.get(label)! }));
    });

    return {
      raw,
      t,
      store,
      router,
      config,
      settingsTab,
      isMetaOrg,
      activeSection,
      isConstrainedSection,
      SAVE_BAR_SLOT_ID,
      PAGE_ACTIONS_SLOT_ID,
      HEADER_ACTION_SECTIONS,
      activeSectionItem,
      pageSubtitles,
      sectionGroups,
      handleSettingsRouting,
    };
  },
});
</script>
