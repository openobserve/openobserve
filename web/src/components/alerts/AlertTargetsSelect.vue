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
  Alert "Destinations" multi-select: destination names in, destination names out.
  Given `autoResolveOptions`, it is one grouped select of destinations and
  AutoResolves, with values tagged `dest:<name>` / `ar:<id>` and split back on change.
  Only the control row lives here; the field label + inline required-error stay
  in the parent (AlertSettings) so the two alert-type layouts keep their chrome.
-->
<template>
  <div class="flex flex-wrap items-center gap-y-2">
    <OSelect
      :model-value="model"
      :aria-label="t('alerts.destination')"
      :options="options"
      multiple
      :placeholder="placeholder"
      :error="error"
      :collapsible-groups="grouped"
      pin-selected-in-groups
      :dropdown-style="describe ? DESCRIBED_MENU : undefined"
      :option-size="describe ? streamRowSize : undefined"
      :group-header-class="describe ? GROUP_HEADER_CLASS : undefined"
      class="max-w-[18.75rem] min-w-[11.25rem] max-md:max-w-none max-md:min-w-0 max-md:flex-1 max-md:basis-[calc(100%-2rem)]"
      :class="wrap && 'flex-1'"
      :data-test="`${testPrefix}alert-destinations-select`"
      @update:model-value="onUpdate"
    >
      <template #empty>{{ t("alerts.alertSettings.noDestinationsAvailable") }}</template>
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
      :data-test="`${testPrefix}create-destination-btn`"
      variant="outline"
      size="sm"
      class="ms-2 max-md:ms-0"
      @click="emit('create-destination')"
    >
      {{ t("alerts.alertSettings.addNewDestination") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { GROUP_HEADER_CLASS, streamRowSize } from "@/composables/alerts/useStreamDiscovery";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import type { DestinationDescription } from "@/utils/alerts/destinationDescription";

interface Option extends SelectOption {
  value: string;
  listLabel?: I18nText;
  /** Second dropdown line, drawn by our #option slot. Not `subLabel`: that switches OSelect's row to a stacked layout and pushes the checkbox above the name. */
  detail?: I18nText;
  searchText?: string;
}
// Plain names (`getFormattedDestinations`) or `{label,value}` objects. Normalized below.
type RawOption = string | Option;
const props = defineProps<{
  destinations: string[];
  destinationOptions: RawOption[];
  error?: boolean;
  placeholder?: I18nText;
  /** Let the buttons drop to a second line when the row is narrower than the controls. */
  wrap?: boolean;
  /** Type and target per destination name, so each row says where it delivers (opt-in). */
  describe?: Record<string, DestinationDescription>;
  /** Destinations alerts on this stream already send to, most used first: listed first under Suggested. */
  suggested?: { name: string; alertCount: number }[];
  /** Prepended to every data-test, so two pickers on one form stay distinct. */
  dataTestPrefix?: string;
  /** The AutoResolves the alert may start; absent leaves a plain destinations select. */
  autoResolveOptions?: { label: I18nText; value: string }[];
  /** Ids of the picked AutoResolves. */
  autoResolves?: string[];
}>();

const emit = defineEmits<{
  (e: "update:destinations", value: string[]): void;
  (e: "update:autoResolves", value: string[]): void;
  (e: "refresh"): void;
  (e: "create-destination"): void;
}>();

const { t } = useI18nTyped();
const testPrefix = computed(() => props.dataTestPrefix ?? "");

// Room for "<type> · <reason>" under each name.
const DESCRIBED_MENU = { width: "min(26rem, calc(100vw - 1.5rem))" };

// Every list below is API-backed, so a failed or partially-loaded fetch can hand
// us null/undefined entries — `getFormattedDestinations` maps `destination.name`,
// which is `undefined` for any malformed row, and an unreachable backend yields
// exactly that. These lists are read inside computeds during render, so ONE bad
// entry used to throw and blank the whole alert form. Drop bad entries instead: a
// missing option is a missing row, never a broken page.
const isFilled = <T,>(v: T | null | undefined): v is T => v !== null && v !== undefined && v !== "";

const DEST = "dest:";
const AR = "ar:";
const grouped = computed(() => (props.autoResolveOptions?.length ?? 0) > 0);

const selected = computed(() => (props.destinations || []).filter(isFilled));
const fromProps = computed(() =>
  grouped.value
    ? [
        ...selected.value.map((name) => `${DEST}${name}`),
        ...(props.autoResolves || []).filter(isFilled).map((id) => `${AR}${id}`),
      ]
    : selected.value,
);
// The control keeps its own click order: binding back the round trip's "destinations first"
// order makes it re-reconcile on every change, so props sync in only when the set changes.
const model = ref<string[]>(fromProps.value);
const sameSet = (a: string[], b: string[]) => {
  const set = new Set(a);
  return a.length === b.length && b.every((v) => set.has(v));
};
watch(fromProps, (next) => {
  if (!sameSet(next, model.value)) model.value = next;
});

// Normalize a raw option (string or {label,value}) to a { name, label } pair.
// Returns null for anything unusable (see the isFilled note above) so the caller
// can drop it rather than render an `undefined` row or throw.
const norm = (o: RawOption): { name: string; label: I18nText } | null => {
  if (!isFilled(o)) return null;
  if (typeof o === "string") return { name: o, label: raw(o) };
  if (!isFilled(o.value)) return null;
  const value = String(o.value);
  return { name: value, label: o.label ?? raw(value) };
};

// The chip keeps the bare name; the row and the search also carry type and target.
const described = (name: string, label: I18nText): Partial<Option> => {
  const detail = props.describe?.[name];
  if (!detail) return {};
  const params = { name: label, type: detail.type, target: detail.target };
  const usage = (usedBy: number) =>
    usedBy > 0
      ? t("alerts.destinationPicker.usedInOrg", { count: usedBy }, usedBy)
      : t("alerts.destinationPicker.notUsed");
  return {
    // The usage list loads on its own and can fail; unknown is not "not used".
    detail:
      typeof detail.usedBy === "number"
        ? t("alerts.destinationPicker.row", { type: detail.type, reason: usage(detail.usedBy) })
        : detail.type,
    listLabel: detail.target
      ? t("alerts.form.destination.row", params)
      : t("alerts.form.destination.rowNoTarget", params),
    searchText: [detail.type, detail.target].filter(Boolean).join(" "),
  };
};

const destinationList = computed<SelectOption[]>(() => {
  const dests: Option[] = (props.destinationOptions || [])
    .map(norm)
    .filter(isFilled)
    .map(({ name, label }) => ({ label, value: name, ...described(name, label) }));
  const byValue = new Map(dests.map((option) => [option.value, option]));
  // A selected name absent from the list — flagged, not dropped, so it stays until removed.
  const missing = selected.value
    .filter((name) => !byValue.has(name))
    .map((name) => ({
      label: raw(name),
      value: name,
      badge: t("alert_dependencies.missingTag"),
      badgeMuted: true,
    }));
  // Suggested first when there is any, then every other destination; a destination shows once.
  const suggested = (props.suggested ?? [])
    .filter(({ name }) => byValue.has(name))
    .map(({ name, alertCount }): Option => {
      const reason = t("alerts.form.destination.usedOnStream", { count: alertCount }, alertCount);
      const type = props.describe?.[name]?.type;
      return {
        ...byValue.get(name)!,
        detail: type
          ? t("alerts.destinationPicker.row", {
              type,
              reason: t("alerts.destinationPicker.usedOnStream", { count: alertCount }, alertCount),
            })
          : reason,
      };
    });
  const taken = new Set(suggested.map((option) => option.value));
  const rest = [...dests.filter((option) => !taken.has(option.value)), ...missing];
  if (!suggested.length) return rest;
  return [
    { header: true, label: t("alerts.discovery.groupSuggested") },
    ...suggested,
    ...(rest.length
      ? [{ header: true, label: t("alerts.destinationPicker.groupAll") }, ...rest]
      : []),
  ];
});

const options = computed<SelectOption[]>(() => {
  if (!grouped.value) return destinationList.value;
  const dests = destinationList.value.map((option) =>
    option.header ? option : { ...option, value: `${DEST}${option.value}` },
  );
  const destinationsHeader = {
    header: true,
    label: t("alerts.alertSettings.targetsDestinationsGroup"),
  };
  return [
    ...(dests.length && !dests[0].header ? [destinationsHeader] : []),
    ...dests,
    { header: true, label: t("alerts.autoresolve.label") },
    ...(props.autoResolveOptions ?? []).map((option) => ({
      label: option.label,
      value: `${AR}${option.value}`,
    })),
  ];
});

const untagged = (values: string[], tag: string) =>
  values.filter((v) => v.startsWith(tag)).map((v) => v.slice(tag.length));

// Strings only: a null the control ever handed back must not reach the parent's payload.
const onUpdate = (vals: unknown) => {
  const picked = (Array.isArray(vals) ? vals : []).filter(
    (v): v is string => typeof v === "string",
  );
  model.value = picked;
  if (!grouped.value) {
    emit("update:destinations", picked);
    return;
  }
  emit("update:destinations", untagged(picked, DEST));
  emit("update:autoResolves", untagged(picked, AR));
};
</script>
