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
    :title="t('enterpriseFeature.featuresPageTitle')"
    icon="workspace-premium"
    data-test="enterprise-features-page"
  >
    <div class="flex flex-col gap-8 pt-6 pb-4">
      <div
        data-test="enterprise-features-banner"
        class="rounded-surface flex flex-wrap items-center justify-between gap-4 bg-[linear-gradient(135deg,var(--color-theme-accent)_0%,color-mix(in_srgb,var(--color-theme-accent)_85%,black_15%)_100%)] px-8 py-6 text-white"
      >
        <div class="flex flex-col gap-1">
          <div class="text-2xl font-bold">{{ dialogConfig.heroTitle }}</div>
          <div class="text-sm italic opacity-90">{{ dialogConfig.offerText }}</div>
        </div>
        <div class="flex flex-wrap items-center gap-4">
          <div
            v-if="!isLoadingLicense"
            class="rounded-default bg-success-500 px-4 py-2 text-base font-bold text-white"
          >
            {{ dialogConfig.badgeText }}
          </div>
          <OButton
            v-if="dialogConfig.showPrimaryButton && canUseOfferActions"
            variant="on-dark-primary"
            size="cta"
            data-test="enterprise-features-primary-btn"
            class="text-theme-accent! bg-white!"
            @click="trackCta('primary', handlePrimaryButtonClick)"
          >
            {{ dialogConfig.primaryButtonText }}
            <template v-if="dialogConfig.primaryButtonIcon" #icon-right>
              <OIcon :name="dialogConfig.primaryButtonIcon" size="sm" />
            </template>
          </OButton>
          <OButton
            v-if="dialogConfig.showContactSales && canUseOfferActions"
            variant="on-dark-ghost"
            size="cta"
            data-test="enterprise-features-contact-btn"
            @click="trackCta('contact_sales', contactSales)"
          >
            {{ t("about.enterprise_offer.buttons.contact_sales") }}
          </OButton>
          <OButton
            v-else
            variant="on-dark-ghost"
            size="cta"
            data-test="enterprise-features-learn-more-btn"
            @click="trackCta('learn_more', openDocsLink)"
          >
            {{ t("about.enterprise_offer.buttons.learn_more") }}
          </OButton>
        </div>
      </div>

      <OBanner
        v-if="fromKey && fromName"
        variant="info"
        inline-actions
        data-test="enterprise-features-from-strip"
      >
        <span>{{ t("enterpriseFeature.catalog.fromStrip", { feature: fromName }) }}</span>
        <template #actions>
          <OButton
            variant="link"
            data-test="enterprise-features-from-back"
            @click="openFeature(fromKey)"
          >
            {{ t("enterpriseFeature.catalog.backToFeature", { feature: fromName }) }}
          </OButton>
        </template>
      </OBanner>

      <div class="flex flex-wrap items-end justify-between gap-4">
        <div class="flex flex-col gap-1">
          <div data-test="enterprise-features-title" class="text-text-heading text-xl font-bold">
            {{ dialogConfig.featuresTitle }}
          </div>
          <div class="text-text-secondary text-sm italic">
            {{ dialogConfig.featuresSubtitle }}
          </div>
        </div>
        <div class="text-text-secondary flex items-center gap-4 text-xs italic">
          <span class="flex items-center gap-2">
            <OTag type="featureFlag" value="beta" />
            {{ t("enterpriseFeature.legendBeta") }}
          </span>
          <span class="flex items-center gap-2">
            <OTag type="featureFlag" value="ha" />
            {{ t("enterpriseFeature.legendHa") }}
          </span>
        </div>
      </div>

      <OEmptyState
        v-if="!enterpriseFeatures.length"
        size="hero"
        icon="workspace-premium"
        :title="t('enterpriseFeature.catalog.allIncludedTitle')"
        :description="t('enterpriseFeature.catalog.allIncludedDescription')"
        data-test="enterprise-features-empty"
      />

      <div
        v-else
        data-test="enterprise-features-columns"
        class="grid grid-cols-1 gap-x-6 gap-y-8 md:grid-cols-2 xl:grid-cols-4"
      >
        <section v-for="column in columns" :key="column.category" class="flex flex-col gap-2">
          <div
            class="border-border-default text-text-secondary border-b px-4 pb-3 text-sm font-semibold tracking-wider uppercase"
          >
            {{ t(`enterpriseFeature.category.${column.category}`) }}
          </div>
          <div
            v-for="feature in column.features"
            :key="feature.key"
            :ref="(el) => registerCard(feature.key, el as HTMLElement | null)"
          >
            <OButton
              variant="row"
              block
              class="rounded-default! h-auto! items-start! justify-start! border px-3! py-3! whitespace-normal!"
              :class="feature.key === fromKey ? 'border-accent bg-accent/10' : 'border-transparent'"
              :data-test="`enterprise-features-item-${feature.key}`"
              @click="openFeature(feature.key)"
            >
              <div
                class="rounded-default bg-theme-accent/10 text-theme-accent flex h-9 w-9 shrink-0 items-center justify-center"
              >
                <OIcon :name="feature.icon" size="sm" />
              </div>
              <div class="min-w-0 flex-1 text-start">
                <div
                  class="text-text-heading flex flex-wrap items-center gap-1.5 text-base leading-tight font-semibold"
                >
                  {{ feature.name }}
                  <OIcon
                    v-if="!feature.locked && feature.docsUrl"
                    name="open-in-new"
                    size="xs"
                    class="opacity-60"
                    :data-test="`enterprise-features-external-link-${feature.key}`"
                  />
                  <OTag v-if="feature.beta" type="featureFlag" value="beta" />
                  <span v-if="feature.requiresHA" class="inline-flex">
                    <OTag type="featureFlag" value="ha" />
                    <OTooltip
                      side="top"
                      align="center"
                      :sideOffset="8"
                      :content="t('about.enterprise_offer.tooltip.high_availability_mode_only')"
                    />
                  </span>
                </div>
                <div class="text-text-secondary mt-1 text-sm font-normal">{{ feature.note }}</div>
                <div
                  v-if="feature.key === fromKey"
                  class="text-accent mt-1 text-xs font-medium"
                  data-test="enterprise-features-you-are-here"
                >
                  {{ t("enterpriseFeature.catalog.youAreHere") }}
                </div>
              </div>
            </OButton>
          </div>
        </section>
      </div>

      <div class="text-text-secondary text-sm italic">
        {{ t("enterpriseFeature.docsFooter") }}
        <OButton
          variant="link"
          data-test="enterprise-features-docs-link"
          @click="openFeatureLink(FEATURE_DOCS_BASE_URL)"
        >
          {{ t("enterpriseFeature.viewAllDocs") }}
        </OButton>
      </div>
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted } from "vue";
import { useRoute } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useI18nTyped } from "@/types/i18n";
import { useEnterpriseOfferContent } from "@/composables/useEnterpriseOfferContent";
import {
  FEATURE_CATEGORIES,
  FEATURE_DOCS_BASE_URL,
  getFeatureContent,
  isFeatureKey,
  type FeatureKey,
} from "@/utils/enterpriseFeatures";
import analytics from "@/services/product_analytics";

const { t } = useI18nTyped();
const route = useRoute();

const {
  dialogConfig,
  enterpriseFeatures,
  canUseOfferActions,
  isLoadingLicense,
  fetchLicenseData,
  openDocsLink,
  contactSales,
  openFeatureLink,
  openFeaturePage,
  handlePrimaryButtonClick,
} = useEnterpriseOfferContent();

const trackCta = (action: "primary" | "contact_sales" | "learn_more", run: () => void) => {
  analytics.track("enterprise_features_cta_clicked", { action });
  run();
};

const columns = computed(() =>
  FEATURE_CATEGORIES.map((category) => ({
    category,
    features: enterpriseFeatures.value.filter((f) => f.category === category),
  })).filter((column) => column.features.length),
);

// `from` names the feature page the visitor came from; a value that is not a listed feature is ignored.
const fromKey = computed<FeatureKey | undefined>(() => {
  const from = route.query.from;
  return typeof from === "string" &&
    isFeatureKey(from) &&
    enterpriseFeatures.value.some((feature) => feature.key === from)
    ? from
    : undefined;
});
const fromName = computed(() =>
  fromKey.value ? t(getFeatureContent(fromKey.value).labelKey) : "",
);

const cards = new Map<FeatureKey, HTMLElement>();
const registerCard = (key: FeatureKey, el: HTMLElement | null) => {
  if (el) cards.set(key, el);
  else cards.delete(key);
};

const openFeature = (key: FeatureKey) => openFeaturePage(key, "catalog");

onMounted(async () => {
  fetchLicenseData();
  if (!fromKey.value) return;
  await nextTick();
  cards.get(fromKey.value)?.scrollIntoView?.({ block: "center" });
});
</script>
