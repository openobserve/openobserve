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

<!-- A missing price never reads as $0: some unpriced tokens make the cost a lower bound ("≥"), none priced reads "—". -->
<script setup lang="ts">
import { formatCost } from "@/utils/llmUtils";
import { computed } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { costKind, costReading, pricingGapsRoute, type TimeWindow } from "./llmDataTrust.utils";

const props = withDefaults(
  defineProps<{
    cost: number;
    tokens: number;
    unpricedTokens?: number;
    unpricedModels?: string[];
    /** What the row covers, named in the tooltip; "row" for a Users / Cost by aggregate. */
    scope: "session" | "trace" | "row";
    /** Trace stream, for the "Add a price" link. */
    stream?: string;
    /** The list's window (µs), so "Add a price" lists this row's models; else the last 24 h. */
    timeWindow?: TimeWindow | null;
    format?: (cost: number) => string;
    /** Set when the caller knows whether the stream records `gen_ai_usage_cost_status`: a $0 then reads as free, no usage as "—". */
    statusTracked?: boolean;
    approximateSpans?: number;
  }>(),
  {
    unpricedTokens: 0,
    unpricedModels: () => [],
    stream: "",
    timeWindow: null,
    format: (cost: number) => `$${formatCost(cost)}`,
    statusTracked: undefined,
    approximateSpans: 0,
  },
);

const { t } = useI18nTyped();
const store = useStore();

const kind = computed(() => costKind(props.cost, props.tokens, props.unpricedTokens));

const reading = computed(() =>
  props.statusTracked === undefined
    ? null
    : costReading({
        cost: props.cost,
        tokens: props.tokens,
        unpricedTokens: props.unpricedTokens,
        approximateSpans: props.approximateSpans,
        statusTracked: props.statusTracked,
      }),
);

// Without an unpriced token count there is no model to name, so the "—" stays plain.
const plainDash = computed(
  () => reading.value === "none" || (reading.value === "unpriced" && !(props.unpricedTokens > 0)),
);

const tooltip = computed(() => {
  const models = props.unpricedModels.length
    ? props.unpricedModels.join(", ")
    : t("llmDataTrust.cost.unknownModel");
  const params = {
    models,
    tokens: props.unpricedTokens.toLocaleString(),
    scope:
      props.scope === "session"
        ? t("llmDataTrust.cost.scopeSession")
        : props.scope === "row"
          ? t("llmDataTrust.cost.scopeRow")
          : t("llmDataTrust.cost.scopeTrace"),
  };
  return kind.value === "unknown"
    ? t("llmDataTrust.cost.unknownTooltip", params)
    : t("llmDataTrust.cost.partialTooltip", params);
});

const fixRoute = computed(() =>
  pricingGapsRoute(
    props.stream,
    store.state.selectedOrganization?.identifier ?? "",
    props.timeWindow,
  ),
);
</script>

<template>
  <span v-if="plainDash" class="text-text-muted" data-test="llm-cost-cell" :data-cost-kind="reading"
    >—</span
  >
  <span
    v-else-if="reading === 'approximate'"
    class="tabular-nums"
    data-test="llm-cost-cell"
    data-cost-kind="approximate"
    >{{ t("llmDataTrust.cost.approximately", { cost: format(cost) }) }}</span
  >
  <span v-else-if="kind === 'exact'" class="tabular-nums" data-test="llm-cost-cell">{{
    format(cost)
  }}</span>
  <span
    v-else
    class="inline-flex items-center gap-1 whitespace-nowrap tabular-nums"
    data-test="llm-cost-cell"
    :data-cost-kind="kind"
  >
    <!-- Inline like the plain numbers beside it: a pill would outgrow narrow cost columns. -->
    <span
      v-if="kind === 'partial'"
      class="inline-flex items-center gap-1"
      data-test="llm-cost-cell-partial"
    >
      {{ t("llmDataTrust.cost.atLeast", { cost: format(cost) }) }}
      <OIcon name="warning-amber" size="xs" class="text-status-warning-text" />
      <span class="sr-only">{{ t("llmDataTrust.cost.partial") }}</span>
    </span>
    <span v-else-if="reading" class="text-text-muted" data-test="llm-cost-cell-unknown">—</span>
    <span v-else class="text-text-secondary italic" data-test="llm-cost-cell-unknown">{{
      t("llmDataTrust.cost.unknown")
    }}</span>
    <OTooltip hoverable max-width="18rem">
      <template #content>
        <div class="flex flex-col gap-1">
          <span>{{ raw(tooltip) }}</span>
          <router-link
            :to="fixRoute"
            class="text-text-link hover:text-text-link-hover underline"
            data-test="llm-cost-cell-add-price"
            @click.stop
            >{{ t("llmDataTrust.cost.addPrice") }}</router-link
          >
        </div>
      </template>
    </OTooltip>
  </span>
</template>
