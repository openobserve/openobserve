<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <ODialog
    :open="open"
    size="lg"
    :step="step"
    :persistent="isSubmitting"
    :title="t('telemetryAdvisor.split.title', { stream: raw(finding.stream_name) })"
    :sub-title="stepSubtitle"
    :form-id="step === 1 ? formId : undefined"
    :primary-button-label="primaryLabel"
    :primary-button-disabled="primaryDisabled"
    :primary-button-loading="isSubmitting"
    primary-button-data-test="split-stream-primary-btn"
    :secondary-button-label="secondaryLabel"
    :secondary-button-disabled="isSubmitting"
    secondary-button-data-test="split-stream-secondary-btn"
    :neutral-button-label="step === 2 ? t('common.cancel') : undefined"
    :neutral-button-disabled="isSubmitting"
    data-test="split-mixed-stream-dialog"
    @update:open="onOpenChange"
    @click:primary="onPrimaryClick"
    @click:secondary="onSecondaryClick"
    @click:neutral="close"
  >
    <OBanner
      v-if="lookupsFailed"
      variant="error-soft"
      icon="error"
      dense
      inline-actions
      class="mb-5"
      data-test="split-stream-lookups-error"
    >
      {{ t("telemetryAdvisor.split.lookupsFailed") }}
      <template #actions>
        <OButton
          variant="outline"
          size="sm"
          data-test="split-stream-lookups-retry"
          @click="refetchLookups"
        >
          {{ t("telemetryAdvisor.retry") }}
        </OButton>
      </template>
    </OBanner>

    <div v-if="step === 1" class="flex flex-col gap-5">
      <OBanner
        v-if="existingSourcePipeline"
        variant="warning"
        icon="warning"
        dense
        inline-actions
        data-test="split-stream-existing-pipeline-warning"
      >
        {{
          t("telemetryAdvisor.split.existingPipelineWarning", {
            stream: raw(finding.stream_name),
            pipeline: raw(existingSourcePipeline.name ?? ""),
          })
        }}
        <template #actions>
          <OButton
            variant="outline"
            size="sm"
            data-test="split-stream-open-existing-pipeline"
            @click="
              openPipelineEditor(existingSourcePipeline.pipeline_id ?? existingSourcePipeline.id)
            "
          >
            {{ t("telemetryAdvisor.split.openPipelineEditor") }}
          </OButton>
        </template>
      </OBanner>

      <div
        v-if="metrics"
        class="border-border-default bg-surface-subtle rounded-surface flex flex-col gap-3 border p-4"
        data-test="split-stream-mix-preview"
      >
        <div class="flex flex-wrap items-baseline justify-between gap-2">
          <OText variant="body" class="font-medium">
            {{ t("telemetryAdvisor.split.mixHeading", { stream: raw(finding.stream_name) }) }}
          </OText>
          <OText variant="caption" class="text-text-secondary tabular-nums">
            {{ totalSpansLine }}
          </OText>
        </div>

        <OProgressBar
          :value="metrics.genaiShare"
          size="md"
          variant="default"
          data-test="split-stream-mix-bar"
        />

        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="text-text-primary flex items-center gap-1.5 tabular-nums">
            <span class="bg-accent inline-block size-2 rounded-full" />
            {{
              t("telemetryAdvisor.split.genAiShare", {
                pct: raw(String(metrics.genaiPct)),
                spans: raw(formatCount(metrics.genaiSpans)),
              })
            }}
          </span>
          <span class="text-text-secondary flex items-center gap-1.5 tabular-nums">
            <span class="bg-border-strong inline-block size-2 rounded-full" />
            {{
              t("telemetryAdvisor.split.nonGenAiShare", {
                pct: raw(String(metrics.nonGenaiPct)),
                spans: raw(formatCount(metrics.nonGenaiSpans)),
              })
            }}
          </span>
        </div>

        <OText
          v-if="scanMultiplierText"
          variant="caption"
          class="text-text-secondary tabular-nums"
          data-test="split-stream-scan-overhead"
        >
          {{ scanMultiplierText }}
        </OText>
      </div>

      <OForm :id="formId" :form="form" class="flex flex-col gap-5">
        <OFormInput
          name="targetStream"
          required
          :label="t('telemetryAdvisor.split.targetStreamLabel')"
          :help-text="
            t('telemetryAdvisor.split.targetStreamHint', {
              target: raw(trimmedTarget || DEFAULT_SPLIT_TARGET_STREAM),
              source: raw(finding.stream_name),
            })
          "
          data-test="split-stream-target-input"
        />

        <OBanner
          v-if="existingTracesTarget"
          variant="warning"
          icon="warning"
          dense
          data-test="split-stream-existing-traces-warning"
        >
          {{
            t("telemetryAdvisor.split.existingTracesWarning", {
              target: raw(trimmedTarget),
            })
          }}
        </OBanner>
      </OForm>
    </div>

    <div v-else class="flex flex-col gap-5" data-test="split-stream-review-step">
      <dl
        class="border-border-default bg-surface-subtle rounded-surface grid grid-cols-1 gap-x-6 gap-y-3 border p-4 text-sm sm:grid-cols-3"
      >
        <div class="flex flex-col gap-0.5">
          <dt class="text-text-secondary text-xs">
            {{ t("telemetryAdvisor.split.pipelineLabel") }}
          </dt>
          <dd class="text-text-primary font-mono text-xs font-medium break-all">
            {{ raw(generatedPipelineName) }}
          </dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="text-text-secondary text-xs">
            {{ t("telemetryAdvisor.split.sourceStreamLabel") }}
          </dt>
          <dd class="text-text-primary font-mono text-xs font-medium break-all">
            {{ raw(finding.stream_name) }}
          </dd>
        </div>
        <div class="flex flex-col gap-0.5">
          <dt class="text-text-secondary text-xs">
            {{ t("telemetryAdvisor.split.targetLabel") }}
          </dt>
          <dd class="text-text-primary font-mono text-xs font-medium break-all">
            {{ raw(trimmedTarget) }}
          </dd>
        </div>
      </dl>

      <div class="flex flex-col gap-2">
        <OText variant="body" class="font-medium">
          {{ t("telemetryAdvisor.split.routingBranches") }}
        </OText>
        <div
          class="border-border-default divide-border-default rounded-surface divide-y border"
          data-test="split-stream-branches"
        >
          <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
            <div class="flex flex-wrap items-center gap-2 font-mono text-xs">
              <span class="text-text-primary font-medium">{{ raw(GENAI_OPERATION_COLUMN) }}</span>
              <OTag variant="purple-soft" size="sm" :label="raw('is_not_null')" />
            </div>
            <div class="flex items-center gap-2 text-xs">
              <OIcon name="arrow-forward" size="xs" class="text-text-muted" />
              <span class="text-text-primary font-mono font-medium">
                {{ raw(trimmedTarget) }}
              </span>
              <OTag
                v-if="metrics"
                variant="default-soft"
                size="sm"
                :label="raw(`~${metrics.genaiPct}%`)"
              />
            </div>
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
            <div class="flex flex-wrap items-center gap-2 font-mono text-xs">
              <span class="text-text-primary font-medium">{{ raw(GENAI_OPERATION_COLUMN) }}</span>
              <OTag variant="default-soft" size="sm" :label="raw('is_null')" />
            </div>
            <div class="flex items-center gap-2 text-xs">
              <OIcon name="arrow-forward" size="xs" class="text-text-muted" />
              <span class="text-text-primary font-mono font-medium">
                {{ raw(finding.stream_name) }}
              </span>
              <OTag
                variant="success-soft"
                size="sm"
                :label="
                  metrics
                    ? t('telemetryAdvisor.split.preservedShare', {
                        pct: raw(String(metrics.nonGenaiPct)),
                      })
                    : t('telemetryAdvisor.split.preservedSuffix')
                "
              />
            </div>
          </div>
        </div>
      </div>

      <OBanner variant="info" icon="info" dense data-test="split-stream-cutover-notice">
        {{ t("telemetryAdvisor.split.cutoverNotice", { source: raw(finding.stream_name) }) }}
      </OBanner>

      <OBanner
        v-if="submitError"
        variant="error-soft"
        icon="error"
        dense
        inline-actions
        data-test="split-stream-error-banner"
      >
        {{ t("telemetryAdvisor.split.failedBanner", { message: raw(submitError) }) }}
        <template v-if="sourceConflictError" #actions>
          <OButton
            variant="outline"
            size="sm"
            data-test="split-stream-error-open-editor"
            @click="
              openPipelineEditor(existingSourcePipeline?.pipeline_id ?? existingSourcePipeline?.id)
            "
          >
            {{ t("telemetryAdvisor.split.openPipelineEditor") }}
          </OButton>
        </template>
      </OBanner>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import { useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OProgressBar from "@/lib/data/ProgressBar/OProgressBar.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatBytes, formatCount } from "@/utils/formatters";
import { serverMessage, type FindingView } from "@/services/telemetry_advisor";
import { telemetryAdvisorKeys } from "@/services/telemetry_advisor.querykeys";
import pipelines from "@/services/pipelines";
import { pipelinesQuery } from "@/services/pipelines.queries";
import { pipelineKeys } from "@/services/pipelines.querykeys";
import { streamNameListQuery } from "@/services/stream.queries";
import { streamKeys } from "@/services/stream.querykeys";
import {
  buildSplitPipelinePayload,
  DEFAULT_SPLIT_TARGET_STREAM,
  defaultSplitTargetStream,
  findExistingRealtimeTracePipeline,
  GENAI_OPERATION_COLUMN,
  isSourceConflictError,
  mixedSignalsMetrics,
  normalizeStreamName,
  splitPipelineName,
} from "./advisorSplitPipeline";
import { makeSplitStreamSchema, type SplitStreamForm } from "./SplitMixedStreamDialog.schema";

const props = defineProps<{
  open: boolean;
  finding: Pick<
    FindingView,
    "stream_name" | "stream_type" | "est_bytes_per_day" | "total_spans" | "genai_spans"
  >;
}>();

const emit = defineEmits<{
  "update:open": [boolean];
  created: [{ source: string; target: string }];
}>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const formId = `split-mixed-stream-${useId()}`;

const step = ref<1 | 2>(1);
const submitError = ref<string | null>(null);
const sourceConflictError = ref(false);
const userEditedTarget = ref(false);

const pipelinesListQuery = useQuery(() =>
  Object.assign(pipelinesQuery(orgId.value, { silentForbidden: true }), {
    enabled: props.open && !!orgId.value,
  }),
);
const tracesStreamsQuery = useQuery(() =>
  Object.assign(streamNameListQuery(orgId.value, "traces"), {
    enabled: props.open && !!orgId.value,
  }),
);
const logsStreamsQuery = useQuery(() =>
  Object.assign(streamNameListQuery(orgId.value, "logs"), {
    enabled: props.open && !!orgId.value,
  }),
);
const metricsStreamsQuery = useQuery(() =>
  Object.assign(streamNameListQuery(orgId.value, "metrics"), {
    enabled: props.open && !!orgId.value,
  }),
);
const enrichmentStreamsQuery = useQuery(() =>
  Object.assign(streamNameListQuery(orgId.value, "enrichment_tables"), {
    enabled: props.open && !!orgId.value,
  }),
);
const profilesStreamsQuery = useQuery(() =>
  Object.assign(streamNameListQuery(orgId.value, "profiles"), {
    enabled: props.open && !!orgId.value,
  }),
);

const lookupsLoading = computed(
  () =>
    pipelinesListQuery.isPending.value ||
    pipelinesListQuery.isFetching.value ||
    tracesStreamsQuery.isPending.value ||
    tracesStreamsQuery.isFetching.value ||
    logsStreamsQuery.isPending.value ||
    logsStreamsQuery.isFetching.value ||
    metricsStreamsQuery.isPending.value ||
    metricsStreamsQuery.isFetching.value ||
    enrichmentStreamsQuery.isPending.value ||
    enrichmentStreamsQuery.isFetching.value ||
    profilesStreamsQuery.isPending.value ||
    profilesStreamsQuery.isFetching.value,
);
const lookupsFailed = computed(
  () =>
    pipelinesListQuery.isError.value ||
    tracesStreamsQuery.isError.value ||
    logsStreamsQuery.isError.value ||
    metricsStreamsQuery.isError.value ||
    enrichmentStreamsQuery.isError.value ||
    profilesStreamsQuery.isError.value,
);
const lookupsReady = computed(() => !lookupsLoading.value && !lookupsFailed.value);

const tracesNames = computed(
  () =>
    new Set<string>(
      (tracesStreamsQuery.data.value ?? [])
        .map((s: any) => normalizeStreamName(String(s?.name ?? "")))
        .filter(Boolean),
    ),
);
const nonTracesMap = computed(() => {
  const map = new Map<string, string>();
  const addType = (rows: any[] | undefined, type: string) => {
    for (const s of rows ?? []) {
      const normalized = normalizeStreamName(String(s?.name ?? ""));
      if (normalized) map.set(normalized, type);
    }
  };
  addType(logsStreamsQuery.data.value, "logs");
  addType(metricsStreamsQuery.data.value, "metrics");
  addType(enrichmentStreamsQuery.data.value, "enrichment_tables");
  addType(profilesStreamsQuery.data.value, "profiles");
  return map;
});
const allExistingNames = computed(() => {
  const names = new Set<string>(tracesNames.value);
  for (const key of nonTracesMap.value.keys()) names.add(key);
  return names;
});

const existingSourcePipeline = computed(() =>
  findExistingRealtimeTracePipeline(pipelinesListQuery.data.value, props.finding.stream_name),
);

const splitSchema = makeSplitStreamSchema({
  t,
  sourceStream: () => props.finding.stream_name,
  nonTracesStreamType: (name) => nonTracesMap.value.get(name) ?? null,
});

const form = useOForm<SplitStreamForm>({
  defaultValues: {
    targetStream: defaultSplitTargetStream(props.finding.stream_name, allExistingNames.value),
  },
  schema: splitSchema,
  onSubmit: () => {
    if (!lookupsReady.value || existingSourcePipeline.value) return;
    submitError.value = null;
    sourceConflictError.value = false;
    step.value = 2;
  },
});

const currentTarget = form.useStore((state) => state.values.targetStream);
const isTargetDirty = form.useStore((state) => state.isDirty);
const trimmedTarget = computed(() => (currentTarget.value ?? "").trim());
const normalizedTarget = computed(() => normalizeStreamName(trimmedTarget.value));

watch(isTargetDirty, (dirty) => {
  if (dirty) userEditedTarget.value = true;
});

watch(
  [() => props.open, () => props.finding.stream_name, allExistingNames],
  ([isOpen, streamName], [wasOpen, prevStreamName]) => {
    if (!isOpen) return;
    if (!wasOpen || streamName !== prevStreamName) {
      step.value = 1;
      submitError.value = null;
      sourceConflictError.value = false;
      userEditedTarget.value = false;
      form.reset({
        targetStream: defaultSplitTargetStream(streamName, allExistingNames.value),
      });
      return;
    }
    if (!userEditedTarget.value) {
      const next = defaultSplitTargetStream(streamName, allExistingNames.value);
      if (next !== currentTarget.value) {
        form.reset({ targetStream: next });
      }
    }
  },
);

const existingTracesTarget = computed(
  () =>
    !!normalizedTarget.value &&
    normalizedTarget.value !== normalizeStreamName(props.finding.stream_name) &&
    tracesNames.value.has(normalizedTarget.value) &&
    !nonTracesMap.value.has(normalizedTarget.value),
);

const metrics = computed(() => mixedSignalsMetrics(props.finding));

const totalSpansLine = computed(() => {
  if (!metrics.value) return raw("");
  const spans = raw(formatCount(metrics.value.totalSpans));
  if (props.finding.est_bytes_per_day > 0) {
    return t("telemetryAdvisor.split.totalSpans", {
      spans,
      volume: raw(formatBytes(props.finding.est_bytes_per_day)),
    });
  }
  return t("telemetryAdvisor.split.totalSpansCountOnly", { spans });
});

const scanMultiplierText = computed(() => {
  const multiplier = metrics.value?.scanMultiplier;
  if (multiplier == null) return null;
  const formatted = multiplier >= 10 ? multiplier.toFixed(0) : multiplier.toFixed(1);
  return t("telemetryAdvisor.split.scanOverhead", { multiplier: raw(formatted) });
});

const generatedPipelineName = computed(() =>
  splitPipelineName(props.finding.stream_name, trimmedTarget.value),
);

const createMutation = useMutation(() => ({
  mutationFn: (payload: ReturnType<typeof buildSplitPipelinePayload>) =>
    pipelines.createPipeline({ org_identifier: orgId.value, data: payload }),
  meta: {
    invalidates: [
      pipelineKeys.all(orgId.value),
      telemetryAdvisorKeys.results(orgId.value),
      streamKeys.all(orgId.value),
    ],
    silentError: true,
  },
}));

const isSubmitting = computed(() => createMutation.isPending.value);

const stepSubtitle = computed(() =>
  step.value === 1 ? t("telemetryAdvisor.split.step1") : t("telemetryAdvisor.split.step2"),
);
const primaryLabel = computed(() =>
  step.value === 1
    ? t("telemetryAdvisor.split.reviewPipeline")
    : t("telemetryAdvisor.split.confirmCreate"),
);
const secondaryLabel = computed(() => (step.value === 1 ? t("common.cancel") : t("common.back")));
const primaryDisabled = computed(
  () => isSubmitting.value || !lookupsReady.value || !!existingSourcePipeline.value,
);

function refetchLookups() {
  if (pipelinesListQuery.isError.value) void pipelinesListQuery.refetch();
  if (tracesStreamsQuery.isError.value) void tracesStreamsQuery.refetch();
  if (logsStreamsQuery.isError.value) void logsStreamsQuery.refetch();
  if (metricsStreamsQuery.isError.value) void metricsStreamsQuery.refetch();
  if (enrichmentStreamsQuery.isError.value) void enrichmentStreamsQuery.refetch();
  if (profilesStreamsQuery.isError.value) void profilesStreamsQuery.refetch();
}

function onOpenChange(next: boolean) {
  if (!next && isSubmitting.value) return;
  emit("update:open", next);
}

function close() {
  if (isSubmitting.value) return;
  emit("update:open", false);
}

function onSecondaryClick() {
  if (isSubmitting.value) return;
  if (step.value === 2) {
    submitError.value = null;
    sourceConflictError.value = false;
    step.value = 1;
    return;
  }
  close();
}

async function onPrimaryClick() {
  if (step.value !== 2 || isSubmitting.value || !lookupsReady.value) return;
  submitError.value = null;
  sourceConflictError.value = false;
  if (existingSourcePipeline.value) {
    sourceConflictError.value = true;
    submitError.value = String(
      t("telemetryAdvisor.split.existingPipelineWarning", {
        stream: raw(props.finding.stream_name),
        pipeline: raw(existingSourcePipeline.value.name ?? ""),
      }),
    );
    return;
  }
  const parsed = splitSchema.safeParse({ targetStream: currentTarget.value ?? "" });
  if (!parsed.success) {
    submitError.value =
      parsed.error.issues[0]?.message ?? String(t("telemetryAdvisor.split.unknownError"));
    return;
  }
  const target = trimmedTarget.value;
  const payload = buildSplitPipelinePayload({
    orgId: orgId.value,
    sourceStream: props.finding.stream_name,
    targetStream: target,
  });
  try {
    await createMutation.mutateAsync(payload);
    toast({
      variant: "success",
      message: t("telemetryAdvisor.split.createdToast", {
        source: raw(props.finding.stream_name),
        target: raw(target),
      }),
    });
    emit("created", { source: props.finding.stream_name, target });
    emit("update:open", false);
  } catch (error) {
    submitError.value = serverMessage(error) || String(t("telemetryAdvisor.split.unknownError"));
    sourceConflictError.value = isSourceConflictError(error);
  }
}

function openPipelineEditor(pipelineId?: string) {
  emit("update:open", false);
  if (pipelineId) {
    void router.push({
      name: "pipelineEditor",
      query: { id: pipelineId, org_identifier: orgId.value },
    });
    return;
  }
  void router.push({
    name: "pipelines",
    query: { org_identifier: orgId.value },
  });
}
</script>
