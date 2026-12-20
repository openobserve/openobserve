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

<!--
  The complete "Destination" form field — side label + tooltip, the destinations
  picker, and the inline error — shared by the generic alert form (AlertSettings,
  twice) and the SLO alert form so the field cannot drift between them.

  Ownership split: the PARENT owns the destinations list (options + reload on
  `refresh`) because every parent already fetches it for its own reasons; this
  field owns the "create destination" routing, plain navigation identical from anywhere.
-->
<template>
  <component :is="settingRow ? OSettingRow : 'div'" v-bind="rootProps">
    <div
      v-if="!settingRow"
      class="text-text-heading flex h-7 w-47.5 items-center font-semibold max-md:w-auto"
    >
      {{ labelText }}
      <template v-if="tooltipText">
        <OIcon name="info" size="sm" class="ms-1 cursor-pointer" />
        <OTooltip :content="tooltipText" side="right" />
      </template>
    </div>
    <div class="flex min-w-0 flex-col max-md:w-full">
      <AlertTargetsSelect
        :destinations="destinations"
        :destination-options="destinationOptions"
        :placeholder="placeholder"
        :error="!!error"
        :wrap="wrap"
        :describe="destinationDetails"
        :suggested="suggestedDestinations"
        :data-test-prefix="dataTestPrefix"
        :auto-resolve-options="autoResolveOptions"
        :auto-resolves="autoResolves"
        :disabled="disabled"
        @update:destinations="emit('update:destinations', $event)"
        @update:auto-resolves="emit('update:autoResolves', $event)"
        @refresh="emit('refresh')"
        @create-destination="routeToCreateDestination"
      />
      <div
        v-if="error || showStatus"
        class="flex items-start gap-x-3 pt-1"
        :class="settingRow && 'flex-wrap gap-y-0.5'"
      >
        <!-- role="alert": focusOnFirstError finds stranded errors by this marker.
             The data-test predates the extraction and is asserted by
             AlertSettings.spec, so it keeps its historical name everywhere. -->
        <div
          v-if="error"
          class="text-red-8 text-2xs leading-3"
          data-test="alert-settings-destinations-error"
          role="alert"
        >
          {{ error }}
        </div>
        <!-- Always rendered when asked for, so picking or clearing a destination only
             swaps the text and nothing below moves. Styled as a field hint. -->
        <p
          v-else-if="showStatus"
          class="text-input-help-text m-0 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs"
          :class="settingRow && 'basis-full'"
          :data-test="
            notifiesNobody
              ? 'alert-settings-destinations-note'
              : 'alert-settings-destinations-status'
          "
        >
          <span v-if="statusText">{{ statusText }}</span>
          <template v-for="(lock, index) in statusLocks" :key="lock.feature">
            <span v-if="index > 0">·</span>
            <span
              class="inline-flex items-center gap-1"
              :data-test="`alert-settings-destinations-lock-${lock.feature}`"
            >
              <OIcon name="lock" size="xs" />
              {{ lock.reason }}
            </span>
          </template>
        </p>
      </div>
    </div>
  </component>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";

import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSettingRow from "@/lib/core/SettingRow/OSettingRow.vue";
import AlertTargetsSelect from "@/components/alerts/AlertTargetsSelect.vue";
import { useLockedAffordance } from "@/composables/useLockedAffordance";
import { useLicenseLock } from "@/composables/useFeatureLock";
import type { DestinationDescription } from "@/utils/alerts/destinationDescription";
import type { AlertAutoResolveOption } from "@/components/alerts/useAlertAutoResolvePicks";

type RawOption = string | { label: I18nText; value: string };

const props = withDefaults(
  defineProps<{
    destinations: string[];
    destinationOptions: RawOption[];
    /** Validation message; presence tints the select and renders the row. */
    error?: string;
    /** Override the label; defaults to the alert form's "Destination". */
    label?: string;
    /** The alert has nowhere to send, so the status line says no destination is notified. */
    notifiesNobody?: boolean;
    /** Show the one-line status under the field: where the alert sends, or that it sends nowhere. */
    showStatus?: boolean;
    /** The caller refuses to save without a target, so the empty status says required instead of optional. */
    targetRequired?: boolean;
    /** Shown in the empty picker. Omit where empty means something else (recovery destinations). */
    placeholder?: I18nText;
    /** Override the tooltip; pass "" for alert families that need none. */
    tooltip?: string;
    /** The alert's on-call team, set on the Advanced tab; only the status line reads it. */
    oncallTeam?: string | null;
    /** Let the controls wrap inside a column narrower than the row (opt-in). */
    wrap?: boolean;
    /** Render as an OSettingRow, for forms built from setting rows (opt-in). */
    settingRow?: boolean;
    /** Type and target per destination name, shown in the picker rows (opt-in). */
    destinationDetails?: Record<string, DestinationDescription>;
    /** Destinations alerts on this stream already send to, listed first under Suggested (opt-in). */
    suggestedDestinations?: { name: string; alertCount: number }[];
    /** Prepended to the picker's data-test ids, for a second picker on the same form. */
    dataTestPrefix?: string;
    /** The AutoResolves the alert may start, as the picker's AutoResolve group; absent hides it. */
    autoResolveOptions?: AlertAutoResolveOption[];
    autoResolves?: string[];
    disabled?: boolean;
  }>(),
  {
    notifiesNobody: false,
    showStatus: false,
    wrap: false,
    settingRow: false,
    targetRequired: false,
  },
);

const emit = defineEmits<{
  (e: "update:destinations", value: string[]): void;
  (e: "update:autoResolves", value: string[]): void;
  /** The user asked for a fresh list; the parent reloads destinations. */
  (e: "refresh"): void;
}>();

const { t, locale } = useI18nTyped();
const store = useStore();
const router = useRouter();

const labelText = computed<I18nText>(() =>
  props.label === undefined ? t("alerts.destination") : raw(props.label),
);
// `undefined` means "the default tooltip"; an explicit "" means "none".
const tooltipText = computed<I18nText>(() =>
  props.tooltip === undefined ? t("alerts.alertSettings.destinationsTooltip") : raw(props.tooltip),
);
const rootProps = computed(() =>
  props.settingRow
    ? { label: labelText.value, info: tooltipText.value || undefined, fill: true, wide: true }
    : { class: "flex items-start max-md:flex-col max-md:gap-1" },
);

const { locked: oncallLicenseLocked, lockedReason: oncallLicenseReason } = useLicenseLock("oncall");
const oncallAccess = useLockedAffordance("oncall");
const hasOncallTeam = computed(() => !!props.oncallTeam?.trim());
const statusLocks = computed(() =>
  [
    {
      feature: "oncall",
      kept: oncallLicenseLocked.value && oncallAccess.value.visible && hasOncallTeam.value,
      reason: oncallLicenseReason.value,
    },
  ].filter((lock) => lock.kept),
);

// One name reads better than "1 destination"; more than one is a count.
const noTargetNote = (): I18nText =>
  props.targetRequired
    ? t("alerts.alertSettings.targetRequiredNote")
    : t("alerts.alertSettings.noDestinationNote");

const statusText = computed<I18nText | null>(() => {
  if (props.notifiesNobody) return noTargetNote();
  const parts: string[] = [];
  const { destinations } = props;
  if (destinations.length === 1) parts.push(destinations[0]);
  else if (destinations.length > 1) {
    parts.push(
      t(
        "alert_dependencies.countDestinations",
        { count: destinations.length },
        destinations.length,
      ),
    );
  }
  const autoResolves = props.autoResolveOptions ? (props.autoResolves ?? []) : [];
  const autoResolveName =
    autoResolves.length === 1
      ? props.autoResolveOptions?.find((option) => option.value === autoResolves[0])?.label
      : undefined;
  if (autoResolveName) parts.push(autoResolveName);
  else if (autoResolves.length > 0) {
    parts.push(
      t(
        "alerts.autoresolve.destinations.count",
        { count: autoResolves.length },
        autoResolves.length,
      ),
    );
  }
  // A target the picker does not show. `/config` says false while it is locked or switched off.
  if (parts.length === 0 && hasOncallTeam.value && store.state.zoConfig?.oncall_enabled === true) {
    parts.push(t("alerts.alertSettings.oncallTeamTarget"));
  }
  if (parts.length === 0) {
    return statusLocks.value.length > 0 ? null : noTargetNote();
  }
  const targets = new Intl.ListFormat(locale.value, { type: "conjunction" }).format(parts);
  return t("alerts.alertSettings.sendsToStatus", { targets });
});

// New tab, not navigation: leaving the form here would discard the alert
// being authored.
const routeToCreateDestination = () => {
  const url = router.resolve({
    name: "alertDestinations",
    query: { action: "add", org_identifier: store.state.selectedOrganization.identifier },
  }).href;
  window.open(url, "_blank");
};
</script>
