// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { ref, computed } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useTheme } from "@/composables/useTheme";
import { licenseQuery } from "@/services/license_server.queries";
import { queryClient } from "@/composables/query/queryClient";
import { raw, useI18nTyped } from "@/types/i18n";
import config from "@/aws-exports";
import { toast } from "@/lib/feedback/Toast/useToast";
import { effectiveLimitGb } from "@/utils/featureGate";
import { useAutobotAvailable } from "@/composables/useAutobotAvailable";
import { isOrgAdminUser } from "@/utils/orgAdmin";
import {
  buildFeatureGateContext,
  checkFeatureAccess,
  getFeatureContent,
  featureLockedLocation,
  offeredFeatureKeys,
  type FeatureCategory,
  type FeatureKey,
} from "@/utils/enterpriseFeatures";

export const ENTERPRISE_DOWNLOAD_URL = "https://o2.ws/download_resources";
export const ENTERPRISE_INSTALL_GUIDE_URL = "https://o2.ws/ent_install_guide";
export const ENTERPRISE_LICENSE_GUIDE_URL = "https://o2.ws/license_guide";
export const ENTERPRISE_CONTACT_URL = "https://o2.ws/contact_us";

// Core (non-gated) feature documentation short links
const CORE_FEATURE_LINK_BASE_URL = "https://o2.ws/";

const FEATURE_LINKS = {
  // Core Features
  logs_metrics_traces: "logs_metrics_traces",
  rum: "rum",
  alerts: "alerts",
  dashboards: "dashboards",
  reports: "reports",
  vrl_functions: "vrl_func",
  pipelines: "pipelines",
  high_availability: "high_avail",
  multitenancy: "multitenancy",
  dynamic_schema: "dynamic_schema",
  multilingual_gui: "multilang_gui",
};

export type EnterpriseFeatureCategory = FeatureCategory;

/**
 * Shared offer content (hero copy, license-aware badge/CTA, and the feature
 * grid data read from the gate registry) behind both `EnterpriseUpgradeDialog` (a modal) and the
 * `/enterprise-features` page a locked nav item now routes to — one catalog
 * instead of two forks drifting apart.
 *
 * `onBeforeNavigateAway` runs right before `navigateToLicense` pushes the
 * route — the dialog passes a callback that closes itself; the page has
 * nothing to close, so it's optional.
 */
export function useEnterpriseOfferContent(options?: { onBeforeNavigateAway?: () => void }) {
  const store = useStore();
  const router = useRouter();
  const { t } = useI18nTyped();
  const licenseData = ref<any>(null);
  const isLoadingLicense = ref(false);

  const { isDark } = useTheme();
  const autobotAvailable = useAutobotAvailable();

  const fetchLicenseData = async () => {
    const isEnterprise = config.isEnterprise === "true";
    const isCloud = config.isCloud === "true";
    const hasLicense =
      store.state.zoConfig?.license_expiry && store.state.zoConfig.license_expiry !== 0;

    // Only fetch for Enterprise with license (not Cloud)
    if (isEnterprise && hasLicense && !isCloud) {
      isLoadingLicense.value = true;
      try {
        licenseData.value = await queryClient.fetchQuery(licenseQuery());
      } catch (error) {
        console.error("Failed to fetch license data:", error);
        // On error, set default values (0% usage, unlimited)
        licenseData.value = {
          license: {
            limits: {
              Ingestion: {
                typ: "Unlimited",
                value: 0,
              },
            },
          },
          ingestion_used: 0,
        };
      } finally {
        isLoadingLicense.value = false;
      }
    }
  };

  // Dialog/page configuration based on deployment type
  const dialogConfig = computed(() => {
    const isEnterprise = config.isEnterprise === "true";
    const isCloud = config.isCloud === "true";
    const hasLicense =
      store.state.zoConfig?.license_expiry && store.state.zoConfig.license_expiry !== 0;

    // Calculate ingestion quota limit for non-licensed enterprise
    // Use ingestion_quota (the limit), not ingestion_quota_used (the usage percentage)
    const ingestionQuota = store.state.zoConfig?.ingestion_quota ?? 50; // Use nullish coalescing to allow 0

    // Get usage percentage for circular indicator (this is already a percentage)
    const usagePercentage = store.state.zoConfig?.ingestion_quota_used ?? 0;

    // Cloud (check this first because Cloud has both isCloud=true and isEnterprise=true)
    if (isCloud) {
      return {
        heroTitle: t("about.enterprise_offer.cloud.hero_title"),
        offerText: t("about.enterprise_offer.cloud.offer_text"),
        badgeText: t("about.enterprise_offer.cloud.badge_text"),
        badgeIcon: "bolt",
        featuresTitle: t("about.enterprise_offer.cloud.features_title"),
        featuresSubtitle: t("about.enterprise_offer.cloud.features_subtitle"),
        primaryButtonText: t("about.enterprise_offer.cloud.primary_button_text"),
        primaryButtonIcon: "support-agent",
        showPrimaryButton: true,
        isCloudLayout: true,
      };
    }

    // Enterprise without license
    if (isEnterprise && !hasLicense) {
      return {
        heroTitle: t("about.enterprise_offer.enterprise_without_license.hero_title"),
        offerText: t("about.enterprise_offer.enterprise_without_license.offer_text"),
        badgeText: t("about.enterprise_offer.enterprise_without_license.badge_text", {
          quota: ingestionQuota,
        }),
        badgeIcon: "data_usage",
        showUsageIndicator: true,
        usagePercentage: usagePercentage,
        featuresTitle: t("about.enterprise_offer.enterprise_without_license.features_title"),
        featuresSubtitle: t("about.enterprise_offer.enterprise_without_license.features_subtitle"),
        primaryButtonText: t(
          "about.enterprise_offer.enterprise_without_license.primary_button_text",
        ),
        primaryButtonIcon: "key",
        showPrimaryButton: true,
        showLicenseNote: true, // Show note about license limits
        licenseNoteText: t("about.enterprise_offer.enterprise_without_license.license_note"),
      };
    }

    // Enterprise with license
    if (isEnterprise && hasLicense) {
      // Calculate ingestion usage from license data
      const ingestionLimit = effectiveLimitGb(licenseData.value ?? {}) ?? 0;
      const ingestionUsedPercentage = licenseData.value?.ingestion_used || 0;
      const badgeText =
        ingestionLimit > 0
          ? t("about.enterprise_offer.enterprise_with_license.badge_text_limited", {
              limit: ingestionLimit,
            })
          : t("about.enterprise_offer.enterprise_with_license.badge_text_unlimited");

      return {
        heroTitle: t("about.enterprise_offer.enterprise_with_license.hero_title"),
        offerText: t("about.enterprise_offer.enterprise_with_license.offer_text"),
        badgeText: badgeText,
        badgeIcon: "verified",
        showUsageIndicator: true,
        usagePercentage: ingestionUsedPercentage,
        featuresTitle: t("about.enterprise_offer.enterprise_with_license.features_title"),
        featuresSubtitle: t("about.enterprise_offer.enterprise_with_license.features_subtitle"),
        primaryButtonText: t("about.enterprise_offer.enterprise_with_license.primary_button_text"),
        primaryButtonIcon: "key",
        showPrimaryButton: true,
        showContactSales: true,
        isLicensed: true, // Flag to apply different badge styling
      };
    }

    // Open Source (both false) - Default fallback
    return {
      heroTitle: t("about.enterprise_offer.open_source.hero_title"),
      offerText: t("about.enterprise_offer.open_source.offer_text"),
      badgeText: t("about.enterprise_offer.open_source.badge_text"),
      badgeIcon: "card_giftcard",
      featuresTitle: t("about.enterprise_offer.open_source.features_title"),
      featuresSubtitle: t("about.enterprise_offer.open_source.features_subtitle"),
      primaryButtonText: t("about.enterprise_offer.open_source.primary_button_text"),
      primaryButtonIcon: "download",
      showPrimaryButton: true,
    };
  });

  // Core features list - available in all versions (for Cloud 3-column layout)
  const coreFeatures = [
    {
      name: t("about.enterprise_offer.core_features.logs_metrics_traces.name"),
      note: t("about.enterprise_offer.core_features.logs_metrics_traces.note"),
      icon: "storage",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.logs_metrics_traces,
    },
    {
      name: raw("RUM"),
      note: t("about.enterprise_offer.core_features.rum.note"),
      icon: "visibility",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.rum,
    },
    {
      name: t("about.enterprise_offer.core_features.alerts.name"),
      note: t("about.enterprise_offer.core_features.alerts.note"),
      icon: "notifications-active",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.alerts,
    },
    {
      name: t("about.enterprise_offer.core_features.dashboards.name"),
      note: t("about.enterprise_offer.core_features.dashboards.note"),
      icon: "dashboard",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.dashboards,
    },
    {
      name: t("about.enterprise_offer.core_features.reports.name"),
      note: t("about.enterprise_offer.core_features.reports.note"),
      icon: "description",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.reports,
    },
    {
      name: t("about.enterprise_offer.core_features.vrl_functions.name"),
      note: t("about.enterprise_offer.core_features.vrl_functions.note", {
        product: raw("Vector Remap Language"),
      }),
      icon: "functions",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.vrl_functions,
    },
    {
      name: t("about.enterprise_offer.core_features.pipelines.name"),
      note: t("about.enterprise_offer.core_features.pipelines.note"),
      icon: "account-tree",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.pipelines,
    },
    {
      name: t("about.enterprise_offer.core_features.high_availability.name"),
      note: t("about.enterprise_offer.core_features.high_availability.note"),
      icon: "cloud-done",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.high_availability,
    },
    {
      name: t("about.enterprise_offer.core_features.multitenancy.name"),
      note: t("about.enterprise_offer.core_features.multitenancy.note"),
      icon: "corporate-fare",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.multitenancy,
    },
    {
      name: t("about.enterprise_offer.core_features.dynamic_schema.name"),
      note: t("about.enterprise_offer.core_features.dynamic_schema.note"),
      icon: "schema",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.dynamic_schema,
    },
    {
      name: t("about.enterprise_offer.core_features.multilingual_gui.name"),
      note: t("about.enterprise_offer.core_features.multilingual_gui.note"),
      icon: "language",
      link: CORE_FEATURE_LINK_BASE_URL + FEATURE_LINKS.multilingual_gui,
    },
  ];

  // Every feature the edition offers, straight from the registry; `locked` tells the click target apart.
  const enterpriseFeatures = computed(() => {
    const context = buildFeatureGateContext(store.state.zoConfig);
    return offeredFeatureKeys(context).map((key: FeatureKey) => {
      const content = getFeatureContent(key);
      return {
        key,
        name: t(content.labelKey),
        note: t(content.pitchKey),
        icon: content.icon,
        requiresHA: content.chips.includes("ha"),
        beta: content.chips.includes("beta"),
        category: content.category,
        locked: !checkFeatureAccess(key, context).allowed,
        // A user who has the assistant opens it on Home, so the row shows no docs link.
        docsUrl: key === "aiAssistant" && autobotAvailable.value ? undefined : content.docsUrl,
      };
    });
  });

  // Mirrors the locked page: on open source only an admin can switch the install, so only they get the buttons.
  const canUseOfferActions = computed(() => {
    if (config.isEnterprise === "true" || config.isCloud === "true") return true;
    return isOrgAdminUser(store.state);
  });

  const openDownloadPage = () => {
    window.open(ENTERPRISE_DOWNLOAD_URL, "_blank");
  };

  const openDocsLink = () => {
    const isEnterprise = config.isEnterprise === "true";
    const isCloud = config.isCloud === "true";
    const hasLicense =
      store.state.zoConfig?.license_expiry && store.state.zoConfig.license_expiry !== 0;

    let docsUrl = "https://openobserve.ai/docs/";

    // Enterprise without license - redirect to license docs
    if (isEnterprise && !hasLicense) {
      docsUrl = ENTERPRISE_LICENSE_GUIDE_URL;
    }
    // Open Source or Cloud - redirect to enterprise edition installation guide
    else if (!isEnterprise || isCloud) {
      docsUrl = ENTERPRISE_INSTALL_GUIDE_URL;
    }

    window.open(docsUrl, "_blank");
  };

  const contactSales = () => {
    window.open(ENTERPRISE_CONTACT_URL, "_blank");
  };

  const openFeatureLink = (url: string) => {
    window.open(url, "_blank");
  };

  // A feature this build already allows opens its docs when it has any; every other row opens its in-product page.
  const openFeaturePage = (key: FeatureKey, source: "dialog" | "catalog" = "dialog") => {
    if (key === "aiAssistant" && autobotAvailable.value) {
      options?.onBeforeNavigateAway?.();
      Promise.resolve(
        router.push({
          name: "home",
          query: { org_identifier: store.state.selectedOrganization?.identifier, home_tab: "ai" },
        }),
      ).catch(() => {});
      return;
    }
    const feature = enterpriseFeatures.value.find((f) => f.key === key);
    if (feature && !feature.locked && feature.docsUrl) {
      window.open(feature.docsUrl, "_blank");
      return;
    }
    options?.onBeforeNavigateAway?.();
    Promise.resolve(
      router.push(featureLockedLocation(key, router.currentRoute.value, source)),
    ).catch(() => {});
  };

  const navigateToLicense = () => {
    // Get meta org identifier; "_meta" fallback covers the window before the
    // authenticated full config (which carries meta_org) has loaded.
    const metaOrgIdentifier = store.state.zoConfig.meta_org || "_meta";

    // Find the meta org from the organizations list
    const metaOrg = store.state.organizations?.find(
      (org: any) => org.identifier === metaOrgIdentifier,
    );

    if (metaOrg) {
      // Create the org option object so that it will be used to switch to meta org
      const metaOrgOption = {
        label: metaOrg.name,
        id: metaOrg.id,
        identifier: metaOrg.identifier,
        user_email: store.state.userInfo.email,
        ingest_threshold: metaOrg.ingest_threshold,
        search_threshold: metaOrg.search_threshold,
      };

      // Set the selected organization using dispatch
      store.dispatch("setSelectedOrganization", metaOrgOption);

      options?.onBeforeNavigateAway?.();

      // Navigate to license page with the meta org identifier
      router.push({
        name: "license",
        query: { org_identifier: metaOrgIdentifier },
      });
    } else {
      // Show error notification when user doesn't have access to meta org
      toast({
        message: t("about.enterprise_offer.error_messages.not_authorized_manage_license"),
        variant: "error",
      });
    }
  };

  const handlePrimaryButtonClick = () => {
    const isEnterprise = config.isEnterprise === "true";
    const isCloud = config.isCloud === "true";
    const hasLicense =
      store.state.zoConfig?.license_expiry && store.state.zoConfig.license_expiry !== 0;

    if (isCloud) {
      contactSales();
    }
    // Enterprise with license - navigate to license page
    else if (isEnterprise && hasLicense) {
      navigateToLicense();
    }
    // Enterprise without license - navigate to license page
    else if (isEnterprise && !hasLicense) {
      navigateToLicense();
    }
    // Open Source - open download page
    else {
      openDownloadPage();
    }
  };

  return {
    dialogConfig,
    coreFeatures,
    enterpriseFeatures,
    canUseOfferActions,
    isDark,
    licenseData,
    isLoadingLicense,
    fetchLicenseData,
    openDownloadPage,
    openDocsLink,
    contactSales,
    openFeatureLink,
    openFeaturePage,
    navigateToLicense,
    handlePrimaryButtonClick,
  };
}
