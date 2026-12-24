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
<!-- AiScopeBar: the scope row shared by the AI pages: an Agent | Stream toggle and that mode's pickers, or with `modeToggle` off one Stream · Agent · Env · Version filter row. -->
<template>
  <div
    class="px-page-edge flex flex-wrap items-center py-2"
    :class="[modeToggle ? 'gap-3' : 'gap-2', { 'border-border-default border-b': bordered }]"
  >
    <template v-if="modeToggle">
      <OToggleGroup
        v-if="showAgentToggle || agentToggleLockedMessage"
        :model-value="isAgentMode ? 'agent' : 'stream'"
        type="single"
        :data-test="`${dataTest}-filter-mode`"
        @update:model-value="onToggle"
      >
        <!-- An OSS build omits the toggle; a caller passing `agentToggleLockedMessage`
             (Cloud, RBAC off) shows it locked. -->
        <OToggleGroupItem
          value="agent"
          size="sm"
          :icon-right="agentLocked ? 'lock' : undefined"
          :disabled="aiObsLock.locked.value"
          :focusable-unavailable="aiObsLock.locked.value"
          :tooltip="aiObsLock.locked.value ? aiObsLock.lockedReason.value : undefined"
        >
          {{ t("aiObservability.scope.agent") }}
        </OToggleGroupItem>
        <OToggleGroupItem value="stream" size="sm">
          {{ t("aiObservability.scope.stream") }}
        </OToggleGroupItem>
      </OToggleGroup>

      <template v-if="!isAgentMode">
        <div
          v-if="showStream"
          :data-test="`${dataTest}-stream-selector`"
          class="w-64 flex-shrink-0 max-md:min-w-35 max-md:flex-1"
        >
          <OSkeleton type="text" v-if="showStreamSkeleton && !streamsLoaded" class="h-8.5 w-full" />
          <OSelect
            v-else
            :model-value="activeStream"
            :label="t('aiObservability.scope.stream')"
            label-position="inside"
            :options="streamSelectOptions"
            labelKey="label"
            valueKey="value"
            class="rounded-default w-full"
            @update:model-value="onStreamPick"
          />
        </div>
        <!-- Without Agent mode to switch into, the count has nothing to act on. -->
        <StreamAgentCountBadge
          v-if="showAgentToggle && activeStream"
          :count="streamAgentCount"
          :data-test="countDataTest ?? `${dataTest}-stream-count`"
        />
      </template>

      <template v-else>
        <OSkeleton v-if="agentSkeleton && !agentsLoaded" type="text" class="h-8.5 w-64" />
        <template v-else>
          <div class="w-40 flex-shrink-0 max-md:min-w-35 max-md:flex-1">
            <OSelect
              :model-value="envValue"
              :label="t('aiObservability.scope.env')"
              label-position="inside"
              :options="agentEnvOptions"
              labelKey="label"
              valueKey="value"
              class="rounded-default w-full"
              :data-test="`${dataTest}-cascade-env`"
              @update:model-value="onEnvPick"
            />
          </div>
          <div
            class="w-64 flex-shrink-0 max-md:min-w-35 max-md:flex-1"
            :data-test="`${dataTest}-agent-selector`"
          >
            <OSelect
              ref="agentSelectRef"
              :model-value="pickedName"
              :label="t('aiObservability.scope.agent')"
              label-position="inside"
              :options="agentModeOptions"
              labelKey="label"
              valueKey="value"
              searchable
              class="rounded-default w-full"
              :data-test="`${dataTest}-cascade-agent`"
              @update:model-value="onAgentPick"
            />
          </div>
          <div v-if="showVersion" class="w-40 flex-shrink-0 max-md:min-w-35 max-md:flex-1">
            <OSelect
              :model-value="selectedVersion"
              :label="t('aiObservability.scope.version')"
              label-position="inside"
              :options="agentVersionOptions"
              labelKey="label"
              valueKey="value"
              class="rounded-default w-full"
              :data-test="`${dataTest}-cascade-version`"
              @update:model-value="onVersionPick"
            />
          </div>
          <div
            v-if="agentStreamOptions.length > 1"
            class="w-56 flex-shrink-0 max-md:min-w-35 max-md:flex-1"
          >
            <OSelect
              :model-value="shownStream"
              :label="t('aiObservability.scope.stream')"
              label-position="inside"
              :options="agentStreamOptions"
              labelKey="label"
              valueKey="value"
              class="rounded-default w-full"
              :data-test="`${dataTest}-cascade-stream`"
              @update:model-value="onAgentStreamPick"
            />
          </div>
        </template>
      </template>
    </template>

    <template v-else>
      <div
        v-if="showStream"
        :data-test="`${dataTest}-stream-selector`"
        class="w-56 flex-shrink-0 max-md:min-w-35 max-md:flex-1"
      >
        <OSkeleton type="text" v-if="showStreamSkeleton && !streamsLoaded" class="h-8.5 w-full" />
        <OSelect
          v-else
          :model-value="shownStream"
          :label="t('aiObservability.scope.stream')"
          label-position="inside"
          :options="streamSelectOptions"
          labelKey="label"
          valueKey="value"
          class="rounded-default w-full"
          @update:model-value="onStreamPick"
        />
      </div>

      <div
        class="w-64 flex-shrink-0 max-md:min-w-35 max-md:flex-1"
        :data-test="`${dataTest}-agent-selector`"
      >
        <!-- A locked page never loads agents, so the lock goes before the loading skeleton. -->
        <OTooltip
          v-if="agentLocked"
          :content="agentToggleLockedMessage ?? aiObsLock.lockedReason.value"
        >
          <OSelect
            ref="lockedAgentSelectRef"
            :model-value="ALL_AGENTS_VALUE"
            :label="t('aiObservability.scope.agent')"
            label-position="inside"
            :options="[{ label: t('aiObservability.scope.allAgents'), value: ALL_AGENTS_VALUE }]"
            :disabled="aiObsLock.locked.value"
            class="rounded-default w-full"
            :data-test="`${dataTest}-agent-locked`"
            @open="onLockedAgentOpen"
          />
        </OTooltip>
        <OSkeleton v-else-if="agentSkeleton && !agentsLoaded" type="text" class="h-8.5 w-full" />
        <OSelect
          v-else
          ref="agentSelectRef"
          :model-value="shownAgent"
          :label="t('aiObservability.scope.agent')"
          label-position="inside"
          :options="controls.agentOptions"
          labelKey="label"
          valueKey="value"
          searchable
          class="rounded-default w-full"
          :data-test="`${dataTest}-cascade-agent`"
          @update:model-value="onAgentPick"
        />
      </div>
    </template>

    <div v-if="envShown && !cascadeRow" class="w-40 flex-shrink-0 max-md:min-w-35 max-md:flex-1">
      <OSelect
        :model-value="envValue"
        :label="t('aiObservability.scope.env')"
        label-position="inside"
        :options="envOptions"
        labelKey="label"
        valueKey="value"
        class="rounded-default w-full"
        :data-test="`${dataTest}-cascade-env`"
        @update:model-value="onEnvPick"
      />
    </div>

    <div class="flex flex-shrink-0 items-center gap-1">
      <div v-if="versionShown && !cascadeRow" class="w-40">
        <OSelect
          :model-value="selectedVersion"
          :label="t('aiObservability.scope.version')"
          label-position="inside"
          :options="controls.versionOptions"
          labelKey="label"
          valueKey="value"
          class="rounded-default w-full"
          :data-test="`${dataTest}-cascade-version`"
          @update:model-value="onVersionPick"
        />
      </div>
      <slot name="version-action" />
    </div>
    <slot v-if="isAgentMode" name="badges" />

    <slot name="trailing" />
  </div>
</template>

<script setup lang="ts">
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { computed, inject, ref, watch } from "vue";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import StreamAgentCountBadge from "@/components/shared/StreamAgentCountBadge.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { ALL_AGENTS_VALUE } from "@/plugins/traces/llmAgentFilter";
import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import {
  AGENT_SCOPE_CONTEXT,
  rememberModeChoice,
  rememberScope,
  storedScope,
} from "@/enterprise/composables/useAgentScope";
import {
  agentStreamFor,
  envOf,
  scopeAgents,
  versionOf,
  scopeControls,
} from "@/enterprise/composables/aiScopeOptions";

type FilterMode = "stream" | "agent";

const props = withDefaults(
  defineProps<{
    /** Page prefix — every emitted data-test is `${dataTest}-...`. */
    dataTest: string;
    /** Current scope mode (two-way via update:filterMode). */
    filterMode: FilterMode;
    /** Selected stream (two-way via update:activeStream). */
    activeStream: string;
    streamSelectOptions: SelectOption[];
    streamsLoaded: boolean;
    agentsLoaded: boolean;
    /** Selected env (two-way via update:selectedEnv). */
    selectedEnv: string;
    selectedAgentName: string;
    /** Selected version (two-way via update:selectedVersion). */
    selectedVersion: string;
    selectedAgentStream?: string;
    /** Gate the stream select behind an OSkeleton until streams load. */
    showStreamSkeleton?: boolean;
    /** Gate the agent select behind an OSkeleton until agents load. */
    agentSkeleton?: boolean;
    /** Draw the bottom divider; a bar inside OPageLayout's `#subnav` passes false, as the layout draws one. */
    bordered?: boolean;
    /** Agent Graph passes false: its topology is version-agnostic. */
    showVersion?: boolean;
    /** Show the Stream select; a page whose API cannot filter by stream passes false and lists agents from every stream. */
    showStream?: boolean;
    /** Pages with a Stream/Agent mode show the toggle; a filter-only page (Users, Quality) passes false for one Stream · Agent row. */
    modeToggle?: boolean;
    /** data-test of the stream's agent-count badge; defaults to `${dataTest}-stream-count`. */
    countDataTest?: string;
    /** Agent scoping needs the enterprise agent-mapping API; false shows the Agent select locked. */
    showAgentToggle?: boolean;
    /** Set only where the toggle is offered but not allowed (Cloud, RBAC off):
        it renders locked with this tooltip. Unset omits it, as an OSS build does. */
    agentToggleLockedMessage?: I18nText;
  }>(),
  {
    showStreamSkeleton: false,
    agentSkeleton: false,
    bordered: true,
    showVersion: true,
    showStream: true,
    showAgentToggle: true,
    modeToggle: true,
    countDataTest: undefined,
    agentToggleLockedMessage: undefined,
    selectedAgentStream: "",
  },
);

const { t } = useI18nTyped();
const scope = inject(AGENT_SCOPE_CONTEXT, null);
const agentSelectRef = ref<{ focus: () => void } | null>(null);
defineExpose({ openAgentPicker: () => agentSelectRef.value?.focus() });

const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
const aiObsLock = useLicenseLock("ai_observability");
// A disabled select swallows clicks, so OSS keeps it live and turns opening it into the upgrade prompt.
const lockedAgentSelectRef = ref<{ close: () => void } | null>(null);
function onLockedAgentOpen() {
  lockedAgentSelectRef.value?.close();
  openUpgradeDialog();
}
const agentLocked = computed(() => !props.showAgentToggle || aiObsLock.locked.value);

const isAgentMode = computed(() => props.filterMode === "agent" && !agentLocked.value);
// Agent mode runs Env → Agent → Version → Stream, each narrowing the next.
const cascadeRow = computed(() => props.modeToggle && isAgentMode.value);

const emit = defineEmits<{
  (e: "update:filterMode", value: FilterMode): void;
  (e: "update:activeStream", value: string): void;
  (e: "update:selectedEnv", value: string): void;
  (e: "update:selectedVersion", value: string): void;
  (e: "update:selectedAgentStream", value: string): void;
  (e: "filter-mode-change", value: FilterMode): void;
  (e: "stream-change", value: string): void;
  /** The user picked an env, agent, version or stream: the agent scope is now an explicit choice. */
  (e: "agent-pick"): void;
}>();

// In agent mode the page reads the agent's own stream, so that is the one shown.
const shownStream = computed(() =>
  isAgentMode.value
    ? props.selectedAgentStream || scope?.selectedAgent.value?.source_stream || props.activeStream
    : props.activeStream,
);
const envIndependent = computed(() => !!scope?.envIndependent);
const pickedName = computed(() =>
  isAgentMode.value && props.selectedAgentName && props.selectedAgentName !== ALL_AGENTS_VALUE
    ? props.selectedAgentName
    : "",
);

// Env is the page's filter, except on a page where a picked agent is one env's variant.
const envValue = computed(() =>
  isAgentMode.value && !envIndependent.value
    ? props.selectedEnv || ALL_AGENTS_VALUE
    : scope?.scopeEnv?.value || ALL_AGENTS_VALUE,
);

const optionLabels = () => ({
  allAgents: t("aiObservability.scope.allAgents"),
  allEnvs: t("llmInsightsDrill.all"),
  allVersions: t("llmInsightsDrill.all"),
  noEnv: t("traces.agentNoEnv"),
  noVersion: t("traces.agentNoVersion"),
});

const controls = computed(() =>
  scopeControls(
    scope?.agents.value ?? [],
    {
      env: envValue.value,
      agentName: pickedName.value,
      agentStream: props.showStream ? shownStream.value : "",
      independentLevels: envIndependent.value,
    },
    optionLabels(),
  ),
);

// Without a page-level env filter (Graph, Behavior) env only re-picks an agent, so "All envs" has nothing to apply.
const envOptions = computed(() =>
  scope?.scopeEnv
    ? controls.value.envOptions
    : controls.value.envOptions.filter((o) => o.value !== ALL_AGENTS_VALUE),
);
// Shown even with one value or none, so the scope always reads the same way.
const envShown = computed(() => isAgentMode.value || !!scope?.scopeEnv);
const everyAgent = { env: ALL_AGENTS_VALUE, agentName: "", agentStream: "" };
const agentEnvOptions = computed(
  () => scopeControls(scope?.agents.value ?? [], everyAgent, optionLabels()).envOptions,
);
const envRows = computed(() =>
  scopeAgents(scope?.agents.value ?? []).filter(
    (a) => envValue.value === ALL_AGENTS_VALUE || envOf(a) === envValue.value,
  ),
);
// Agent mode lists the env's agents on any customer stream; picking one moves the page to its stream.
const agentModeOptions = computed(() =>
  scopeControls(envRows.value, everyAgent, optionLabels()).agentOptions.filter(
    (o) => o.value !== ALL_AGENTS_VALUE,
  ),
);
const agentVersionOptions = computed(
  () =>
    scopeControls(
      scope?.agents.value ?? [],
      { env: envValue.value, agentName: pickedName.value, agentStream: "" },
      optionLabels(),
    ).versionOptions,
);
const streamAgentCount = computed(() => controls.value.agentOptions.length - 1);

const versionShown = computed(() => props.showVersion && isAgentMode.value);

const shownAgent = computed(() => pickedName.value || ALL_AGENTS_VALUE);

const newest = (a: GenAiAgentListItem, b: GenAiAgentListItem) =>
  (b.last_seen ?? 0) - (a.last_seen ?? 0);

// Every row of the picked agent, newest first: one per env and version.
const pickedRows = computed(() =>
  scopeAgents(scope?.agents.value ?? [])
    .filter(
      (a) =>
        a.name === pickedName.value && (!props.showStream || a.source_stream === shownStream.value),
    )
    .sort(newest),
);

function remember(stream: string, agent: string, env = "", version = "") {
  rememberScope({ stream, agent, env, version });
}

// Streams the picked agent writes to in this env and version, newest first.
const agentStreamOptions = computed(() => {
  const version = props.selectedVersion;
  const streams: string[] = [];
  for (const a of envRows.value
    .filter(
      (r) =>
        r.name === pickedName.value &&
        (!version || version === ALL_AGENTS_VALUE || versionOf(r) === version),
    )
    .sort(newest)) {
    if (!streams.includes(a.source_stream)) streams.push(a.source_stream);
  }
  return streams.map((s) => ({ label: raw(s), value: s }));
});

// A stream opened from a link or the page default is the one on screen, so the next page opens on it too.
watch(
  shownStream,
  (stream) => {
    if (!stream || !props.showStream || isAgentMode.value) return;
    if (storedScope()?.stream !== stream) remember(stream, "");
  },
  { immediate: true },
);

function setMode(mode: FilterMode) {
  if (mode === props.filterMode) return;
  emit("update:filterMode", mode);
  emit("filter-mode-change", mode);
}

// A single-choice toggle clicked on its active item emits no value: the mode stays.
function onToggle(value: unknown) {
  if (value !== "agent" && value !== "stream") return;
  if (value === "agent" && !props.showAgentToggle) {
    openUpgradeDialog();
    return;
  }
  rememberModeChoice(value);
  if (value === "stream") remember(props.activeStream, "");
  setMode(value);
}

const onStreamPick = (value: unknown) => {
  const stream = String(value ?? "");
  // A new stream asks the whole-stream question again.
  emit("update:activeStream", stream);
  remember(stream, "");
  if (props.filterMode === "agent") setMode("stream");
  else emit("stream-change", stream);
};

function pickAgent(name: string, stream: string, env: string, version = "") {
  const rows = scopeAgents(scope?.agents.value ?? [])
    .filter((a) => a.name === name && a.source_stream === stream)
    .sort(newest);
  const inEnv = rows.filter((a) => env === ALL_AGENTS_VALUE || envOf(a) === env);
  const latest = inEnv.find((a) => !version || versionOf(a) === version) ?? inEnv[0] ?? rows[0];
  if (!latest) return;
  scope?.selectAgentByScope(env === ALL_AGENTS_VALUE ? env : envOf(latest), name, version, stream);
  if (envIndependent.value) {
    // Env and version stay filters of their own: the agent pick narrows by name only.
    if (scope?.scopeEnv) scope.scopeEnv.value = env;
    emit("update:selectedVersion", ALL_AGENTS_VALUE);
  }
  emit("update:selectedAgentStream", stream);
  remember(stream, name, env === ALL_AGENTS_VALUE ? env : envOf(latest), version);
  emit("agent-pick");
  setMode("agent");
}

const onAgentPick = (value: unknown) => {
  const name = String(value ?? "");
  if (!name || name === ALL_AGENTS_VALUE) {
    const stream = shownStream.value;
    emit("update:activeStream", stream);
    remember(stream, "");
    setMode("stream");
    return;
  }
  pickAgent(name, agentStreamFor(envRows.value, name, shownStream.value), envValue.value);
};

const onAgentStreamPick = (value: unknown) => {
  const stream = String(value ?? "");
  const version = props.selectedVersion === ALL_AGENTS_VALUE ? "" : props.selectedVersion;
  if (stream && pickedName.value) pickAgent(pickedName.value, stream, envValue.value, version);
};

const onEnvPick = (value: unknown) => {
  const env = String(value ?? "") || ALL_AGENTS_VALUE;
  const name = pickedName.value;
  if (scope?.scopeEnv) scope.scopeEnv.value = env;
  if (envIndependent.value || !isAgentMode.value) {
    if (envIndependent.value) emit("update:selectedEnv", env);
    // A picked agent with no spans in that env would leave the page empty.
    const keepsAgent =
      !!name && (env === ALL_AGENTS_VALUE || pickedRows.value.some((a) => envOf(a) === env));
    if (name && !keepsAgent) setMode("stream");
    remember(shownStream.value, keepsAgent ? name : "", env === ALL_AGENTS_VALUE ? "" : env);
    return;
  }
  // The picked agent stays when it reports in that env, else the env's newest agent takes over.
  const inEnv = scopeAgents(scope?.agents.value ?? []).filter(
    (a) => env === ALL_AGENTS_VALUE || envOf(a) === env,
  );
  const next = inEnv.some((a) => a.name === name) ? name : [...inEnv].sort(newest)[0]?.name;
  if (next) pickAgent(next, agentStreamFor(inEnv, next, shownStream.value), env);
};

const onVersionPick = (value: unknown) => {
  const version = String(value ?? "");
  emit("update:selectedVersion", version);
  remember(
    shownStream.value,
    props.selectedAgentName,
    props.selectedEnv,
    version === ALL_AGENTS_VALUE ? "" : version,
  );
  emit("agent-pick");
};
</script>
