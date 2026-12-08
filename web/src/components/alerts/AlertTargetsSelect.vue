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
  Combined alert "Destinations" target selector — a single grouped multi-select
  covering both alert Destinations and (enterprise-only) Workflows, replacing the
  two separate dropdowns. The backend keeps two fields (`destinations: string[]`
  of names, `workflows: string[]` of ids), so option values are TYPE-TAGGED
  (`dest:<name>` / `wf:<id>`) and split back apart on change — the payload wiring,
  validation, and backend contract are unchanged.

  `workflowsEnabled` (interactive) and `workflowsLocked` (visible, disabled) are
  two different reasons the Workflows group might not be pickable: an edition
  that doesn't unlock workflows at all shows the group LOCKED (so it stays
  discoverable); an entitled deployment with the backend `/config` flag
  `workflows_enabled` off just HIDES it, same as before. Only when neither is
  true does the control fall back to a plain Destinations dropdown.
  Only the control row lives here; the field label + inline required-error stay
  in the parent (AlertSettings) so the two alert-type layouts keep their chrome.
-->
<template>
  <div
    :class="['flex items-center max-md:flex-wrap max-md:gap-y-2', wrap ? 'flex-wrap gap-y-2' : '']"
  >
    <div v-if="showsList" class="w-full" data-test="alert-destinations-list">
      <OCheckboxGroup
        v-if="listOptions.length"
        :model-value="model"
        :aria-label="t('alerts.destination')"
        @update:model-value="onUpdate"
      >
        <!-- Two columns wrap each name over its meta, so they only pay off for a long list. -->
        <div
          class="grid gap-x-4 gap-y-1"
          :class="
            listOptions.length > 8
              ? 'grid-cols-[repeat(auto-fill,minmax(15rem,1fr))]'
              : 'grid-cols-1'
          "
        >
          <OCheckbox
            v-for="option in listOptions"
            :key="option.value"
            :value="option.value"
            :label="option.listLabel ?? option.label"
            class="py-0.5"
            data-test="alert-destinations-list-option"
          >
            <template v-if="option.listMeta" #label>
              <span class="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
                <span class="text-text-body text-sm break-words">{{ option.label }}</span>
                <span
                  class="text-text-secondary text-xs break-words"
                  data-test="alert-destinations-list-option-meta"
                  >{{ option.listMeta }}</span
                >
              </span>
            </template>
          </OCheckbox>
        </div>
      </OCheckboxGroup>
      <p v-else class="text-text-secondary m-0 text-sm" data-test="alert-destinations-list-empty">
        {{ t("alerts.sections.noDestinationsYet") }}
      </p>
    </div>
    <OSelect
      v-else
      :model-value="model"
      :aria-label="t('alerts.destination')"
      :options="options"
      multiple
      :placeholder="placeholder"
      :error="error"
      :collapsible-groups="workflowsEnabled"
      pin-selected-in-groups
      :dropdown-style="describe ? DESCRIBED_MENU : undefined"
      :option-size="describe ? streamRowSize : undefined"
      :group-header-class="describe ? GROUP_HEADER_CLASS : undefined"
      class="max-w-[18.75rem] min-w-[11.25rem] max-md:max-w-none max-md:min-w-0 max-md:flex-1 max-md:basis-[calc(100%-2rem)]"
      :class="[wrap && 'flex-1', oneLine && 'min-w-0!']"
      :data-test="`${testPrefix}alert-destinations-select`"
      @update:model-value="onUpdate"
    >
      <template #empty>{{
        workflowsEnabled
          ? t("alerts.alertSettings.noTargetsAvailable")
          : t("alerts.alertSettings.noDestinationsAvailable")
      }}</template>
      <template v-if="describe" #option="{ option }">
        <span class="flex min-w-0 flex-col gap-0.5">
          <OTruncatedText class="text-compact leading-5 font-medium">{{
            option.label
          }}</OTruncatedText>
          <OTruncatedText
            v-if="option.detail || option.badge"
            class="text-text-secondary text-xs leading-4 font-normal"
            >{{ option.detail ?? option.badge }}</OTruncatedText
          >
        </span>
      </template>
    </OSelect>

    <OButton
      v-if="!oneLine"
      :data-test="`${testPrefix}alert-settings-refresh-destinations-btn`"
      class="ms-1"
      variant="ghost"
      size="icon-circle-sm"
      :title="t('alerts.alertSettings.refreshDestinations')"
      @click="emit('refresh')"
    >
      <OIcon name="refresh" size="sm" />
    </OButton>
    <OButton
      v-if="!oneLine"
      :data-test="`${testPrefix}create-destination-btn`"
      variant="outline"
      size="sm"
      class="ms-2 max-md:ms-0"
      @click="emit('create-destination')"
    >
      {{ t("alerts.alertSettings.addNewDestination") }}
    </OButton>
    <OButton
      v-if="workflowsEnabled && !noWorkflowButton"
      data-test="create-workflow-btn"
      variant="outline"
      size="sm"
      class="ms-2"
      @click="emit('create-workflow')"
    >
      {{ t("workflow.create") }}
    </OButton>
    <!-- Locked (not hidden): the family supports workflow routing, but this
         edition doesn't unlock it — kept as the discovery point since the
         dropdown's own "Workflows" header has no icon/tooltip slot to attach. -->
    <OTooltip
      v-else-if="workflowsLicenseLocked && !noWorkflowButton"
      :content="workflowsLockMessage"
    >
      <span class="ms-2 inline-flex">
        <OButton
          data-test="create-workflow-btn"
          variant="outline"
          size="sm"
          icon-left="lock"
          disabled
        >
          {{ t("workflow.create") }}
        </OButton>
      </span>
    </OTooltip>
    <template v-else-if="workflowsLocked && !noWorkflowButton">
      <OButton
        data-test="create-workflow-btn"
        variant="outline"
        size="sm"
        class="ms-2"
        @click="openUpgradeDialog"
      >
        <template #icon-left><OIcon name="lock" size="sm" class="lock-chip" /></template>
        {{ t("workflow.create") }}
      </OButton>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { GROUP_HEADER_CLASS, streamRowSize } from "@/composables/alerts/useStreamDiscovery";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OCheckboxGroup from "@/lib/forms/Checkbox/OCheckboxGroup.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import type { DestinationDescription } from "@/utils/alerts/destinationDescription";

const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();

interface Option {
  label: I18nText;
  value: string;
  listLabel?: I18nText;
  /** What the destination is, who it reaches and how many alerts already use it. */
  listMeta?: I18nText;
  /** Second dropdown line, drawn by our #option slot. Not `subLabel`: that switches OSelect's row to a stacked layout and pushes the checkbox above the name. */
  detail?: I18nText;
  searchText?: string;
}
// Option lists may be plain strings (destinations = `getFormattedDestinations`
// returns names) or `{label,value}` objects (workflows). Normalized below.
type RawOption = string | Option;
const props = defineProps<{
  destinations: string[];
  workflows: string[];
  destinationOptions: RawOption[];
  workflowOptions: RawOption[];
  workflowsEnabled: boolean;
  /** Family supports workflows but this edition doesn't unlock them — show the group locked instead of hiding it. */
  workflowsLocked?: boolean;
  workflowsLicenseLocked?: boolean;
  workflowsLockMessage?: I18nText;
  /** Display names by id for selected workflows the closed group cannot list. */
  lockedWorkflowNames?: Record<string, string>;
  error?: boolean;
  placeholder?: I18nText;
  /** Let the buttons drop to a second line when the row is narrower than the controls. */
  wrap?: boolean;
  /** Show the targets as checkboxes while there are few enough to scan. */
  list?: boolean;
  /** The parent offers New workflow itself, so the row draws no workflow button. */
  noWorkflowButton?: boolean;
  /** The picker has the line to itself; the caller draws refresh and New destination (opt-in). */
  oneLine?: boolean;
  /** Type and target per destination name, so each row says where it delivers (opt-in). */
  describe?: Record<string, DestinationDescription>;
  /** Destinations alerts on this stream already send to, most used first: listed first under Suggested. */
  suggested?: { name: string; alertCount: number }[];
  /** Prepended to every data-test, so two pickers on one form stay distinct. */
  dataTestPrefix?: string;
}>();

const emit = defineEmits<{
  (e: "update:destinations", value: string[]): void;
  (e: "update:workflows", value: string[]): void;
  (e: "refresh"): void;
  (e: "create-destination"): void;
  (e: "create-workflow"): void;
}>();

const { t } = useI18nTyped();
const testPrefix = computed(() => props.dataTestPrefix ?? "");

// Room for "<type> · <reason>" under each name.
const DESCRIBED_MENU = { width: "min(26rem, calc(100vw - 1.5rem))" };
const DEST = "dest:";
const LIST_MAX = 8;
const WF = "wf:";

// Every list below is API-backed, so a failed or partially-loaded fetch can hand
// us null/undefined entries — `getFormattedDestinations` maps `destination.name`,
// which is `undefined` for any malformed row, and an unreachable backend yields
// exactly that. These lists are read inside computeds during render, so ONE bad
// entry used to throw and blank the whole alert form. Drop bad entries instead: a
// missing option is a missing row, never a broken page.
const isFilled = <T,>(v: T | null | undefined): v is T => v !== null && v !== undefined && v !== "";

// The selection as one tagged array, derived from the two backend fields.
const propsCombined = computed<string[]>(() => [
  ...(props.destinations || []).filter(isFilled).map((d) => `${DEST}${d}`),
  ...(props.workflows || []).filter(isFilled).map((w) => `${WF}${w}`),
]);

// Internal ORDERED model the OSelect binds to. We keep our own copy so the
// round-trip (onUpdate → parent → props → propsCombined) doesn't feed a
// reordered array back into the control. `propsCombined` forces "destinations
// first, then workflows", which differs from the user's click order; binding
// that directly makes reka re-reconcile every change — the visible "shake" once
// both groups have a selection. So we sync from props only when the value SET
// actually changes (external reset / edit load), never on our own echo.
const model = ref<string[]>(propsCombined.value);
const sameSet = (a: string[], b: string[]) => {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((v) => s.has(v));
};
watch(propsCombined, (next) => {
  if (!sameSet(next, model.value)) model.value = next;
});

// Grouped, type-tagged options. Headers + Workflows group only when enterprise;
// in OSS this is a plain destinations list (unchanged behavior).
// Normalize a raw option (string or {label,value}) to a { name, label } pair.
// Returns null for anything unusable (see the isFilled note above) so the caller
// can drop it rather than render a `dest:undefined` row or throw.
const norm = (o: RawOption): { name: string; label: I18nText } | null => {
  if (!isFilled(o)) return null;
  if (typeof o === "string") return { name: o, label: raw(o) };
  if (!isFilled((o as Option).value)) return null;
  const value = String((o as Option).value);
  return { name: value, label: (o as Option).label ?? raw(value) };
};

// The chip keeps the bare name; the row and the search also carry type and target.
const described = (name: string, label: I18nText): Partial<Option> => {
  const detail = props.describe?.[name];
  if (!detail) return {};
  const params = { name: label, type: detail.type, target: detail.target };
  const facts = [detail.type, detail.target].filter((fact): fact is I18nText => !!fact);
  // A suggested row already leads with its own alert count, so the org-wide one would repeat it.
  const isSuggested = props.suggested?.some((s) => s.name === name);
  if (typeof detail.usedBy === "number" && !isSuggested) {
    facts.push(t("alerts.form.destination.usedBy", { count: detail.usedBy }, detail.usedBy));
  }
  const usage =
    typeof detail.usedBy === "number" && detail.usedBy > 0
      ? t("alerts.destinationPicker.usedInOrg", { count: detail.usedBy }, detail.usedBy)
      : t("alerts.destinationPicker.notUsed");
  return {
    detail: t("alerts.destinationPicker.row", { type: detail.type, reason: usage }),
    listLabel: detail.target
      ? t("alerts.form.destination.row", params)
      : t("alerts.form.destination.rowNoTarget", params),
    listMeta: raw(facts.join(" · ")),
    searchText: [detail.type, detail.target].filter(Boolean).join(" "),
  };
};

const toTagged = (list: RawOption[] | undefined, tag: string) =>
  (list || [])
    .map(norm)
    .filter(isFilled)
    .map(({ name, label }) => ({
      label,
      value: `${tag}${name}`,
      ...(tag === DEST ? described(name, label) : {}),
    }));

// A selected name absent from its options list — flagged, not dropped, so it stays until removed.
const missingOptions = (
  selected: string[] | undefined,
  known: { value: string }[],
  tag: string,
) => {
  const knownValues = new Set(known.map((o) => o.value));
  return (selected || [])
    .filter(isFilled)
    .map((v) => `${tag}${v}`)
    .filter((v) => !knownValues.has(v))
    .map((value) => ({
      label: raw(value.slice(tag.length)),
      value,
      badge: t("alert_dependencies.missingTag"),
      badgeMuted: true,
    }));
};

// A selected workflow with no list to come from still needs a row, or OSelect prints its raw value.
const unlistedWorkflows = () =>
  (props.workflows || []).filter(isFilled).map((id) => {
    const name = props.lockedWorkflowNames?.[id];
    return {
      label: name ? raw(name) : t("alerts.alertSettings.lockedWorkflowFallback"),
      value: `${WF}${id}`,
    };
  });

// Suggested first when there is any, then every other destination; a destination shows once.
const destinationGroups = (dests: Option[], missing: Option[], headed: boolean) => {
  const byValue = new Map(dests.map((option) => [option.value, option]));
  const suggested = (props.suggested ?? [])
    .filter(({ name }) => byValue.has(`${DEST}${name}`))
    .map(({ name, alertCount }): Option => {
      const option = byValue.get(`${DEST}${name}`)!;
      const reason = t("alerts.form.destination.usedOnStream", { count: alertCount }, alertCount);
      const type = props.describe?.[name]?.type;
      return {
        ...option,
        detail: type
          ? t("alerts.destinationPicker.row", {
              type,
              reason: t("alerts.destinationPicker.usedOnStream", { count: alertCount }, alertCount),
            })
          : reason,
        listMeta: option.listMeta ? raw(`${reason} · ${option.listMeta}`) : reason,
      };
    });
  const taken = new Set(suggested.map((option) => option.value));
  const rest = [...dests.filter((option) => !taken.has(option.value)), ...missing];
  if (!suggested.length) {
    return headed && rest.length
      ? [{ header: true, label: t("alerts.alertSettings.targetsDestinationsGroup") }, ...rest]
      : rest;
  }
  return [
    { header: true, label: t("alerts.discovery.groupSuggested") },
    ...suggested,
    ...(rest.length
      ? [{ header: true, label: t("alerts.destinationPicker.groupAll") }, ...rest]
      : []),
  ];
};

const options = computed(() => {
  const dests = toTagged(props.destinationOptions, DEST);
  const missingDests = missingOptions(props.destinations, dests, DEST);
  if (!props.workflowsEnabled && !props.workflowsLocked) {
    return [...destinationGroups(dests, missingDests, false), ...unlistedWorkflows()];
  }
  const workflowsHeader = { header: true, label: t("alerts.alertSettings.targetsWorkflowsGroup") };
  if (!props.workflowsEnabled) {
    // The header stays for discovery; only what the alert already selected sits under it, to remove.
    return [
      ...destinationGroups(dests, missingDests, true),
      workflowsHeader,
      ...unlistedWorkflows().map((option) => ({
        ...option,
        badge: t("alerts.alertSettings.lockedTargetBadge"),
        badgeMuted: true,
      })),
    ];
  }
  const wfs = toTagged(props.workflowOptions, WF);
  const missingWfs = missingOptions(props.workflows, wfs, WF);
  return [...destinationGroups(dests, missingDests, true), workflowsHeader, ...wfs, ...missingWfs];
});

const listOptions = computed(() =>
  options.value.filter((option): option is Option => !("header" in option)),
);
// Workflow groups and missing/locked badges only render in the dropdown, so the list is for plain destinations.
const showsList = computed(
  () =>
    props.list &&
    listOptions.value.length <= LIST_MAX &&
    listOptions.value.every((option) => !("badge" in option) && option.value.startsWith(DEST)),
);

// Split the tagged selection back into the two backend fields. Keep the control's
// own order in `model` so the chips don't jump when props round-trip back.
const onUpdate = (vals: unknown) => {
  // Strings only — `v.startsWith` below would throw on a null the control ever
  // handed back, taking the form down on a click rather than on load.
  const arr = (Array.isArray(vals) ? vals : []).filter((v): v is string => typeof v === "string");
  model.value = arr;
  const dests = arr.filter((v) => v.startsWith(DEST)).map((v) => v.slice(DEST.length));
  const wfs = arr.filter((v) => v.startsWith(WF)).map((v) => v.slice(WF.length));
  emit("update:destinations", dests);
  emit("update:workflows", wfs);
};
</script>
