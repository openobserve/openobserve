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
    :open="open"
    size="lg"
    :title="title"
    data-test="telemetry-advisor-effect-drawer"
    @update:open="emit('update:open', $event)"
  >
    <!-- The built-in title does not shrink, so a long condition would cover the Close button. -->
    <template #header>
      <OTruncatedText
        class="text-dialog-header-text block text-base font-semibold"
        data-test="telemetry-advisor-effect-title"
        >{{ title }}</OTruncatedText
      >
      <OTruncatedText class="text-text-secondary block text-xs">{{ subTitle }}</OTruncatedText>
    </template>
    <div class="flex flex-col gap-4">
      <section v-if="rule.condition_text" class="flex flex-col gap-2">
        <AdvisorSectionTitle>{{ t("telemetryAdvisor.rule.condition") }}</AdvisorSectionTitle>
        <OText
          variant="mono"
          as="p"
          class="break-all"
          data-test="telemetry-advisor-effect-condition"
          >{{ rule.condition_text }}</OText
        >
      </section>
      <OBanner
        v-if="view?.fleet"
        :variant="measures ? 'info' : 'warning'"
        dense
        data-test="telemetry-advisor-effect-fleet"
      >
        <OText variant="body-strong" data-test="telemetry-advisor-effect-fleet-state">{{
          t(`telemetryAdvisor.effect.fleet.${view.fleet.state}`)
        }}</OText>
        {{
          t("telemetryAdvisor.effect.fleet.where", {
            config: raw(view.fleet.config_id),
            pipeline: raw(view.fleet.pipeline ?? ""),
          })
        }}
        <span class="block">{{ fleetLine }}</span>
      </OBanner>
      <OBanner v-if="effectQuery.isError.value" variant="error" dense>
        {{ raw(serverMessage(effectQuery.error.value) ?? "") }}
      </OBanner>
      <OBanner v-else-if="failed" variant="error" dense data-test="telemetry-advisor-effect-error">
        {{ raw(failed.error.value) }}
      </OBanner>
      <OBanner
        v-else-if="view?.rule.stream_deleted"
        variant="warning"
        dense
        data-test="telemetry-advisor-effect-deleted"
      >
        {{ t("telemetryAdvisor.effect.streamDeleted", { stream: raw(rule.stream_name) }) }}
        <span class="block">{{ t(`telemetryAdvisor.effect.leftBehind.${rule.path}`) }}</span>
      </OBanner>
      <template v-else-if="measure">
        <section
          class="border-border-default rounded-surface flex flex-col gap-2 border p-4"
          data-test="telemetry-advisor-effect-daily"
        >
          <AdvisorSectionTitle>{{ chartTitle }}</AdvisorSectionTitle>
          <OSkeleton v-if="daily.state.value !== 'done'" class="rounded-default h-32 w-full" />
          <AdvisorDailyChart
            v-else
            :days="chartDays"
            :value-line="dayLine"
            :mark="measure.before.end_time"
            data-test="telemetry-advisor-effect-chart"
          />
          <OText variant="meta" as="p">{{ markLine }}</OText>
          <OText
            v-if="chartEndLine"
            variant="meta"
            as="p"
            data-test="telemetry-advisor-effect-chart-ends"
          >
            {{ chartEndLine }}
          </OText>
        </section>
        <template v-if="measures">
          <div v-if="!effect" class="grid grid-cols-3 gap-3 max-md:grid-cols-1">
            <OSkeleton v-for="n in 3" :key="n" class="rounded-surface h-24 w-full" />
          </div>
          <template v-else>
            <OBanner :variant="explainVariant" dense data-test="telemetry-advisor-effect-explain">
              {{ explainLine }}
            </OBanner>
            <OBanner
              v-if="effect.others?.dropped"
              variant="warning"
              dense
              data-test="telemetry-advisor-effect-collateral"
            >
              {{ t("telemetryAdvisor.effect.collateral") }}
            </OBanner>
            <div
              v-if="effect.state !== 'incomplete'"
              class="grid grid-cols-3 gap-3 max-md:grid-cols-1"
              data-test="telemetry-advisor-effect-figures"
            >
              <div
                v-for="card in cards"
                :key="card.key"
                class="border-border-default rounded-surface flex flex-col items-start gap-1 border p-4"
                :data-test="`telemetry-advisor-effect-card-${card.key}`"
              >
                <OTag :variant="card.tone" size="sm">{{ card.label }}</OTag>
                <OText variant="body-strong" as="p">{{ card.value }}</OText>
                <OText v-if="card.note" variant="meta" as="p">{{ card.note }}</OText>
              </div>
            </div>
            <OText variant="meta" as="p">{{ periodLine }}</OText>
          </template>
          <AdvisorMergeDrops
            v-if="mergeDrops"
            :drops="mergeDrops"
            :by-fleet="rule.path === 'fleet'"
            :org="orgId"
          />
        </template>
      </template>
      <OText variant="meta" as="p">{{ t(`telemetryAdvisor.effect.undo.${rule.path}`) }}</OText>
    </div>
    <template #footer>
      <div class="flex w-full items-center gap-2">
        <OButton
          v-if="view?.fleet"
          variant="outline"
          size="sm"
          data-test="telemetry-advisor-effect-open-fleet"
          @click="openFleet"
        >
          {{ t("telemetryAdvisor.effect.openFleet") }}
        </OButton>
        <OButton
          v-if="rule.path === 'pipeline' && rule.pipeline_id"
          variant="outline"
          size="sm"
          data-test="telemetry-advisor-effect-open-pipeline"
          @click="openPipeline"
        >
          {{ t("telemetryAdvisor.effect.openPipeline") }}
        </OButton>
        <span class="flex-1" />
        <OButton
          variant="outline"
          size="sm"
          :loading="stopping"
          data-test="telemetry-advisor-effect-stop"
          @click="emit('stop', rule)"
        >
          {{
            writtenByAdvisor(rule.path)
              ? t("telemetryAdvisor.applied.turnOff")
              : t("telemetryAdvisor.applied.stop")
          }}
        </OButton>
      </div>
    </template>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, watch } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatBytes, formatCount, formatOrgTime } from "@/utils/formatters";
import { serverMessage, type CountQuery, type RuleView } from "@/services/telemetry_advisor";
import { advisorRuleEffectQuery } from "@/services/telemetry_advisor.queries";
import { useAdvisorSearch } from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import AdvisorDailyChart from "./AdvisorDailyChart.vue";
import AdvisorMergeDrops from "./AdvisorMergeDrops.vue";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import {
  bytesPerUnit,
  dailyQuantities,
  effectOf,
  lastHour,
  measured,
  writtenByAdvisor,
  type Effect,
} from "./advisorRule";
import { dropCount, type MergeDrops } from "./mergeDrops";
import { fleetConfigLocation, pipelineEditorLocation } from "./advisorRoute";

type CardTone = "success-soft" | "amber-soft" | "default-soft";
interface Card {
  key: string;
  label: I18nText;
  value: I18nText;
  note: I18nText | null;
  tone: CardTone;
}

const props = defineProps<{ open: boolean; rule: RuleView; stopping?: boolean }>();
const emit = defineEmits<{ "update:open": [boolean]; stop: [RuleView] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const router = useRouter();
const before = useAdvisorSearch(() => orgId.value);
const after = useAdvisorSearch(() => orgId.value);
const recent = useAdvisorSearch(() => orgId.value);
const daily = useAdvisorSearch(() => orgId.value);
const processors = useAdvisorSearch(() => orgId.value);
const points = useAdvisorSearch(() => orgId.value);

const effectQuery = useQuery(() =>
  Object.assign(advisorRuleEffectQuery(orgId.value, props.rule.id), {
    enabled: !!orgId.value && props.open,
    retry: false,
  }),
);
const view = computed(() => effectQuery.data.value ?? null);
const measure = computed(() => view.value?.measure ?? null);
/** A Fleet rule changes nothing until a fleet runs it, so only then is the data compared. */
const measures = computed(() => {
  const state = view.value?.fleet?.state;
  return !state || state === "rolling_out" || state === "rolled_out";
});
const isMerge = computed(() => props.rule.kind === "aggregation");
/** The counts the state needs; only a merge is judged by its last hour. */
const counts = computed(() => (isMerge.value ? [before, after, recent] : [before, after]));
const fleetLine = computed(() => {
  const fleet = view.value?.fleet;
  if (!fleet) return raw("");
  return t(`telemetryAdvisor.effect.fleet.explain.${fleet.state}`, {
    version: fleet.version ?? 0,
    time: raw(fleet.started_at ? formatOrgTime(fleet.started_at / 1000) : "—"),
  });
});

watch(
  [measure, () => props.open],
  ([next, open]) => {
    if (!next || !open) return;
    const streamType = props.rule.stream_type;
    const searches: [typeof daily, CountQuery][] = [[daily, next.daily]];
    if (measures.value) {
      searches.push([before, next.before], [after, next.after]);
      if (isMerge.value) searches.push([recent, lastHour(next.after)]);
      if (next.drops?.state === "query") {
        searches.push([processors, next.drops.processors]);
        if (next.drops.points) searches.push([points, next.drops.points]);
      }
    }
    for (const [search, query] of searches) {
      search.run({
        streamType,
        sql: query.sql,
        startTime: query.start_time,
        endTime: query.end_time,
      });
    }
  },
  { immediate: true },
);

const failed = computed(() =>
  [daily, ...counts.value].find((search) => search.state.value === "error"),
);
const effect = computed(() => {
  const next = measure.value;
  if (!next || counts.value.some((search) => search.state.value !== "done")) return null;
  const now = lastHour(next.after);
  return effectOf(
    props.rule.kind,
    measured(before.hits.value, next.before.start_time, next.before.end_time),
    measured(after.hits.value, next.after.start_time, next.after.end_time),
    bytesPerUnit(props.rule.kind, next.stored),
    {
      partial: counts.value.some((search) => search.partial.value),
      rolledOut: view.value?.fleet?.state === "rolled_out",
      recent: isMerge.value ? measured(recent.hits.value, now.start_time, now.end_time) : undefined,
    },
  );
});

/** Kept apart from the rule's own counts, so a failure here does not hide the effect. */
const mergeDrops = computed<MergeDrops | null>(() => {
  const drops = measure.value?.drops;
  if (!drops) return null;
  if (drops.state !== "query") return drops;
  const searches = drops.points ? [processors, points] : [processors];
  const failure = searches.find((search) => search.state.value === "error");
  if (failure) return { state: "failed", error: failure.error.value };
  if (searches.some((search) => search.state.value !== "done")) return { state: "loading" };
  if (searches.some((search) => search.partial.value)) return { state: "cut_short" };
  return dropCount(processors.hits.value, drops.points ? points.hits.value : [], drops.processor);
});

const explainLine = computed(() => {
  const state = effect.value?.state;
  if (!state) return raw("");
  if (state === "too_early" && view.value?.fleet)
    return t("telemetryAdvisor.effect.tooEarlyRollout");
  if (state === "unknown" && props.rule.kind === "stream") {
    return t("telemetryAdvisor.effect.explain.unknownStream");
  }
  if (props.rule.kind === "aggregation" && (state === "in_effect" || state === "not_in_effect")) {
    return t(`telemetryAdvisor.effect.explainMerge.${state}`);
  }
  return t(`telemetryAdvisor.effect.explain.${state}`);
});

const explainVariant = computed(() => {
  switch (effect.value?.state) {
    case "in_effect":
      return "success" as const;
    case "not_in_effect":
      return "warning" as const;
    default:
      return "info" as const;
  }
});

const stateTone = (state: Effect["state"]): CardTone => {
  if (state === "in_effect") return "success-soft";
  return state === "not_in_effect" ? "amber-soft" : "default-soft";
};

/** A rate under one a day reads "<1", so a trickle is not shown as nothing. */
const count = (n: number) => raw(n > 0 && n < 1 ? "<1" : formatCount(Math.round(n)));

const dropsCard = (drops: MergeDrops): Card => {
  const base = { key: "drops", label: t("telemetryAdvisor.effect.drops.card") };
  if (drops.state === "loading") {
    return { ...base, value: raw("—"), note: null, tone: "default-soft" };
  }
  if (drops.state !== "counted") {
    return {
      ...base,
      value: t("telemetryAdvisor.effect.drops.notMeasured"),
      note: t("telemetryAdvisor.effect.drops.notMeasuredNote"),
      tone: "default-soft",
    };
  }
  const { dropped, total, firstStart } = drops.count;
  return {
    ...base,
    value: t("telemetryAdvisor.effect.drops.counted", {
      dropped: count(dropped),
      total: count(total),
    }),
    note: t("telemetryAdvisor.effect.drops.since", {
      time: raw(formatOrgTime(firstStart / 1000)),
    }),
    tone: dropped ? "amber-soft" : "success-soft",
  };
};

const othersCard = (value: Effect): Card => {
  const base = { key: "others", label: t("telemetryAdvisor.effect.cards.others") };
  if (props.rule.kind !== "rows") {
    return {
      ...base,
      value: t("telemetryAdvisor.effect.cards.notApplicable"),
      note: t(`telemetryAdvisor.effect.cards.othersNote.${props.rule.kind}`),
      tone: "default-soft",
    };
  }
  if (!value.others) {
    return {
      ...base,
      value: t("telemetryAdvisor.effect.cards.othersLater"),
      note: null,
      tone: "default-soft",
    };
  }
  return {
    key: "others",
    label: value.others.dropped
      ? t("telemetryAdvisor.effect.cards.othersFell")
      : t("telemetryAdvisor.effect.cards.nothingElseLost"),
    value: t("telemetryAdvisor.effect.others", {
      before: count(value.others.before),
      after: count(value.others.after),
    }),
    note: null,
    tone: value.others.dropped ? "amber-soft" : "success-soft",
  };
};

/** Under an hour after the change, the "since" rate is a sample of nothing, so only the week before is shown. */
const stateFigures = (value: Effect): Pick<Card, "value" | "note"> => {
  if (value.state === "too_early") {
    return {
      value: t("telemetryAdvisor.effect.cards.notYet"),
      note: t("telemetryAdvisor.effect.cards.before", { count: count(value.beforePerDay) }),
    };
  }
  return {
    value: t("telemetryAdvisor.effect.cards.since", { count: count(value.afterPerDay) }),
    note: t(`telemetryAdvisor.effect.quantity.${props.rule.kind}`, {
      before: count(value.beforePerDay),
      after: count(value.afterPerDay),
    }),
  };
};

const savedFigures = (value: Effect): Pick<Card, "value" | "note"> => {
  if (value.savedBytesPerDay != null) {
    return {
      value: t("telemetryAdvisor.effect.cards.savedValue", {
        bytes: raw(formatBytes(value.savedBytesPerDay)),
      }),
      note: t("telemetryAdvisor.effect.cards.savedFrom"),
    };
  }
  if (value.state !== "in_effect") {
    return {
      value: t("telemetryAdvisor.effect.cards.nothingSaved"),
      note: t("telemetryAdvisor.effect.cards.savedLater"),
    };
  }
  // In effect without a figure: either no fewer rows arrive, or a row's size is not known.
  return value.afterPerDay >= value.beforePerDay
    ? {
        value: t("telemetryAdvisor.effect.cards.savedNone"),
        note: t("telemetryAdvisor.effect.cards.savedNoneWhy"),
      }
    : {
        value: t("telemetryAdvisor.effect.cards.savedUnknown"),
        note: t("telemetryAdvisor.effect.cards.savedUnknownWhy"),
      };
};

const cards = computed<Card[]>(() => {
  const value = effect.value;
  if (!value) return [];
  return [
    {
      key: "state",
      label: t(`telemetryAdvisor.effect.state.${value.state}`),
      ...stateFigures(value),
      tone: stateTone(value.state),
    },
    {
      key: "saved",
      label: t("telemetryAdvisor.effect.cards.saved"),
      ...savedFigures(value),
      tone: value.savedBytesPerDay == null ? "default-soft" : "success-soft",
    },
    mergeDrops.value ? dropsCard(mergeDrops.value) : othersCard(value),
  ];
});

const title = computed(() => {
  const rule = props.rule;
  if (rule.kind === "rows") {
    return t("telemetryAdvisor.effect.titleRows", { rule: raw(rule.condition_text ?? "") });
  }
  if (rule.kind === "field") {
    return t("telemetryAdvisor.effect.titleField", { field: raw(rule.field ?? "") });
  }
  if (rule.kind === "aggregation") {
    return t("telemetryAdvisor.effect.titleAggregation", { labels: raw(rule.labels.join(", ")) });
  }
  return t("telemetryAdvisor.effect.titleStream", { stream: raw(rule.stream_name) });
});

const subTitle = computed(() =>
  t("telemetryAdvisor.effect.meta", {
    stream: raw(props.rule.stream_name),
    path: t(`telemetryAdvisor.applied.path.${props.rule.path}`),
    by: raw(props.rule.registered_by ?? "—"),
    time: raw(props.rule.registered_at ? formatOrgTime(props.rule.registered_at / 1000) : "—"),
  }),
);

const chartTitle = computed(() =>
  props.rule.kind === "field"
    ? t("telemetryAdvisor.effect.chart.field", { field: raw(props.rule.field ?? "") })
    : t(`telemetryAdvisor.effect.chart.${props.rule.kind}`),
);

const chartDays = computed(() =>
  measure.value
    ? dailyQuantities(
        daily.hits.value,
        measure.value.daily.start_time,
        measure.value.daily.end_time,
      ).map((d) => ({ day: d.day, value: d.quantity }))
    : [],
);
const dayLine = (value: number) =>
  t(`telemetryAdvisor.effect.dayValue.${props.rule.kind}`, { count: count(value) }, value);

const markLine = computed(() => {
  const next = measure.value;
  if (!next) return raw("");
  const time = raw(formatOrgTime(next.before.end_time / 1000));
  return view.value?.fleet?.started_at
    ? t("telemetryAdvisor.effect.markRollout", { time })
    : t("telemetryAdvisor.effect.markRegistered", { time });
});

const chartEndLine = computed(() => {
  const next = measure.value;
  if (!next || next.daily.end_time >= next.after.end_time) return null;
  return t("telemetryAdvisor.effect.chartEnds", {
    time: raw(formatOrgTime(next.daily.end_time / 1000)),
  });
});

const periodLine = computed(() => {
  const next = measure.value;
  if (!next) return raw("");
  return t(
    view.value?.fleet ? "telemetryAdvisor.effect.periodRollout" : "telemetryAdvisor.effect.period",
    {
      registered: raw(formatOrgTime(next.before.end_time / 1000)),
      since: raw(formatOrgTime(next.after.start_time / 1000)),
    },
  );
});

const openFleet = () => {
  const fleet = view.value?.fleet;
  if (!fleet) return;
  void router.push(fleetConfigLocation(orgId.value, fleet.config_id));
};

const openPipeline = () =>
  void router.push(pipelineEditorLocation(orgId.value, props.rule.pipeline_id ?? ""));
</script>
