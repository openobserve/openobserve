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
  <section
    class="border-border-subtle @container/sources mt-1.5 flex flex-col gap-2.5 border-t pt-4"
    :aria-labelledby="titleId"
    data-test="autoobserve-paging-sources"
  >
    <div class="flex flex-col gap-0.5">
      <span :id="titleId" class="text-text-heading text-sm font-medium">
        {{ t("autoobserveLive.paging.sources.title") }}
      </span>
      <span class="text-text-secondary max-w-160 text-xs leading-relaxed">
        {{ t("autoobserveLive.paging.sources.helper") }}
      </span>
    </div>

    <p
      v-if="groups.length === 0"
      class="text-text-secondary m-0 text-xs leading-4"
      data-test="autoobserve-paging-sources-empty"
    >
      {{ t("autoobserveLive.paging.sources.empty") }}
    </p>
    <div v-else class="flex flex-col gap-3">
      <div
        v-for="group in groups"
        :key="group.by"
        class="flex flex-col gap-1.5"
        data-test="autoobserve-paging-sources-group"
      >
        <span
          v-if="!single"
          class="text-text-secondary text-xs leading-4 font-medium"
          data-test="autoobserve-paging-sources-group-title"
        >
          {{
            t("autoobserveLive.paging.sources.group", {
              type: typeLabel(group.by),
              count: group.entries.length,
            })
          }}
        </span>
        <ul class="border-border-subtle rounded-surface m-0 flex list-none flex-col border p-0">
          <li
            v-for="entry in group.entries"
            :key="entry.value"
            :class="[
              'border-border-subtle grid min-h-9.5 items-center gap-2 border-t py-1 ps-3 pe-1 first:border-t-0',
              single
                ? 'grid-cols-[10.625rem_minmax(0,1fr)_auto]'
                : 'grid-cols-[minmax(0,1fr)_auto]',
            ]"
            data-test="autoobserve-paging-sources-row"
          >
            <span v-if="single" class="text-text-secondary text-xs">{{ typeLabel(entry.by) }}</span>
            <span class="text-text-heading py-1 text-sm wrap-anywhere">{{ entry.value }}</span>
            <OButton
              variant="ghost-muted"
              size="icon-xs"
              icon-left="close"
              :aria-label="
                t('autoobserveLive.paging.sources.remove', {
                  type: typeLabel(entry.by),
                  value: entry.value,
                })
              "
              :loading="removingKey === keyOf(entry)"
              :disabled="saving && removingKey !== keyOf(entry)"
              data-test="autoobserve-paging-sources-remove"
              @click="remove(entry)"
            />
          </li>
        </ul>
      </div>
    </div>

    <div v-if="!adding">
      <OButton
        ref="addButton"
        variant="ghost-primary"
        size="xs"
        icon-left="add"
        class="-ms-2"
        :disabled="atCap"
        :focusable-unavailable="atCap"
        :description-id="atCap ? statusId : undefined"
        data-test="autoobserve-paging-sources-add"
        @click="openAdd"
      >
        {{ t("autoobserveLive.paging.sources.add") }}
      </OButton>
    </div>
    <div
      v-else
      class="border-border-subtle bg-surface-panel rounded-surface grid grid-cols-[13.75rem_minmax(0,1fr)_auto] items-start gap-3 border p-3 @max-xl/sources:grid-cols-1"
      data-test="autoobserve-paging-sources-form"
    >
      <OSelect
        :model-value="by"
        :label="t('autoobserveLive.paging.sources.matchBy')"
        :options="typeOptions"
        :searchable="false"
        size="sm"
        data-test="autoobserve-paging-sources-by"
        @update:model-value="(v) => (by = v as NonProductionSourceBy)"
      />
      <OCombobox
        ref="valueField"
        v-model="value"
        :label="t('autoobserveLive.paging.sources.value')"
        :placeholder="t(PLACEHOLDER_KEYS[by])"
        :items="suggestionItems"
        :error-message="valueError ?? undefined"
        :help-text="suggestionsHelp"
        data-test="autoobserve-paging-sources-value"
      >
        <template v-if="suggestionsEmpty" #empty>{{ suggestionsEmpty }}</template>
      </OCombobox>
      <div class="mt-5.5 flex gap-2 @max-xl/sources:mt-0 @max-xl/sources:justify-end">
        <OButton
          variant="primary"
          size="xs"
          class="min-w-18"
          :loading="saving && removingKey === null"
          :disabled="saving && removingKey !== null"
          data-test="autoobserve-paging-sources-confirm"
          @click="add"
        >
          {{ t("autoobserveLive.paging.sources.confirm") }}
        </OButton>
        <OButton
          variant="ghost"
          size="xs"
          :disabled="saving"
          data-test="autoobserve-paging-sources-cancel"
          @click="cancel"
        >
          {{ t("autoobserveLive.paging.sources.cancel") }}
        </OButton>
      </div>
    </div>

    <!-- Reserved like the switch's status line, so a message never moves the block. -->
    <p
      :id="statusId"
      class="m-0 flex min-h-6 items-start gap-1.5 pt-0.5 text-xs leading-4"
      :class="status?.tone === 'error' ? 'text-status-error-text' : 'text-text-secondary'"
      :role="status?.tone === 'error' ? 'alert' : undefined"
      data-test="autoobserve-paging-sources-status"
    >
      <template v-if="status">
        <OIcon :name="status.icon" size="xs" class="mt-0.5 shrink-0" />
        <span>{{ status.text }}</span>
      </template>
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OCombobox from "@/lib/forms/Combobox/OCombobox.vue";
import type { ComboboxOption } from "@/lib/forms/Combobox/OCombobox.types";
import type {
  AutoObserveReview,
  AutoObserveReviewMember,
  NonProductionSource,
  NonProductionSourceBy,
} from "@/services/autoobserve";
import { autoobserveReviewQuery } from "@/services/autoobserve.queries";
import { pagingWriteErrorText, usePagingSetting } from "./usePagingSetting";

// The server's limits, checked here first so a refusal reads in the user's words.
const MAX_SOURCES = 100;
const MAX_VALUE_CHARS = 256;
const MIN_PREFIX_CHARS = 3;
// Only these kinds are matched against the list; service and source checks are not.
const LISTED_KINDS = new Set(["stream_silence", "stream_drop", "stream_rise"]);
const TYPES: NonProductionSourceBy[] = ["cluster", "namespace", "workload", "stream_prefix"];
const TYPE_KEYS = {
  cluster: "autoobserveLive.paging.sources.types.cluster",
  namespace: "autoobserveLive.paging.sources.types.namespace",
  workload: "autoobserveLive.paging.sources.types.workload",
  stream_prefix: "autoobserveLive.paging.sources.types.stream_prefix",
} as const satisfies Record<NonProductionSourceBy, I18nKey>;
const PLACEHOLDER_KEYS = {
  cluster: "autoobserveLive.paging.sources.placeholders.cluster",
  namespace: "autoobserveLive.paging.sources.placeholders.namespace",
  workload: "autoobserveLive.paging.sources.placeholders.workload",
  stream_prefix: "autoobserveLive.paging.sources.placeholders.stream_prefix",
} as const satisfies Record<NonProductionSourceBy, I18nKey>;

const { t } = useI18nTyped();
const paging = usePagingSetting();
const titleId = useId();
const statusId = useId();

const adding = ref(false);
const by = ref<NonProductionSourceBy>("namespace");
const value = ref("");
const tried = ref(false);
const removingKey = ref<string | null>(null);
const addButton = ref<{ $el: HTMLElement } | null>(null);
const valueField = ref<{ $el: HTMLElement } | null>(null);

const review = useQuery(() => ({
  ...autoobserveReviewQuery(paging.orgId.value),
  enabled: adding.value,
}));

const sources = computed(() => paging.sources.value);
const saving = computed(() => paging.sourcesSaving.value);
const atCap = computed(() => sources.value.length >= MAX_SOURCES);
const single = computed(() => sources.value.length === 1);
const groups = computed(() =>
  TYPES.map((type) => ({
    by: type,
    entries: sources.value
      .filter((e) => e.by === type)
      .sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0)),
  })).filter((g) => g.entries.length > 0),
);
const typeOptions = computed(() =>
  TYPES.map((type) => ({ label: t(TYPE_KEYS[type]), value: type })),
);

const trimmed = computed(() => value.value.trim());
const valueError = computed<I18nText | null>(() => {
  const v = trimmed.value;
  if (!v) return tried.value ? t("autoobserveLive.paging.sources.errors.empty") : null;
  if (chars(v) > MAX_VALUE_CHARS) return t("autoobserveLive.paging.sources.errors.long");
  if (by.value === "stream_prefix" && chars(v) < MIN_PREFIX_CHARS)
    return t("autoobserveLive.paging.sources.errors.prefix");
  if (sources.value.some((e) => e.by === by.value && e.value === v))
    return t("autoobserveLive.paging.sources.errors.duplicate");
  return null;
});

const counts = computed(() => countValues(review.data.value));
const suggestionItems = computed<ComboboxOption[]>(() => {
  const listed = new Set(sources.value.filter((e) => e.by === by.value).map((e) => e.value));
  return [...counts.value[by.value]]
    .filter(([v]) => !listed.has(v))
    .sort(([a, n], [b, m]) => m - n || (a < b ? -1 : a > b ? 1 : 0))
    .map(([v, n]) => ({
      label: raw(v),
      value: v,
      description: t("autoobserveLive.paging.sources.suggestion", { count: n }, n),
    }));
});
const suggestionsEmpty = computed<I18nText | null>(() => {
  if (review.isError.value) return t("autoobserveLive.paging.sources.suggestionsFailed");
  if (review.isPending.value) return t("autoobserveLive.paging.sources.loading");
  if (suggestionItems.value.length === 0) return t("autoobserveLive.paging.sources.noSuggestions");
  return null;
});
const suggestionsHelp = computed(() =>
  review.isError.value ? t("autoobserveLive.paging.sources.suggestionsFailed") : undefined,
);

const status = computed<{ tone: "neutral" | "error"; icon: string; text: I18nText } | null>(() => {
  const error = paging.sourcesError.value;
  if (error) return { tone: "error", icon: "warning", text: pagingWriteErrorText(t, error) };
  if (atCap.value)
    return { tone: "neutral", icon: "info", text: t("autoobserveLive.paging.sources.cap") };
  return null;
});

const typeLabel = (type: NonProductionSourceBy) => t(TYPE_KEYS[type]);
const keyOf = (e: NonProductionSource) => `${e.by}\u0000${e.value}`;

async function openAdd() {
  if (atCap.value) return;
  paging.sourcesError.value = null;
  by.value = "namespace";
  value.value = "";
  tried.value = false;
  adding.value = true;
  await nextTick();
  valueField.value?.$el.querySelector("input")?.focus();
}

async function closeAdd() {
  adding.value = false;
  await nextTick();
  addButton.value?.$el.focus();
}

function cancel() {
  paging.sourcesError.value = null;
  void closeAdd();
}

async function add() {
  tried.value = true;
  if (saving.value || valueError.value) return;
  const entry = { by: by.value, value: trimmed.value };
  if (await paging.setSources((list) => [...list, entry])) await closeAdd();
}

async function remove(entry: NonProductionSource) {
  if (saving.value) return;
  removingKey.value = keyOf(entry);
  const removed = await paging.setSources((list) => list.filter((e) => keyOf(e) !== keyOf(entry)));
  removingKey.value = null;
  if (removed && !adding.value) {
    await nextTick();
    addButton.value?.$el.focus();
  }
}

function chars(text: string) {
  return [...text].length;
}

// A cohort is one page however many streams it groups, so it counts once per value it suggests.
function countValues(data: AutoObserveReview | undefined) {
  const out = Object.fromEntries(TYPES.map((type) => [type, new Map<string, number>()])) as Record<
    NonProductionSourceBy,
    Map<string, number>
  >;
  for (const cohort of data?.cohorts ?? []) {
    if (!LISTED_KINDS.has(cohort.decision_kind)) continue;
    for (const type of TYPES) {
      const values = new Set((cohort.members ?? []).flatMap((member) => valuesOf(member, type)));
      for (const v of values) out[type].set(v, (out[type].get(v) ?? 0) + 1);
    }
  }
  return out;
}

function valuesOf(member: AutoObserveReviewMember, type: NonProductionSourceBy): string[] {
  let found: string[];
  if (type === "stream_prefix") {
    const name = member.stream_name ?? "";
    const cut = name.indexOf("_");
    found = cut > 0 && cut < name.length - 1 ? [name.slice(0, cut + 1), name] : [name];
  } else {
    const [cluster = "", namespace = "", ...workload] = (member.source_key ?? "").split("/");
    found = [type === "cluster" ? cluster : type === "namespace" ? namespace : workload.join("/")];
  }
  const min = type === "stream_prefix" ? MIN_PREFIX_CHARS : 1;
  return found.filter((v) => chars(v) >= min && chars(v) <= MAX_VALUE_CHARS);
}
</script>
