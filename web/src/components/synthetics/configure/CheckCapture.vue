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
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import type { BrowserCheck } from "@/types/synthetics";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { carriesWriteOnly } from "@/utils/synthetics/writeOnly";

const props = defineProps<{
  check: BrowserCheck;
  /** A Playwright script check also picks its trace, which is off by default. */
  scriptMode?: boolean;
}>();
// Traces and screenshots record typed values, so the server turns capture off for these checks.
const captureOff = computed(() => carriesWriteOnly(props.check));
const emit = defineEmits<{ "update:check": [value: BrowserCheck] }>();

const { t } = useI18nTyped();

const captureOptions = computed(() => [
  { label: t("synthetics.capture.options.always"), value: "always" },
  { label: t("synthetics.capture.options.onFail"), value: "on-fail" },
  { label: t("synthetics.capture.options.off"), value: "off" },
]);

const screenshot = computed({
  get: () => props.check.capture.screenshot,
  set: (v: BrowserCheck["capture"]["screenshot"]) =>
    emit("update:check", {
      ...props.check,
      capture: { ...props.check.capture, screenshot: v },
    }),
});

const trace = computed({
  get: () => props.check.capture.trace ?? "off",
  set: (v: BrowserCheck["capture"]["trace"]) =>
    emit("update:check", {
      ...props.check,
      capture: { ...props.check.capture, trace: v },
    }),
});

const screenshotDescription = computed(() => {
  switch (screenshot.value) {
    case "always":
      return t("synthetics.capture.screenshotDescriptionAlways");
    case "on-fail":
      return t("synthetics.capture.screenshotDescriptionOnFail");
    case "off":
      return t("synthetics.capture.screenshotDescriptionOff");
    default:
      return "";
  }
});
</script>

<template>
  <div class="rounded-default border-border-default mb-4 border">
    <div class="border-border-default flex items-center border-b px-3 py-2.5">
      <div class="rounded-default bg-accent me-2 h-4 w-[0.1875rem] shrink-0" />
      <h3 class="text-text-heading text-base font-semibold">{{ t("synthetics.capture.title") }}</h3>
    </div>
    <div class="flex flex-col gap-4 px-3 py-2">
      <OBanner
        v-if="captureOff"
        variant="info"
        icon="info"
        :content="t('secrets.checkFields.captureOff')"
        data-test="synthetics-check-capture-off-note"
      />
      <div class="flex items-center gap-4">
        <label class="text-text-body w-24 shrink-0 text-sm font-medium">{{
          t("synthetics.capture.screenshot")
        }}</label>
        <OSelect
          v-model="screenshot"
          :options="captureOptions"
          class="w-40!"
          data-test="synthetics-check-capture-screenshot"
        />
        <p class="text-text-secondary text-sm">
          {{ screenshotDescription }}
        </p>
      </div>
      <template v-if="scriptMode">
        <div class="flex items-center gap-4">
          <label class="text-text-body w-24 shrink-0 text-sm font-medium">{{
            t("synthetics.script.trace.label")
          }}</label>
          <OSelect
            v-model="trace"
            :options="captureOptions"
            class="w-40!"
            data-test="synthetics-check-capture-trace"
          />
        </div>
        <OBanner
          v-if="trace !== 'off'"
          variant="warning"
          dense
          :content="t('synthetics.script.trace.warning')"
          data-test="synthetics-check-capture-trace-warning"
        />
      </template>
    </div>
  </div>
</template>
