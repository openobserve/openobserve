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

<!-- The root-session strip; it takes the header slot of the chips it replaces, so nothing moves. -->
<template>
  <div
    v-if="banner"
    class="rounded-default flex h-7.5 w-110 min-w-0 shrink items-center gap-2 border ps-0.5 pe-1 max-md:w-26 max-md:justify-center"
    :class="
      over
        ? 'border-border-default bg-surface-subtle text-text-body'
        : 'border-badge-warning-ol-border bg-status-warning-bg text-status-warning-text'
    "
    role="status"
    data-test="support-session-strip"
  >
    <template v-if="over">
      <span class="flex min-w-0 items-center gap-2 ps-1.5 max-md:ps-0">
        <OIcon name="shield" size="sm" class="shrink-0" />
        <span class="flex min-w-0 flex-col leading-tight">
          <span class="truncate text-xs font-semibold max-md:hidden">{{
            t("supportSessions.strip.ended")
          }}</span>
          <span class="truncate text-xs font-semibold md:hidden">{{
            t("supportSessions.strip.endedShort")
          }}</span>
          <span class="text-2xs truncate max-md:hidden">{{
            t("supportSessions.strip.endedSub")
          }}</span>
        </span>
      </span>
    </template>
    <template v-else>
      <OPopover
        v-model:open="detailsOpen"
        side="bottom"
        align="start"
        content-class="w-110 max-w-[calc(100vw-1.5rem)] p-3.5"
        :aria-label="t('supportSessions.strip.details')"
      >
        <template #trigger>
          <OButton
            variant="ghost-warning"
            size="xs"
            class="h-full min-w-0 flex-1 justify-start max-md:justify-center"
            data-test="support-session-strip-details"
          >
            <OIcon name="shield" size="sm" class="shrink-0" />
            <span class="flex min-w-0 flex-1 flex-col text-start leading-tight max-md:hidden">
              <span class="truncate text-xs font-semibold">
                {{ t("supportSessions.strip.rootAs", { email: banner.actor }) }}
              </span>
              <span class="text-2xs truncate font-normal">{{ secondLine }}</span>
            </span>
            <span
              class="w-16.5 shrink-0 text-xs font-bold tabular-nums"
              :class="
                urgent
                  ? 'bg-button-warning text-button-warning-foreground rounded-default text-center'
                  : 'max-md:text-status-warning-text text-end max-md:w-auto max-md:text-start'
              "
              data-test="support-session-strip-left"
            >
              {{ leftText }}
            </span>
          </OButton>
        </template>
        <div class="flex flex-col gap-2.5" data-test="support-session-strip-popover">
          <div class="text-text-heading flex items-center gap-2 text-sm font-semibold">
            <OIcon name="shield" size="sm" />{{ t("supportSessions.strip.details") }}
          </div>
          <dl class="grid grid-cols-[6rem_1fr] gap-x-3.5 gap-y-2 text-sm">
            <dt class="text-text-secondary">{{ t("supportSessions.strip.actingAs") }}</dt>
            <dd class="text-text-heading break-words">
              {{ t("supportSessions.strip.actingAsValue", { email: banner.actor }) }}
            </dd>
            <template v-if="orgName">
              <dt class="text-text-secondary">{{ t("supportSessions.strip.organization") }}</dt>
              <dd class="text-text-heading break-words">{{ orgName }}</dd>
            </template>
            <dt class="text-text-secondary">{{ t("supportSessions.strip.reason") }}</dt>
            <dd class="text-text-heading break-words">{{ banner.reason }}</dd>
            <dt class="text-text-secondary">{{ t("supportSessions.strip.ends") }}</dt>
            <dd class="text-text-heading">
              {{ t("supportSessions.strip.endsValue", { time: endsAt, left: leftText }) }}
            </dd>
          </dl>
          <span class="text-text-secondary text-xs">{{ t("supportSessions.strip.note") }}</span>
          <div class="flex justify-end">
            <OButton variant="outline" size="sm" @click="askToEnd">
              {{ t("supportSessions.strip.endSession") }}
            </OButton>
          </div>
        </div>
      </OPopover>
      <OButton
        variant="outline"
        size="xs"
        class="shrink-0 max-md:hidden"
        data-test="support-session-strip-end"
        @click="askToEnd"
      >
        {{ t("supportSessions.strip.endSession") }}
      </OButton>
      <span class="sr-only" aria-live="polite">{{
        urgent ? t("supportSessions.strip.underFive") : ""
      }}</span>
    </template>

    <ODialog
      v-model:open="confirmOpen"
      size="sm"
      :title="t('supportSessions.strip.endTitle')"
      :secondary-button-label="t('common.cancel')"
      :primary-button-label="t('supportSessions.strip.endSession')"
      primary-button-data-test="support-session-strip-end-confirm"
      @click:secondary="confirmOpen = false"
      @click:primary="endSession"
    >
      <p class="text-text-body m-0 text-sm">{{ t("supportSessions.strip.endBody") }}</p>
    </ODialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import {
  clockTime,
  durationText,
  msToNextBoundary,
  sessionBanner,
  sessionOrgName,
  supportSessionEnded,
} from "@/utils/supportSession";

// Under this, the time reads in minutes and seconds on a filled pill.
const URGENT_MS = 5 * 60_000;

const emit = defineEmits<{ (_e: "end"): void }>();

const { t, locale } = useI18nTyped();
const store = useStore();

const banner = computed(() => sessionBanner(store.state.zoConfig));
const orgName = computed(() => (banner.value ? sessionOrgName(banner.value.expires_at) : ""));
const detailsOpen = ref(false);
const confirmOpen = ref(false);

// A timer set to the next change of the text, so the strip renders nothing in between.
const nowMs = ref(Date.now());
let timer: ReturnType<typeof setTimeout> | undefined;
const remainingMs = computed(() =>
  banner.value ? banner.value.expires_at / 1000 - nowMs.value : 0,
);

function tick() {
  clearTimeout(timer);
  nowMs.value = Date.now();
  if (!banner.value) return;
  if (remainingMs.value <= 0) {
    supportSessionEnded.value = true;
    return;
  }
  timer = setTimeout(tick, msToNextBoundary(remainingMs.value, URGENT_MS));
}

watch(() => banner.value?.expires_at, tick, { immediate: true });
onScopeDispose(() => clearTimeout(timer));

const over = computed(() => supportSessionEnded.value);
const urgent = computed(() => remainingMs.value < URGENT_MS);
const leftText = computed(() => durationText(t, remainingMs.value, URGENT_MS));
const endsAt = computed(() =>
  banner.value ? clockTime(banner.value.expires_at, nowMs.value, locale.value) : "",
);
const secondLine = computed(() =>
  raw([orgName.value, banner.value?.reason ?? ""].filter(Boolean).join(" · ")),
);

function askToEnd() {
  detailsOpen.value = false;
  confirmOpen.value = true;
}

function endSession() {
  confirmOpen.value = false;
  emit("end");
}
</script>
