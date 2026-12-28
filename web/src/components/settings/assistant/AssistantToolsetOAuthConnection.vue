<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div class="flex flex-col gap-3" data-test="ai-toolset-oauth-connection">
    <div v-if="!hideRedirectUri" class="flex items-end gap-2">
      <OInput
        class="min-w-0 flex-1"
        :model-value="redirectUri ?? ''"
        :label="t('aiToolset.oauth.redirectUri')"
        readonly
        :placeholder="redirectUriFailed ? t('aiToolset.oauth.redirectUriFailed') : undefined"
        data-o2-privacy="mask"
        data-test="ai-toolset-oauth-redirect-uri"
      />
      <OButton
        variant="outline"
        size="sm-action"
        icon-left="content-copy"
        :disabled="!redirectUri"
        data-test="ai-toolset-oauth-redirect-uri-copy"
        @click="copyRedirectUri"
      >
        {{ t("aiToolset.oauth.redirectUriCopy") }}
      </OButton>
    </div>
    <p v-if="!hideRedirectUri" class="text-text-secondary text-xs">
      {{ t("aiToolset.oauth.redirectUriHelp") }}
    </p>

    <div class="flex flex-wrap items-center gap-2" data-test="ai-toolset-oauth-state">
      <template v-if="connection && !reconnectRequired && !appChanged">
        <span class="text-text-body text-sm" data-test="ai-toolset-oauth-connected-as">
          {{
            connection.connectedAs
              ? t("aiToolset.oauth.connectedAs", { name: connection.connectedAs })
              : t("aiToolset.oauth.connected")
          }}
        </span>
        <OTag
          v-if="refresh"
          :variant="REFRESH_TAGS[refresh].variant"
          :label="t(REFRESH_TAGS[refresh].key)"
          data-test="ai-toolset-oauth-refresh-state"
        />
        <OButton
          v-if="canManage"
          variant="outline"
          size="sm-action"
          :disabled="!canConnect"
          :loading="connecting"
          data-test="ai-toolset-oauth-reconnect"
          @click="emit('connect')"
        >
          {{ t("aiToolset.oauth.reconnect") }}
        </OButton>
      </template>
      <template v-else>
        <span class="text-text-secondary text-sm" data-test="ai-toolset-oauth-not-connected">
          {{ t("aiToolset.oauth.notConnected") }}
        </span>
        <OButton
          v-if="canManage"
          variant="primary"
          size="sm-action"
          :disabled="!canConnect"
          :loading="connecting"
          data-test="ai-toolset-oauth-connect"
          @click="emit('connect')"
        >
          {{ t("aiToolset.oauth.connect") }}
        </OButton>
      </template>
      <OButton
        v-if="canManage && connection"
        variant="outline-destructive"
        size="sm-action"
        :disabled="!canDisconnect"
        data-test="ai-toolset-oauth-disconnect"
        @click="emit('disconnect')"
      >
        {{ t("aiToolset.oauth.disconnect") }}
      </OButton>
    </div>
    <p
      v-if="reconnectRequired || appChanged"
      role="status"
      class="text-status-warning-text text-sm"
      data-test="ai-toolset-oauth-reconnect-required"
    >
      {{ t(appChanged ? "aiToolset.oauth.appChanged" : "aiToolset.oauth.reconnectRequired") }}
    </p>
    <p v-if="connection" class="text-text-secondary text-xs">
      {{ t("aiToolset.oauth.changeDisconnects") }}
    </p>
    <p
      v-if="canManage && blockedReason"
      class="text-text-secondary text-xs"
      data-test="ai-toolset-oauth-connect-blocked"
    >
      {{ t(blockedReason) }}
    </p>
    <p class="text-text-secondary text-xs" data-test="ai-toolset-oauth-region-note">
      {{ t("aiToolset.oauth.regionNote") }}
    </p>
  </div>
</template>

<script setup lang="ts">
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";

import { REFRESH_TAGS, type ToolsetRefresh } from "./assistantToolsets";

const props = defineProps<{
  /** This region's callback URL; `undefined` until loaded or when it could not be. */
  redirectUri?: string;
  redirectUriFailed?: boolean;
  /** The installation's operator registered the callback, so the org has nothing to register. */
  hideRedirectUri?: boolean;
  /** `null` is not connected. */
  connection: { connectedAs: string | null } | null;
  /** The vendor rejected the saved connection, so only Reconnect helps. */
  reconnectRequired: boolean;
  /** The installation's shared app that issued the sign-in changed or was removed. */
  appChanged?: boolean;
  /** The token refresh, while it is running, retrying or has failed. */
  refresh?: ToolsetRefresh;
  connecting: boolean;
  /** Connecting changes the toolset, so only a caller who may update it gets the buttons. */
  canManage: boolean;
  canConnect: boolean;
  canDisconnect: boolean;
  /** Why Connect is off, when the reason is the form's state rather than a busy popup. */
  blockedReason?: I18nKey;
}>();
const emit = defineEmits<{ (e: "connect"): void; (e: "disconnect"): void }>();

const { t } = useI18nTyped();

function copyRedirectUri() {
  if (props.redirectUri) void copyToClipboard(props.redirectUri, t as never);
}
</script>
