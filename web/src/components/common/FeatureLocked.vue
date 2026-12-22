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
  <FeatureLockExempt class="h-full">
    <OPageLayout :title="label" :icon="meta?.icon ?? 'lock'" data-test="feature-locked-page">
      <LicenseDeniedState :features="[key]" />
    </OPageLayout>
  </FeatureLockExempt>
</template>

<script setup lang="ts">
import { computed, watchEffect } from "vue";
import { useRoute } from "vue-router";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import { useFeatureNames, useLockReason } from "@/composables/useFeatureLock";
import { LOCKED_FEATURES, denialCopyKeys } from "@/utils/featureGate";
import { buildDocumentTitle } from "@/utils/orgSwitcherList";

const { t } = useI18nTyped();
const route = useRoute();
const { featureName } = useFeatureNames();

const key = computed(() => String(route.params.feature ?? ""));
const meta = computed(() => LOCKED_FEATURES[key.value]);
const label = computed(() => raw(featureName(key.value)) || t("featureLock.thisFeature"));

const store = useStore();
const lockReasonOf = useLockReason();
// The route names the licence; only this page knows a contract or usage limit locks it instead.
watchEffect(() => {
  const reason = lockReasonOf([key.value]);
  if (reason === "license") return;
  const orgId = route.query?.org_identifier;
  const org = (store.state.organizations ?? []).find(
    (o: { identifier: string; name?: string }) => o.identifier === orgId,
  );
  document.title = buildDocumentTitle(org?.name || undefined, t(denialCopyKeys(reason).title));
});
</script>
