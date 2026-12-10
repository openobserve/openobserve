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
  <div
    class="bg-surface-base flex flex-1 flex-col overflow-hidden"
    :class="[{ 'max-w-full': isCloudLayout }]"
  >
    <div
      class="bg-surface-base border-border-default sticky top-0 z-10 border-b px-8 pt-4 pb-3 text-center"
    >
      <div
        data-test="enterprise-upgrade-features-title"
        class="text-text-heading mb-1 text-lg font-bold [letter-spacing:-0.01875rem]"
      >
        {{ featuresTitle }}
      </div>
      <div class="text-text-secondary text-xs font-medium">
        {{ featuresSubtitle }}
      </div>
    </div>

    <div
      :data-test="
        isCloudLayout
          ? 'enterprise-upgrade-features-list-cloud'
          : 'enterprise-upgrade-features-list-standard'
      "
      class="grid flex-1 content-start gap-x-[0.875rem] gap-y-[0.4375rem] overflow-y-auto px-8 pt-2 pb-4"
      :class="isCloudLayout ? 'grid-cols-3' : 'grid-cols-2'"
    >
      <template v-if="isCloudLayout">
        <OButton
          v-for="feature in coreFeatures"
          :key="feature.name"
          variant="row"
          block
          :class="ROW_CLASS"
          data-test="enterprise-upgrade-feature-item"
          @click="feature.link && openFeatureLink(feature.link)"
        >
          <div
            class="rounded-default bg-theme-accent/10 text-theme-accent dark:bg-theme-accent/15 flex h-7.5 w-7.5 shrink-0 items-center justify-center"
          >
            <OIcon :name="feature.icon" size="sm" />
          </div>
          <div class="min-w-0 flex-1 text-start">
            <div
              class="text-compact text-text-heading mb-0.5 flex items-center gap-1.5 leading-[1.25] font-semibold"
            >
              {{ feature.name }}
              <OIcon
                v-if="feature.link"
                name="open-in-new"
                size="xs"
                class="ms-1 align-middle opacity-60"
              />
            </div>
            <div class="text-2xs text-text-secondary leading-[1.25] font-normal">
              {{ feature.note }}
            </div>
          </div>
        </OButton>
      </template>

      <OEmptyState
        v-if="!enterpriseFeatures.length"
        size="inline"
        icon="check-circle"
        class="col-span-full"
        :title="t('enterpriseFeature.catalog.allIncludedTitle')"
        :description="t('enterpriseFeature.catalog.allIncludedDescription')"
        data-test="enterprise-upgrade-features-empty"
      />
      <OButton
        v-for="feature in enterpriseFeatures"
        :key="feature.name"
        variant="row"
        block
        :class="ROW_CLASS"
        data-test="enterprise-upgrade-feature-item"
        @click="emit('open-feature', feature.key)"
      >
        <div
          class="rounded-default bg-theme-accent/10 text-theme-accent dark:bg-theme-accent/15 flex h-7.5 w-7.5 shrink-0 items-center justify-center"
        >
          <OIcon :name="feature.icon" size="sm" />
        </div>
        <div class="min-w-0 flex-1 text-start">
          <div
            data-test="enterprise-upgrade-feature-name"
            class="text-compact text-text-heading mb-0.5 flex items-center gap-1.5 leading-[1.25] font-semibold"
          >
            {{ feature.name }}
            <OIcon
              v-if="!feature.locked && feature.docsUrl"
              name="open-in-new"
              size="xs"
              class="ms-1 align-middle opacity-60"
              data-test="enterprise-upgrade-feature-external-link"
            />
            <OTag
              v-if="feature.beta"
              type="featureFlag"
              value="beta"
              data-test="enterprise-upgrade-feature-beta-badge"
            />
            <span v-if="feature.requiresHA" class="inline-flex">
              <OTag type="featureFlag" value="ha" data-test="enterprise-upgrade-feature-ha-badge" />
              <OTooltip
                side="top"
                align="center"
                :sideOffset="8"
                :content="t('about.enterprise_offer.tooltip.high_availability_mode_only')"
              />
            </span>
          </div>
          <div class="text-2xs text-text-secondary leading-[1.25] font-normal">
            {{ feature.note }}
          </div>
        </div>
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import type { FeatureKey } from "@/utils/enterpriseFeatures";

interface OfferFeature {
  name: string;
  note: string;
  icon: string;
  link?: string;
  requiresHA?: boolean;
  beta?: boolean;
}

interface GatedOfferFeature extends OfferFeature {
  key: FeatureKey;
  locked: boolean;
  docsUrl?: string;
}

defineProps<{
  isCloudLayout?: boolean;
  featuresTitle: I18nText;
  featuresSubtitle: I18nText;
  coreFeatures: OfferFeature[];
  enterpriseFeatures: GatedOfferFeature[];
}>();

const { t } = useI18nTyped();

const emit = defineEmits<{ "open-feature": [key: FeatureKey] }>();

const ROW_CLASS =
  "rounded-default! h-auto! items-start! justify-start! gap-2.5! border border-border-default px-3! py-2! whitespace-normal!";

const openFeatureLink = (url: string) => {
  window.open(url, "_blank");
};
</script>
