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

<!--
  Shown on Experiment compare when no score of the two runs has a healthy threshold:
  says why every row is Not compared and links to the score configs that need one.
-->
<template>
  <OBanner
    variant="info"
    icon="info-outline"
    inline-actions
    dense
    data-test="ai-experiment-no-healthy-threshold"
  >
    <span class="font-medium">{{
      t("aiObservability.experiments.comparePage.panel.noHealthyThreshold")
    }}</span>
    {{ t("aiObservability.experiments.comparePage.panel.noHealthyThresholdDescription") }}
    <template #actions>
      <OButton
        variant="outline"
        size="sm"
        data-test="ai-experiment-no-healthy-threshold-action"
        @click="openScoreConfigs"
      >
        {{ t("aiObservability.experiments.comparePage.panel.noHealthyThresholdAction") }}
      </OButton>
    </template>
  </OBanner>
</template>

<script setup lang="ts">
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { aiScoreConfigsRoute } from "@/enterprise/views/AIObservability/experimentRoutes";

const props = defineProps<{
  /** Entity ids of the score configs behind the compared scores. */
  scoreConfigIds: string[];
}>();

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();

// One config opens straight into its edit dialog; several leave the choice to the list.
function openScoreConfigs() {
  const [only, ...rest] = props.scoreConfigIds;
  void router.push(
    aiScoreConfigsRoute(
      store.state.selectedOrganization?.identifier ?? "",
      rest.length === 0 ? only : undefined,
    ),
  );
}
</script>
