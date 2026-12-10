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
  <div class="flex flex-col gap-3">
    <OCard variant="outlined" class="rounded-surface" data-test="enterprise-feature-preview">
      <OCardSection role="header" class="justify-between">
        <span class="text-text-secondary text-xs">{{
          t("enterpriseFeature.lockedPage.previewTitle")
        }}</span>
        <span class="text-text-secondary text-xs" data-test="enterprise-feature-preview-label">
          {{ captionLabel }}
        </span>
      </OCardSection>
      <OCardSection role="body">
        <component :is="featureIllustration.component" v-if="featureIllustration" />
        <img
          v-else-if="imageUrl && altKey"
          :src="imageUrl"
          :alt="t(altKey)"
          class="rounded-default border-border-default w-full border"
          data-test="enterprise-feature-preview-image"
        />
        <div
          v-else
          role="img"
          :aria-label="t(`enterpriseFeature.lockedPage.illustration.${category}`)"
          class="bg-surface-base rounded-default border-border-default h-44 w-full border p-4"
          data-test="enterprise-feature-preview-illustration"
        >
          <component :is="illustration" />
        </div>
      </OCardSection>
    </OCard>

    <div
      v-if="legend.length || blogUrl"
      class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2"
      data-test="enterprise-feature-preview-legend-row"
    >
      <ul
        v-if="legend.length"
        class="text-text-secondary flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
        :aria-label="t('enterpriseFeature.lockedPage.legendLabel')"
        data-test="enterprise-feature-preview-legend"
      >
        <li v-for="item in legend" :key="item.tone" class="flex items-center gap-1.5">
          <span
            class="h-2.5 w-2.5 rounded-full"
            :class="LEGEND_SWATCH_CLASS[item.tone]"
            aria-hidden="true"
          />
          {{ t(item.labelKey) }}
        </li>
      </ul>
      <OButton
        v-if="blogUrl"
        variant="link"
        class="ms-auto"
        data-test="enterprise-feature-preview-blog"
        @click="emit('blog')"
      >
        {{ t("enterpriseFeature.lockedPage.previewBlogLink") }}
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { CATEGORY_ILLUSTRATIONS, FEATURE_ILLUSTRATION_COMPONENTS } from "./illustrationMaps";
import { useI18nTyped } from "@/types/i18n";
import { useTheme } from "@/composables/useTheme";
import type { FeatureKey } from "@/utils/enterpriseFeatures";
import { getFeatureContent } from "@/utils/enterpriseFeatures";
import {
  FEATURE_ILLUSTRATIONS,
  featurePreviewAltKey,
  loadFeaturePreview,
  type FeatureLegendTone,
} from "@/utils/featurePreviews";

const props = defineProps<{ featureKey: FeatureKey }>();
const emit = defineEmits<{ blog: [] }>();

const { t } = useI18nTyped();
const { isDark } = useTheme();

const LEGEND_SWATCH_CLASS: Record<FeatureLegendTone, string> = {
  success: "bg-success-500",
  warning: "bg-warning-500",
  error: "bg-error-500",
  accent: "bg-accent",
  inferred: "border-border-default border border-dashed",
};

const content = computed(() => getFeatureContent(props.featureKey));
const category = computed(() => content.value.category);
const illustration = computed(() => CATEGORY_ILLUSTRATIONS[category.value]);
const blogUrl = computed(() => content.value.blogUrl);
const altKey = computed(() =>
  content.value.preview ? featurePreviewAltKey(content.value.preview) : undefined,
);

const featureIllustration = computed(() => {
  const id = content.value.illustration;
  return id
    ? { component: FEATURE_ILLUSTRATION_COMPONENTS[id], definition: FEATURE_ILLUSTRATIONS[id] }
    : undefined;
});
const legend = computed(() => featureIllustration.value?.definition.legend ?? []);

const imageUrl = ref<string>();

const captionLabel = computed(() => {
  if (featureIllustration.value) return t(featureIllustration.value.definition.hintKey);
  return imageUrl.value
    ? t("enterpriseFeature.lockedPage.previewScreenshot")
    : t("enterpriseFeature.lockedPage.previewIllustration");
});

watch(
  [() => content.value.preview, () => content.value.illustration, isDark],
  async ([preview, own, dark]) => {
    imageUrl.value = undefined;
    if (!preview || own) return;
    const requested = props.featureKey;
    // A missing chunk leaves the illustration in place.
    const url = await loadFeaturePreview(preview, dark).catch(() => undefined);
    // A slower load for a previous feature or theme must not overwrite the current one.
    if (props.featureKey === requested && isDark.value === dark) imageUrl.value = url;
  },
  { immediate: true },
);
</script>
