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
    v-if="mode !== 'own' || customUrlNote || noSharedNote || canUseShared || ownRefused"
    class="flex flex-col items-start gap-2"
    data-test="ai-toolset-oauth-app"
    :data-mode="mode"
  >
    <OSkeleton v-if="mode === 'loading'" type="rect" class="h-9 w-full" />
    <template v-else-if="mode === 'shared'">
      <p class="text-text-body text-sm" data-test="ai-toolset-oauth-app-shared">
        {{ t("aiToolset.sharedApps.use.sharedNote", { vendor }) }}
      </p>
      <OButton
        v-if="override"
        variant="outline"
        size="sm-action"
        data-test="ai-toolset-oauth-app-use-own"
        @click="chooseOwn"
      >
        {{ t("aiToolset.sharedApps.use.own") }}
      </OButton>
    </template>
    <template v-else-if="mode === 'blocked'">
      <OInlineNotice
        variant="warning"
        wrap
        :text="t('aiToolset.sharedApps.use.needsAdmin', { vendor })"
        data-test="ai-toolset-oauth-app-needs-admin"
      />
      <OButton
        v-if="override"
        variant="outline"
        size="sm-action"
        data-test="ai-toolset-oauth-app-use-own"
        @click="chooseOwn"
      >
        {{ t("aiToolset.sharedApps.use.own") }}
      </OButton>
    </template>
    <template v-else>
      <OInlineNotice
        v-if="ownRefused"
        variant="warning"
        wrap
        :text="
          hasShared
            ? t('aiToolset.sharedApps.use.ownRefused', { vendor })
            : t('aiToolset.sharedApps.use.needsAdmin', { vendor })
        "
        data-test="ai-toolset-oauth-app-own-refused"
      />
      <p
        v-if="customUrlNote"
        class="text-text-secondary text-xs"
        data-test="ai-toolset-oauth-app-custom-url"
      >
        {{ t("aiToolset.sharedApps.use.customUrl", { vendor }) }}
      </p>
      <p
        v-if="noSharedNote"
        class="text-text-secondary text-xs"
        data-test="ai-toolset-oauth-app-no-shared"
      >
        {{ t("aiToolset.sharedApps.use.noShared", { vendor }) }}
      </p>
      <OButton
        v-if="canUseShared"
        variant="outline"
        size="sm-action"
        data-test="ai-toolset-oauth-app-use-shared"
        @click="chooseShared"
      >
        {{ t("aiToolset.sharedApps.use.shared") }}
      </OButton>
    </template>
  </div>
</template>

<script lang="ts">
/** What the authorization-code fields show: the installation's app, the org's own, or neither yet. */
export type OAuthAppMode = "loading" | "shared" | "own" | "blocked";
</script>

<script setup lang="ts">
import { computed, ref, watch } from "vue";

import { sameUrl, usesSharedApp } from "@/components/ai_toolsets/toolsetAuth";
import type { Preset } from "@/components/ai_toolsets/presets";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import type { SharedOAuthAvailable } from "@/services/ai_toolsets";
import { useI18nTyped } from "@/types/i18n";

import type { ToolsetFormAuth } from "./AssistantToolsetForm.schema";
import { presetOAuthCode, sharedAppUrl } from "./assistantToolsets";

const props = defineProps<{
  /** Which presets have a shared app; `undefined` while loading, or when the server has none to offer. */
  available?: SharedOAuthAvailable;
  /** The lookup is still running. */
  loading: boolean;
  /** The preset the toolset came from; `null` for a custom MCP. */
  preset: Preset | null;
  url: string;
  editing: boolean;
  auth: ToolsetFormAuth;
}>();
const emit = defineEmits<{
  (e: "update:auth", value: ToolsetFormAuth): void;
  (e: "update:mode", value: OAuthAppMode): void;
}>();

const { t } = useI18nTyped();

// A server without the route has no shared apps, so the org's own app is all there is.
const ready = computed(() => !props.loading);
const override = computed(() => props.available?.allow_org_override ?? true);
const vendor = computed(() => props.preset?.label ?? "");
const defaultUrl = computed(() => sharedAppUrl(props.preset));
const configured = computed(
  () => !!props.preset && !!props.available?.presets.includes(props.preset.id),
);
const onDefaultUrl = computed(() => sameUrl(props.url.trim(), defaultUrl.value ?? undefined));
const hasShared = computed(() => configured.value && onDefaultUrl.value);
const sharedChosen = computed(() => usesSharedApp(props.auth));
const ownEmpty = computed(
  () =>
    !props.auth.client_id.trim() &&
    !props.auth.secret.value &&
    props.auth.secret.state !== "unchanged",
);
// Set once the admin picks their own app, so the default never takes the choice back.
const chosenOwn = ref(false);

// A new toolset starts on the shared app when nothing of its own is typed.
const adoptShared = computed(
  () =>
    ready.value &&
    !props.editing &&
    hasShared.value &&
    !sharedChosen.value &&
    !chosenOwn.value &&
    ownEmpty.value,
);

// Counts a pending adoption as shared, so the own fields are never mounted for a single flush.
const mode = computed<OAuthAppMode>(() => {
  if (!ready.value || (sharedChosen.value && !props.preset)) return "loading";
  if (sharedChosen.value || adoptShared.value) return hasShared.value ? "shared" : "blocked";
  const needsSharedApp =
    !props.editing && !!defaultUrl.value && onDefaultUrl.value && !configured.value;
  return needsSharedApp && !override.value ? "blocked" : "own";
});
const canUseShared = computed(() => mode.value === "own" && hasShared.value);
// With overrides off the default URL takes the installation's app only, so a save here is refused.
const ownRefused = computed(
  () => mode.value === "own" && !override.value && !!defaultUrl.value && onDefaultUrl.value,
);
// Only a server that answered the lookup has shared apps an administrator could set up.
const noSharedNote = computed(
  () =>
    mode.value === "own" &&
    !props.editing &&
    !!props.available &&
    override.value &&
    !configured.value &&
    !!defaultUrl.value &&
    onDefaultUrl.value,
);
const customUrlNote = computed(
  () => mode.value === "own" && configured.value && !!defaultUrl.value && !onDefaultUrl.value,
);

function withApp(app: "shared" | "own"): ToolsetFormAuth {
  const { app: _app, ...extra } = props.auth.extra;
  if (app === "shared") return { ...props.auth, extra: { ...extra, app } };
  const defaults = presetOAuthCode(props.preset);
  return {
    ...props.auth,
    authorize_url: props.auth.authorize_url || defaults?.authorize_url || "",
    token_url: props.auth.token_url || defaults?.token_url || "",
    scope: props.auth.scope || defaults?.scope || "",
    extra,
  };
}

function chooseOwn() {
  chosenOwn.value = true;
  emit("update:auth", withApp("own"));
}

function chooseShared() {
  emit("update:auth", withApp("shared"));
}

watch(
  () => props.preset?.id,
  () => (chosenOwn.value = false),
);
// A custom URL can't use the shared app.
watch(
  [ready, adoptShared, sharedChosen, onDefaultUrl],
  () => {
    if (!ready.value) return;
    if (sharedChosen.value && props.preset && !onDefaultUrl.value)
      emit("update:auth", withApp("own"));
    else if (adoptShared.value) emit("update:auth", withApp("shared"));
  },
  { immediate: true },
);
watch(mode, (value) => emit("update:mode", value), { immediate: true });
</script>
