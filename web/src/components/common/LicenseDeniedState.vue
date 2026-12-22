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
  <OEmptyState size="hero" preset="no-access" :title="t(copy.title)" :description="description">
    <template v-if="$slots.actions" #actions><slot name="actions" /></template>
  </OEmptyState>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useStore } from "vuex";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { useFeatureNames, useLockReason } from "@/composables/useFeatureLock";
import { denialCopyKeys, usageBlockEnd } from "@/utils/featureGate";

/** The missing feature keys of a denial, from `licenseDeniedFeatures()`. */
const props = defineProps<{ features: readonly string[] }>();

const { t } = useI18nTyped();
const { featureNames } = useFeatureNames();
const lockReasonOf = useLockReason();
const store = useStore();
const reason = computed(() => lockReasonOf(props.features));
const copy = computed(() => denialCopyKeys(reason.value));

// A usage block ends on its own, so the page says when; a licence or contract lock has no end.
const description = computed((): I18nText => {
  const features = raw(featureNames(props.features));
  const until = store?.state.zoConfig?.contract_usage_block?.until;
  if (reason.value === "usage_limit" && typeof until === "number") {
    const end = raw(usageBlockEnd(until));
    return props.features.length
      ? t("featureLock.usageLimitPageMessage", { features, until: end })
      : t("featureLock.usageLimitPageMessageGeneric", { until: end });
  }
  return props.features.length ? t(copy.value.message, { features }) : t(copy.value.generic);
});
</script>
