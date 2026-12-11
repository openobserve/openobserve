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

<!-- `withFeatureGate` redirects here with `?feature=<key>` when the build offers the feature but does not
     unlock it; a build that hides the feature shows not-found instead. -->
<template>
  <OPageLayout :title="title" icon="lock" constrained data-test="enterprise-feature-locked">
    <OEmptyState size="hero" icon="lock" :title="title" :description="description" />
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";
import { useStore } from "vuex";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { gt } from "@/types/i18n";
import {
  checkFeatureAccess,
  buildFeatureGateContext,
  isFeatureKey,
  lockedMessage,
  type FeatureKey,
} from "@/utils/enterpriseFeatures";

const route = useRoute();
const store = useStore();

const title = computed(() => gt("enterpriseFeature.lockedTitle"));

const description = computed(() => {
  const featureKey = route.query.feature as FeatureKey | undefined;
  if (!featureKey || !isFeatureKey(featureKey)) return title.value;
  const access = checkFeatureAccess(featureKey, buildFeatureGateContext(store.state.zoConfig));
  return access.allowed || !access.visible ? lockedMessage(featureKey) : access.message;
});
</script>
