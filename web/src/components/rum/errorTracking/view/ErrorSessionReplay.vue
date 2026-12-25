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
  <section
    class="rounded-default border-border-default mt-4 border p-3"
    data-test="error-session-replay-card"
  >
    <div class="flex items-center justify-between gap-2 max-md:flex-wrap">
      <div class="min-w-0">
        <h4>{{ t("rum.sessionReplay") }}</h4>
        <small data-test="error-session-replay-hint">{{ t("rum.replayAtFailureHint") }}</small>
        <div class="mt-1.5 flex min-w-0 max-md:flex-wrap">
          <template v-for="(value, tag) in getSessionTags" :key="tag">
            <ErrorTag :tag="{ key: tag, value }" />
          </template>
        </div>
      </div>
      <OButton
        variant="primary"
        size="sm-action"
        class="shrink-0"
        icon-left="play-circle"
        :disabled="!error.session_id"
        :title="t('rum.viewSessionReplay')"
        data-test="error-session-replay-play-btn"
        @click="playSessionReplay"
      >
        {{ t("rum.playSessionReplay") }}
      </OButton>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from "vue";
import ErrorTag from "./ErrorTag.vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import analytics from "@/services/product_analytics";

const { t } = useI18nTyped();

const props = defineProps({
  error: {
    type: Object,
    required: true,
  },
});

const router = useRouter();
const store = useStore();

const getSessionTags = computed(() => {
  return {
    session_id: props.error.session_id,
    view_id: props.error.view_id,
  };
});

const playSessionReplay = () => {
  router.push({
    name: "SessionViewer",
    params: {
      id: props.error.session_id,
    },
    query: {
      start_time: props.error._timestamp,
      end_time: props.error._timestamp,
      // SessionViewer auto-seeks to event_time (milliseconds) — opens the
      // replay at the moment of failure instead of the session start.
      event_time: Math.floor(props.error._timestamp / 1000),
      org_identifier: store.state.selectedOrganization.identifier,
    },
  });
  analytics.track("rum_error_replay_opened");
};
</script>
