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
  <section class="px-page-edge flex max-w-5xl flex-col gap-4 py-3" data-test="ai-shared-apps-tab">
    <p class="text-text-secondary text-sm">{{ t("aiToolset.sharedApps.description") }}</p>
    <div class="flex flex-col gap-2" data-test="ai-shared-apps-redirect">
      <div class="flex items-end gap-2">
        <OInput
          class="min-w-0 flex-1"
          :model-value="redirectUri.data.value?.redirect_uri ?? ''"
          :label="t('aiToolset.sharedApps.redirectUri')"
          readonly
          :placeholder="
            redirectUri.isError.value ? t('aiToolset.oauth.redirectUriFailed') : undefined
          "
          data-o2-privacy="mask"
          data-test="ai-shared-apps-redirect-uri"
        />
        <OButton
          variant="outline"
          size="sm-action"
          icon-left="content-copy"
          :disabled="!redirectUri.data.value?.redirect_uri"
          data-test="ai-shared-apps-redirect-uri-copy"
          @click="copyRedirectUri"
        >
          {{ t("aiToolset.oauth.redirectUriCopy") }}
        </OButton>
      </div>
      <p class="text-text-secondary text-xs" data-test="ai-shared-apps-region-note">
        {{ t("aiToolset.sharedApps.regionNote") }}
      </p>
    </div>
    <div v-if="apps.isError.value" data-test="ai-shared-apps-load-failed">
      <OInlineNotice variant="error" :text="t('aiToolset.sharedApps.loadFailed')" />
    </div>
    <template v-else-if="apps.data.value">
      <div class="flex flex-col gap-1">
        <OSwitch
          :key="switchKey"
          :model-value="apps.data.value.allow_org_override"
          :label="t('aiToolset.sharedApps.allowOverride')"
          :disabled="settings.isPending.value"
          data-test="ai-shared-apps-allow-override"
          @update:model-value="setAllowOverride(Boolean($event))"
        />
        <p class="text-text-secondary text-xs">{{ t("aiToolset.sharedApps.allowOverrideHint") }}</p>
      </div>
      <ul class="flex flex-col gap-2" data-test="ai-shared-apps-list">
        <li
          v-for="app in apps.data.value.apps"
          :key="app.preset_id"
          class="border-border-default rounded-default flex flex-col gap-3 border p-3"
          :data-test="`ai-shared-app-${app.preset_id}`"
        >
          <div class="flex items-center gap-3">
            <img
              v-if="presetLogoOf(app.preset_id)"
              :src="presetLogoOf(app.preset_id)?.image"
              alt=""
              class="size-6 shrink-0"
              :class="{ 'dark:invert': presetLogoOf(app.preset_id)?.invertInDark }"
            />
            <span class="text-text-heading min-w-0 flex-1 truncate text-sm font-medium">
              {{ raw(app.label) }}
            </span>
            <span
              class="text-xs"
              :class="app.configured ? 'text-status-success-text' : 'text-text-secondary'"
              :data-test="`ai-shared-app-${app.preset_id}-status`"
            >
              {{
                app.configured
                  ? t("aiToolset.sharedApps.configured")
                  : t("aiToolset.sharedApps.notConfigured")
              }}
            </span>
            <OButton
              v-if="editing?.presetId !== app.preset_id"
              variant="outline"
              size="sm-action"
              :data-test="`ai-shared-app-${app.preset_id}-edit`"
              @click="startEdit(app)"
            >
              {{ app.configured ? t("common.edit") : t("aiToolset.sharedApps.setUp") }}
            </OButton>
            <OButton
              v-if="app.configured && editing?.presetId !== app.preset_id"
              variant="outline-destructive"
              size="sm-action"
              :data-test="`ai-shared-app-${app.preset_id}-delete`"
              @click="remove(app)"
            >
              {{ t("common.delete") }}
            </OButton>
          </div>
          <form
            v-if="editing?.presetId === app.preset_id"
            class="flex flex-col gap-3"
            :data-test="`ai-shared-app-${app.preset_id}-form`"
            @submit.prevent="save(app)"
          >
            <OInput
              v-model="editing.clientId"
              :label="t('aiToolset.clientId')"
              :error="!!errors.clientId"
              :error-message="errors.clientId"
              autocomplete="off"
              required
              data-test="ai-shared-app-client-id"
            />
            <OInput
              v-model="editing.clientSecret"
              type="password"
              :label="t('aiToolset.clientSecret')"
              :error="!!errors.clientSecret"
              :error-message="errors.clientSecret"
              autocomplete="new-password"
              required
              data-test="ai-shared-app-client-secret"
            />
            <p v-if="app.configured" class="text-text-secondary -mt-2 text-xs">
              {{ t("aiToolset.sharedApps.secretKeepHint") }}
            </p>
            <OInput
              v-model="editing.authorizeUrl"
              :label="t('aiToolset.oauth.authorizeUrl')"
              :error="!!errors.authorizeUrl"
              :error-message="errors.authorizeUrl"
              data-o2-privacy="mask"
              data-test="ai-shared-app-authorize-url"
            />
            <OInput
              v-model="editing.tokenUrl"
              :label="t('aiToolset.tokenUrl')"
              :error="!!errors.tokenUrl"
              :error-message="errors.tokenUrl"
              data-o2-privacy="mask"
              data-test="ai-shared-app-token-url"
            />
            <OInput
              v-model="editing.scope"
              :label="t('aiToolset.scope')"
              data-test="ai-shared-app-scope"
            />
            <OInlineNotice
              v-if="saveError"
              variant="error"
              wrap
              :text="saveError"
              data-test="ai-shared-app-save-error"
            />
            <div class="flex gap-2">
              <OButton
                type="submit"
                variant="primary"
                size="sm-action"
                :loading="checking || saving.isPending.value"
                data-test="ai-shared-app-save"
              >
                {{ t("common.save") }}
              </OButton>
              <OButton
                variant="outline"
                size="sm-action"
                data-test="ai-shared-app-cancel"
                @click="cancelEdit"
              >
                {{ t("common.cancel") }}
              </OButton>
            </div>
          </form>
        </li>
      </ul>
    </template>
    <template v-else>
      <OSkeleton v-for="n in 2" :key="n" type="rect" class="h-12 w-full" />
    </template>
  </section>
</template>

<script setup lang="ts">
import { useMutation, useQuery } from "@tanstack/vue-query";
import { computed, reactive, ref } from "vue";

import { presetLogoOf } from "@/components/ai_toolsets/presetLogos";
import { isHttpsUrl, REDACTED } from "@/components/ai_toolsets/toolsetAuth";
import { useConfirmDialog } from "@/composables/useConfirmDialog";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import type { SharedOAuthApp } from "@/services/ai_toolsets";
import {
  deleteSharedAppMutation,
  oauthRedirectUriQuery,
  saveSharedAppMutation,
  setSharedAppsSettingsMutation,
  sharedAppsQuery,
} from "@/services/ai_toolsets.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";

import { useAssistantSettingsPage } from "./useAssistantSettingsPage";

interface AppDraft {
  /** The app as Edit loaded it, to tell whether someone changed it before Save. */
  base: SharedOAuthApp;
  presetId: string;
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
}

const { t } = useI18nTyped();
const page = useAssistantSettingsPage();
const { confirm } = useConfirmDialog();
// The server answers 404 outside `_meta`; the query never asks there.
const org = page.org.value;
const enabled = computed(() => !!org && page.isMetaOrg.value);

const apps = useQuery(computed(() => ({ ...sharedAppsQuery(org), enabled: enabled.value })));
const redirectUri = useQuery(
  computed(() => ({ ...oauthRedirectUriQuery(org), enabled: enabled.value })),
);
const saving = useMutation(() => saveSharedAppMutation(org));
const removing = useMutation(() => deleteSharedAppMutation(org));
const settings = useMutation(() => setSharedAppsSettingsMutation(org));

// Bumped when the server refuses a change, so the switch goes back to what is stored.
const switchKey = ref(0);
const editing = ref<AppDraft | null>(null);
const errors = reactive<Record<string, I18nText | undefined>>({});
const saveError = ref<I18nText | null>(null);
const checking = ref(false);

function copyRedirectUri() {
  const uri = redirectUri.data.value?.redirect_uri;
  if (uri) void copyToClipboard(uri, t as never);
}

/** A configured app's secret arrives as `***`, which the server reads as keep the stored one. */
function startEdit(app: SharedOAuthApp) {
  Object.keys(errors).forEach((key) => delete errors[key]);
  saveError.value = null;
  editing.value = {
    base: app,
    presetId: app.preset_id,
    clientId: app.client_id ?? "",
    clientSecret: app.configured ? REDACTED : "",
    authorizeUrl: app.authorize_url,
    tokenUrl: app.token_url,
    scope: app.scope ?? "",
  };
}

function cancelEdit() {
  editing.value = null;
}

function validate(draft: AppDraft): boolean {
  errors.clientId = draft.clientId.trim() ? undefined : t("aiToolset.oauth.clientIdRequired");
  errors.clientSecret = draft.clientSecret ? undefined : t("aiToolset.clientSecretRequired");
  errors.authorizeUrl = isHttpsUrl(draft.authorizeUrl)
    ? undefined
    : t("aiToolset.oauth.authorizeUrlHttps");
  errors.tokenUrl = isHttpsUrl(draft.tokenUrl) ? undefined : t("aiToolset.tokenUrlHttps");
  return Object.values(errors).every((error) => !error);
}

/** The fields a save would overwrite; the secret is masked, so it can't be compared. */
const sameApp = (a: SharedOAuthApp, b: SharedOAuthApp) =>
  a.configured === b.configured &&
  (a.client_id ?? "") === (b.client_id ?? "") &&
  a.authorize_url === b.authorize_url &&
  a.token_url === b.token_url &&
  (a.scope ?? "") === (b.scope ?? "");

/** Re-reads the apps, so a save never writes back values someone changed after Edit. */
async function changedSinceEdit(draft: AppDraft): Promise<I18nText | null> {
  const latest = await apps.refetch();
  if (latest.isError) return errorText(latest.error, t("aiToolset.sharedApps.saveFailed"));
  const now = latest.data?.apps.find((app) => app.preset_id === draft.presetId);
  return now && sameApp(draft.base, now) ? null : t("aiToolset.sharedApps.changedSinceEdit");
}

async function save(app: SharedOAuthApp) {
  const draft = editing.value;
  if (!draft || checking.value || saving.isPending.value || !validate(draft)) return;
  saveError.value = null;
  checking.value = true;
  const changed = await changedSinceEdit(draft).finally(() => (checking.value = false));
  // Cancelled, or another app opened, while the apps were re-read.
  if (editing.value !== draft) return;
  if (changed) {
    saveError.value = changed;
    return;
  }
  try {
    await saving.mutateAsync({
      presetId: app.preset_id,
      body: {
        client_id: draft.clientId.trim(),
        client_secret: draft.clientSecret,
        authorize_url: draft.authorizeUrl.trim(),
        token_url: draft.tokenUrl.trim(),
        scope: draft.scope.trim(),
      },
    });
  } catch (err) {
    saveError.value = errorText(err, t("aiToolset.sharedApps.saveFailed"));
    return;
  }
  toast({ variant: "success", message: t("aiToolset.sharedApps.saved", { name: app.label }) });
  if (editing.value?.presetId === app.preset_id) editing.value = null;
}

async function remove(app: SharedOAuthApp) {
  const ok = await confirm({
    title: t("aiToolset.sharedApps.deleteTitle", { name: app.label }),
    message: t("aiToolset.sharedApps.deleteMessage", { name: app.label }),
    confirmLabel: t("common.delete"),
    confirmVariant: "destructive",
    focusCancel: true,
  });
  if (!ok) return;
  try {
    await removing.mutateAsync(app.preset_id);
    toast({ variant: "success", message: t("aiToolset.sharedApps.deleted", { name: app.label }) });
  } catch (err) {
    toast({ variant: "error", message: errorText(err, t("aiToolset.sharedApps.deleteFailed")) });
  }
}

async function setAllowOverride(value: boolean) {
  try {
    await settings.mutateAsync(value);
  } catch (err) {
    switchKey.value++;
    toast({ variant: "error", message: errorText(err, t("aiToolset.sharedApps.settingFailed")) });
  }
}

function errorText(err: unknown, fallback: I18nText): I18nText {
  const message = (err as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof message === "string" && message ? raw(message.slice(0, 500)) : fallback;
}
</script>
