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
    data-test="enterprise-feature-illustration-workflows"
  >
    <div
      class="border-border-default bg-surface-base rounded-default grid grid-cols-1 overflow-hidden border @2xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]"
    >
      <div
        class="border-border-default flex min-w-0 flex-col border-b p-2 @2xl:border-e @2xl:border-b-0"
      >
        <div class="text-text-secondary px-2 py-1 text-xs font-semibold">
          {{ t(`${KEY}.listTitle`) }}
        </div>
        <div role="group" :aria-label="t(`${KEY}.listTitle`)" class="flex flex-col">
          <template v-for="(step, index) in steps" :key="step.id">
            <div
              v-if="index > 0"
              role="presentation"
              class="bg-border-default ms-5.5 h-2 w-0.5"
              aria-hidden="true"
            />
            <OButton
              variant="row"
              block
              :aria-pressed="selectedId === step.id"
              class="rounded-default! h-auto! items-center! justify-start! border px-2! py-1.5! whitespace-normal!"
              :class="selectedId === step.id ? 'border-accent bg-accent/10' : 'border-transparent'"
              :data-test="`enterprise-feature-illustration-step-${step.id}`"
              @click="selectedId = step.id"
            >
              <span
                class="rounded-default flex h-7 w-7 shrink-0 items-center justify-center"
                :class="KIND_TILE_CLASS[step.kind]"
                aria-hidden="true"
              >
                <OIcon :name="step.icon" size="sm" />
              </span>
              <span class="flex min-w-0 flex-1 flex-col text-start">
                <span class="text-text-heading text-sm leading-tight font-semibold">
                  {{ step.title }}
                </span>
                <span class="text-text-secondary text-xs">{{ step.kindLabel }}</span>
              </span>
            </OButton>
          </template>
        </div>
      </div>

      <div
        class="flex min-h-72 min-w-0 flex-col gap-3 p-3"
        data-test="enterprise-feature-illustration-detail"
        aria-live="polite"
      >
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-text-heading me-auto text-sm font-semibold">{{ selected.title }}</h3>
          <OTag :variant="KIND_TAG[selected.kind]" :label="selected.kindLabel" size="sm" />
        </div>
        <p class="text-text-secondary text-xs">{{ selected.desc }}</p>

        <div
          class="flex min-w-0 flex-col gap-2"
          :data-test="`enterprise-feature-illustration-panel-${selected.id}`"
        >
          <template v-if="selected.id === 'trigger'">
            <p class="text-text-body text-xs">{{ t(`${KEY}.trigger.intro`) }}</p>
            <ul class="flex flex-col gap-1" :aria-label="t(`${KEY}.trigger.fieldsLabel`)">
              <li
                v-for="field in TRIGGER_FIELDS"
                :key="field.key"
                class="border-border-default rounded-default flex flex-col gap-0.5 border px-2 py-1.5 text-xs"
              >
                <span class="flex items-center justify-between gap-2">
                  <span class="text-text-heading font-mono font-semibold">
                    {{ t(`${KEY}.trigger.field.${field.key}.ref`) }}
                  </span>
                  <span class="text-text-secondary shrink-0 font-mono">{{ field.type }}</span>
                </span>
                <span class="text-text-secondary">
                  {{ t(`${KEY}.trigger.field.${field.key}.desc`) }}
                </span>
              </li>
            </ul>
          </template>

          <template v-else-if="selected.id === 'function'">
            <div class="flex flex-col gap-1">
              <span class="text-text-secondary text-xs font-semibold">
                {{ t(`${KEY}.function.select`) }}
              </span>
              <div
                class="border-border-default rounded-default flex items-center justify-between gap-2 border px-2 py-1.5 text-xs"
              >
                <span class="text-text-heading font-mono">{{ t(`${KEY}.function.name`) }}</span>
                <OTag variant="default-soft" :label="t(`${KEY}.function.language`)" size="sm" />
              </div>
            </div>
            <div role="group" :aria-label="t(`${KEY}.function.codeLabel`)">
              <pre
                class="bg-surface-subtle border-border-default rounded-default text-text-body overflow-hidden border p-2 font-mono text-xs"
                data-test="enterprise-feature-illustration-code"
                >{{ t(`${KEY}.function.code`) }}</pre>
            </div>
            <p class="text-text-secondary text-xs">
              <span class="text-text-heading font-semibold">{{ t(`${KEY}.function.rbf`) }}</span>
              {{ t(`${KEY}.function.rbfDesc`) }}
            </p>
          </template>

          <template v-else-if="selected.id === 'condition'">
            <div class="flex flex-col gap-1">
              <span class="text-text-secondary text-xs font-semibold">
                {{ t(`${KEY}.condition.ruleLabel`) }}
              </span>
              <div
                class="border-border-default rounded-default flex flex-wrap items-center gap-2 border px-2 py-1.5 text-xs"
                data-test="enterprise-feature-illustration-rule"
              >
                <span class="text-text-heading font-mono">
                  {{ t(`${KEY}.condition.field`) }}
                </span>
                <span class="text-text-secondary">{{ t(`${KEY}.condition.operator`) }}</span>
                <span class="text-text-heading font-mono">
                  {{ t(`${KEY}.condition.value`) }}
                </span>
              </div>
            </div>
            <p class="text-text-secondary text-xs">{{ t(`${KEY}.condition.note`) }}</p>
          </template>

          <template v-else-if="selected.id === 'branch'">
            <div class="border-border-default rounded-default flex flex-col gap-2 border p-2">
              <div class="flex items-center gap-2 text-xs">
                <OTag variant="warning-soft" :label="raw('1')" size="sm" />
                <span class="text-text-heading font-semibold">
                  {{ t(`${KEY}.branch.pathName`) }}
                </span>
              </div>
              <div class="flex flex-wrap items-center gap-2 text-xs">
                <span class="text-text-heading font-mono">{{ t(`${KEY}.branch.field`) }}</span>
                <span class="text-text-secondary">{{ t(`${KEY}.branch.operator`) }}</span>
                <span class="text-text-heading font-mono">{{ t(`${KEY}.branch.value`) }}</span>
              </div>
            </div>
            <div
              class="border-border-default bg-surface-subtle rounded-default flex flex-wrap items-center gap-2 border border-dashed p-2 text-xs"
              data-test="enterprise-feature-illustration-else"
            >
              <OTag variant="default-soft" :label="raw('2')" size="sm" />
              <span class="text-text-body font-semibold">{{ t(`${KEY}.branch.elseTitle`) }}</span>
              <span class="text-text-secondary">{{ t(`${KEY}.branch.elseHint`) }}</span>
            </div>
            <p class="text-text-secondary text-xs">{{ t(`${KEY}.branch.note`) }}</p>
          </template>

          <template v-else>
            <div class="flex flex-col gap-1">
              <span class="text-text-secondary text-xs font-semibold">
                {{ t(`${KEY}.destination.select`) }}
              </span>
              <div
                class="border-border-default rounded-default text-text-heading border px-2 py-1.5 text-xs"
              >
                {{ t(`${KEY}.destination.name`) }}
              </div>
            </div>
            <div
              class="border-border-default rounded-default flex flex-col gap-1 border px-2 py-1.5"
            >
              <div class="flex flex-wrap items-baseline gap-2">
                <OTag variant="default-soft" :label="t(`${KEY}.destination.method`)" size="sm" />
                <span class="text-text-body font-mono text-xs break-all">
                  {{ t(`${KEY}.destination.url`) }}
                </span>
              </div>
              <div class="flex gap-2 text-xs">
                <span class="text-text-secondary shrink-0">
                  {{ t(`${KEY}.destination.headers`) }}
                </span>
                <span class="text-text-body">{{ t(`${KEY}.destination.headerNames`) }}</span>
              </div>
            </div>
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
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import { useI18nTyped, raw } from "@/types/i18n";
import type { IconName } from "@/lib/core/Icon/OIcon.types";

type StepId = "trigger" | "function" | "condition" | "branch" | "destination";
type StepKind = "trigger" | "logic" | "action";

interface StepData {
  id: StepId;
  kind: StepKind;
  icon: IconName;
}

const KEY = "enterpriseFeature.lockedPage.illustration.workflows";

const KIND_TILE_CLASS: Record<StepKind, string> = {
  trigger: "bg-badge-blue-soft-bg text-badge-blue-soft-text",
  logic: "bg-badge-warning-soft-bg text-badge-warning-soft-text",
  action: "bg-badge-success-soft-bg text-badge-success-soft-text",
};
const KIND_TAG = {
  trigger: "primary-soft",
  logic: "warning-soft",
  action: "success-soft",
} as const;

const STEPS: readonly StepData[] = [
  { id: "trigger", kind: "trigger", icon: "notifications-active" },
  { id: "function", kind: "logic", icon: "code" },
  { id: "condition", kind: "logic", icon: "alt-route" },
  { id: "branch", kind: "logic", icon: "fork-right" },
  { id: "destination", kind: "action", icon: "share" },
];

const TRIGGER_FIELDS = [
  { key: "alertName", type: "string" },
  { key: "streamName", type: "string" },
  { key: "alertCount", type: "int" },
] as const;

const { t } = useI18nTyped();

const selectedId = ref<StepId>("trigger");

const steps = computed(() =>
  STEPS.map((step) => ({
    ...step,
    title: t(`${KEY}.step.${step.id}.title`),
    desc: t(`${KEY}.step.${step.id}.desc`),
    kindLabel: t(`${KEY}.kind.${step.kind}`),
  })),
);

const selected = computed(
  () => steps.value.find((s) => s.id === selectedId.value) ?? steps.value[0]!,
);
</script>
