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
    v-if="featureKey && content && isLocked"
    :title="featureName"
    :icon="content.icon"
    scroll
    pad-y
    data-test="enterprise-feature-locked"
  >
    <template #title-trail>
      <span class="flex items-center gap-2" data-test="enterprise-feature-locked-chips">
        <OTag
          v-for="chip in content.chips"
          :key="chip"
          :variant="LOCKED_CHIP_VARIANTS[chip]"
          :label="t(`enterpriseFeature.chip.${chip}`)"
          size="sm"
          :data-test="`enterprise-feature-locked-chip-${chip}`"
        />
      </span>
    </template>

    <div class="flex w-full max-w-screen-2xl flex-col gap-10">
      <div
        class="grid grid-cols-1 gap-8"
        :class="
          content.illustration
            ? 'lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]'
            : 'lg:grid-cols-[minmax(0,1fr)_26rem]'
        "
      >
        <div class="flex min-w-0 flex-col gap-6">
          <div v-if="access.ctaRelevant" class="flex">
            <OTag
              variant="warning-soft"
              size="md"
              icon="lock"
              :label="t('enterpriseFeature.lockedPage.notIncluded')"
              data-test="enterprise-feature-locked-not-included"
            />
          </div>

          <h2
            class="text-text-heading text-2xl leading-tight font-bold"
            data-test="enterprise-feature-locked-headline"
          >
            {{ pitch }}
          </h2>

          <p
            v-if="!access.ctaRelevant"
            class="text-text-secondary text-sm"
            data-test="enterprise-feature-locked-message"
          >
            {{ access.message }}
          </p>

          <ul class="flex flex-col gap-3" data-test="enterprise-feature-locked-benefits">
            <li
              v-for="(benefit, index) in content.benefitKeys"
              :key="benefit"
              class="flex items-start gap-3"
              data-test="enterprise-feature-locked-benefit"
            >
              <span
                class="bg-accent/10 text-accent rounded-default inline-flex h-7 w-7 shrink-0 items-center justify-center"
                :data-test="`enterprise-feature-locked-benefit-icon-${content.benefitIcons[index]}`"
              >
                <OIcon :name="content.benefitIcons[index]" size="sm" />
              </span>
              <span class="text-text-body pt-1 text-sm">{{ t(benefit) }}</span>
            </li>
          </ul>

          <div v-if="content.docsUrl">
            <OButton variant="outline" data-test="enterprise-feature-locked-docs" @click="openDocs">
              {{ t("enterpriseFeature.lockedPage.docsLink", { feature: featureName }) }}
            </OButton>
          </div>
        </div>

        <aside class="min-w-0">
          <FeaturePreviewCard :feature-key="featureKey" @blog="openBlog" />
        </aside>
      </div>

      <section
        v-if="showDownload"
        class="bg-accent/5 border-accent/15 rounded-surface grid grid-cols-1 gap-8 border p-6 lg:grid-cols-[minmax(0,1fr)_26rem] lg:p-8"
        data-test="enterprise-feature-locked-switch"
      >
        <div class="flex min-w-0 flex-col gap-6">
          <div class="flex flex-col gap-2">
            <h3 class="text-text-heading text-2xl font-bold">
              {{ t("enterpriseFeature.lockedPage.stepsTitle") }}
            </h3>
            <p class="text-text-secondary text-sm italic">
              {{ t("enterpriseFeature.lockedPage.stepsIntro") }}
            </p>
          </div>

          <ul class="flex flex-col gap-5">
            <li
              v-for="benefit in switchBenefits"
              :key="benefit.id"
              class="flex items-start gap-4"
              data-test="enterprise-feature-locked-switch-benefit"
            >
              <span
                class="bg-surface-base border-border-default text-accent rounded-default inline-flex h-10 w-10 shrink-0 items-center justify-center border"
              >
                <OIcon :name="benefit.icon" size="sm" />
              </span>
              <div class="flex min-w-0 flex-col gap-0.5">
                <span class="text-text-heading text-base font-semibold">{{ benefit.title }}</span>
                <span class="text-text-secondary text-sm italic">{{ benefit.body }}</span>
              </div>
            </li>
          </ul>

          <div
            v-if="siblings.length"
            class="flex flex-col gap-3"
            data-test="enterprise-feature-locked-also-in"
          >
            <span class="text-text-secondary text-xs font-semibold tracking-wider uppercase">
              {{ t("enterpriseFeature.lockedPage.alsoUnlocked") }}
            </span>
            <div class="flex flex-wrap items-center gap-2">
              <OButton
                v-for="sibling in siblings"
                :key="sibling.key"
                variant="outline"
                class="bg-surface-base! rounded-full!"
                :data-test="`enterprise-feature-locked-sibling-${sibling.key}`"
                @click="openSibling(sibling.key)"
              >
                {{ sibling.name }}
              </OButton>
              <OButton
                variant="link"
                data-test="enterprise-feature-locked-see-all"
                @click="openCatalog"
              >
                {{ t("enterpriseFeature.lockedPage.seeAll") }}
              </OButton>
            </div>
          </div>
        </div>

        <OCard
          variant="outlined"
          class="bg-surface-base! rounded-surface self-start shadow-sm"
          data-test="enterprise-feature-locked-quick-actions"
        >
          <OCardSection role="body" class="flex flex-col gap-5 p-6">
            <span
              class="text-text-secondary text-xs font-semibold tracking-wider uppercase"
              data-test="enterprise-feature-locked-steps"
            >
              {{ t("enterpriseFeature.lockedPage.stepsLabel") }}
            </span>
            <ol class="flex flex-col">
              <li
                v-for="(step, index) in steps"
                :key="step.number"
                class="flex gap-4"
                data-test="enterprise-feature-locked-step"
              >
                <div class="flex flex-col items-center">
                  <span
                    class="bg-accent text-text-inverse inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold"
                  >
                    <span class="sr-only">
                      {{ t("enterpriseFeature.lockedPage.stepLabel", { number: step.number }) }}
                    </span>
                    <span aria-hidden="true">{{ step.number }}</span>
                  </span>
                  <span
                    v-if="index < steps.length - 1"
                    class="bg-border-default w-px grow"
                    aria-hidden="true"
                  />
                </div>
                <div class="flex min-w-0 flex-col items-start gap-1 pt-1 pb-5">
                  <span class="text-text-body text-base italic">{{ step.text }}</span>
                  <OButton
                    v-if="index === 1"
                    variant="link"
                    data-test="enterprise-feature-locked-install-guide"
                    @click="openInstallGuide"
                  >
                    {{ t("enterpriseFeature.lockedPage.installGuide") }}
                  </OButton>
                </div>
              </li>
            </ol>
            <OButton
              variant="primary"
              size="cta"
              block
              data-test="enterprise-feature-locked-download"
              @click="download"
            >
              <template #icon-left><OIcon name="download" size="sm" /></template>
              {{ t("enterpriseFeature.lockedPage.downloadEnterprise") }}
            </OButton>
            <div
              class="text-text-secondary flex flex-wrap items-baseline justify-center gap-x-1.5 text-sm"
              data-test="enterprise-feature-locked-free-tier"
            >
              <span class="text-text-heading font-bold">
                {{ t("enterpriseFeature.lockedPage.freePrice") }}
              </span>
              <span class="italic">{{ t("enterpriseFeature.lockedPage.freeLimit") }}</span>
              <span aria-hidden="true">·</span>
              <OButton
                variant="link"
                data-test="enterprise-feature-locked-pricing"
                @click="openPricing"
              >
                {{ t("enterpriseFeature.lockedPage.pricing") }}
              </OButton>
            </div>
          </OCardSection>
        </OCard>
      </section>

      <section v-else class="flex flex-col gap-4" data-test="enterprise-feature-locked-switch">
        <OCard
          v-if="showEditionCta"
          variant="outlined"
          class="rounded-surface"
          data-test="enterprise-feature-locked-edition-cta"
        >
          <OCardSection role="body" class="flex flex-col gap-3">
            <p class="text-text-body text-sm">{{ editionConfig.offerText }}</p>
            <div class="flex flex-wrap items-center gap-3">
              <OButton
                v-if="editionConfig.showPrimaryButton"
                variant="primary"
                data-test="enterprise-feature-locked-edition-primary"
                @click="handlePrimaryButtonClick"
              >
                {{ editionConfig.primaryButtonText }}
              </OButton>
              <OButton
                v-if="editionConfig.showContactSales"
                variant="outline"
                data-test="enterprise-feature-locked-edition-contact"
                @click="contactSales"
              >
                {{ t("about.enterprise_offer.buttons.contact_sales") }}
              </OButton>
            </div>
          </OCardSection>
        </OCard>

        <OCard
          v-else-if="access.ctaRelevant && !isAdmin"
          variant="outlined"
          class="rounded-surface"
          data-test="enterprise-feature-locked-ask-admin"
        >
          <OCardSection role="body" class="flex flex-col gap-3">
            <h3 class="text-text-heading text-base font-semibold">
              {{ t("enterpriseFeature.lockedPage.askAdminTitle") }}
            </h3>
            <p class="text-text-secondary text-sm">
              {{ t("enterpriseFeature.lockedPage.askAdminBody") }}
            </p>
            <div>
              <OButton
                variant="outline"
                data-test="enterprise-feature-locked-copy-link"
                @click="copyLink"
              >
                {{ t("enterpriseFeature.lockedPage.copyLink") }}
              </OButton>
            </div>
          </OCardSection>
        </OCard>

        <div
          class="flex flex-wrap items-center gap-x-4 gap-y-1"
          data-test="enterprise-feature-locked-quick-actions"
        >
          <OButton
            v-if="access.ctaRelevant"
            variant="link"
            data-test="enterprise-feature-locked-pricing"
            @click="openPricing"
          >
            {{ t("enterpriseFeature.lockedPage.pricing") }}
          </OButton>
          <OButton
            variant="link"
            data-test="enterprise-feature-locked-see-all"
            @click="openCatalog"
          >
            {{ t("enterpriseFeature.lockedPage.seeAll") }}
          </OButton>
        </div>
      </section>
    </div>
  </OPageLayout>

  <OPageLayout
    v-else-if="featureKey"
    :title="t('enterpriseFeature.lockedTitle')"
    icon="lock"
    constrained
    content-align="start"
    data-test="enterprise-feature-locked"
  >
    <OEmptyState size="hero" icon="lock" :title="featureName" :description="pitch">
      <template #actions>
        <p class="text-text-secondary text-sm" data-test="enterprise-feature-locked-not-active">
          {{ t("enterpriseFeature.lockedPage.notActive") }}
        </p>
        <OButton
          v-if="isAdmin"
          variant="outline"
          data-test="enterprise-feature-locked-edition-contact"
          @click="contactSales"
        >
          {{ t("about.enterprise_offer.buttons.contact_sales") }}
        </OButton>
        <OButton
          variant="outline"
          data-test="enterprise-feature-locked-see-all"
          @click="openCatalog"
        >
          {{ t("enterpriseFeature.lockedPage.seeAll") }}
        </OButton>
      </template>
    </OEmptyState>
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import FeaturePreviewCard from "@/components/enterpriseFeature/FeaturePreviewCard.vue";
import {
  LOCKED_CHIP_VARIANTS,
  useEnterpriseLockedActions,
} from "@/composables/useEnterpriseLockedActions";
import { useI18nTyped } from "@/types/i18n";

const { t } = useI18nTyped();
const locked = useEnterpriseLockedActions();
const {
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
} = locked;

const switchBenefits = computed(() =>
  (
    [
      { id: "free", icon: "payments" },
      { id: "data", icon: "compare-arrows" },
      { id: "private", icon: "lock" },
    ] as const
  ).map(({ id, icon }) => ({
    id,
    icon,
    title: t(`enterpriseFeature.lockedPage.switchBenefit.${id}.title`),
    body: t(`enterpriseFeature.lockedPage.switchBenefit.${id}.body`),
  })),
);
</script>
