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

import { computed, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import {
  ENTERPRISE_DOWNLOAD_URL,
  ENTERPRISE_INSTALL_GUIDE_URL,
  useEnterpriseOfferContent,
} from "@/composables/useEnterpriseOfferContent";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import { useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import { isOrgAdminUser } from "@/utils/orgAdmin";
import {
  ALL_FEATURE_KEYS,
  buildFeatureGateContext,
  checkFeatureAccess,
  featureDocsUrl,
  featureLockedLocation,
  getFeatureContent,
  getSiblingFeatureKeys,
  isFeatureKey,
  lockedFeatureKeys,
  type FeatureChip,
  type FeatureKey,
} from "@/utils/enterpriseFeatures";
import {
  parseLockedSource,
  trackLockedCtaClicked,
  trackLockedPageViewed,
  type LockedCta,
} from "@/utils/enterpriseLockedAnalytics";

const MAX_SIBLINGS = 6;

export const LOCKED_CHIP_VARIANTS: Record<FeatureChip, BadgeVariant> = {
  enterprise: "primary-soft",
  beta: "warning-soft",
  ha: "default-soft",
};

/** State and handlers the locked-feature page shares. */
export function useEnterpriseLockedActions() {
  const route = useRoute();
  const router = useRouter();
  const store = useStore();
  const { t } = useI18nTyped();
  const {
    dialogConfig: editionConfig,
    handlePrimaryButtonClick,
    contactSales,
  } = useEnterpriseOfferContent();

  const featureKey = computed<FeatureKey | undefined>(() => {
    const key = route.query.feature;
    return typeof key === "string" && isFeatureKey(key) ? key : undefined;
  });

  const gateContext = computed(() => buildFeatureGateContext(store.state.zoConfig));
  // Only read once `featureKey` is valid; the fallback key keeps the type non-optional.
  const access = computed(() =>
    checkFeatureAccess(featureKey.value ?? "enterprise", gateContext.value),
  );
  const isLocked = computed(() => !access.value.allowed);
  const content = computed(() =>
    featureKey.value ? getFeatureContent(featureKey.value) : undefined,
  );

  const featureName = computed(() => t(content.value!.labelKey));
  const pitch = computed(() => t(content.value!.pitchKey));

  const isOss = computed(() => !gateContext.value.isEnterprise && !gateContext.value.isCloud);

  const isAdmin = computed(() => isOrgAdminUser(store.state));

  const showDownload = computed(() => access.value.ctaRelevant && isOss.value && isAdmin.value);
  const showEditionCta = computed(() => access.value.ctaRelevant && !isOss.value && isAdmin.value);

  const steps = computed(() => [
    { number: 1, text: t("enterpriseFeature.lockedPage.stepDownload") },
    { number: 2, text: t("enterpriseFeature.lockedPage.stepRun") },
    {
      number: 3,
      text: t("enterpriseFeature.lockedPage.stepSignIn", { feature: featureName.value }),
    },
  ]);

  const siblings = computed(() => {
    if (!featureKey.value) return [];
    const offered = new Set(lockedFeatureKeys(gateContext.value));
    return getSiblingFeatureKeys(featureKey.value, ALL_FEATURE_KEYS.length)
      .filter((key) => offered.has(key))
      .slice(0, MAX_SIBLINGS)
      .map((key) => ({ key, name: t(getFeatureContent(key).labelKey) }));
  });

  const orgQuery = computed(() => ({ org_identifier: route.query.org_identifier }));

  watch(
    featureKey,
    (key) => {
      if (!key)
        router.replace({ name: "enterpriseFeatures", query: orgQuery.value }).catch(() => {});
    },
    { immediate: true },
  );

  // Watches the key and the lock, so moving to a sibling or a config that arrives late is counted once each.
  watch(
    [featureKey, isLocked],
    ([key, locked]) => {
      if (key && locked) {
        trackLockedPageViewed(key, parseLockedSource(route.query.source));
      }
    },
    { immediate: true },
  );

  function openExternal(url: string) {
    window.open(url, "_blank", "noopener");
  }

  function track(cta: LockedCta) {
    if (featureKey.value) trackLockedCtaClicked(featureKey.value, cta);
  }

  function download() {
    track("download");
    const params = `utm_source=oss_app&utm_content=${featureKey.value}`;
    openExternal(`${ENTERPRISE_DOWNLOAD_URL}?${params}`);
  }

  function openDocs() {
    if (!content.value?.docsUrl) return;
    track("docs");
    openExternal(content.value.docsUrl);
  }

  function openBlog() {
    if (!content.value?.blogUrl) return;
    track("blog");
    openExternal(content.value.blogUrl);
  }

  function openInstallGuide() {
    track("install_guide");
    openExternal(ENTERPRISE_INSTALL_GUIDE_URL);
  }

  function openPricing() {
    track("pricing");
    const url = featureDocsUrl("license");
    if (url) openExternal(url);
  }

  function openCatalog() {
    track("catalog");
    router
      .push({ name: "enterpriseFeatures", query: { ...orgQuery.value, from: featureKey.value } })
      .catch(() => {});
  }

  function openSibling(key: FeatureKey) {
    router.push(featureLockedLocation(key, route, "sibling")).catch(() => {});
  }

  function copyLink() {
    track("copy_link");
    const { href } = router.resolve({
      name: "enterpriseFeatureLocked",
      query: {
        feature: featureKey.value,
        org_identifier: route.query.org_identifier ?? store.state.selectedOrganization?.identifier,
      },
    });
    copyToClipboard(new URL(href, window.location.origin).toString(), t);
  }

  return {
    featureKey,
    access,
    isLocked,
    content,
    featureName,
    pitch,
    isAdmin,
    showDownload,
    showEditionCta,
    steps,
    siblings,
    editionConfig,
    handlePrimaryButtonClick,
    contactSales,
    download,
    openDocs,
    openBlog,
    openInstallGuide,
    openPricing,
    openCatalog,
    openSibling,
    copyLink,
  };
}
