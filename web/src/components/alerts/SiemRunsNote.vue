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

<script setup lang="ts">
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";

const props = withDefaults(defineProps<{ detectionId?: string }>(), { detectionId: undefined });

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();

const open = () =>
  router.push({
    path: "/security/detections",
    query: {
      org_identifier: store.state.selectedOrganization?.identifier,
      ...(props.detectionId ? { detection: props.detectionId } : {}),
    },
  });
</script>

<template>
  <OBanner dense variant="info" icon="shield-alert-outline" data-test="alert-siem-runs-note">
    {{ t("alerts.siemDetection.runsInSecurity") }}
    <template #actions>
      <OButton
        variant="outline"
        size="sm"
        icon-right="open-in-new"
        data-test="alert-siem-runs-note-open"
        @click="open"
        >{{ t("alerts.siemDetection.openRuns") }}</OButton
      >
    </template>
  </OBanner>
</template>
