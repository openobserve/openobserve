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
  <ODrawer
    v-model:open="dropRequest.open"
    size="lg"
    :title="title"
    :sub-title="subTitle"
    :primary-button-label="primaryLabel"
    :primary-button-disabled="!canTrack"
    :primary-button-loading="track.isPending.value || apply.isPending.value"
    primary-button-data-test="telemetry-advisor-rule-track"
    :secondary-button-label="t('common.cancel')"
    data-test="telemetry-advisor-rule-drawer"
    @click:primary="trackRule"
    @click:secondary="dropRequest.open = false"
  >
    <div v-if="target" class="flex flex-col gap-5">
      <section v-if="target.kind === 'rows'" class="flex flex-col gap-2">
        <OText variant="card-title" as="h3">{{ t("telemetryAdvisor.rule.condition") }}</OText>
        <p
          v-if="dropRequest.pattern && !conditionChanged"
          class="flex min-w-0 items-baseline gap-2"
          data-test="telemetry-advisor-rule-pattern"
        >
          <OText variant="meta" class="shrink-0">{{
            t("telemetryAdvisor.rule.fromPattern")
          }}</OText>
          <OText variant="mono" class="break-all">{{ dropRequest.pattern }}</OText>
        </p>
        <AdvisorConditionEditor v-model="terms" :fields="fieldNames">
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              :disabled="!terms.every(isComplete) || !conditionChanged"
              data-test="telemetry-advisor-rule-rerun"
              @click="rerun"
            >
              {{
                needsCondition
                  ? t("telemetryAdvisor.rule.preview")
                  : t("telemetryAdvisor.rule.runAgain")
              }}
            </OButton>
          </template>
        </AdvisorConditionEditor>
      </section>

      <OText v-if="needsCondition" variant="meta" as="p" data-test="telemetry-advisor-rule-write">{{
        t("telemetryAdvisor.rule.writeConditionHelp")
      }}</OText>
      <div v-else-if="previewQuery.isPending.value" class="flex flex-col gap-3">
        <OSkeleton class="rounded-default h-16 w-full" />
        <OSkeleton class="rounded-default h-32 w-full" />
      </div>
      <OBanner
        v-else-if="previewQuery.isError.value"
        variant="error"
        dense
        data-test="telemetry-advisor-rule-error"
      >
        {{ raw(serverMessage(previewQuery.error.value) ?? "") }}
      </OBanner>
      <template v-else-if="preview">
        <OBanner
          v-if="preview.existing"
          variant="warning"
          dense
          inline-actions
          data-test="telemetry-advisor-rule-existing"
        >
          {{
            t("telemetryAdvisor.rule.existing", {
              by: raw(preview.existing.registered_by ?? ""),
              time: raw(formatTime(preview.existing.registered_at)),
            })
          }}
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              data-test="telemetry-advisor-rule-existing-open"
              @click="openApplied"
            >
              {{ t("telemetryAdvisor.rule.openApplied") }}
            </OButton>
          </template>
        </OBanner>

        <section class="flex flex-col gap-2" data-test="telemetry-advisor-rule-figures">
          <OText variant="card-title" as="h3">{{ t("telemetryAdvisor.rule.volume") }}</OText>
          <template v-if="target.kind === 'rows'">
            <OBanner v-if="count.partial.value" variant="warning" dense>
              {{ t("telemetryAdvisor.live.partial") }}
              <template #actions>
                <OButton
                  variant="ghost"
                  size="sm"
                  data-test="telemetry-advisor-rule-count-retry"
                  @click="runCount"
                >
                  {{ t("common.retry") }}
                </OButton>
              </template>
            </OBanner>
            <OBanner v-if="count.state.value === 'error'" variant="error" dense>
              {{ raw(count.error.value) }}
              <template #actions>
                <OButton
                  variant="ghost"
                  size="sm"
                  data-test="telemetry-advisor-rule-count-retry"
                  @click="runCount"
                >
                  {{ t("common.retry") }}
                </OButton>
              </template>
            </OBanner>
            <OSkeleton
              v-else-if="count.state.value !== 'done'"
              class="rounded-default h-10 w-full"
            />
            <OText v-else variant="body" as="p" data-test="telemetry-advisor-rule-count">
              {{ countLine }}
            </OText>
          </template>
          <OText
            v-else-if="target.kind === 'field'"
            variant="body"
            as="p"
            data-test="telemetry-advisor-rule-stored"
          >
            {{ fieldLine }}
          </OText>
          <OText v-else variant="body" as="p" data-test="telemetry-advisor-rule-stored">
            {{
              t(
                "telemetryAdvisor.rule.streamLine",
                {
                  bytes: raw(formatBytes(preview.stored.bytes_per_day)),
                  rows: raw(formatCount(Math.round(preview.stored.rows_per_day))),
                },
                Math.round(preview.stored.rows_per_day),
              )
            }}
          </OText>
          <OText variant="meta" as="p">{{ periodLine }}</OText>
        </section>

        <AdvisorRuleDependencies :dependencies="preview.dependencies" :kind="target.kind" />

        <section class="flex flex-col gap-3">
          <OText variant="card-title" as="h3">{{ t("telemetryAdvisor.rule.pathTitle") }}</OText>
          <OToggleGroup v-model="path" data-test="telemetry-advisor-rule-path">
            <OToggleGroupItem value="collector_manual" size="sm">
              {{ t("telemetryAdvisor.rule.atSender") }}
            </OToggleGroupItem>
            <OToggleGroupItem value="pipeline_manual" size="sm">
              {{ t("telemetryAdvisor.rule.inPipeline") }}
            </OToggleGroupItem>
          </OToggleGroup>
          <template v-if="path === 'collector_manual'">
            <OBanner
              v-if="preview.collector.not_translatable"
              variant="info"
              dense
              data-test="telemetry-advisor-rule-not-translatable"
            >
              {{ raw(preview.collector.not_translatable) }}
            </OBanner>
            <template v-else>
              <section
                v-if="keyRows.length"
                class="flex flex-col gap-2"
                data-test="telemetry-advisor-rule-keys"
              >
                <OText variant="label" as="h4">{{ t("telemetryAdvisor.rule.keys") }}</OText>
                <OText variant="meta" as="p">{{ t("telemetryAdvisor.rule.keysHelp") }}</OText>
                <div class="flex items-center gap-2">
                  <OText variant="meta" class="w-48 shrink-0">{{
                    t("telemetryAdvisor.rule.storedName")
                  }}</OText>
                  <OText variant="meta">{{ t("telemetryAdvisor.rule.senderName") }}</OText>
                </div>
                <div
                  v-for="row in keyRows"
                  :key="row.field"
                  class="flex items-center gap-2"
                  :data-test="`telemetry-advisor-rule-key-${row.field}`"
                >
                  <OText variant="mono" class="w-48 shrink-0" truncate>{{ row.field }}</OText>
                  <OInput
                    :model-value="editedKeys[row.field] ?? row.key"
                    size="sm"
                    class="min-w-0 flex-1"
                    @update:model-value="editedKeys[row.field] = String($event ?? '')"
                  />
                </div>
                <OBanner
                  v-if="snippetQuery.isError.value"
                  variant="error"
                  dense
                  data-test="telemetry-advisor-rule-keys-error"
                >
                  {{ raw(serverMessage(snippetQuery.error.value) ?? "") }}
                </OBanner>
              </section>
              <AdvisorFleetPicker
                v-model:ready="fleetReady"
                :rule-id="preview.rule_id"
                :target="preview.target"
                :keys="sentKeys"
              />
              <OText variant="meta" as="p">{{
                fleetReady
                  ? t("telemetryAdvisor.rule.otherSenders")
                  : t("telemetryAdvisor.rule.senderNote")
              }}</OText>
              <div
                v-for="snippet in collector?.snippets ?? []"
                :key="snippet.sender"
                class="flex flex-col gap-1"
              >
                <OText variant="label" as="p">{{ SENDERS[snippet.sender] }}</OText>
                <OCodeBlock
                  :code="snippet.yaml"
                  lang="yaml"
                  copyable
                  :data-test="`telemetry-advisor-rule-snippet-${snippet.sender}`"
                />
              </div>
              <ul class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm">
                <li v-for="note in collector?.notes ?? []" :key="note">{{ raw(note) }}</li>
              </ul>
            </template>
          </template>
          <template v-else>
            <OBanner
              v-if="preview.pipeline.not_offered"
              variant="info"
              dense
              data-test="telemetry-advisor-rule-pipeline-not-offered"
            >
              {{ raw(preview.pipeline.not_offered) }}
            </OBanner>
            <template v-else-if="preview.pipeline.kept_condition || preview.pipeline.auto">
              <OBanner
                v-if="preview.pipeline.auto"
                variant="info"
                dense
                data-test="telemetry-advisor-rule-pipeline-auto"
              >
                {{
                  preview.pipeline.auto.action === "create"
                    ? t("telemetryAdvisor.rule.pipelineCreate", {
                        name: raw(preview.pipeline.auto.pipeline_name),
                      })
                    : t("telemetryAdvisor.rule.pipelineExtend", {
                        name: raw(preview.pipeline.auto.pipeline_name),
                      })
                }}
              </OBanner>
              <OText v-if="preview.pipeline.auto" variant="meta" as="p">{{
                t("telemetryAdvisor.rule.pipelineAutoNote")
              }}</OText>
              <template v-else>
                <OText
                  v-if="preview.pipeline.auto_blocked"
                  variant="meta"
                  as="p"
                  data-test="telemetry-advisor-rule-pipeline-blocked"
                >
                  {{ raw(preview.pipeline.auto_blocked) }}
                </OText>
                <OText variant="body" as="p">{{ t("telemetryAdvisor.rule.pipelineNote") }}</OText>
                <OTable
                  :data="keptTerms"
                  :columns="keptColumns"
                  row-key="key"
                  :fill-height="false"
                  pagination="none"
                  :show-global-filter="false"
                  data-test="telemetry-advisor-rule-kept"
                />
              </template>
            </template>
            <template v-else-if="preview.pipeline.vrl">
              <OText variant="meta" as="p">{{ t("telemetryAdvisor.rule.vrlNote") }}</OText>
              <OCodeBlock
                :code="preview.pipeline.vrl"
                copyable
                data-test="telemetry-advisor-rule-vrl"
              />
            </template>
          </template>
        </section>
      </template>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/vue-query";
import { watchDebounced } from "@vueuse/core";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { formatBytes, formatCount, formatOrgTime } from "@/utils/formatters";
import {
  serverMessage,
  type CountQuery,
  type DraftToken,
  type FleetChoice,
  type PreviewBody,
  type RulePath,
  type RuleTarget,
} from "@/services/telemetry_advisor";
import {
  advisorFieldsQuery,
  advisorRulePreviewQuery,
  applyRuleMutation,
  trackRuleMutation,
} from "@/services/telemetry_advisor.queries";
import { useAdvisorSearch } from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import analytics from "@/services/product_analytics";
import AdvisorConditionEditor from "./AdvisorConditionEditor.vue";
import AdvisorFleetPicker from "./AdvisorFleetPicker.vue";
import AdvisorRuleDependencies from "./AdvisorRuleDependencies.vue";
import {
  bytesPerUnit,
  countSummary,
  dropRequest,
  fromCondition,
  isComplete,
  isWordOperator,
  toCondition,
  type EditableTerm,
} from "./advisorRule";
import { formatShare } from "./advisorFormat";
import { advisorLocation } from "./advisorRoute";

/** Product names, the same in every language. */
const SENDERS = {
  otel_collector: raw("OpenTelemetry Collector"),
  prometheus: raw("Prometheus remote write"),
};
/** The preview counts this many days, as the server's count query spans. */
const PREVIEW_DAYS = 7;

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const track = useMutation(() => trackRuleMutation(orgId.value));
const count = useAdvisorSearch(() => orgId.value);

const body = ref<PreviewBody | null>(null);
const terms = ref<EditableTerm[]>([]);
const path = ref<RulePath>("collector_manual");
const pathDefaulted = ref(false);
const fleetReady = ref<{ choice: FleetChoice; token: DraftToken } | null>(null);
const apply = useMutation(() => applyRuleMutation(orgId.value));
const editedKeys = reactive<Record<string, string>>({});
/** The edited sender names the snippet was last fetched with. */
const sentKeys = ref<Record<string, string>>({});

watch(
  () => dropRequest.target,
  (next) => {
    if (!next) return;
    body.value = { target: next, keys: {} };
    const given = fromCondition(next.condition);
    terms.value = given.length ? given : [{ column: "", operator: "=", value: "" }];
    path.value = "collector_manual";
    pathDefaulted.value = false;
    fleetReady.value = null;
    for (const key of Object.keys(editedKeys)) delete editedKeys[key];
    sentKeys.value = {};
  },
  { immediate: true },
);

/** A rows rule opened without a condition waits for the user to write one. */
const needsCondition = computed(
  () => body.value?.target.kind === "rows" && !body.value.target.condition?.conditions.length,
);

const previewQuery = useQuery(() =>
  Object.assign(advisorRulePreviewQuery(orgId.value, body.value as PreviewBody), {
    enabled: !!orgId.value && !!body.value && dropRequest.open && !needsCondition.value,
    retry: false,
  }),
);
const preview = computed(() => previewQuery.data.value ?? null);
const target = computed<RuleTarget | null>(() => body.value?.target ?? null);

// A condition the sender cannot express opens on the pipeline path; later picks stay the user's.
watch(
  [preview, pathDefaulted],
  ([value, defaulted]) => {
    if (!value || defaulted) return;
    pathDefaulted.value = true;
    if (value.collector.not_translatable && !value.pipeline.not_offered) {
      path.value = "pipeline_manual";
    }
  },
  { flush: "post" },
);

const countKey = (query: CountQuery | null | undefined) =>
  query ? `${query.sql}\n${query.start_time}\n${query.end_time}` : "";
const countedKey = ref("");
const runCount = () => {
  const query = preview.value?.count;
  if (!query || !target.value) return;
  countedKey.value = countKey(query);
  count.run({
    streamType: "logs",
    sql: query.sql,
    startTime: query.start_time,
    endTime: query.end_time,
  });
};
// After the flush the preview query has moved to the current target, so a stale one never counts.
watch(
  () => [dropRequest.open, preview.value?.count] as const,
  ([open, query]) => {
    if (!open || !query) {
      countedKey.value = "";
      return count.cancel();
    }
    const settled =
      count.state.value === "running" || (count.state.value === "done" && !count.partial.value);
    if (countKey(query) !== countedKey.value || !settled) runCount();
  },
  { flush: "post" },
);

const fieldsQuery = useQuery(() =>
  Object.assign(
    advisorFieldsQuery(orgId.value, "logs", target.value?.stream_name ?? "", {
      sort: "name",
      page_size: 500,
    }),
    { enabled: !!orgId.value && target.value?.kind === "rows" && dropRequest.open },
  ),
);
const fieldNames = computed(() => (fieldsQuery.data.value?.fields.items ?? []).map((f) => f.name));

const conditionChanged = computed(
  () =>
    JSON.stringify(toCondition(terms.value)) !==
    JSON.stringify(toCondition(fromCondition(target.value?.condition))),
);
const rerun = () => {
  if (!body.value) return;
  body.value = {
    ...body.value,
    target: { ...body.value.target, condition: toCondition(terms.value) },
  };
};

const keyRows = computed(() =>
  Object.entries(preview.value?.collector.keys ?? {}).map(([field, key]) => ({ field, key })),
);
/** Names that differ from the guess; an emptied input falls back to it. */
const wantedKeys = computed(() =>
  Object.fromEntries(
    keyRows.value
      .map((row) => [row.field, (editedKeys[row.field] ?? "").trim()] as const)
      .filter(([field, key]) => key && key !== preview.value?.collector.keys[field]),
  ),
);
watchDebounced(
  wantedKeys,
  (next) => {
    sentKeys.value = next;
  },
  { debounce: 500 },
);
// Only the snippet depends on the names, so the rest of the preview is not fetched again.
const snippetQuery = useQuery(() =>
  Object.assign(
    advisorRulePreviewQuery(orgId.value, {
      target: target.value as RuleTarget,
      keys: sentKeys.value,
    }),
    {
      enabled:
        !!orgId.value &&
        !!target.value &&
        dropRequest.open &&
        Object.keys(sentKeys.value).length > 0,
      retry: false,
      placeholderData: keepPreviousData,
    },
  ),
);
const collector = computed(() =>
  Object.keys(sentKeys.value).length && snippetQuery.data.value
    ? snippetQuery.data.value.collector
    : (preview.value?.collector ?? null),
);
const keysPending = computed(
  () =>
    JSON.stringify(wantedKeys.value) !== JSON.stringify(sentKeys.value) ||
    snippetQuery.isFetching.value,
);

const summary = computed(() => countSummary(count.hits.value, PREVIEW_DAYS));
const countComplete = computed(
  () =>
    count.state.value === "done" &&
    !count.partial.value &&
    count.hits.value.length > 0 &&
    countedKey.value === countKey(preview.value?.count),
);
const countLine = computed(() => {
  const value = summary.value;
  if (count.partial.value) {
    return t("telemetryAdvisor.rule.countLinePartial", {
      matched: raw(formatCount(value.matched)),
      total: raw(formatCount(value.total)),
    });
  }
  const unit =
    preview.value && target.value ? bytesPerUnit(target.value.kind, preview.value.stored) : null;
  const params = {
    matched: raw(formatCount(value.matched)),
    total: raw(formatCount(value.total)),
    share: raw(formatShare(value.share)),
    perDay: raw(formatCount(Math.round(value.matchedPerDay))),
  };
  return unit
    ? t("telemetryAdvisor.rule.countLine", {
        ...params,
        bytes: raw(formatBytes(value.matchedPerDay * unit)),
      })
    : t("telemetryAdvisor.rule.countLineNoBytes", params);
});
type KeptTerm = { key: string; column: string; operator: I18nText; value: string };
/** The terms of the condition node a hand-written pipeline needs; any one keeps a record. */
const keptTerms = computed<KeptTerm[]>(() =>
  (preview.value?.pipeline.kept_condition?.conditions ?? []).map((c, i) => ({
    key: String(i),
    column: c.column,
    operator: isWordOperator(c.operator)
      ? t(`telemetryAdvisor.rule.operators.${c.operator}`)
      : raw(c.operator),
    value: Array.isArray(c.value) ? c.value.join(", ") : String(c.value ?? ""),
  })),
);
const keptColumns = computed<OTableColumnDef<KeptTerm>[]>(() => [
  { id: "column", header: t("telemetryAdvisor.rule.field"), accessorKey: "column", size: 160 },
  {
    id: "operator",
    header: t("telemetryAdvisor.rule.operator"),
    accessorKey: "operator",
    size: 160,
  },
  { id: "value", header: t("telemetryAdvisor.rule.value"), accessorKey: "value", size: 320 },
]);

const formatTime = (micros: number | null) => (micros ? formatOrgTime(micros / 1000) : "—");

const title = computed(() =>
  target.value
    ? t(`telemetryAdvisor.rule.title.${target.value.kind}`)
    : t("telemetryAdvisor.rule.title.rows"),
);
const subTitle = computed(() => {
  const value = target.value;
  if (!value) return undefined;
  return raw(value.field ? `${value.stream_name} · ${value.field}` : value.stream_name);
});

const fieldLine = computed(() => {
  const stored = preview.value?.stored;
  if (!stored || stored.field_share == null) return t("telemetryAdvisor.rule.fieldNoSize");
  return t("telemetryAdvisor.rule.fieldLine", {
    bytes: raw(formatBytes(stored.field_bytes_per_day ?? 0)),
    share: raw(formatShare(stored.field_share)),
    empty: raw(formatShare(stored.field_empty_ratio)),
  });
});
const periodLine = computed(() => {
  const stored = preview.value?.stored;
  if (target.value?.kind === "rows")
    return t("telemetryAdvisor.rule.periodCount", { days: PREVIEW_DAYS });
  if (target.value?.kind === "field" && stored?.sample_at) {
    return t("telemetryAdvisor.rule.periodSample", { time: raw(formatTime(stored.sample_at)) });
  }
  return t("telemetryAdvisor.rule.periodVolume", {
    time: raw(formatTime(stored?.volume_measured_at ?? null)),
  });
});

/** What "the primary button" writes: a Fleet draft, the Advisor's pipeline, or a report. */
const writes = computed<"fleet" | "pipeline" | "manual">(() => {
  if (path.value === "collector_manual" && fleetReady.value) return "fleet";
  if (path.value === "pipeline_manual" && preview.value?.pipeline.auto) return "pipeline";
  return "manual";
});
const primaryLabel = computed(() => {
  const auto = preview.value?.pipeline.auto;
  if (writes.value === "fleet") return t("telemetryAdvisor.rule.saveDraft");
  if (writes.value === "pipeline" && auto) {
    return auto.action === "create"
      ? t("telemetryAdvisor.rule.createPipeline")
      : t("telemetryAdvisor.rule.extendPipeline");
  }
  return t("telemetryAdvisor.rule.applied");
});

const pathOffers = computed(() => {
  const value = preview.value;
  if (!value) return false;
  return path.value === "collector_manual"
    ? !value.collector.not_translatable
    : !value.pipeline.not_offered;
});
const canTrack = computed(
  () =>
    !!preview.value &&
    !preview.value.existing &&
    !conditionChanged.value &&
    pathOffers.value &&
    (target.value?.kind !== "rows" || countComplete.value) &&
    !(path.value === "collector_manual" && keysPending.value),
);

const openApplied = () => {
  dropRequest.open = false;
  router.push(advisorLocation(orgId.value, { tab: "applied" }));
};

async function trackRule() {
  const value = preview.value;
  if (!value || !canTrack.value) return;
  try {
    const keys = sentKeys.value;
    const ready = fleetReady.value;
    const wrote = writes.value;
    if (writes.value === "fleet" && ready) {
      await apply.mutateAsync({
        id: value.rule_id,
        target: value.target,
        keys,
        path: "fleet",
        fleet: ready.choice,
        expected: ready.token,
      });
    } else if (writes.value === "pipeline") {
      await apply.mutateAsync({ id: value.rule_id, target: value.target, keys, path: "pipeline" });
    } else {
      await track.mutateAsync({ id: value.rule_id, target: value.target, path: path.value });
    }
    analytics.track("telemetry_advisor_rule_tracked", {
      kind: value.target.kind,
      path: writes.value === "manual" ? path.value : writes.value,
    });
    const message =
      wrote === "fleet"
        ? t("telemetryAdvisor.rule.draftSaved")
        : wrote === "pipeline"
          ? t("telemetryAdvisor.rule.pipelineSaved")
          : t("telemetryAdvisor.rule.tracked");
    toast({ message, variant: "success" });
    dropRequest.open = false;
  } catch (error) {
    toast({
      message: t("telemetryAdvisor.rule.trackFailed", { message: raw(serverMessage(error) ?? "") }),
      variant: "error",
    });
  }
}
</script>
