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
  <OFormSection
    variant="plain"
    bleed
    :title="t('settings.autoobserveMode.title')"
    :description="t('settings.autoobserveMode.description')"
    data-test="settings-autoobserve-mode"
  >
    <div
      v-if="query.isPending.value"
      aria-busy="true"
      data-test="settings-autoobserve-mode-loading"
    >
      <div
        v-for="n in 5"
        :key="n"
        class="border-border-default flex items-center gap-3 border-b px-4 py-3.5 last:border-b-0"
      >
        <OSkeleton type="circle" class="size-4 shrink-0" />
        <div class="flex flex-1 flex-col gap-1.5">
          <OSkeleton type="text" class="h-3" :class="n === 5 ? 'w-1/5' : 'w-1/8'" />
          <OSkeleton type="text" class="h-3" :class="SKELETON_WIDTHS[n - 1]" />
        </div>
      </div>
    </div>

    <div
      v-else-if="!view"
      class="flex items-center gap-3 px-4 py-4"
      data-test="settings-autoobserve-mode-load-failed"
    >
      <OIcon name="error-outline" size="sm" class="text-status-error-text shrink-0" />
      <span class="text-status-error-text text-compact min-w-0 flex-1">
        {{ t("settings.autoobserveMode.loadFailed") }}
      </span>
      <OButton
        variant="outline"
        size="sm-action"
        icon-left="refresh"
        type="button"
        :loading="query.isFetching.value"
        data-test="settings-autoobserve-mode-retry"
        @click="query.refetch()"
      >
        {{ t("common.retry") }}
      </OButton>
    </div>

    <template v-else>
      <div v-if="hasNotices" class="flex flex-col gap-3 px-4 py-3">
        <OBanner
          v-if="!view.available"
          variant="info"
          icon="info-outline"
          dense
          :content="t('settings.autoobserveMode.engineOff')"
          data-test="settings-autoobserve-mode-engine-off"
        />
        <OBanner
          v-if="view.spans_regions"
          variant="info"
          icon="info-outline"
          dense
          :content="t('settings.autoobserveMode.spansRegions')"
          data-test="settings-autoobserve-mode-spans-regions"
        />
        <OBanner
          v-if="view.paused"
          variant="warning"
          icon="warning"
          inline-actions
          role="status"
          data-test="settings-autoobserve-mode-paused"
        >
          <div class="flex flex-col gap-0.5">
            <span class="text-sm font-semibold">{{
              t("settings.autoobserveMode.pausedTitle")
            }}</span>
            <span>{{ pausedLine }}</span>
            <span v-if="view.paused.reason" data-test="settings-autoobserve-mode-paused-reason">
              {{ t("settings.autoobserveMode.pausedReason", { reason: raw(view.paused.reason) }) }}
            </span>
          </div>
          <template #actions>
            <OButton
              variant="primary"
              size="sm-action"
              type="button"
              :disabled="!view.can_change_mode"
              focusable-unavailable
              data-test="settings-autoobserve-mode-resume"
              @click="openResume"
            >
              {{ t("settings.autoobserveMode.resumeButton") }}
              <template v-if="!view.can_change_mode" #unavailable-reason>
                {{ t("settings.autoobserveMode.noPermissionMode") }}
              </template>
            </OButton>
          </template>
        </OBanner>
      </div>

      <OFormRadioGroup
        name="aoMode"
        :label="t('settings.autoobserveMode.modeLabel')"
        :disabled="modeLocked"
        class="gap-0!"
        data-test="settings-autoobserve-mode-options"
      >
        <div
          v-for="mode in MODES"
          :key="mode"
          class="border-border-default flex flex-col gap-0.5 border-b px-4 py-3"
        >
          <ORadio
            :id="`settings-autoobserve-mode-${mode}`"
            :value="mode"
            :data-test="`settings-autoobserve-mode-${mode}`"
          >
            <template #label>
              <span class="flex items-center gap-2">
                <span class="text-sm">{{ t(MODE_COPY[mode].label) }}</span>
                <OTag
                  v-if="mode === 'auto'"
                  variant="default-soft"
                  size="sm"
                  :label="t('settings.autoobserveMode.defaultTag')"
                />
              </span>
            </template>
          </ORadio>
          <label
            :for="`settings-autoobserve-mode-${mode}`"
            class="text-text-secondary ps-6 text-xs"
            :class="modeLocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'"
          >
            {{ t(MODE_COPY[mode].sentence) }}
          </label>
        </div>
      </OFormRadioGroup>

      <div
        v-if="hasFoot"
        class="border-border-default text-text-secondary flex flex-col gap-1 border-b px-4 py-2.5 text-xs"
        data-test="settings-autoobserve-mode-foot"
      >
        <div
          v-if="saveError"
          role="alert"
          class="text-input-error-text flex items-start gap-1"
          data-test="settings-autoobserve-mode-save-error"
        >
          <OIcon name="error-outline" size="xs" class="mt-0.5 shrink-0" />
          <span class="min-w-0">{{ saveError }}</span>
        </div>
        <div v-if="setByLine || view.paused" data-test="settings-autoobserve-mode-set-by">
          <template v-if="setByLine">{{ setByLine }}</template>
          <template v-if="view.paused">
            <template v-if="setByLine">{{ " " }}</template>
            {{ t("settings.autoobserveMode.appliesOnResume") }}
          </template>
        </div>
        <div
          v-if="!view.can_change_mode"
          class="flex items-center gap-1.5"
          data-test="settings-autoobserve-mode-no-mode-permission"
        >
          <OIcon name="lock" size="xs" class="shrink-0" />
          {{ t("settings.autoobserveMode.noPermissionMode") }}
        </div>
      </div>

      <div
        v-if="!view.paused"
        class="flex items-center gap-6 px-4 py-3 max-md:flex-col max-md:items-stretch max-md:gap-2"
      >
        <div class="text-text-secondary flex min-w-0 flex-1 flex-col gap-1 text-xs">
          <span>
            {{ t("settings.autoobserveMode.pauseHelp") }}
            <i18n-t
              v-if="showSlackLine"
              keypath="settings.autoobserveMode.pauseFromSlack"
              tag="span"
              scope="global"
              data-test="settings-autoobserve-mode-slack-line"
            >
              <template #product>{{ raw("Slack") }}</template>
              <template #command>
                <code>{{ raw("/o2 autoobserve") }}</code>
              </template>
            </i18n-t>
          </span>
          <span
            v-if="!view.can_pause"
            class="flex items-center gap-1.5"
            data-test="settings-autoobserve-mode-no-pause-permission"
          >
            <OIcon name="lock" size="xs" class="shrink-0" />
            {{ t("settings.autoobserveMode.noPermissionPause") }}
          </span>
        </div>
        <OButton
          variant="outline"
          size="sm-action"
          icon-left="pause"
          type="button"
          class="shrink-0"
          :disabled="!view.can_pause"
          data-test="settings-autoobserve-mode-pause"
          @click="openPause"
        >
          {{ t("settings.autoobserveMode.pauseButton") }}
        </OButton>
      </div>
    </template>

    <ODialog
      v-model:open="pauseOpen"
      size="sm"
      :title="t('settings.autoobserveMode.pauseDialog.title')"
      :primary-button-label="t('settings.autoobserveMode.pauseDialog.confirm')"
      primary-button-variant="warning"
      primary-button-data-test="settings-autoobserve-mode-pause-confirm"
      :primary-button-loading="pauseWrite.isPending.value"
      :secondary-button-label="t('common.cancel')"
      secondary-button-variant="outline"
      data-test="settings-autoobserve-mode-pause-dialog"
      @click:primary="confirmPause"
      @click:secondary="pauseOpen = false"
    >
      <div class="text-text-body flex flex-col gap-3 text-sm">
        <p>{{ t("settings.autoobserveMode.pauseDialog.body") }}</p>
        <p data-test="settings-autoobserve-mode-pause-count">
          {{ countLines.asks }}
          <template v-if="countLines.applying">{{ " " }}{{ countLines.applying }}</template>
        </p>
        <OInput
          v-model="reason"
          :label="t('settings.autoobserveMode.pauseDialog.reason')"
          :maxlength="REASON_MAX"
          data-test="settings-autoobserve-mode-pause-reason"
        />
        <OBanner
          v-if="pauseError"
          variant="error-soft"
          icon="error-outline"
          dense
          :content="pauseError"
          data-test="settings-autoobserve-mode-pause-error"
        />
      </div>
    </ODialog>

    <ODialog
      v-model:open="resumeOpen"
      size="sm"
      :title="t('settings.autoobserveMode.resumeDialog.title')"
      :primary-button-label="t('settings.autoobserveMode.resumeDialog.confirm')"
      primary-button-data-test="settings-autoobserve-mode-resume-confirm"
      :primary-button-loading="resumeWrite.isPending.value"
      :secondary-button-label="t('common.cancel')"
      secondary-button-variant="outline"
      data-test="settings-autoobserve-mode-resume-dialog"
      @click:primary="confirmResume"
      @click:secondary="resumeOpen = false"
    >
      <div class="text-text-body flex flex-col gap-3 text-sm">
        <p v-if="view">
          {{
            t("settings.autoobserveMode.resumeDialog.body", {
              mode: t(MODE_COPY[view.mode].label),
              sentence: t(MODE_COPY[view.mode].sentence),
            })
          }}
        </p>
        <OBanner
          v-if="resumeError"
          variant="error-soft"
          icon="error-outline"
          dense
          :content="resumeError"
          data-test="settings-autoobserve-mode-resume-error"
        />
      </div>
    </ODialog>
  </OFormSection>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query";
import OButton from "@/lib/core/Button/OButton.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFormRadioGroup from "@/lib/forms/Radio/OFormRadioGroup.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { AutoObserveMode } from "@/services/autoobserve";
import {
  autoobserveModeQuery,
  pauseAutoobserveMutation,
  resumeAutoobserveMutation,
} from "@/services/autoobserve.queries";
import analytics from "@/services/product_analytics";
import { slackInstallationsQuery } from "@/services/slack.queries";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import { formatClockTime, formatOrgDay, orgTimeZone } from "@/utils/formatters";
import { readSlackOrgConfig } from "@/utils/slackSettings";

const props = defineProps<{
  /** The mode part of the page's last save failed with this; the edit stays unsaved. */
  saveError?: I18nText | null;
}>();

const MODES: readonly AutoObserveMode[] = ["advise", "ask", "auto", "full"];
const MODE_COPY: Record<AutoObserveMode, { label: I18nKey; sentence: I18nKey }> = {
  advise: {
    label: "settings.autoobserveMode.modes.advise.label",
    sentence: "settings.autoobserveMode.modes.advise.sentence",
  },
  ask: {
    label: "settings.autoobserveMode.modes.ask.label",
    sentence: "settings.autoobserveMode.modes.ask.sentence",
  },
  auto: {
    label: "settings.autoobserveMode.modes.auto.label",
    sentence: "settings.autoobserveMode.modes.auto.sentence",
  },
  full: {
    label: "settings.autoobserveMode.modes.full.label",
    sentence: "settings.autoobserveMode.modes.full.sentence",
  },
};
const SKELETON_WIDTHS = ["w-3/5", "w-2/5", "w-1/2", "w-1/2", "w-1/3"];
const REASON_MAX = 500;

const { t } = useI18nTyped();
const store = useStore();
const orgId = useOrgId();

const query = useQuery(() => autoobserveModeQuery(orgId.value));
const view = computed(() => query.data.value ?? null);
const pauseWrite = useMutation(() => pauseAutoobserveMutation(orgId.value));
const resumeWrite = useMutation(() => resumeAutoobserveMutation(orgId.value));

const slackEnabled = computed(() => readSlackOrgConfig(store.state.zoConfig).enabled);
const installations = useQuery(() => ({
  ...slackInstallationsQuery(orgId.value, { silentForbidden: true }),
  enabled: slackEnabled.value && !!view.value?.available && !!view.value?.can_pause,
}));
// Slack refuses a pause from someone the page refuses, and has no AutoObserve command while the
// deployment has it off, so the line shows only when Slack would take the pause.
const showSlackLine = computed(
  () =>
    !!view.value?.available &&
    !!view.value?.can_pause &&
    slackEnabled.value &&
    (installations.data.value?.installations ?? []).some(
      (i) => i.status !== "revoked" && i.status !== "pending",
    ),
);

const modeLocked = computed(() => !view.value?.available || !view.value?.can_change_mode);
const hasNotices = computed(
  () => !!view.value && (!view.value.available || view.value.spans_regions || !!view.value.paused),
);

const pausedLine = computed((): I18nText | null => {
  const p = view.value?.paused;
  if (!p) return null;
  const ms = p.at / 1000;
  const args = {
    name: raw(p.by_name || p.by),
    date: raw(formatOrgDay(ms)),
    time: raw(formatClockTime(ms, orgTimeZone())),
  };
  if (p.via === "api") return t("settings.autoobserveMode.pausedThroughApi", args);
  const source = p.via === "slack" ? raw("Slack") : raw("OpenObserve");
  return t("settings.autoobserveMode.pausedFrom", { ...args, source });
});

const setByLine = computed((): I18nText | null => {
  const v = view.value;
  if (!v?.mode_set_by || v.mode_set_at == null) return null;
  return t("settings.autoobserveMode.setBy", {
    mode: t(MODE_COPY[v.mode].label),
    name: raw(v.mode_set_by_name || v.mode_set_by),
    date: raw(formatOrgDay(v.mode_set_at / 1000)),
  });
});

const hasFoot = computed(
  () =>
    !!view.value &&
    (!!props.saveError || !!setByLine.value || !!view.value.paused || !view.value.can_change_mode),
);

// Both counts are null together when the answering node cannot read fixes.
const countLines = computed((): { asks: I18nText; applying: I18nText | null } => {
  const v = view.value;
  if (!v || v.open_asks == null || v.applying == null) {
    return { asks: t("settings.autoobserveMode.pauseDialog.countsUnknown"), applying: null };
  }
  return {
    asks: t("settings.autoobserveMode.pauseDialog.openAsks", { count: v.open_asks }, v.open_asks),
    applying:
      v.applying > 0
        ? t("settings.autoobserveMode.pauseDialog.applying", { count: v.applying }, v.applying)
        : null,
  };
});

const pauseOpen = ref(false);
const resumeOpen = ref(false);
const reason = ref("");
const pauseError = ref<I18nText | null>(null);
const resumeError = ref<I18nText | null>(null);

const writeError = (e: any): I18nText =>
  raw(e?.response?.data?.message) || t("settings.autoobserveMode.saveFailed");

function openPause() {
  reason.value = "";
  pauseError.value = null;
  pauseOpen.value = true;
}

function openResume() {
  resumeError.value = null;
  resumeOpen.value = true;
}

async function confirmPause() {
  pauseError.value = null;
  try {
    await pauseWrite.mutateAsync(reason.value.trim());
    pauseOpen.value = false;
    analytics.track("autoobserve_paused", { via: "web" });
    toast({ message: t("settings.autoobserveMode.pausedToast"), variant: "success" });
  } catch (e) {
    pauseError.value = writeError(e);
  }
}

async function confirmResume() {
  resumeError.value = null;
  try {
    await resumeWrite.mutateAsync();
    resumeOpen.value = false;
    analytics.track("autoobserve_resumed", { via: "web" });
    toast({ message: t("settings.autoobserveMode.resumedToast"), variant: "success" });
  } catch (e) {
    resumeError.value = writeError(e);
  }
}
</script>
