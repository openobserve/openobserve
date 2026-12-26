<template>
  <aside
    class="eval-form-page__side eval-form-page__side--test border-border-default max-[68.75rem]:border-border-default @max-4xl/page:border-border-default border-s p-0 max-[68.75rem]:border-s-0 max-[68.75rem]:border-t @max-4xl/page:border-s-0 @max-4xl/page:border-t"
  >
    <section class="eval-test-panel p-page-edge min-h-full">
      <OFormSection
        :title="t('onlineEvals.scorer.testPanel.title')"
        :info="t('onlineEvals.scorer.testPanel.hint')"
      >
        <div v-if="variables.length" class="eval-test-panel__fields flex flex-col gap-3">
          <OTextarea
            v-for="variable in variables"
            :key="variable"
            :model-value="inputs[variable]"
            :label="raw(formatTemplateVariable(variable))"
            :rows="variable === 'metadata' ? 2 : 3"
            :max-rows="8"
            :placeholder="
              t('onlineEvals.scorer.testPanel.valuePlaceholder', {
                variable: formatTemplateVariable(variable),
              })
            "
            :data-test="`scorer-test-input-${variable}`"
            @update:model-value="updateInput(variable, $event)"
          />
        </div>
        <div
          v-else
          class="eval-test-panel__empty text-text-secondary [&_code]:text-text-body text-xs [&_code]:font-mono [&_code]:font-semibold"
        >
          <template v-if="free">{{ t("onlineEvals.scorer.testPanel.emptyCode") }}</template>
          <template v-else>
            {{ t("onlineEvals.scorer.testPanel.emptyPrefix")
            }}<code v-text="raw('{{ input }}')" />{{
              t("onlineEvals.scorer.testPanel.emptySuffix")
            }}
          </template>
        </div>

        <div class="eval-test-panel__actions mt-3.5 flex flex-col items-start gap-1.5">
          <OButton
            variant="primary"
            size="sm-action"
            :loading="state === 'running'"
            :disabled="state === 'running' || !canRun"
            focusable-unavailable
            data-test="scorer-test-run-btn"
            @click="$emit('run')"
          >
            {{ t("onlineEvals.scorer.testPanel.runButton") }}
            <OTooltip v-if="!canRun" :content="disabledHint" />
          </OButton>
          <span
            v-if="!canRun && state !== 'running'"
            class="text-2xs text-text-secondary italic"
            data-test="scorer-test-disabled-hint"
          >
            {{ disabledHint }}
          </span>
        </div>

        <!-- Result — only shown once a test has run (no idle placeholder box). -->
        <div
          v-if="state !== 'idle'"
          class="border-border-default text-text-secondary mt-4 flex flex-col gap-2 border-t pt-3 text-xs"
          :class="{
            'text-status-error-text': state === 'error',
          }"
          data-test="scorer-test-result"
        >
          <template v-if="state === 'running'">
            <span class="text-text-secondary">{{
              t("onlineEvals.scorer.testPanel.stateRunning")
            }}</span>
          </template>

          <template v-else-if="state === 'success' && result">
            <strong class="text-status-success-text text-compact font-semibold">{{
              t("onlineEvals.scorer.testPanel.successHeader")
            }}</strong>
            <ODescriptionList dense label-width="narrow" class="eval-test-panel__result-grid">
              <ODescriptionItem :label="t('onlineEvals.scorer.testPanel.resultScore')">
                <span
                  v-if="displayValue !== null"
                  class="eval-test-panel__result-score text-compact font-mono font-bold"
                  >{{ displayValue }}</span
                >
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scorer.testPanel.resultLatency')">
                <template v-if="latencyLabel">{{ latencyLabel }}</template>
              </ODescriptionItem>
              <ODescriptionItem v-if="free" :label="t('codeScorer.resultCost')">
                <span data-test="scorer-test-cost">{{ t("codeScorer.resultCostFree") }}</span>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scorer.testPanel.resultModel')">
                <span v-if="modelLabel" class="eval-test-panel__result-mono font-mono">{{
                  modelLabel
                }}</span>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scorer.testPanel.resultTokens')">
                <template v-if="tokensLabel">{{ tokensLabel }}</template>
              </ODescriptionItem>
            </ODescriptionList>
            <OCollapsible
              v-if="reasoningText"
              :label="t('onlineEvals.scorer.testPanel.resultReasoning')"
              class="eval-test-panel__details"
            >
              <p class="text-text-secondary text-2xs m-0 font-mono break-words whitespace-pre-wrap">
                {{ reasoningText }}
              </p>
            </OCollapsible>
            <OCollapsible
              v-if="rawResponseText"
              :label="t('onlineEvals.scorer.testPanel.resultRaw')"
              class="eval-test-panel__details"
            >
              <OCodeBlock :code="rawResponseText" :toolbar="false" :copyable="false" wrap />
            </OCollapsible>
          </template>

          <template v-else>
            <strong class="text-compact font-semibold">{{
              t("onlineEvals.scorer.testPanel.errorHeader")
            }}</strong>
            <p
              class="eval-test-panel__error-message text-status-error-text m-0 text-xs break-words whitespace-pre-wrap"
            >
              {{ errorText }}
            </p>
            <p
              v-if="latencyLabel"
              class="eval-test-panel__error-meta text-text-secondary text-2xs m-0"
            >
              {{ t("onlineEvals.scorer.testPanel.resultLatency") }}: {{ latencyLabel }}
            </p>
          </template>
        </div>
      </OFormSection>
    </section>
  </aside>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OFormSection from "@/lib/core/FormSection/OFormSection.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import type { ScorerTestResult } from "@/services/online-evals.service";
import { formatTemplateVariable } from "../../utils/evalFormat";

type TestState = "idle" | "running" | "success" | "error";

const props = defineProps<{
  variables: string[];
  inputs: Record<string, string>;
  state: TestState;
  result: ScorerTestResult | null;
  errorMessage: string | null;
  canRun: boolean;
  /** A Code scorer runs in the sandbox, so every run costs $0. */
  free?: boolean;
}>();

const emit = defineEmits<{
  (e: "run"): void;
  (e: "update:inputs", value: Record<string, string>): void;
}>();

const { t } = useI18nTyped();
// A Code scorer has no provider and no template variables to fill in.
const disabledHint = computed(() =>
  props.free
    ? t("onlineEvals.scorer.testPanel.disabledHintCode")
    : t("onlineEvals.scorer.testPanel.disabledHint"),
);

function updateInput(variable: string, value: string) {
  emit("update:inputs", { ...props.inputs, [variable]: value });
}

function pick<T>(camel: T | undefined, snake: T | undefined): T | null {
  if (camel !== undefined && camel !== null) return camel;
  if (snake !== undefined && snake !== null) return snake;
  return null;
}

const numericValue = computed(() => pick(props.result?.valueNumeric, props.result?.value_numeric));
const booleanValue = computed(() => pick(props.result?.valueBoolean, props.result?.value_boolean));
const categoricalValue = computed(() =>
  pick(props.result?.valueCategorical, props.result?.value_categorical),
);

const displayValue = computed<string | null>(() => {
  if (numericValue.value !== null) {
    return Number(numericValue.value).toFixed(2);
  }
  if (booleanValue.value !== null) return String(booleanValue.value);
  if (categoricalValue.value !== null) return String(categoricalValue.value);
  return null;
});

const latencyMs = computed(() => pick(props.result?.latencyMs, props.result?.latency_ms));
const latencyLabel = computed(() => {
  const ms = latencyMs.value;
  if (ms == null) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
});

const modelLabel = computed(() => pick(props.result?.modelUsed, props.result?.model_used) ?? "");

const reasoningText = computed(() => props.result?.reasoning ?? "");
const rawResponseText = computed(
  () => pick(props.result?.rawResponse, props.result?.raw_response) ?? "",
);

const promptTokens = computed(() => pick(props.result?.promptTokens, props.result?.prompt_tokens));
const completionTokens = computed(() =>
  pick(props.result?.completionTokens, props.result?.completion_tokens),
);
const totalTokens = computed(() => pick(props.result?.totalTokens, props.result?.total_tokens));

const tokensLabel = computed(() => {
  if (totalTokens.value == null) return "";
  const parts: string[] = [];
  if (promptTokens.value != null) parts.push(`p:${promptTokens.value}`);
  if (completionTokens.value != null) parts.push(`c:${completionTokens.value}`);
  return parts.length ? `${totalTokens.value} (${parts.join(", ")})` : String(totalTokens.value);
});

const errorText = computed(
  () =>
    props.errorMessage || props.result?.error || t("onlineEvals.scorer.testPanel.errorFallback"),
);
</script>
