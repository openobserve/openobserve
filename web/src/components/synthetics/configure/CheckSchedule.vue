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
import { computed, ref, useId, watch } from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { BrowserCheck, BrowserCheckSchedule } from "@/types/synthetics";
import { getCronIntervalDifferenceInSeconds } from "@/utils/queryUtils";
import { cronSaveError } from "@/components/synthetics/CreateBrowserTest.schema";
import { useTimezoneOptions } from "@/composables/useTimezoneOptions";
import { browserTimezone, savedBrowserTimezone } from "@/utils/timezoneAliases";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODate from "@/lib/forms/Date/ODate.vue";
import { useSyntheticPrefillView } from "../prefill/useSyntheticPrefill";
import OTime from "@/lib/forms/Time/OTime.vue";

const props = defineProps<{
  check: BrowserCheck;
  validationErrors?: Record<string, string>;
}>();
const emit = defineEmits<{ "update:check": [value: BrowserCheck] }>();

const { t } = useI18nTyped();
const frequencyLabelId = useId();
const prefill = useSyntheticPrefillView();
const prefillView = computed(() => prefill?.value ?? null);

function updateSchedule(patch: Partial<BrowserCheckSchedule>) {
  emit("update:check", {
    ...props.check,
    schedule: { ...props.check.schedule, ...patch },
  });
}

// ─── frequency preset ─────────────────────────────────────────────────────────

type FrequencyPreset = "1min" | "5min" | "15min" | "30min" | "1hour" | "cron" | "custom";

const frequencyOptions: { label: I18nText; value: FrequencyPreset }[] = [
  { label: t("synthetics.scheduleAlert.frequencyOptions.1min"), value: "1min" },
  { label: t("synthetics.scheduleAlert.frequencyOptions.5min"), value: "5min" },
  { label: t("synthetics.scheduleAlert.frequencyOptions.15min"), value: "15min" },
  { label: t("synthetics.scheduleAlert.frequencyOptions.30min"), value: "30min" },
  { label: t("synthetics.scheduleAlert.frequencyOptions.1hour"), value: "1hour" },
  { label: t("synthetics.scheduleAlert.frequencyOptions.cron"), value: "cron" },
  { label: t("synthetics.scheduleAlert.frequencyOptions.custom"), value: "custom" },
];

function scheduleToPreset(s: BrowserCheckSchedule): FrequencyPreset {
  if (s.type === "cron") return "cron";
  if (s.isCustomFrequency) return "custom";
  const unit = s.intervalUnit ?? "minutes";
  // Every preset is minutes or hours, so a 1-day interval must not read as "1min".
  if (unit !== "minutes" && unit !== "hours") return "custom";
  const mins = unit === "hours" ? (s.intervalValue ?? 1) * 60 : (s.intervalValue ?? 5);
  if (mins === 1) return "1min";
  if (mins === 5) return "5min";
  if (mins === 15) return "15min";
  if (mins === 30) return "30min";
  if (mins === 60) return "1hour";
  return "custom";
}

const frequencyPreset = computed<FrequencyPreset>({
  get: () => scheduleToPreset(props.check.schedule),
  set: (v: FrequencyPreset) => {
    if (v === "cron") {
      const patch: Partial<BrowserCheckSchedule> = { type: "cron", isCustomFrequency: false };
      if (!props.check.schedule.timezone) patch.timezone = savedBrowserTimezone();
      updateSchedule(patch);
    } else if (v === "custom") {
      const cur = props.check.schedule;
      updateSchedule({
        type: "interval",
        intervalValue: cur.intervalValue ?? 10,
        intervalUnit: cur.intervalUnit ?? "minutes",
        cron: "",
        isCustomFrequency: true,
      });
    } else {
      const map: Record<
        Exclude<FrequencyPreset, "custom">,
        { intervalValue: number; intervalUnit: "minutes" | "hours" }
      > = {
        "1min": { intervalValue: 1, intervalUnit: "minutes" },
        "5min": { intervalValue: 5, intervalUnit: "minutes" },
        "15min": { intervalValue: 15, intervalUnit: "minutes" },
        "30min": { intervalValue: 30, intervalUnit: "minutes" },
        "1hour": { intervalValue: 1, intervalUnit: "hours" },
        cron: { intervalValue: 5, intervalUnit: "minutes" },
      };
      updateSchedule({ type: "interval", ...map[v], isCustomFrequency: false });
    }
  },
});

// ─── cron + timezone ──────────────────────────────────────────────────────────

const cron = computed({
  get: () => props.check.schedule.cron ?? "",
  set: (v: string) => {
    cronTouched.value = true;
    updateSchedule({ cron: v });
  },
});

const cronTouched = ref(false);

// Leaving Cron starts it over, so choosing it again is quiet.
watch(
  () => props.check.schedule.type,
  () => (cronTouched.value = false),
);

// Quiet until the field is used or a save refused it; worked out here so it follows every edit.
const cronError = computed(() => {
  const { type, cron: expression } = props.check.schedule;
  if (type !== "cron") return "";
  if (!cronTouched.value && !props.validationErrors?.["schedule.cron"]) return "";
  const saveError = cronSaveError(t, expression);
  if (saveError) return saveError;
  // Informs only: the server decides, and it reads some crons this parser refuses.
  try {
    getCronIntervalDifferenceInSeconds(expression ?? "");
    return "";
  } catch {
    return t("reports.validation.invalidCron");
  }
});

// The stored zone is an option under its own name, so a legacy `Asia/Calcutta` saves back unchanged.
const {
  browserTz,
  browserTimeValue,
  timezoneOptions: zoneOptions,
} = useTimezoneOptions({
  browserEntry: true,
  current: () => props.check.schedule.timezone,
});

// The browser entry's value is persisted and parsed back, so it stays English.
const timezoneOptions = computed(() =>
  zoneOptions.value.map((option) =>
    option.value === browserTimeValue
      ? { label: t("synthetics.scheduleAlert.browserTime", { tz: browserTz }), value: option.value }
      : option,
  ),
);

const timezone = computed({
  get: () => props.check.schedule.timezone || browserTimezone(),
  set: (v: string | number | boolean | null | undefined) =>
    updateSchedule({ timezone: v != null ? String(v) : "UTC" }),
});

// ─── custom interval inputs ───────────────────────────────────────────────────

const customIntervalValue = computed({
  get: () => props.check.schedule.intervalValue ?? 10,
  set: (v: string | number) => updateSchedule({ intervalValue: Number(v) }),
});

const customIntervalUnit = computed({
  get: () => props.check.schedule.intervalUnit ?? "minutes",
  set: (v: string) => updateSchedule({ intervalUnit: v as BrowserCheckSchedule["intervalUnit"] }),
});

const customIntervalUnitOptions = [
  { label: t("synthetics.scheduleAlert.customIntervalUnit.minutes"), value: "minutes" },
  { label: t("synthetics.scheduleAlert.customIntervalUnit.hours"), value: "hours" },
  { label: t("synthetics.scheduleAlert.customIntervalUnit.days"), value: "days" },
  { label: t("synthetics.scheduleAlert.customIntervalUnit.weeks"), value: "weeks" },
  { label: t("synthetics.scheduleAlert.customIntervalUnit.months"), value: "months" },
];

// ─── start type ───────────────────────────────────────────────────────────────

const startType = computed({
  get: () => props.check.schedule.startType ?? "now",
  set: (v: string) => {
    const patch: Partial<BrowserCheckSchedule> = { startType: v as "now" | "later" };
    if (v === "later" && !props.check.schedule.timezone) patch.timezone = savedBrowserTimezone();
    updateSchedule(patch);
  },
});

const startDate = computed({
  get: () => props.check.schedule.startDate ?? "",
  set: (v: string) => updateSchedule({ startDate: v }),
});

const startTime = computed({
  get: () => props.check.schedule.startTime ?? "",
  set: (v: string) => updateSchedule({ startTime: v }),
});
</script>

<template>
  <div class="rounded-default border-border-default mb-4 border">
    <div class="border-border-default flex items-center border-b px-3 py-2.5">
      <div class="rounded-default bg-accent me-2 h-4 w-[0.1875rem] shrink-0" />
      <h3 class="text-text-heading text-base font-semibold">
        {{ t("synthetics.scheduleAlert.schedule") }}
      </h3>
    </div>
    <div class="flex flex-col gap-4 px-3 py-2">
      <!-- ── Frequency + Schedule Now/Later (same row) ───────────────── -->
      <div class="flex flex-wrap items-end gap-8">
        <!-- Frequency -->
        <div>
          <span :id="frequencyLabelId" class="text-text-body mb-1 block text-sm font-medium">
            {{ t("synthetics.scheduleAlert.frequency") }}
          </span>
          <OToggleGroup
            :aria-labelledby="frequencyLabelId"
            v-model="frequencyPreset"
            type="single"
            data-test="synthetics-check-schedule-frequency-toggle"
          >
            <OToggleGroupItem
              v-for="opt in frequencyOptions"
              :key="opt.value"
              :value="opt.value"
              size="sm"
              :data-test="`synthetics-check-schedule-frequency-${opt.value}-item`"
            >
              {{ opt.label }}
            </OToggleGroupItem>
          </OToggleGroup>
        </div>

        <!-- Schedule Now / Later -->
        <div v-if="check.schedule.type !== 'cron'" class="flex items-center gap-2">
          <OToggleGroup
            v-model="startType"
            type="single"
            data-test="synthetics-check-schedule-start-type-toggle"
          >
            <OToggleGroupItem
              value="now"
              size="sm"
              data-test="synthetics-check-schedule-start-now-item"
            >
              {{ t("synthetics.scheduleAlert.scheduleNow") }}
            </OToggleGroupItem>
            <OToggleGroupItem
              value="later"
              size="sm"
              data-test="synthetics-check-schedule-start-later-item"
            >
              {{ t("synthetics.scheduleAlert.scheduleLater") }}
            </OToggleGroupItem>
          </OToggleGroup>
          <OIcon name="info-outline" size="sm" class="text-text-muted cursor-pointer">
            <OTooltip side="right" align="center">
              <template #content>
                {{ t("synthetics.scheduleAlert.scheduleNowTooltip") }}<br />
                {{ t("synthetics.scheduleAlert.scheduleLaterTooltip") }}
              </template>
            </OTooltip>
          </OIcon>
        </div>
      </div>

      <!-- Cron inputs -->
      <div v-if="check.schedule.type === 'cron'" class="flex flex-wrap items-start gap-3">
        <div>
          <div class="text-text-secondary mb-1 font-bold">
            {{ t("synthetics.scheduleAlert.cronExpression") }}
            <OIcon name="info" size="sm" class="text-text-muted ms-1 cursor-pointer">
              <OTooltip side="right" align="center">
                <template #content>
                  <span style="font-size: var(--text-sm); white-space: pre-line">
                    {{ t("reports.cronFormatTooltip") }}
                  </span>
                </template>
              </OTooltip>
            </OIcon>
          </div>
          <OInput
            v-model="cron"
            :placeholder="raw('0 */5 * * * *')"
            class="w-83!"
            data-test="synthetics-check-schedule-cron-input"
            @blur="cronTouched = true"
          />
          <p
            v-if="cronError"
            class="text-status-error-text mt-1 text-xs"
            data-test="synthetics-check-schedule-cron-error"
          >
            {{ cronError }}
          </p>
        </div>
        <OSelect
          v-model="timezone"
          :label="t('synthetics.scheduleAlert.timezone')"
          :options="timezoneOptions"
          class="w-64!"
          data-test="synthetics-check-schedule-timezone-select"
        />
      </div>

      <!-- Custom interval inputs -->
      <div v-if="frequencyPreset === 'custom'" class="flex flex-wrap items-start gap-3">
        <OInput
          v-model="customIntervalValue"
          :label="t('synthetics.scheduleAlert.customIntervalValue')"
          type="number"
          min="1"
          class="w-40!"
          data-test="synthetics-check-schedule-custom-interval-value-input"
        />
        <OSelect
          v-model="customIntervalUnit"
          :label="t('synthetics.scheduleAlert.customIntervalUnit.label')"
          :options="customIntervalUnitOptions"
          class="w-40!"
          data-test="synthetics-check-schedule-custom-interval-unit-select"
        />
      </div>

      <!-- Validation error -->
      <p
        v-if="props.validationErrors?.schedule"
        class="text-status-error-text text-xs"
        data-test="synthetics-check-schedule-error"
      >
        {{ props.validationErrors.schedule }}
      </p>

      <!-- Schedule Later date/time pickers -->
      <div
        v-if="startType === 'later' && check.schedule.type !== 'cron'"
        class="flex flex-wrap items-start gap-3"
      >
        <ODate
          v-model="startDate"
          :label="t('synthetics.scheduleAlert.startDate')"
          data-test="synthetics-check-schedule-start-date-input"
          class="w-40!"
        />
        <OTime
          v-model="startTime"
          :label="t('synthetics.scheduleAlert.startTime')"
          data-test="synthetics-check-schedule-start-time-input"
          class="w-40!"
        />
        <OSelect
          v-model="timezone"
          :label="t('synthetics.scheduleAlert.timezone')"
          :options="timezoneOptions"
          class="w-64!"
          data-test="synthetics-check-schedule-start-timezone-select"
        />
      </div>
      <p
        v-if="prefillView?.runsPerDay"
        class="text-text-secondary text-xs"
        data-test="synthetics-prefill-runs-per-day"
      >
        {{ prefillView.runsPerDay }}
      </p>
    </div>
  </div>
</template>
