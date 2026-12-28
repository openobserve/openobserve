<!-- Copyright 2026 OpenObserve Inc.

 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at

     http:www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
-->

<template>
  <div
    data-test="dashboard-join-pop-up"
    class="flex max-h-[54vh] w-156 flex-col overflow-hidden max-lg:w-[calc(100vw-1.5rem)]"
  >
    <div class="flex min-h-0 flex-1 flex-col p-3">
      <div class="mb-2 flex items-start justify-between gap-4">
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="text-theme-accent flex items-center gap-2">
            <LeftJoinSvg class="h-4" />
            <span class="text-compact font-semibold">{{ t("dashboard.addJoinPopUp.join") }}</span>
          </div>
          <span class="text-2xs text-text-secondary font-semibold tracking-wider uppercase">{{
            t("dashboard.addJoinPopUp.joiningStream")
          }}</span>
          <OSelect
            v-if="isDashboard"
            :model-value="currentStreamType"
            :options="streamTypeOptions"
            disabled
            :label="t('dashboard.addJoinPopUp.streamType')"
            label-position="inside"
            data-test="dashboard-config-panel-join-from-stream-type"
          />
          <OSelect
            :model-value="mainStream"
            :options="[]"
            disabled
            data-test="dashboard-config-panel-join-from"
            :aria-label="t('dashboard.addJoinPopUp.joiningStream')"
          />
        </div>

        <div class="flex shrink-0 flex-col items-center gap-1">
          <label
            for="joinType"
            class="text-2xs text-text-secondary font-semibold tracking-wider uppercase"
            >{{ t("dashboard.addJoinPopUp.joinType") }}</label
          >
          <div class="flex items-center justify-center gap-1.5">
            <button
              v-for="option in joinTypeOptions"
              :key="option.type"
              type="button"
              class="rounded-default flex cursor-pointer flex-col items-center gap-0.5 border px-2.5 py-1.5 transition-colors"
              :class="
                localJoinType === option.type
                  ? 'border-accent text-accent bg-accent/15'
                  : 'text-text-secondary hover:bg-surface-subtle border-transparent'
              "
              :aria-pressed="localJoinType === option.type"
              :aria-label="option.ariaLabel"
              :data-test="`dashboard-join-type-${option.type}`"
              @click="handleJoinTypeChange(option.type)"
            >
              <component :is="option.icon" :shouldFill="localJoinType === option.type" />
              <div class="text-xs" :class="localJoinType === option.type ? 'font-semibold' : ''">
                {{ option.label }}
              </div>
            </button>
          </div>
        </div>

        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="text-theme-accent flex items-center gap-2">
            <RightJoinSvg class="h-4" />
            <span class="text-compact font-semibold">{{ t("dashboard.addJoinPopUp.on") }}</span>
          </div>
          <span class="text-2xs text-text-secondary font-semibold tracking-wider uppercase">{{
            t("dashboard.addJoinPopUp.onStream")
          }}</span>
          <OSelect
            v-if="isDashboard"
            :model-value="listType ?? joinStreamType"
            :options="streamTypeOptions"
            :label="t('dashboard.addJoinPopUp.streamType')"
            label-position="inside"
            data-test="dashboard-config-panel-join-stream-type"
            @update:model-value="handleStreamTypeChange"
          />
          <OSelect
            v-model="modelValueModel.stream"
            :options="streamOptions"
            :loading="streamsLoading"
            searchable
            data-test="dashboard-config-panel-join-to"
            :aria-label="t('dashboard.addJoinPopUp.onStream')"
          />
        </div>
      </div>

      <div class="flex items-center gap-4">
        <div class="border-border-default flex-1 border-t"></div>
        <div class="text-text-secondary py-2 text-center text-xs" v-if="showJoinSummary">
          {{ t("dashboard.addJoinPopUp.performing") }}
          <span
            class="rounded-default text-accent bg-accent/15 inline-flex items-center px-1.5 py-0.5 text-xs font-semibold"
            >{{ joinTypeLabel }} {{ t("dashboard.addJoinPopUp.join") }}</span
          >
          {{ t("dashboard.addJoinPopUp.between") }}
          <span class="text-text-body font-semibold">{{ mainStream }}</span>
          {{ t("dashboard.addJoinPopUp.and") }}
          <span class="text-text-body font-semibold">{{ modelValue.stream }}</span>
        </div>
        <div class="border-border-default flex-1 border-t"></div>
      </div>

      <div class="flex min-h-0 flex-1 flex-col">
        <div class="mb-2.5 shrink-0">
          <h3 class="m-0 text-sm leading-normal font-semibold not-italic">
            {{ t("dashboard.addJoinPopUp.joiningClause") }}
          </h3>
          <p
            class="text-text-secondary mx-0 mt-1 mb-0 text-xs leading-normal font-normal not-italic"
          >
            {{ t("dashboard.addJoinPopUp.selectFieldsDescription") }}
          </p>
        </div>

        <div class="min-h-0 flex-1 overflow-y-auto" data-test="dashboard-join-clause-list">
          <div
            v-for="(arg, argIndex) in modelValue.conditions"
            :key="argIndex"
            class="rounded-default border-border-default bg-surface-panel mb-2 border p-2.5"
          >
            <div class="text-2xs text-text-secondary mb-1.5 font-semibold tracking-wider uppercase">
              {{ t("dashboard.addJoinPopUp.clause", { number: argIndex + 1 }) }}
            </div>
            <div class="flex items-center gap-2">
              <div class="min-w-0 flex-1">
                <StreamFieldSelect
                  :streams="getStreamsBasedJoinIndex()"
                  v-model="modelValueModel.conditions[argIndex].leftField"
                  :data-test="`dashboard-join-condition-left-field-${argIndex}`"
                />
              </div>

              <div class="w-20 shrink-0">
                <OSelect
                  v-model="modelValueModel.conditions[argIndex].operation"
                  :options="operationSelectOptions"
                  :data-test="`dashboard-join-condition-operation-${argIndex}`"
                />
              </div>

              <div class="min-w-0 flex-1">
                <StreamFieldSelect
                  :streams="rightFieldStreams"
                  v-model="modelValueModel.conditions[argIndex].rightField"
                  :data-test="`dashboard-join-condition-right-field-${argIndex}`"
                />
              </div>

              <OButton
                variant="outline"
                size="icon"
                class="shrink-0"
                :data-test="`dashboard-join-condition-remove-${argIndex}`"
                :disabled="modelValue.conditions.length === 1"
                @click="handleRemoveCondition(argIndex)"
                :aria-label="t('panel.removeClause')"
                icon-left="close"
              >
                <OTooltip :content="t('dashboard.addJoinPopUp.removeClause')" />
              </OButton>
            </div>
          </div>
        </div>

        <OButton
          variant="outline"
          size="sm"
          class="mt-2 w-fit shrink-0"
          icon-left="add"
          data-test="dashboard-join-add-clause"
          @click="handleAddCondition(modelValue.conditions.length - 1)"
        >
          {{ t("dashboard.addJoinPopUp.addClause") }}
        </OButton>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import {
  defineComponent,
  watch,
  onMounted,
  onBeforeUnmount,
  inject,
  ref,
  computed,
  markRaw,
  toRaw,
  PropType,
} from "vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import useStreams from "@/composables/useStreams";
import useDashboardPanelData from "@/composables/dashboard/useDashboardPanel";
import { joinStreamTypeOf } from "@/utils/dashboard/dashboardAutoQueryBuilder";
import { dropJoinAliasFields } from "@/utils/dashboard/joinFieldRefs";
import StreamFieldSelect from "@/components/dashboards/addPanel/StreamFieldSelect.vue";
import LeftJoinSvg from "@/components/icons/LeftJoinSvg.vue";
import LeftJoinTypeSvg from "@/components/icons/LeftJoinTypeSvg.vue";
import RightJoinSvg from "@/components/icons/RightJoinSvg.vue";
import RightJoinTypeSvg from "@/components/icons/RightJoinTypeSvg.vue";
import InnerJoinTypeSvg from "@/components/icons/InnerJoinTypeSvg.vue";

export interface StreamOption {
  label: I18nText;
  value: string;
}

// Shape returned by useStreams' getStreams for a specific stream type.
interface StreamListEntry {
  name: string;
}

interface GetStreamsResponse {
  name: string;
  list: StreamListEntry[];
  schema: boolean;
}

export interface JoinFieldReference {
  streamAlias: string;
  field: string;
}

export interface JoinCondition {
  leftField: JoinFieldReference;
  rightField: JoinFieldReference;
  logicalOperator: "AND" | "OR";
  operation: "=" | "!=" | ">" | "<" | ">=" | "<=";
}

export interface JoinConfig {
  stream: string;
  streamAlias: string;
  joinType: "inner" | "left" | "right";
  conditions: JoinCondition[];
  /** Absent when the joined stream has the panel's own stream type. */
  streamType?: string;
}

export interface StreamReference {
  stream: string;
  streamAlias?: string;
  streamType?: string;
}

const JOIN_OPERATIONS = ["=", "!=", ">", "<", ">=", "<="] as const;

const JOIN_STREAM_TYPES = ["logs", "metrics", "traces", "enrichment_tables"] as const;

const JOIN_LOGICAL_OPERATORS = {
  AND: "AND",
} as const;

export default defineComponent({
  name: "AddJoinPopUp",

  components: {
    OButton,
    OSelect,
    OTooltip,
    StreamFieldSelect,
    LeftJoinSvg,
    RightJoinSvg,
    InnerJoinTypeSvg,
  },

  props: {
    mainStream: {
      type: String,
      required: true,
    },
    joinIndex: {
      type: Number,
      required: true,
    },
    modelValue: {
      type: Object as PropType<JoinConfig>,
      required: true,
      default: () => {
        return {
          stream: "",
          joinType: "inner",
          streamAlias: "",
          conditions: [
            {
              leftField: {
                streamAlias: "",
                field: "",
              },
              rightField: {
                streamAlias: "",
                field: "",
              },
              logicalOperator: "and",
              operation: "=",
            },
          ],
        };
      },
    },
  },

  emits: ["update:modelValue"],

  setup(props) {
    const { t } = useI18nTyped();
    const { getStreams } = useStreams(t);

    const dashboardPanelDataPageKey = inject<string>("dashboardPanelDataPageKey", "dashboard");

    const { dashboardPanelData } = useDashboardPanelData(dashboardPanelDataPageKey, t);
    // Logs Build reads joins back from SQL without their schema, so only dashboards offer a type.
    const isDashboard = dashboardPanelDataPageKey === "dashboard";

    // Same reference as props.modelValue; mutation targets its nested fields only.
    const modelValueModel = computed(() => props.modelValue);

    const streamOptions = ref<StreamOption[]>([]);
    const listType = ref<string>();
    const streamsLoading = ref(false);
    let streamsRequest = 0;
    const streamTypeOptions = JOIN_STREAM_TYPES.map((type) => ({ label: raw(type), value: type }));
    const operationOptions = [...JOIN_OPERATIONS];
    const operationSelectOptions = operationOptions.map((op) => ({
      label: raw(op),
      value: op,
    }));

    /**
     * Determines if join summary should be shown
     */
    const showJoinSummary = computed(() => {
      return !!(
        props.modelValue.stream &&
        props.modelValue.streamAlias &&
        props.modelValue.joinType &&
        props.mainStream
      );
    });

    /**
     * Gets the formatted join type label
     */
    const joinTypeLabel = computed(() => {
      const joinType = props.modelValue.joinType;
      return joinType ? joinType.charAt(0).toUpperCase() + joinType.slice(1) : "";
    });

    /**
     * Gets local join type for UI binding
     */
    const localJoinType = computed(() => props.modelValue.joinType);

    /**
     * Gets right field streams for condition right side
     */
    const rightFieldStreams = computed((): StreamReference[] => {
      return [
        {
          stream: props.modelValue.stream,
          streamAlias: props.modelValue.streamAlias,
          streamType: props.modelValue.streamType,
        },
      ];
    });

    /**
     * Gets the current query stream type
     */
    const currentStreamType = computed(() => {
      try {
        return dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.stream_type;
      } catch (error) {
        console.error("Error getting current stream type:", error);
        return undefined;
      }
    });

    const joinStreamType = computed(() =>
      joinStreamTypeOf(props.modelValue, currentStreamType.value),
    );

    /**
     * Creates a default join condition
     */
    function createDefaultCondition(): JoinCondition {
      return {
        leftField: {
          streamAlias: "",
          field: "",
        },
        rightField: {
          streamAlias: "",
          field: "",
        },
        logicalOperator: JOIN_LOGICAL_OPERATORS.AND,
        operation: "=",
      };
    }

    /**
     * Join-type picker options — icon components are markRaw'd so Vue does not
     * wrap them in reactivity when rendered via <component :is>.
     */
    const joinTypeOptions = [
      {
        type: "left" as const,
        icon: markRaw(LeftJoinTypeSvg),
        label: t("dashboard.addJoinPopUp.left"),
        ariaLabel: t("panel.leftJoin"),
      },
      {
        type: "inner" as const,
        icon: markRaw(InnerJoinTypeSvg),
        label: t("dashboard.addJoinPopUp.inner"),
        ariaLabel: t("panel.innerJoin"),
      },
      {
        type: "right" as const,
        icon: markRaw(RightJoinTypeSvg),
        label: t("dashboard.addJoinPopUp.right"),
        ariaLabel: t("panel.rightJoin"),
      },
    ];

    /**
     * Gets list of streams available for left field based on join index
     * Returns main stream plus all previously joined streams
     */
    function getStreamsBasedJoinIndex(): StreamReference[] {
      try {
        const currentQuery =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];

        if (!currentQuery) return [];

        const mainStream: StreamReference = {
          stream: currentQuery.fields?.stream || "",
        };

        const previousJoins =
          currentQuery.joins?.slice(0, props.joinIndex)?.map((join: any): StreamReference => ({
            stream: join.stream,
            streamAlias: join.streamAlias,
            streamType: join.streamType,
          })) ?? [];

        return [mainStream, ...previousJoins];
      } catch (error) {
        console.error("Error getting streams based on join index:", error);
        return [];
      }
    }

    /**
     * Lists the streams of `streamType`; null when a later call superseded this one.
     */
    async function loadStreamOptions(streamType: string): Promise<string[] | null> {
      const request = ++streamsRequest;
      listType.value = streamType;
      streamOptions.value = [];
      streamsLoading.value = true;
      try {
        const response = (await getStreams(streamType, false)) as GetStreamsResponse;
        if (request !== streamsRequest) return null;
        const names = response.list.map((stream: StreamListEntry) => stream.name);
        streamOptions.value = names.map((name): StreamOption => ({
          label: raw(name),
          value: name,
        }));
        return names;
      } catch (error) {
        console.error("Error fetching stream list:", error);
        return request === streamsRequest ? [] : null;
      } finally {
        if (request === streamsRequest) streamsLoading.value = false;
      }
    }

    async function loadInitialStreams(): Promise<void> {
      const streamType = joinStreamType.value;
      if (!streamType) return;
      const names = await loadStreamOptions(streamType);
      if (!names?.length) return;
      if (!names.includes(props.modelValue.stream)) {
        modelValueModel.value.stream = names[0];
      }
    }

    // The join changes only once the new list lands, so the live preview never runs a half-switched join.
    async function switchStreamType(streamType: string): Promise<void> {
      const names = await loadStreamOptions(streamType);
      if (!names) return;
      if (joinStreamType.value !== streamType) {
        if (streamType === currentStreamType.value) delete modelValueModel.value.streamType;
        else modelValueModel.value.streamType = streamType;
      }
      if (!names.includes(props.modelValue.stream)) {
        modelValueModel.value.stream = names[0] ?? "";
      }
    }

    function handleStreamTypeChange(type: SelectModelValue): void {
      if (typeof type !== "string" || type === (listType.value ?? joinStreamType.value)) return;
      switchStreamType(type);
    }

    /**
     * Handles join type change
     */
    function handleJoinTypeChange(type: "inner" | "left" | "right"): void {
      try {
        modelValueModel.value.joinType = type;
      } catch (error) {
        console.error("Error changing join type:", error);
      }
    }

    /**
     * Adds a new condition at specified index
     */
    function handleAddCondition(index: number): void {
      try {
        const newCondition = createDefaultCondition();
        modelValueModel.value.conditions.splice(index + 1, 0, newCondition);
      } catch (error) {
        console.error("Error adding condition:", error);
      }
    }

    /**
     * Removes condition at specified index
     */
    function handleRemoveCondition(index: number): void {
      try {
        if (props.modelValue.conditions.length <= 1) {
          console.warn("Cannot remove the last condition");
          return;
        }

        if (index < 0 || index >= props.modelValue.conditions.length) {
          console.error(`Invalid condition index: ${index}`);
          return;
        }

        modelValueModel.value.conditions.splice(index, 1);
      } catch (error) {
        console.error("Error removing condition:", error);
      }
    }

    onMounted(() => {
      loadInitialStreams();
    });

    // A list landing after the popup closed would switch the join unseen, with no watcher left to clear its clauses.
    onBeforeUnmount(() => streamsRequest++);

    watch(joinStreamType, (streamType) => {
      if (streamType && streamType !== listType.value) switchStreamType(streamType);
    });

    // Chart and clause fields name this stream by alias and may read columns the new one lacks.
    // Its schema lands only after this change, so they all go, as when the join is removed.
    watch(
      () => [toRaw(props.modelValue), props.modelValue.stream, joinStreamType.value] as const,
      ([join], [previousJoin]) => {
        const alias = props.modelValue.streamAlias;
        if (join !== previousJoin || !alias) return;
        const query = dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];
        dropJoinAliasFields(query, alias);
      },
    );

    return {
      t,
      modelValueModel,
      operationSelectOptions,
      streamOptions,
      streamTypeOptions,
      isDashboard,
      currentStreamType,
      listType,
      streamsLoading,
      joinStreamType,
      showJoinSummary,
      joinTypeLabel,
      localJoinType,
      rightFieldStreams,
      joinTypeOptions,
      getStreamsBasedJoinIndex,
      handleJoinTypeChange,
      handleStreamTypeChange,
      handleAddCondition,
      handleRemoveCondition,
    };
  },
});
</script>
