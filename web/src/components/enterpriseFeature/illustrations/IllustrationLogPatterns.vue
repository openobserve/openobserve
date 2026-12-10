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
  <div
    role="group"
    :aria-label="t(`${KEY}.label`)"
    class="@container text-start"
    data-test="enterprise-feature-illustration-log-patterns"
  >
    <div
      class="border-border-default bg-surface-base rounded-default grid grid-cols-1 overflow-hidden border @2xl:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]"
    >
      <div
        class="border-border-default flex min-w-0 flex-col border-b @2xl:border-e @2xl:border-b-0"
      >
        <div
          class="border-border-default bg-table-header-bg text-table-header-text flex items-center gap-3 border-b px-3 py-1.5 text-xs font-medium"
        >
          <span class="w-16 shrink-0">{{ t(`${KEY}.countHeader`) }}</span>
          <span>{{ t(`${KEY}.patternHeader`) }}</span>
        </div>
        <div role="group" :aria-label="t(`${KEY}.listTitle`)" class="flex flex-col gap-1 p-2">
          <OButton
            v-for="pattern in patterns"
            :key="pattern.id"
            variant="row"
            block
            :aria-pressed="selectedId === pattern.id"
            class="rounded-default! h-auto! items-start! justify-start! gap-3! border px-2! py-1.5! whitespace-normal!"
            :class="selectedId === pattern.id ? 'border-accent bg-accent/10' : 'border-transparent'"
            :data-test="`enterprise-feature-illustration-pattern-${pattern.id}`"
            @click="selectPattern(pattern.id)"
          >
            <span class="flex w-16 shrink-0 flex-col text-start" :class="pattern.severityClass">
              <span class="text-text-body text-sm font-bold tabular-nums">
                {{ pattern.countLabel }}
              </span>
              <span class="text-text-secondary text-2xs tabular-nums">
                {{ pattern.percentLabel }}
              </span>
              <span class="bg-card-glass-border mt-1 h-1 overflow-hidden rounded-full">
                <span
                  class="block h-full rounded-full bg-current opacity-60"
                  :class="pattern.shareClass"
                />
              </span>
            </span>
            <span class="flex min-w-0 flex-1 flex-col gap-1 text-start">
              <span
                class="flex items-center gap-1.5 text-xs font-medium"
                :class="pattern.severityClass"
              >
                <span class="h-2 w-2 shrink-0 rounded-full bg-current" aria-hidden="true" />
                {{ pattern.statusLabel }}
              </span>
              <span
                class="text-text-secondary font-mono text-xs break-all whitespace-pre-wrap"
                :data-test="`enterprise-feature-illustration-template-${pattern.id}`"
              >
                <template v-for="(tok, i) in pattern.tokens" :key="i">
                  <span v-if="tok.kind === 'text'">{{ tok.value }}</span>
                  <span
                    v-else
                    class="rounded-default bg-pattern-var-bg text-pattern-var-text px-0.5"
                    data-test="enterprise-feature-illustration-wildcard"
                    >{{ tok.label }}</span
                  >
                </template>
              </span>
            </span>
          </OButton>
        </div>
      </div>

      <div
        class="flex min-h-72 min-w-0 flex-col gap-3 p-3"
        aria-live="polite"
        data-test="enterprise-feature-illustration-detail"
      >
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-text-heading me-auto text-sm font-semibold">
            {{ t(`${KEY}.detailTitle`) }}
          </h3>
          <OTag
            variant="default-soft"
            :label="t(`${KEY}.slotCount`, selected.slots.length)"
            size="sm"
          />
        </div>

        <div role="group" class="flex flex-wrap gap-2" :aria-label="t(`${KEY}.tabsLabel`)">
          <OButton
            v-for="(tabSlot, index) in selected.slots"
            :key="index"
            variant="section-chip"
            size="sm"
            :aria-pressed="slotIndex === index"
            :aria-label="t(`${KEY}.slotTitle`, { type: tabSlot.label })"
            :class="slotIndex === index ? 'border-accent! text-accent!' : ''"
            :data-test="`enterprise-feature-illustration-slot-${index}`"
            @click="selectSlot(index)"
          >
            <span class="font-mono">{{ tabSlot.label }}</span>
          </OButton>
        </div>

        <div
          role="region"
          :aria-label="t(`${KEY}.slotTitle`, { type: activeSlot.label })"
          class="border-border-default rounded-default flex min-w-0 flex-col border"
          data-test="enterprise-feature-illustration-values"
        >
          <div class="flex items-center justify-between gap-2 px-3 pt-2 pb-1">
            <span class="text-text-heading truncate text-xs font-semibold">
              {{ t(`${KEY}.slotTitle`, { type: activeSlot.label }) }}
            </span>
            <span class="flex shrink-0 items-baseline gap-1">
              <span class="text-text-body text-sm font-bold tabular-nums">
                {{ activeSlot.values.length }}
              </span>
              <span class="text-text-secondary text-2xs">{{ t(`${KEY}.unique`) }}</span>
            </span>
          </div>
          <div class="flex flex-col px-1">
            <OButton
              v-for="item in activeSlot.values"
              :key="item.value"
              variant="row"
              block
              :aria-pressed="appliedValue === item.value"
              class="rounded-default! h-auto! items-start! justify-start! border px-2! py-1! whitespace-normal!"
              :class="
                appliedValue === item.value ? 'border-accent bg-accent/10' : 'border-transparent'
              "
              :data-test="`enterprise-feature-illustration-value-${item.value}`"
              @click="toggleValue(item.value)"
            >
              <span class="flex w-full min-w-0 flex-col gap-1 text-start">
                <span class="flex items-baseline justify-between gap-2">
                  <span class="text-text-body min-w-0 truncate font-mono text-xs font-semibold">
                    {{ item.value }}
                  </span>
                  <span class="text-text-body shrink-0 text-xs font-bold tabular-nums">
                    {{ item.countLabel }}
                    <span class="text-text-secondary text-3xs font-normal">
                      {{ item.percentLabel }}
                    </span>
                  </span>
                </span>
                <span class="bg-card-glass-border h-1 w-full overflow-hidden rounded-full">
                  <span class="bg-accent block h-full rounded-full" :class="item.widthClass" />
                </span>
              </span>
            </OButton>
          </div>
          <div
            class="border-card-glass-border text-text-secondary text-2xs mt-1 flex items-center justify-end border-t px-3 py-1.5 font-semibold tabular-nums"
          >
            {{ t(`${KEY}.occurrences`, { count: activeSlot.total }) }}
          </div>
        </div>

        <div class="flex min-h-8 flex-wrap items-center gap-2">
          <template v-if="appliedValue">
            <span class="text-text-secondary text-xs">{{ t(`${KEY}.appliedLabel`) }}</span>
            <span
              class="border-border-default bg-surface-subtle rounded-default text-text-heading border px-2 py-1 font-mono text-xs"
              data-test="enterprise-feature-illustration-applied"
            >
              {{ appliedQuery }}
            </span>
          </template>
        </div>
      </div>
    </div>

    <p class="text-text-secondary mt-2 ps-1 text-xs">
      {{ t(`${KEY}.hintLine`) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useI18nTyped } from "@/types/i18n";
import { tokenizeTemplate, wildcardLabel } from "@/composables/useLogs/useTemplateTokenizer";

type Severity = "error" | "warning" | "info" | "debug";
type PatternId = "upstreamTimeout" | "userSignIn" | "retryRequest" | "cacheRefresh";

interface PatternData {
  id: PatternId;
  severity: Severity;
  count: number;
  slots: readonly (readonly { value: string; count: number }[])[];
}

const KEY = "enterpriseFeature.lockedPage.illustration.logPatterns";
const TOTAL_LOGS = 32500;
const SHARE_STEPS = 12;

const SEVERITY_CLASS: Record<Severity, string> = {
  error: "text-severity-error-color",
  warning: "text-severity-warning-color",
  info: "text-status-info-text",
  debug: "text-label-chip-ts-text",
};
const SHARE_WIDTHS = [
  "w-1/12",
  "w-2/12",
  "w-3/12",
  "w-4/12",
  "w-5/12",
  "w-6/12",
  "w-7/12",
  "w-8/12",
  "w-9/12",
  "w-10/12",
  "w-11/12",
  "w-full",
];

const PATTERNS: readonly PatternData[] = [
  {
    id: "upstreamTimeout",
    severity: "error",
    count: 12400,
    slots: [
      [
        { value: "10.0.4.12", count: 5100 },
        { value: "10.0.4.17", count: 3900 },
        { value: "10.0.7.3", count: 2400 },
        { value: "10.0.7.9", count: 1000 },
      ],
      [
        { value: "5000", count: 7300 },
        { value: "3000", count: 3100 },
        { value: "10000", count: 1400 },
        { value: "1500", count: 600 },
      ],
    ],
  },
  {
    id: "userSignIn",
    severity: "info",
    count: 8120,
    slots: [
      [
        { value: "ana@example.com", count: 3400 },
        { value: "ben@example.com", count: 2300 },
        { value: "cho@example.com", count: 1500 },
        { value: "dev@example.com", count: 920 },
      ],
      [
        { value: "192.0.2.14", count: 4100 },
        { value: "192.0.2.58", count: 2300 },
        { value: "198.51.100.7", count: 1100 },
        { value: "198.51.100.23", count: 620 },
      ],
    ],
  },
  {
    id: "retryRequest",
    severity: "warning",
    count: 5300,
    slots: [
      [
        { value: "1", count: 3100 },
        { value: "2", count: 1500 },
        { value: "3", count: 700 },
      ],
      [
        { value: "a91f3c", count: 2000 },
        { value: "b27e40", count: 1600 },
        { value: "c03d95", count: 1000 },
        { value: "d4118a", count: 700 },
      ],
    ],
  },
  {
    id: "cacheRefresh",
    severity: "debug",
    count: 1900,
    slots: [
      [
        { value: "orders", count: 800 },
        { value: "catalog", count: 600 },
        { value: "pricing", count: 500 },
      ],
      [
        { value: "12", count: 700 },
        { value: "18", count: 600 },
        { value: "25", count: 400 },
        { value: "40", count: 200 },
      ],
    ],
  },
];

const { t } = useI18nTyped();

const selectedId = ref<PatternId>("upstreamTimeout");
const slotIndex = ref(0);
const appliedValue = ref<string | null>(null);
const appliedQuery = computed(() => `match_all('${appliedValue.value}')`);

const maxCount = Math.max(...PATTERNS.map((p) => p.count));

const compactCount = (n: number) =>
  n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}K`;

const patterns = computed(() =>
  PATTERNS.map((pattern) => {
    const wildcards = pattern.slots.map((values, position) => ({
      position,
      token: "<*>",
      is_variable: true,
      sample_values: values.map((v) => v.value),
    }));
    const steps = Math.max(1, Math.round((pattern.count / maxCount) * SHARE_STEPS));
    return {
      ...pattern,
      severityClass: SEVERITY_CLASS[pattern.severity],
      statusLabel: t(`${KEY}.status.${pattern.severity}`),
      countLabel: `~${compactCount(pattern.count)}`,
      percentLabel: `${((pattern.count / TOTAL_LOGS) * 100).toFixed(2)}%`,
      shareClass: SHARE_WIDTHS[steps - 1],
      tokens: tokenizeTemplate(t(`${KEY}.items.${pattern.id}.template`), wildcards).map((tok) =>
        tok.kind === "text"
          ? tok
          : { ...tok, label: tok.mask ?? wildcardLabel(tok.value, tok.sampleValues) },
      ),
    };
  }),
);

const selected = computed(() => {
  const pattern = patterns.value.find((p) => p.id === selectedId.value) ?? patterns.value[0]!;
  const slots = pattern.slots.map((values) => {
    const total = values.reduce((sum, v) => sum + v.count, 0);
    const top = Math.max(...values.map((v) => v.count), 1);
    return {
      label: wildcardLabel(
        "<*>",
        values.map((v) => v.value),
      ),
      total: total.toLocaleString(),
      values: values.map((v) => ({
        value: v.value,
        countLabel: v.count.toLocaleString(),
        percentLabel: `${((v.count / total) * 100).toFixed(1)}%`,
        widthClass: SHARE_WIDTHS[Math.max(1, Math.round((v.count / top) * SHARE_STEPS)) - 1],
      })),
    };
  });
  return { ...pattern, slots };
});

const activeSlot = computed(
  () => selected.value.slots[slotIndex.value] ?? selected.value.slots[0]!,
);

function selectPattern(id: PatternId) {
  selectedId.value = id;
  slotIndex.value = 0;
  appliedValue.value = null;
}

function selectSlot(index: number) {
  slotIndex.value = index;
  appliedValue.value = null;
}

function toggleValue(value: string) {
  appliedValue.value = appliedValue.value === value ? null : value;
}
</script>
