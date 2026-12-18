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
    data-test="telemetry-advisor-rule-drawer"
  >
    <div v-if="target" class="flex flex-col gap-5">
      <OText
        v-if="dropRequest.reason && target.kind !== 'stream'"
        variant="body"
        as="p"
        data-test="telemetry-advisor-rule-reason"
      >
        {{ t("telemetryAdvisor.rule.why", { reason: raw(dropRequest.reason) }) }}
      </OText>
      <OBanner
        v-if="previewQuery.isError.value && !conditionChanged && !regexError"
        variant="error"
        dense
        data-test="telemetry-advisor-rule-error"
      >
        {{ raw(serverMessage(previewQuery.error.value) ?? "") }}
        <template #actions>
          <OButton
            variant="ghost"
            size="sm"
            data-test="telemetry-advisor-rule-retry"
            @click="previewQuery.refetch()"
          >
            {{ t("common.retry") }}
          </OButton>
        </template>
      </OBanner>
      <section v-if="target.kind === 'rows'" class="flex flex-col gap-2">
        <AdvisorSectionTitle>{{ t("telemetryAdvisor.rule.condition") }}</AdvisorSectionTitle>
        <p
          v-if="dropRequest.pattern && conditionText === openedCondition"
          class="flex min-w-0 items-baseline gap-2"
          data-test="telemetry-advisor-rule-pattern"
        >
          <OText variant="meta" class="shrink-0">{{
            t("telemetryAdvisor.rule.fromPattern")
          }}</OText>
          <OText variant="mono" class="break-all">{{ dropRequest.pattern }}</OText>
        </p>
        <AdvisorConditionEditor v-model="terms" :fields="fieldNames" :errors="termErrors">
          <template #actions>
            <OButton
              variant="outline"
              size="sm"
              :disabled="!conditionChanged"
              data-test="telemetry-advisor-rule-rerun"
              @click="rerun"
            >
              {{ t("telemetryAdvisor.rule.runAgain") }}
            </OButton>
          </template>
        </AdvisorConditionEditor>
      </section>

      <div v-if="!shown && previewQuery.isPending.value" class="flex flex-col gap-3">
        <OSkeleton class="rounded-default h-16 w-full" />
        <OSkeleton class="rounded-default h-32 w-full" />
      </div>
      <template v-else-if="shown">
        <OBanner
          v-if="existing"
          variant="warning"
          dense
          data-test="telemetry-advisor-rule-existing"
        >
          {{
            t("telemetryAdvisor.rule.existing", {
              by: raw(existing.registered_by ?? ""),
              time: raw(formatTime(existing.registered_at)),
            })
          }}
        </OBanner>

        <OText
          v-if="target.kind === 'stream'"
          variant="body"
          as="p"
          data-test="telemetry-advisor-rule-stored"
        >
          {{ metricLine }}
        </OText>
        <section v-else class="flex flex-col gap-2" data-test="telemetry-advisor-rule-figures">
          <AdvisorSectionTitle :outdated="outdated">
            {{ t("telemetryAdvisor.rule.volume") }}
            <template #info>
              <OButton
                variant="ghost"
                size="icon-sm"
                icon-left="info-outline"
                :aria-label="t('telemetryAdvisor.rule.aboutFigures')"
                data-test="telemetry-advisor-rule-period-info"
              >
                <OTooltip side="bottom" :content="periodLine" />
              </OButton>
            </template>
          </AdvisorSectionTitle>
          <template v-if="target.kind === 'rows'">
            <OBanner v-if="!outdated && count.partial.value" variant="warning" dense>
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
            <OBanner v-if="!outdated && count.state.value === 'error'" variant="error" dense>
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
              v-else-if="
                count.state.value !== 'done' && (!outdated || previewQuery.isFetching.value)
              "
              class="rounded-default h-10 w-full"
            />
            <OText
              v-else-if="count.state.value === 'done'"
              variant="body"
              as="p"
              :class="{ 'opacity-60': outdated }"
              data-test="telemetry-advisor-rule-count"
            >
              {{ countLine }}
            </OText>
          </template>
          <OText v-else variant="body" as="p" data-test="telemetry-advisor-rule-stored">
            {{ fieldLine }}
          </OText>
          <AdvisorRuleRows
            v-if="target.kind === 'rows'"
            :stream="target.stream_name"
            :query="preview?.count ?? null"
            :condition-columns="conditionColumns"
            :fields="fieldsQuery.isPending.value ? null : fieldNames"
            :outdated="outdated"
            :active="dropRequest.open"
            :days="PREVIEW_DAYS"
          />
        </section>

        <AdvisorRuleDependencies
          :dependencies="shown.dependencies"
          :kind="target.kind"
          :outdated="outdated"
        />

        <section v-if="!existing" class="flex flex-col gap-3">
          <AdvisorSectionTitle :outdated="pathOutdated">{{
            t("telemetryAdvisor.rule.pathTitle")
          }}</AdvisorSectionTitle>
          <OToggleGroup v-model="path" class="self-start" data-test="telemetry-advisor-rule-path">
            <OToggleGroupItem value="collector_manual" size="sm">
              {{ t("telemetryAdvisor.rule.atSender") }}
            </OToggleGroupItem>
            <OToggleGroupItem value="pipeline_manual" size="sm">
              {{ t("telemetryAdvisor.rule.inPipeline") }}
            </OToggleGroupItem>
          </OToggleGroup>
          <OBanner
            v-if="path === 'collector_manual' && shown.collector.not_translatable"
            variant="info"
            dense
            data-test="telemetry-advisor-rule-path-refusal"
          >
            {{
              shown.pipeline.not_offered
                ? raw(shown.collector.not_translatable)
                : t("telemetryAdvisor.rule.senderRefused")
            }}
            <template v-if="offersPipeline" #actions>
              <OButton
                variant="outline"
                size="sm"
                data-test="telemetry-advisor-rule-use-pipeline"
                @click="path = 'pipeline_manual'"
              >
                {{ t("telemetryAdvisor.rule.usePipeline") }}
              </OButton>
            </template>
          </OBanner>
          <template v-if="path === 'collector_manual'">
            <template v-if="!shown.collector.not_translatable">
              <section
                v-if="keyRows.length"
                class="flex flex-col gap-3"
                data-test="telemetry-advisor-rule-keys"
              >
                <div
                  v-for="(row, index) in keyRows"
                  :key="row.field"
                  :data-test="`telemetry-advisor-rule-key-${row.field}`"
                >
                  <OInput
                    :model-value="editedKeys[row.field] ?? row.key"
                    :label="
                      target.kind === 'stream'
                        ? t('telemetryAdvisor.rule.senderNameMetric')
                        : t('telemetryAdvisor.rule.senderNameField', { field: raw(row.field) })
                    "
                    :help-text="
                      index === keyRows.length - 1
                        ? t('telemetryAdvisor.rule.senderNameHelp')
                        : undefined
                    "
                    size="sm"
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
                v-model:pending="fleetPending"
                :rule-id="shown.rule_id"
                :target="shown.target"
                :keys="sentKeys"
              />
              <OText variant="body" as="p">{{
                fleetReady
                  ? t("telemetryAdvisor.rule.otherSenders")
                  : t("telemetryAdvisor.rule.senderNote")
              }}</OText>
              <OToggleGroup
                v-if="snippets.length > 1"
                v-model="sender"
                class="self-start"
                data-test="telemetry-advisor-rule-sender"
              >
                <OToggleGroupItem
                  v-for="snippet in snippets"
                  :key="snippet.sender"
                  :value="snippet.sender"
                  size="sm"
                >
                  {{ SENDERS[snippet.sender] }}
                </OToggleGroupItem>
              </OToggleGroup>
              <OText v-else-if="chosenSnippet" variant="label" as="p">{{
                SENDERS[chosenSnippet.sender]
              }}</OText>
              <OCodeBlock
                v-if="chosenSnippet"
                :code="chosenSnippet.yaml"
                lang="yaml"
                padded
                class="my-0!"
                :copyable="!pathOutdated"
                :class="{ 'opacity-60': pathOutdated }"
                :data-test="`telemetry-advisor-rule-snippet-${chosenSnippet.sender}`"
              />
              <OText
                v-if="target.kind === 'stream' && chosenSnippet"
                variant="body"
                as="p"
                data-test="telemetry-advisor-rule-sender-note"
              >
                {{ senderNote }}
              </OText>
              <ul
                v-else-if="collector?.notes.length"
                class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm"
              >
                <li v-for="note in collector.notes" :key="note">{{ raw(note) }}</li>
              </ul>
            </template>
          </template>
          <template v-else>
            <OBanner
              v-if="shown.pipeline.not_offered"
              variant="info"
              dense
              data-test="telemetry-advisor-rule-pipeline-not-offered"
            >
              {{ raw(shown.pipeline.not_offered) }}
            </OBanner>
            <template v-else>
              <OBanner
                v-if="shown.pipeline.auto"
                variant="info"
                dense
                data-test="telemetry-advisor-rule-pipeline-auto"
              >
                {{ autoBanner }}
              </OBanner>
              <template v-else>
                <OText
                  v-if="shown.pipeline.auto_blocked"
                  variant="meta"
                  as="p"
                  data-test="telemetry-advisor-rule-pipeline-blocked"
                >
                  {{ raw(shown.pipeline.auto_blocked) }}
                </OText>
                <OText variant="body" as="p">{{
                  target.kind === "field"
                    ? t("telemetryAdvisor.rule.vrlNote")
                    : t("telemetryAdvisor.rule.pipelineNote")
                }}</OText>
                <OTable
                  v-if="keptTerms.length"
                  :data="keptTerms"
                  :columns="keptColumns"
                  row-key="key"
                  :class="{ 'opacity-60': pathOutdated }"
                  :fill-height="false"
                  pagination="none"
                  :show-global-filter="false"
                  data-test="telemetry-advisor-rule-kept"
                />
                <OCodeBlock
                  v-if="shown.pipeline.vrl"
                  :code="shown.pipeline.vrl"
                  padded
                  class="my-0!"
                  :copyable="!pathOutdated"
                  data-test="telemetry-advisor-rule-vrl"
                />
              </template>
            </template>
          </template>
        </section>
      </template>
    </div>
    <template #footer>
      <div class="flex items-center justify-between gap-4 max-md:flex-col max-md:items-stretch">
        <div class="flex h-8 min-w-0 flex-1 items-center max-md:flex-none">
          <OTruncatedText
            v-if="blockedReason"
            as="p"
            :lines="2"
            class="text-text-secondary text-xs leading-4"
            role="status"
            data-test="telemetry-advisor-rule-blocked"
            >{{ blockedReason }}</OTruncatedText
          >
          <OTruncatedText
            v-else-if="target && !existing"
            as="p"
            :lines="2"
            class="text-text-secondary text-xs leading-4"
            data-test="telemetry-advisor-rule-permanent"
            >{{
              target.kind === "field" && path === "pipeline_manual"
                ? t("telemetryAdvisor.rule.newDataOnlyField")
                : t("telemetryAdvisor.rule.newDataOnly")
            }}</OTruncatedText
          >
        </div>
        <div class="flex shrink-0 items-center justify-end gap-2">
          <OButton
            variant="outline"
            size="sm-action"
            :disabled="saving"
            data-test="o-drawer-secondary-btn"
            @click="dropRequest.open = false"
          >
            {{ t("common.cancel") }}
          </OButton>
          <OButton
            v-if="existing"
            variant="primary"
            size="sm-action"
            data-test="telemetry-advisor-rule-open"
            @click="openApplied"
          >
            {{ t("telemetryAdvisor.rule.openRule") }}
          </OButton>
          <OButton
            v-else
            variant="primary"
            size="sm-action"
            :disabled="!canTrack || saving"
            :loading="saving"
            data-test="telemetry-advisor-rule-track"
            @click="trackRule"
          >
            {{ primaryLabel }}
          </OButton>
        </div>
      </div>
    </template>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, reactive, ref, shallowRef, watch } from "vue";
import { useRouter } from "vue-router";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/vue-query";
import { watchDebounced } from "@vueuse/core";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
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
  type RulePreview,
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
import AdvisorRuleRows from "./AdvisorRuleRows.vue";
import AdvisorRuleDependencies from "./AdvisorRuleDependencies.vue";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import {
  bytesPerUnit,
  countSummary,
  dropRequest,
  fromCondition,
  isComplete,
  isWordOperator,
  needsValue,
  regexErrorOf,
  toCondition,
  type EditableTerm,
} from "./advisorRule";
import { formatShare } from "./advisorFormat";
import { advisorLocation } from "./advisorRoute";

/** Product names, the same in every language. */
const SENDERS = {
  otel_collector: raw("OpenTelemetry Collector"),
  prometheus: raw("Prometheus"),
};
type SenderName = keyof typeof SENDERS;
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
const sender = ref<SenderName>("otel_collector");
const fleetReady = ref<{ choice: FleetChoice; token: DraftToken } | null>(null);
const fleetPending = ref(false);
const apply = useMutation(() => applyRuleMutation(orgId.value));
const saving = computed(() => track.isPending.value || apply.isPending.value);
const editedKeys = reactive<Record<string, string>>({});
/** The edited sender names the snippet was last fetched with. */
const sentKeys = ref<Record<string, string>>({});

const conditionText = computed(() => JSON.stringify(toCondition(terms.value)));
/** The condition the drawer opened with, which is the one its pattern describes. */
const openedCondition = ref("");
/** The last answer, kept on screen as out of date while an edited condition has none. */
const lastPreview = shallowRef<RulePreview | null>(null);

// Each opening starts over: the same Drop button passes the same target object again.
watch(
  () => [dropRequest.open, dropRequest.target] as const,
  ([open, next]) => {
    if (!open || !next) return;
    terms.value = fromCondition(next.condition);
    openedCondition.value = conditionText.value;
    // Previewed as the editor shows it, so what is counted and sent is what the user sees.
    body.value = {
      target: next.condition ? { ...next, condition: toCondition(terms.value) } : next,
      keys: {},
    };
    lastPreview.value = null;
    path.value = "collector_manual";
    sender.value = "otel_collector";
    pathDefaulted.value = false;
    fleetReady.value = null;
    fleetPending.value = false;
    for (const key of Object.keys(editedKeys)) delete editedKeys[key];
    sentKeys.value = {};
  },
  { immediate: true },
);

const previewQuery = useQuery(() =>
  Object.assign(advisorRulePreviewQuery(orgId.value, body.value as PreviewBody), {
    enabled: !!orgId.value && !!body.value && dropRequest.open,
    retry: false,
  }),
);
const preview = computed(() => previewQuery.data.value ?? null);
const target = computed<RuleTarget | null>(() => body.value?.target ?? null);
const conditionChanged = computed(
  () => conditionText.value !== JSON.stringify(toCondition(fromCondition(target.value?.condition))),
);
// After the flush the query has moved to the current body, so its data is never another rule's.
watch(
  [preview, body],
  ([value]) => {
    if (value) lastPreview.value = value;
  },
  { flush: "post" },
);
const shown = computed(() => preview.value ?? lastPreview.value);
/** The answer on hand is for the condition in the editor; nothing commits without it. */
const current = computed(
  () => !!preview.value && !conditionChanged.value && !previewQuery.isError.value,
);
const outdated = computed(() => !!shown.value && !current.value);
const existing = computed(() => (current.value ? (preview.value?.existing ?? null) : null));

const regexError = computed(() =>
  previewQuery.isError.value && !conditionChanged.value
    ? regexErrorOf(serverMessage(previewQuery.error.value), terms.value)
    : null,
);
const termErrors = computed(() =>
  terms.value.map((term, index) => {
    if (regexError.value?.index === index) {
      return t("telemetryAdvisor.rule.regexInvalid", { detail: raw(regexError.value.detail) });
    }
    return conditionChanged.value && term.visited && needsValue(term)
      ? t("telemetryAdvisor.rule.enterValue")
      : undefined;
  }),
);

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
const conditionColumns = computed(() =>
  (target.value?.condition?.conditions ?? []).map((c) => c.column).filter(Boolean),
);

const rerun = () => {
  if (!body.value) return;
  if (!terms.value.every(isComplete)) {
    terms.value = terms.value.map((term) => ({ ...term, visited: true }));
    return;
  }
  body.value = {
    ...body.value,
    target: { ...body.value.target, condition: toCondition(terms.value) },
  };
};

watchDebounced(
  conditionText,
  () => {
    if (dropRequest.open && conditionChanged.value && terms.value.every(isComplete)) rerun();
  },
  { debounce: 800 },
);

const keyRows = computed(() =>
  Object.entries(shown.value?.collector.keys ?? {}).map(([field, key]) => ({ field, key })),
);
/** Names that differ from the guess; an emptied input falls back to it. */
const wantedKeys = computed(() =>
  Object.fromEntries(
    keyRows.value
      .map((row) => [row.field, (editedKeys[row.field] ?? "").trim()] as const)
      .filter(([field, key]) => key && key !== shown.value?.collector.keys[field]),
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
        !!preview.value &&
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
    : (shown.value?.collector ?? null),
);
const snippets = computed(() => collector.value?.snippets ?? []);
const chosenSnippet = computed(
  () => snippets.value.find((snippet) => snippet.sender === sender.value) ?? snippets.value[0],
);
/** What to do with the snippet of the chosen sender; the processor name is the one in the block. */
const senderNote = computed(() =>
  chosenSnippet.value?.sender === "prometheus"
    ? t("telemetryAdvisor.rule.senderNotePrometheus")
    : t("telemetryAdvisor.rule.senderNoteCollector", {
        processor: raw(`filter/o2_advisor_${shown.value?.rule_id ?? ""}`),
      }),
);
/** A snippet kept while the next one loads is out of date too. */
const pathOutdated = computed(
  () =>
    outdated.value ||
    (Object.keys(sentKeys.value).length > 0 && snippetQuery.isPlaceholderData.value),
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
    shown.value && target.value ? bytesPerUnit(target.value.kind, shown.value.stored) : null;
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
  (shown.value?.pipeline.kept_condition?.conditions ?? []).map((c, i) => ({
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

const metricLine = computed(() => {
  const rows = Math.round(shown.value?.stored.rows_per_day ?? 0);
  return t(
    "telemetryAdvisor.rule.metricLine",
    {
      bytes: raw(formatBytes(shown.value?.stored.bytes_per_day ?? 0)),
      samples: raw(formatCount(rows)),
    },
    rows,
  );
});
const fieldLine = computed(() => {
  const stored = shown.value?.stored;
  if (!stored || stored.field_share == null) return t("telemetryAdvisor.rule.fieldNoSize");
  return t("telemetryAdvisor.rule.fieldLine", {
    bytes: raw(formatBytes(stored.field_bytes_per_day ?? 0)),
    share: raw(formatShare(stored.field_share)),
    empty: raw(formatShare(stored.field_empty_ratio)),
  });
});
const periodLine = computed(() => {
  const stored = shown.value?.stored;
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
  if (path.value === "collector_manual" && (fleetReady.value || fleetPending.value)) return "fleet";
  if (path.value === "pipeline_manual" && shown.value?.pipeline.auto) return "pipeline";
  return "manual";
});
const autoBanner = computed(() => {
  const auto = shown.value?.pipeline.auto;
  if (!auto) return null;
  const params = { name: raw(auto.pipeline_name) };
  if (auto.function_name) {
    return auto.action === "create"
      ? t("telemetryAdvisor.rule.pipelineCreateField", params)
      : t("telemetryAdvisor.rule.pipelineExtendField", params);
  }
  return auto.action === "create"
    ? t("telemetryAdvisor.rule.pipelineCreate", params)
    : t("telemetryAdvisor.rule.pipelineExtend", params);
});
const primaryLabel = computed(() => {
  // Without an answer, or on a path that refuses the rule, there is nothing to apply by hand.
  if (!shown.value || pathRefusal.value || writes.value === "pipeline") {
    return t("telemetryAdvisor.rule.drop");
  }
  if (writes.value === "fleet") return t("telemetryAdvisor.rule.saveDraft");
  return t("telemetryAdvisor.rule.applied");
});

/** Why the chosen path cannot hold this rule, in the server's words. */
const pathRefusal = computed(() =>
  path.value === "collector_manual"
    ? (shown.value?.collector.not_translatable ?? null)
    : (shown.value?.pipeline.not_offered ?? null),
);
const offersPipeline = computed(
  () =>
    current.value &&
    !existing.value &&
    path.value === "collector_manual" &&
    !!pathRefusal.value &&
    !shown.value?.pipeline.not_offered,
);
const canTrack = computed(
  () =>
    current.value &&
    !existing.value &&
    !pathRefusal.value &&
    (target.value?.kind !== "rows" || countComplete.value) &&
    !(path.value === "collector_manual" && (keysPending.value || fleetPending.value)),
);
/** What keeps the commit button disabled, shown beside it. */
const blockedReason = computed(() => {
  if (!target.value || canTrack.value || existing.value) return null;
  if (conditionChanged.value && !terms.value.every(isComplete)) {
    return t("telemetryAdvisor.rule.blocked.incomplete");
  }
  if (regexError.value) return t("telemetryAdvisor.rule.blocked.regex");
  if (!conditionChanged.value && previewQuery.isError.value) {
    return t("telemetryAdvisor.rule.blocked.previewFailed");
  }
  if (!current.value) return t("telemetryAdvisor.rule.blocked.checking");
  if (pathRefusal.value) return null;
  if (target.value.kind === "rows" && !countComplete.value) {
    if (count.state.value === "error" || count.partial.value) {
      return t("telemetryAdvisor.rule.blocked.countFailed");
    }
    if (count.state.value === "done" && !count.hits.value.length) {
      return t("telemetryAdvisor.rule.blocked.noRows", { days: PREVIEW_DAYS });
    }
  }
  return t("telemetryAdvisor.rule.blocked.checking");
});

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
    const chosen = path.value;
    if (wrote === "fleet" && ready) {
      await apply.mutateAsync({
        id: value.rule_id,
        target: value.target,
        keys,
        path: "fleet",
        fleet: ready.choice,
        expected: ready.token,
      });
    } else if (wrote === "pipeline") {
      await apply.mutateAsync({ id: value.rule_id, target: value.target, keys, path: "pipeline" });
    } else {
      await track.mutateAsync({ id: value.rule_id, target: value.target, path: chosen });
    }
    analytics.track("telemetry_advisor_rule_tracked", {
      kind: value.target.kind,
      path: wrote === "manual" ? chosen : wrote,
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
