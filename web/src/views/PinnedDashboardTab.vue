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
  <div class="pinned-dashboard-tab flex h-full min-h-0 flex-col">
    <LicenseDeniedState
      v-if="dashboardsLocked || licenseDenied"
      :features="licenseDenied ?? ['dashboards']"
      data-test="pinned-dashboard-license-denied"
    />
    <!-- Skeleton mirrors the loaded layout (toolbar + panels grid) so the
         transition to real content is stable, instead of flat full-width bars. -->
    <div v-else-if="isLoading" class="flex h-full min-h-0 flex-col">
      <div
        class="border-border-default flex shrink-0 items-center justify-end gap-2 border-b px-4 py-2"
      >
        <div class="w-48"><OSkeleton class="h-8" /></div>
        <div class="w-24"><OSkeleton class="h-8" /></div>
        <div class="w-8"><OSkeleton class="h-8" /></div>
      </div>
      <div class="min-h-0 flex-1 overflow-hidden p-4">
        <div class="grid h-full grid-cols-1 gap-4 md:grid-cols-2">
          <div
            v-for="i in 4"
            :key="i"
            class="rounded-default border-border-default flex min-h-40 flex-col gap-3 border p-4"
          >
            <div class="flex items-center justify-between">
              <div class="w-40"><OSkeleton class="h-4" /></div>
              <div class="w-4"><OSkeleton class="h-4" /></div>
            </div>
            <OSkeleton class="min-h-24 flex-1" />
          </div>
        </div>
      </div>
    </div>
    <template v-else-if="dashboardData">
      <div
        class="border-border-default flex shrink-0 items-center justify-end gap-2 border-b px-4 py-2"
      >
        <DateTimePickerDashboard
          v-if="selectedDate"
          ref="dateTimePicker"
          size="sm"
          v-model="selectedDate"
          calendar-presets
          @hide="setTime"
          data-test="pinned-dashboard-date-time-picker"
        />
        <AutoRefreshInterval
          v-model="refreshInterval"
          trigger
          :min-refresh-interval="store.state?.zoConfig?.min_auto_refresh_interval || 5"
          @trigger="refreshData"
          size="sm"
        />
        <!-- The tooltip would only repeat the visible label, so it shows on phones alone. -->
        <OTooltip :content="t('common.refresh')" :disabled="!isMobile">
          <OButton
            variant="primary"
            :size="isMobile ? 'icon-toolbar' : 'sm-toolbar'"
            icon-left="refresh"
            :aria-label="t('common.refresh')"
            data-test="pinned-dashboard-refresh-btn"
            @click="refreshData"
          >
            <template v-if="!isMobile">{{ t("common.refresh") }}</template>
          </OButton>
        </OTooltip>
      </div>
      <div class="min-h-0 flex-1 overflow-auto">
        <RenderDashboardCharts
          ref="renderRef"
          :view-only="true"
          :show-tabs="true"
          :allow-point-explore="true"
          :auto-tooltip-time-format="true"
          :frame="false"
          :dashboard-data="dashboardData"
          :current-time-obj="currentTimeObj"
          :initial-variable-values="{}"
        />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, watch, nextTick, provide } from "vue";
import { useStore } from "vuex";
import { getConsumableRelativeTime } from "@/utils/date";
import { getDashboard } from "@/utils/commons";
import { arePickerValuesEqual, isUsablePickerValue } from "@/utils/dashboard/panelTimeUtils";
import useNotifications from "@/composables/useNotifications";
import RenderDashboardCharts from "@/views/Dashboards/RenderDashboardCharts.vue";
import DateTimePickerDashboard from "@/components/DateTimePickerDashboard.vue";
import AutoRefreshInterval from "@/components/AutoRefreshInterval.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useI18nTyped } from "@/types/i18n";
import useBreakpoint from "@/composables/useBreakpoint";
import { useAutoRunToggle } from "@/composables/dashboard/useAutoRunToggle";
import LicenseDeniedState from "@/components/common/LicenseDeniedState.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { licenseDeniedFeatures } from "@/utils/featureGate";

interface PickerDate {
  valueType?: string;
  type?: string;
  startTime?: number | null;
  endTime?: number | null;
  relativeTimePeriod?: string;
}

interface DefaultDatetimeDuration {
  type?: string;
  relativeTimePeriod?: string;
  startTime?: number;
  endTime?: number;
}

const MICROS_PER_SECOND = 1_000_000;
const PICKER_CLIP_SLACK_US = 60 * MICROS_PER_SECOND;

const { t } = useI18nTyped();
const { locked: dashboardsLocked } = useLicenseLock("dashboards");
const licenseDenied = ref<string[] | null>(null);
const { isMobile } = useBreakpoint();

const props = defineProps<{ dashboardId: string; folderId: string }>();
const emit = defineEmits<{
  (e: "update-label", label: string): void;
  (e: "unavailable", dashboardId: string, folderId: string): void;
}>();

const store = useStore();
const { showErrorNotification } = useNotifications();
const isLoading = ref(true);
const dashboardData = ref<any>(null);
// RenderDashboardCharts expects currentTimeObj keyed per-panel, falling back
// to the "__global" key when no panel-specific override exists. We only
// ever set the global time here (read-only embedded view, no per-panel UI).
const currentTimeObj = ref<
  Record<string, { start_time?: Date; end_time?: Date; relativeTimePeriod?: string | null }>
>({});
const refreshInterval = ref(0);
const dateTimePicker = ref<any>(null);
const renderRef = ref<any>(null);

// RenderDashboardCharts reads the active tab via inject("selectedTabId").
// ViewDashboard provides it; we must too, or it falls back to "default" and
// filters panels to an empty set (→ "No panels here yet") for any dashboard
// whose panels live on a tab whose id isn't literally "default". We provide a
// reactive ref and set it to the dashboard's first tab id once loaded, mirroring
// ViewDashboard's initial-tab resolution.
const selectedTabId = ref<string | null>(null);
provide("selectedTabId", selectedTabId);

const { isAutoRunOn } = useAutoRunToggle();
provide("dashboardAutoRun", isAutoRunOn);

const LEGACY_LS_TIME_KEY = () => `o2_home_pin_time_${props.dashboardId}`;
const LS_TIME_KEY = () => `o2_home_pin_time_v2_${props.dashboardId}`;

const selectedDate = ref<PickerDate | null>(null);

// Old loads saved the 15m fallback unasked, so only a different legacy range is a real user pick.
const isLegacyFallback = (date: PickerDate) =>
  (date.valueType ?? date.type) === "relative" && date.relativeTimePeriod === "15m";

const parsePickerDate = (raw: string): PickerDate | null => {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const date = value as PickerDate;
    return (date.valueType || date.type) && isUsablePickerValue(date) ? date : null;
  } catch {
    return null;
  }
};

function migrateLegacySavedDate() {
  const legacy = localStorage.getItem(LEGACY_LS_TIME_KEY());
  if (legacy === null) return;
  const date = parsePickerDate(legacy);
  if (localStorage.getItem(LS_TIME_KEY()) === null && date && !isLegacyFallback(date)) {
    localStorage.setItem(LS_TIME_KEY(), legacy);
  }
  localStorage.removeItem(LEGACY_LS_TIME_KEY());
}

function loadSavedDate(): PickerDate | null {
  try {
    migrateLegacySavedDate();
    const raw = localStorage.getItem(LS_TIME_KEY());
    if (raw === null) return null;
    const date = parsePickerDate(raw);
    if (!date) localStorage.removeItem(LS_TIME_KEY());
    return date;
  } catch {
    // ignore storage failures (e.g. blocked access, private mode)
  }
  return null;
}

const dashboardDefaultDate = (duration?: DefaultDatetimeDuration): PickerDate => {
  const isAbsolute = (duration?.type ?? "relative") !== "relative";
  if (isAbsolute && duration?.startTime && duration.endTime) {
    return { valueType: "absolute", startTime: duration.startTime, endTime: duration.endTime };
  }
  return {
    valueType: "relative",
    startTime: null,
    endTime: null,
    relativeTimePeriod: (!isAbsolute && duration?.relativeTimePeriod) || "15m",
  };
};

const near = (a: unknown, b: unknown, slackUs: number) =>
  Math.abs(Number(a) - Number(b)) <= slackUs;

// The picker's mount emit re-encodes the loaded range at whole seconds and may clip a future end to now.
const isPickerReplay = (emitted: PickerDate, loaded: PickerDate, nowUs: number) => {
  if (arePickerValuesEqual(emitted, loaded)) return true;
  const isAbsolute = (date: PickerDate) => (date.valueType ?? date.type) === "absolute";
  if (!isAbsolute(emitted) || !isAbsolute(loaded)) return false;
  const end = Number(emitted.endTime);
  const clipped = end < Number(loaded.endTime) && near(end, nowUs, PICKER_CLIP_SLACK_US);
  return (
    near(emitted.startTime, loaded.startTime, MICROS_PER_SECOND) &&
    (near(end, loaded.endTime, MICROS_PER_SECOND) || clipped)
  );
};

const isNotFound = (err: unknown) =>
  (err as { response?: { status?: number } } | null)?.response?.status === 404;

// Resolve the current window (in epoch-µs) from selectedDate WITHOUT depending
// on the DateTimePickerDashboard ref. The picker mounts a render cycle after
// dashboardData is set, so on initial load its ref is still null when panels
// first ask for the time — relying on it left currentTimeObj empty ({}), and
// every panel bailed in usePanelDataLoader with "invalid/missing time → no
// query". Computing straight from selectedDate makes the __global time
// available immediately, so panels fire their queries on first render.
const resolveWindow = (): { startTime: number; endTime: number } | null => {
  const d = selectedDate.value;
  if (!d) return null;
  const type = d.valueType ?? d.type;
  if (type === "relative" && d.relativeTimePeriod) {
    const rel = getConsumableRelativeTime(d.relativeTimePeriod, store.state.timezone);
    if (rel?.startTime && rel?.endTime) {
      return { startTime: rel.startTime, endTime: rel.endTime };
    }
  }
  // absolute: startTime/endTime already epoch-µs
  if (d.startTime && d.endTime) {
    return { startTime: d.startTime, endTime: d.endTime };
  }
  return null;
};

const setTime = () => {
  const win = resolveWindow();
  if (win) {
    // win.{start,end}Time are epoch-MICROSECONDS. The panel pipeline expects
    // __global Dates whose .getTime() yields the microsecond value directly
    // (ViewDashboard does new Date(getConsumableDateTime().startTime) with the
    // same µs input). Do NOT divide by 1000 — that produced a millisecond Date,
    // so the query sent a 1000×-too-small window (≈1970) and matched no data
    // ("No Data" despite the query firing). Pass the µs value straight to Date.
    currentTimeObj.value = {
      __global: {
        start_time: new Date(win.startTime),
        end_time: new Date(win.endTime),
        relativeTimePeriod: selectedDate.value?.relativeTimePeriod,
      },
    };
  }
};

const saveTime = () => {
  try {
    localStorage.setItem(LS_TIME_KEY(), JSON.stringify(selectedDate.value));
  } catch {
    // ignore storage failures (e.g. quota, private mode)
  }
};

const refreshData = () => {
  setTime();
  renderRef.value?.commitAllVariables();
};

let loadSeq = 0;
let pickerBaseline: PickerDate | null = null;
const load = async () => {
  if (dashboardsLocked.value) return;
  // A pin switch mid-load starts a newer load; the older one must not touch state.
  const seq = ++loadSeq;
  licenseDenied.value = null;
  isLoading.value = true;
  try {
    // Use the shared getDashboard util (same as ViewDashboard) — NOT the raw
    // service. It unwraps the versioned API envelope (data.v5), runs schema
    // conversion to the current tabs[].panels shape, and ensures variables.
    // The raw service returns {version, v5:{...}} whose top level has no `tabs`,
    // which made RenderDashboardCharts render "No panels here yet".
    const dashboard = await getDashboard(store, props.dashboardId, props.folderId);
    if (seq !== loadSeq || dashboardsLocked.value) return;

    // getDashboard returns {} (not a throw) for a missing/deleted dashboard.
    if (!dashboard || typeof dashboard !== "object" || !dashboard.title) {
      emit("unavailable", props.dashboardId, props.folderId);
      return;
    }

    dashboardData.value = dashboard;
    emit("update-label", dashboard.title);
    // Select the first tab so RenderDashboardCharts renders its panels (the
    // read-only embed has no tab UI to pick another). Without this the injected
    // selectedTabId stays null/"default" and the panel list resolves empty.
    selectedTabId.value = dashboard.tabs?.[0]?.tabId ?? "default";
    selectedDate.value = loadSavedDate() ?? dashboardDefaultDate(dashboard.defaultDatetimeDuration);
    pickerBaseline = selectedDate.value;
    await nextTick();
    if (seq !== loadSeq) return;
    setTime();
  } catch (err) {
    if (seq !== loadSeq) return;
    // A license denial is never "unavailable": that emit deletes the org-wide pin for everyone.
    const denied = licenseDeniedFeatures(err);
    if (denied) licenseDenied.value = denied.length ? denied : ["dashboards"];
    else if (dashboardsLocked.value) return;
    else if (isNotFound(err)) emit("unavailable", props.dashboardId, props.folderId);
    else showErrorNotification(t("dashboard.addSettingVariable.failedToLoadDashboard"));
  } finally {
    if (seq === loadSeq) isLoading.value = false;
  }
};

onMounted(load);
watch(() => props.dashboardId, load);
// The org config, with its license states, can land after the first load started.
watch(dashboardsLocked, (locked) => {
  if (locked) dashboardData.value = null;
  else void load();
});

// Recompute the window whenever the selected range changes. The
// DateTimePickerDashboard updates its v-model (selectedDate) on Apply /
// relative-period / absolute change, but only emits @hide when the dropdown
// closes — relying on @hide alone meant clicking Apply did not rebuild
// currentTimeObj, so panels never re-queried for the new range. Watching
// selectedDate directly (deep) covers every change path. Skip while the initial
// dashboard load is still running — load() calls setTime() itself.
watch(
  selectedDate,
  (next, previous) => {
    if (isLoading.value) return;
    setTime();
    const loaded = pickerBaseline;
    pickerBaseline = null;
    if (loaded && next && isPickerReplay(next, loaded, Date.now() * 1000)) return;
    if (!arePickerValuesEqual(next, previous)) saveTime();
  },
  { deep: true },
);
</script>
