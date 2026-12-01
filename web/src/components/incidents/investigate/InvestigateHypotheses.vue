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
  <RcaHypotheses
    :hypotheses="summary.hypotheses"
    :evidence="summary.evidence"
    :outcome="summary.card.outcome"
    :org="org"
  >
    <template #overview="{ rows }">
      <section class="flex flex-col gap-2">
        <div class="flex flex-wrap items-center justify-between gap-1">
          <h3 class="text-text-heading text-compact font-semibold">
            {{ t("alerts.incidents.rcaSummary.hypotheses") }}
          </h3>
          <span v-if="counts" class="text-text-secondary text-xs">{{ counts }}</span>
        </div>
        <p v-if="!rows.length" class="text-text-secondary text-xs">
          {{ t("alerts.incidents.rcaSummary.noHypotheses") }}
        </p>
        <article
          v-for="{ hypothesis } in rows"
          :key="hypothesis.id"
          class="rounded-surface bg-surface-base flex min-w-0 items-start gap-2 border p-2.5"
          :class="
            selected === hypothesis.id ? 'border-accent/50 border-s-4' : 'border-border-default'
          "
        >
          <OBadge size="sm" shape="rounded" variant="default-soft">{{
            hypothesis.id.toUpperCase()
          }}</OBadge>
          <div class="flex min-w-0 flex-1 flex-col gap-1">
            <div class="flex min-w-0 items-center gap-2">
              <OButton
                variant="ghost"
                size="xs"
                class="h-auto! min-h-5.5 min-w-0 flex-1 justify-start! px-0! text-start whitespace-normal!"
                :aria-pressed="selected === hypothesis.id"
                @click="emit('select', hypothesis.id)"
              >
                <span
                  class="min-w-0 text-start font-semibold wrap-anywhere"
                  :class="{
                    'text-text-secondary line-through': hypothesis.status === 'ruled_out',
                  }"
                  >{{ hypothesis.statement }}</span
                >
              </OButton>
              <div class="flex shrink-0 items-center gap-2">
                <OButton
                  v-if="canSteer && hypothesis.status === 'ruled_out'"
                  variant="ghost"
                  size="chip"
                  icon-left="undo"
                  :aria-label="
                    t('alerts.incidents.rcaSteer.action.reopenLabel', {
                      statement: hypothesis.statement,
                    })
                  "
                  :disabled="steering || pending.has(hypothesis.id)"
                  @click="emit('steer', hypothesis.id, 'reopen')"
                >
                  {{ actionLabel("reopen") }}
                </OButton>
                <template v-if="isLeading(hypothesis)">
                  <OBadge
                    v-if="answer(hypothesis.id) === 'accept'"
                    variant="success-soft"
                    size="sm"
                    shape="rounded"
                    icon="check"
                  >
                    {{ t("alerts.incidents.investigate.hypothesis.accepted") }}
                  </OBadge>
                  <RespondAiBadge v-else :label="t('alerts.incidents.investigate.leading')" />
                  <span
                    v-if="tally.has(hypothesis.id)"
                    class="text-text-secondary text-xs whitespace-nowrap tabular-nums"
                  >
                    {{ tally.get(hypothesis.id) }}
                  </span>
                </template>
                <RcaPill v-else :tone="RCA_HYPOTHESIS_TONE[hypothesis.status]">
                  {{ rcaHypothesisStatusLabel(hypothesis.status, summary.card.outcome) }}
                </RcaPill>
              </div>
            </div>
            <p
              v-if="
                hypothesis.reason &&
                (hypothesis.status !== 'ruled_out' || !ruleOuts.has(hypothesis.id))
              "
              class="text-text-secondary text-xs wrap-anywhere"
            >
              {{ hypothesis.reason }}
            </p>
            <div
              v-if="
                !summary.legacy &&
                (hypothesis.prediction || hypothesis.refutation || hypothesis.checks?.length)
              "
              data-test="incident-hyp-ledger"
              class="text-text-secondary flex flex-col gap-1 text-xs wrap-anywhere"
            >
              <i18n-t
                v-if="hypothesis.prediction"
                keypath="alerts.incidents.investigate.predicts"
                tag="span"
                scope="global"
              >
                <template #text>
                  <span class="text-text-body">{{ hypothesis.prediction }}</span>
                </template>
              </i18n-t>
              <i18n-t
                v-if="hypothesis.refutation"
                keypath="alerts.incidents.investigate.refutes"
                tag="span"
                scope="global"
              >
                <template #text>
                  <span class="text-text-body">{{ hypothesis.refutation }}</span>
                </template>
              </i18n-t>
              <div v-if="hypothesis.checks?.length">
                <template v-for="(check, index) in hypothesisCheckOrder" :key="check">
                  <template v-if="index"> · </template>
                  <i18n-t keypath="alerts.incidents.investigate.checkResult" scope="global">
                    <template #check>{{
                      t(`alerts.incidents.investigate.check.${check}`)
                    }}</template>
                    <template #result>
                      <span class="text-text-body">
                        {{
                          t(`alerts.incidents.investigate.result.${checkResult(hypothesis, check)}`)
                        }}
                      </span>
                    </template>
                  </i18n-t>
                </template>
              </div>
            </div>
            <div
              v-for="{ citation, facets, partial } in ruleOuts.get(hypothesis.id)"
              :key="citation.evidence_id"
              class="text-text-secondary text-xs wrap-anywhere"
            >
              <div class="flex items-baseline gap-1">
                <OBadge
                  size="xs"
                  shape="pill"
                  variant="error-soft"
                  icon="remove"
                  class="shrink-0 self-start"
                  :aria-label="t('alerts.incidents.investigate.contradicts')"
                />
                <span class="min-w-0">
                  {{ citation.observation || hypothesis.reason }} ·
                  <OButton
                    variant="link"
                    size="xs"
                    class="h-auto! px-0!"
                    @click="emit('inspect', citation.evidence_id)"
                    >{{ citation.evidence_id }}</OButton
                  >
                </span>
              </div>
              <div v-if="facets">{{ facets }}</div>
              <div v-if="partial">{{ t("alerts.incidents.investigate.partialRuleOut") }}</div>
            </div>
            <div
              v-if="
                (finished && hypothesis.status !== 'ruled_out') ||
                (canSteer && (hypothesis.status !== 'ruled_out' || pending.has(hypothesis.id)))
              "
              class="flex flex-wrap items-center gap-1"
            >
              <template v-if="canSteer">
                <template v-if="hypothesis.status !== 'ruled_out'">
                  <OButton
                    v-for="action in rcaHypothesisActions(hypothesis.status)"
                    :key="action"
                    variant="outline"
                    size="xs"
                    :disabled="steering || pending.has(hypothesis.id)"
                    @click="emit('steer', hypothesis.id, action)"
                    >{{ actionLabel(action) }}</OButton
                  >
                </template>
                <span v-if="pending.has(hypothesis.id)" class="text-text-secondary text-xs">
                  {{
                    t("alerts.incidents.rcaSteer.action.pending", {
                      author: pending.get(hypothesis.id) ?? "",
                    })
                  }}
                </span>
              </template>
              <template v-if="finished && hypothesis.status !== 'ruled_out'">
                <OButton
                  v-for="verdict in grades"
                  :key="verdict"
                  :data-test="`incident-hyp-${hypothesis.id}-${verdict}`"
                  :variant="
                    answer(hypothesis.id) === verdict
                      ? 'secondary'
                      : verdict === 'accept'
                        ? 'outline'
                        : 'ghost'
                  "
                  :icon-left="verdict === 'accept' ? 'thumb-up-off-alt' : 'thumb-down-off-alt'"
                  size="xs"
                  :disabled="saving"
                  :aria-pressed="answer(hypothesis.id) === verdict"
                  @click="emit('grade', hypothesis.id, verdict)"
                  >{{ t(`alerts.incidents.investigate.hypothesis.${verdict}`) }}</OButton
                >
              </template>
            </div>
          </div>
        </article>
      </section>
    </template>
  </RcaHypotheses>
</template>

<script setup lang="ts">
import { computed } from "vue";
import RcaHypotheses from "@/components/alerts/rca/RcaHypotheses.vue";
import RcaPill from "@/components/alerts/rca/RcaPill.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type {
  RcaCitation,
  RcaHypothesisVerdict,
  RcaRunFeedback,
  RcaRunSummary,
  RcaSteerAction,
  RcaSummaryHypothesis,
} from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { completeRuleOut } from "@/utils/incidents/respondCause";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { rcaHypothesisActions } from "@/utils/incidents/rcaSteering";
import { RCA_HYPOTHESIS_TONE, rcaHypothesisStatusLabel } from "@/utils/incidents/rcaSummary";
import RespondAiBadge from "../respond/RespondAiBadge.vue";
import { checkResult, hypothesisCheckOrder } from "./investigatePresentation";

const props = defineProps<{
  summary: RcaRunSummary;
  selected?: string;
  org: string;
  timezone: string;
  feedback: RcaRunFeedback[];
  finished: boolean;
  saving: boolean;
  canSteer: boolean;
  steering: boolean;
  pending: Map<string, string>;
}>();
const emit = defineEmits<{
  select: [id: string];
  inspect: [id: string];
  steer: [id: string, action: RcaSteerAction];
  grade: [id: string, verdict: RcaHypothesisVerdict];
}>();
const { t } = useI18nTyped();
const grades: readonly RcaHypothesisVerdict[] = ["accept", "reject"];
const isLeading = (item: RcaSummaryHypothesis) =>
  item.id === props.summary.card.leading?.id ||
  item.status === "root_cause" ||
  item.status === "likely";
const counts = computed(() => {
  const { hypotheses } = props.summary;
  const count = (test: (item: RcaSummaryHypothesis) => boolean) => hypotheses.filter(test).length;
  const leading = count(isLeading);
  const ruledOut = count((item) => item.status === "ruled_out");
  const untested = count((item) => item.status === "untested");
  return [
    leading ? t("alerts.incidents.investigate.hypothesis.leadingCount", { count: leading }) : "",
    ruledOut ? t("alerts.incidents.investigate.hypothesis.ruledOutCount", { count: ruledOut }) : "",
    untested ? t("alerts.incidents.investigate.hypothesis.untestedCount", { count: untested }) : "",
  ]
    .filter(Boolean)
    .join(" · ");
});

const tally = computed(() => {
  const counts = new Map<string, { supports: number; contradicts: number }>();
  for (const entry of props.summary.evidence) {
    for (const citation of entry.citations) {
      const count = counts.get(citation.hypothesis_id) ?? { supports: 0, contradicts: 0 };
      if (citation.polarity === "supports") count.supports++;
      else count.contradicts++;
      counts.set(citation.hypothesis_id, count);
    }
  }
  return new Map(
    [...counts].map(([id, count]) => [id, t("alerts.incidents.investigate.evidenceTally", count)]),
  );
});

const ruleOuts = computed(() => {
  const rows = new Map<string, { citation: RcaCitation; facets: string; partial: boolean }[]>();
  if (props.summary.legacy) return rows;
  const clock = (us: number) => respondTime(us, props.timezone);
  for (const entry of props.summary.evidence) {
    for (const citation of entry.citations) {
      if (citation.polarity !== "rules_out") continue;
      const scope = citation.claim_scope;
      const facets = scope
        ? [
            scope.service,
            scope.stream,
            scope.region,
            scope.env,
            t("alerts.incidents.v2.respond.timeRange", {
              from: clock(scope.start_us),
              to: clock(scope.end_us),
            }),
          ]
            .filter(Boolean)
            .join(" · ")
        : "";
      const group = rows.get(citation.hypothesis_id) ?? [];
      const hypothesis = props.summary.hypotheses.find(
        (item) => item.id === citation.hypothesis_id,
      );
      const partial = !!(scope && hypothesis && !completeRuleOut(hypothesis, [entry]));
      group.push({ citation, facets, partial });
      rows.set(citation.hypothesis_id, group);
    }
  }
  return rows;
});

function actionLabel(action: RcaSteerAction) {
  if (action === "test_first") return t("alerts.incidents.rcaSteer.action.testFirst");
  return t(`alerts.incidents.rcaSteer.action.${action}`);
}
function answer(id: string) {
  return props.feedback.find((item) => item.target_kind === "hypothesis" && item.target_id === id)
    ?.verdict;
}
</script>
