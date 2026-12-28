<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { useI18nTyped } from "@/types/i18n";
import {
  TOOLSET_OAUTH_CHANNEL,
  TOOLSET_OAUTH_MESSAGE_TYPE,
  type ToolsetOAuthCallbackMessage,
} from "@/utils/toolsetOAuth";

const route = useRoute();
const { t } = useI18nTyped();
const failed = ref(false);

const queryString = (value: unknown): string => {
  if (typeof value === "string") return value;
  return Array.isArray(value) && typeof value[0] === "string" ? value[0] : "";
};

onMounted(() => {
  const error = queryString(route.query.error);
  const code = queryString(route.query.code);
  const state = queryString(route.query.state);
  // The code is single-use but still secret until the opener redeems it, so it leaves the URL.
  window.history.replaceState({}, document.title, window.location.pathname);

  // The vendor returns state with an error too; without it no opener can match the result.
  if (!state || (!error && !code) || typeof BroadcastChannel === "undefined") {
    failed.value = true;
    return;
  }

  // window.opener may be null here (a COOP page in the redirect chain), so the result goes over a
  // same-origin channel; the opener takes it only if the state is the one it started with.
  const message: ToolsetOAuthCallbackMessage = error
    ? { type: TOOLSET_OAUTH_MESSAGE_TYPE, code: "", state, error }
    : { type: TOOLSET_OAUTH_MESSAGE_TYPE, code, state };
  const channel = new BroadcastChannel(TOOLSET_OAUTH_CHANNEL);
  channel.postMessage(message);
  channel.close();
  // A cut-off opener can't close this window, so it closes itself.
  window.close();
});
</script>

<template>
  <OPageLayout
    :title="t('aiToolset.oauth.callbackTitle')"
    constrained
    data-test="ai-toolset-oauth-callback-page"
  >
    <div class="flex min-h-48 items-center justify-center">
      <OBanner
        v-if="failed"
        variant="error"
        icon="error-outline"
        data-test="ai-toolset-oauth-callback-error"
      >
        {{ t("aiToolset.oauth.callbackError") }}
      </OBanner>
      <div v-else class="text-text-secondary flex items-center gap-3 text-sm">
        <OSpinner size="sm" />
        <span>{{ t("aiToolset.oauth.callbackWorking") }}</span>
      </div>
    </div>
  </OPageLayout>
</template>
