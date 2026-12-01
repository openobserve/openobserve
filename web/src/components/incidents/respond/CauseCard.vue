<template>
  <div data-test="incident-cause-card" :data-state="state" class="text-compact flex flex-col gap-1">
    <RespondCardState
      :loading="loading"
      :error="error"
      skeleton-class="h-20"
      @retry="emit('retry')"
    >
      <template v-if="state === 'theory' || state === 'verdict'">
        <p :class="state === 'verdict' ? 'text-text-heading font-semibold' : 'text-text-heading'">
          <RcaInlineText v-if="state === 'verdict' && claim" :text="claim" />
          <template v-else>{{ claim }}</template>
        </p>
        <p v-if="was" class="text-text-secondary text-xs">
          {{
            changedAt === undefined
              ? t("alerts.incidents.v2.respond.cause.changedWithoutTime", { claim: was })
              : t("alerts.incidents.v2.respond.cause.changed", {
                  time: respondTime(changedAt, timezone),
                  claim: was,
                })
          }}
        </p>
        <ul
          v-if="shownEvidence.length"
          :class="state === 'theory' ? 'mt-auto flex flex-wrap gap-1' : 'mt-1 grid gap-1'"
        >
          <li
            v-for="item in shownEvidence"
            :key="item.number"
            class="flex min-w-0 items-baseline gap-2"
          >
            <template v-if="state === 'verdict'">
              <span class="min-w-0 flex-1 wrap-anywhere">{{ observation(item) }}</span>
              <a
                v-if="inspect(item)"
                :href="inspect(item)"
                @click.prevent="inspectEvidence(item)"
                class="text-accent text-xs no-underline"
              >
                {{ t("alerts.incidents.v2.respond.cause.inspect") }}
              </a>
            </template>
            <OButton
              v-else-if="inspect(item)"
              as="a"
              :href="inspect(item)"
              @click.prevent="inspectEvidence(item)"
              size="xs"
              variant="secondary"
            >
              {{ observation(item) }}
            </OButton>
            <OBadge v-else variant="default-soft" shape="rounded" size="sm">{{
              observation(item)
            }}</OBadge>
          </li>
        </ul>
        <template v-if="state === 'verdict'">
          <div class="flex flex-wrap items-baseline gap-x-2">
            <span class="text-text-secondary">{{
              t("alerts.incidents.v2.respond.cause.doubt")
            }}</span>
            <span>{{ doubt }}</span>
          </div>
          <div v-if="ruleOuts.length" class="flex flex-wrap items-center gap-1">
            <span class="text-text-secondary">{{
              t("alerts.incidents.v2.respond.cause.ruledOut")
            }}</span>
            <template v-for="item in ruleOuts" :key="item.id">
              <OBadge v-if="item.complete" variant="default-soft" shape="rounded" size="sm">{{
                item.statement
              }}</OBadge>
              <span v-else class="text-text-secondary text-xs">
                {{ t("alerts.incidents.v2.respond.cause.partial", { claim: item.statement }) }}
              </span>
            </template>
          </div>
        </template>
        <div
          v-if="state === 'verdict' || disproveAllowed || canMarkWrong"
          class="mt-auto flex justify-end gap-2"
        >
          <OButton v-if="state === 'verdict'" variant="link" size="xs" @click="emit('investigate')">
            {{ t("alerts.incidents.investigate.seeReasoning") }}
          </OButton>
          <ODropdown v-if="disproveAllowed || canMarkWrong" align="end">
            <template #trigger>
              <OButton
                data-test="incident-cause-not-right"
                variant="ghost"
                size="xs"
                icon-left="thumb-down-off-alt"
                :disabled="sending"
              >
                {{ t("alerts.incidents.v2.respond.cause.notRight") }}
              </OButton>
            </template>
            <ODropdownItem v-if="disproveAllowed" @select="disprove">
              {{ t("alerts.incidents.v2.respond.cause.disprove") }}
            </ODropdownItem>
            <ODropdownItem v-if="canMarkWrong" @select="editing = 'wrong'">
              {{ t("alerts.incidents.v2.respond.cause.markWrong") }}
            </ODropdownItem>
          </ODropdown>
        </div>
      </template>

      <template v-else-if="state === 'gathering'">
        <p>{{ stageLine }}</p>
      </template>
      <template v-else-if="state === 'needs_input'">
        <p>
          {{
            question?.question ??
            summary?.card.needs ??
            t("alerts.incidents.v2.respond.cause.needs")
          }}
        </p>
        <p v-if="question?.deadline_at" class="text-text-secondary text-xs">
          {{
            t("alerts.incidents.v2.respond.cause.deadline", {
              time: respondTime(question.deadline_at, timezone),
            })
          }}
        </p>
        <form v-if="question && canSteer" class="flex flex-col gap-1" @submit.prevent="answer">
          <OTextarea
            v-model="answerText"
            :label="t('alerts.incidents.v2.respond.cause.answer')"
            :rows="1"
            size="sm"
          />
          <OButton
            type="submit"
            variant="secondary"
            size="xs"
            class="self-end"
            :disabled="sending || !answerText.trim()"
          >
            {{ t("alerts.incidents.v2.respond.cause.sendAnswer") }}
          </OButton>
        </form>
      </template>
      <template v-else-if="state === 'inconclusive'">
        <p>{{ t("alerts.incidents.v2.respond.cause.inconclusive") }}</p>
        <div
          v-if="coverage.checked.length || coverage.unavailable.length"
          class="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs"
        >
          <p v-if="coverage.checked.length" class="text-text-secondary">
            {{
              t("alerts.incidents.v2.respond.cause.checked", {
                sources: coverage.checked.join(", "),
              })
            }}
          </p>
          <p
            v-if="coverage.unavailable.length"
            class="text-badge-warning-soft-text inline-flex items-center gap-1"
          >
            <OIcon name="warning" size="xs" aria-hidden="true" class="shrink-0" />
            {{
              t("alerts.incidents.v2.respond.cause.unavailable", {
                sources: coverage.unavailable.join(", "),
              })
            }}
          </p>
        </div>
        <OButton
          variant="outline"
          size="xs"
          icon-left="refresh"
          class="mt-auto self-end"
          @click="editing = 'guidance'"
        >
          {{ t("alerts.incidents.v2.respond.cause.rerunGuidance") }}
        </OButton>
      </template>
      <template v-else-if="state === 'blocked'">
        <p>
          {{
            blockReason
              ? t("alerts.incidents.v2.respond.cause.blocked", { reason: blockReason })
              : t("alerts.incidents.v2.respond.cause.state.blocked")
          }}
        </p>
      </template>
      <template v-else-if="state === 'busy'">
        <p>{{ busyMessage }}</p>
        <OButton
          variant="outline"
          size="xs"
          class="mt-auto self-end"
          :loading="triggering"
          @click="emit('trigger')"
        >
          {{ t("alerts.incidents.v2.respond.cause.run") }}
        </OButton>
      </template>
      <template v-else-if="state === 'wrong'">
        <p v-if="claim" class="text-text-secondary line-through">{{ claim }}</p>
        <p v-if="wrong">
          {{ t("alerts.incidents.v2.respond.cause.wrongBy", { name: wrong.author_email }) }}
        </p>
        <p v-if="wrong?.actual_cause">{{ wrong.actual_cause }}</p>
        <OButton
          variant="outline"
          size="xs"
          class="mt-auto self-end"
          :loading="triggering"
          @click="emit('trigger', wrong?.actual_cause ?? undefined)"
        >
          {{ t("alerts.incidents.v2.respond.cause.rerunWrong") }}
        </OButton>
      </template>
      <template v-else-if="state === 'failed'">
        <p>
          {{
            run?.current_run?.error?.reason ||
            run?.summary.detail ||
            t("alerts.incidents.v2.respond.cause.state.failed")
          }}
        </p>
        <OButton
          variant="outline"
          size="xs"
          class="mt-auto self-end"
          :loading="triggering"
          @click="resumeRunId ? emit('resume', resumeRunId) : emit('trigger')"
        >
          {{
            t(
              resumeRunId
                ? "alerts.incidents.v2.respond.cause.resume"
                : "alerts.incidents.v2.respond.cause.rerun",
            )
          }}
        </OButton>
      </template>
      <p v-else>{{ t("alerts.incidents.v2.respond.cause.state.off") }}</p>
      <RouterLink
        v-if="admin && fixRoute"
        :to="fixRoute"
        class="text-accent self-start text-xs underline"
      >
        {{
          t(
            offReason === "quota_exceeded"
              ? "alerts.incidents.v2.respond.cause.quota"
              : "alerts.incidents.v2.respond.cause.fix",
          )
        }}
      </RouterLink>

      <form v-if="editing" class="grid gap-2" @submit.prevent="submit">
        <OTextarea
          v-model="feedback"
          :label="
            t(
              editing === 'wrong'
                ? 'alerts.incidents.v2.respond.cause.actualCause'
                : 'alerts.incidents.v2.respond.cause.guidance',
            )
          "
          :rows="2"
          :maxlength="1000"
          size="sm"
        />
        <div class="flex justify-end gap-2">
          <OButton size="xs" variant="outline" :disabled="sending" @click="closeEditor">
            {{ t("alerts.incidents.v2.respond.cause.cancel") }}
          </OButton>
          <OButton size="xs" variant="secondary" type="submit" :loading="sending">
            {{
              t(
                editing === "wrong"
                  ? "alerts.incidents.v2.respond.cause.save"
                  : "alerts.incidents.v2.respond.cause.rerun",
              )
            }}
          </OButton>
        </div>
      </form>
      <p v-if="writeFailed" class="text-badge-error-soft-text text-xs" role="status">
        {{ t("alerts.incidents.v2.respond.cause.writeFailed") }}
      </p>
    </RespondCardState>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import RcaInlineText from "@/components/alerts/rca/RcaInlineText.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import incidents, {
  type IncidentEvent,
  type RcaEvidenceEntry,
  type RcaRunFeedback,
} from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { rcaBlindSpotRoute } from "@/utils/incidents/rcaEvidenceLinks";
import { incidentEventIs, respondTime } from "@/utils/incidents/respondAdapter";
import {
  causeCapabilityKey,
  completeRuleOut,
  strongestDoubt,
  type RespondCauseCard,
} from "@/utils/incidents/respondCause";
import { formatRespondMessage } from "@/utils/incidents/respondRules";
import RespondCardState from "./RespondCardState.vue";

const props = defineProps<
  RespondCauseCard & {
    admin?: boolean;
    org: string;
    incident: string;
    timezone: string;
    events?: readonly IncidentEvent[];
    triggering?: boolean;
  }
>();
const emit = defineEmits<{
  retry: [];
  trigger: [guidance?: string];
  resume: [id: string];
  feedback: [run: string, rows: RcaRunFeedback[]];
  steered: [];
  "inspect-evidence": [id: string, rerun: boolean, run?: string];
  investigate: [];
}>();
const { t } = useI18nTyped();
const router = useRouter();
const answerText = ref("");
const editing = ref<"wrong" | "guidance">();
const feedback = ref("");
const sending = ref(false);
const writeFailed = ref(false);
watch(
  () => props.run?.run_id,
  () => {
    closeEditor();
    answerText.value = "";
  },
);

const leadId = computed(
  () =>
    props.summary?.card.leading?.id ??
    props.summary?.card.causes?.[0]?.id ??
    props.summary?.hypotheses.find(
      (item) => item.status === "root_cause" || item.status === "contributing",
    )?.id,
);
const claim = computed(() =>
  props.state === "verdict" || props.state === "wrong"
    ? (props.summary?.card.headline ?? props.summary?.card.leading?.statement)
    : props.summary?.card.leading?.statement,
);
const evidence = computed(() => props.summary?.evidence ?? []);
const lead = computed(() => props.summary?.hypotheses.find((item) => item.id === leadId.value));
const shownEvidence = computed(() =>
  evidence.value
    .filter((item) =>
      item.citations.some(
        (citation) =>
          citation.hypothesis_id === leadId.value &&
          citation.polarity === "supports" &&
          (props.state === "theory" || citation.strength === "decisive"),
      ),
    )
    .slice(0, 2),
);
const observation = (item: RcaEvidenceEntry) =>
  item.citations.find(
    (citation) => citation.hypothesis_id === leadId.value && citation.polarity === "supports",
  )?.observation || item.result_summary;
const doubt = computed(() =>
  formatRespondMessage(t, strongestDoubt(lead.value, evidence.value), props.timezone),
);
const ruleOuts = computed(() =>
  (props.summary?.hypotheses ?? [])
    .filter((item) => item.status === "ruled_out")
    .map((item) => ({
      id: item.id,
      statement: item.statement,
      complete: completeRuleOut(item, evidence.value),
    })),
);
const was = computed(() => props.summary?.card.verdict_so_far?.was);
const changedAt = computed(() => {
  const summary = props.summary;
  const runId = summary?.run_id ?? props.run?.run_id;
  const theory = summary?.card.leading?.statement;
  let latest: number | undefined;
  for (const event of props.events ?? []) {
    if (
      incidentEventIs(event, "CauseTheoryChanged") &&
      event.data.run_id === runId &&
      event.data.was === was.value &&
      (theory === undefined || event.data.theory === theory) &&
      (latest === undefined || event.timestamp > latest)
    ) {
      latest = event.timestamp;
    }
  }
  return latest ?? summary?.card.verdict_so_far?.changed_at_us;
});
const coverage = computed(() => ({
  checked: [...new Set(evidence.value.map((item) => item.target).filter(Boolean))].map((signal) =>
    t(`alerts.incidents.v2.respond.cause.signal.${signal}`),
  ),
  unavailable: [...new Set(props.summary?.unavailable_capabilities ?? [])].map((capability) => {
    const key = causeCapabilityKey(capability);
    return key ? t(key) : capability.replaceAll("_", " ");
  }),
}));
const blockReason = computed(() => {
  const spot = props.summary?.blind_spots.find((item) => item.title.trim() || item.why.trim());
  return (
    props.summary?.card.needs ??
    (spot?.title.trim() || spot?.why.trim()) ??
    coverage.value.unavailable[0] ??
    props.run?.summary.detail
  );
});
const busyMessage = computed(() => {
  const limit = props.run?.current_run?.error?.turn_limit;
  switch (limit?.scope) {
    case "org":
      return t("alerts.incidents.v2.respond.cause.busyOrg", limit.active);
    case "user":
      return t("alerts.incidents.v2.respond.cause.busyUser", limit.active);
    case "node":
      return t("alerts.incidents.v2.respond.cause.busyNode");
    default:
      return t("alerts.incidents.v2.respond.cause.busy");
  }
});
const canMarkWrong = computed(() => props.state === "verdict" && props.run?.report_format === "v2");
const disproveAllowed = computed(() =>
  Boolean(props.canSteer && leadId.value && props.run?.state === "running"),
);
const stageLine = computed(() => {
  const run = props.run;
  const analyzing = t("alerts.incidents.v2.respond.cause.analyzing");
  if (!run) return analyzing;
  const { stage, stage_index: index, stage_count: count } = run.summary;
  const step =
    stage && index !== null
      ? t("alerts.incidents.v2.respond.cause.stage", { stage, index, count })
      : undefined;
  const started = t("alerts.incidents.v2.respond.cause.started", {
    time: respondTime(run.started_at, props.timezone),
  });
  return [analyzing, step, started].filter(Boolean).join(" · ");
});

const fixRoute = computed(() => {
  let to;
  if (props.state === "blocked" || props.state === "inconclusive") {
    const fix = props.summary?.blind_spots.find((spot) => rcaBlindSpotRoute(spot.fix, props.org));
    to = fix ? rcaBlindSpotRoute(fix.fix, props.org) : undefined;
  } else if (props.state === "off") {
    to = {
      name: props.offReason === "quota_exceeded" ? "plans" : "aiToolsets",
      query: { org_identifier: props.org },
    };
  }
  if (!to || typeof to === "string") return to;
  return !("name" in to) || !to.name || router.hasRoute(to.name) ? to : undefined;
});

function inspect(item: RcaEvidenceEntry) {
  return router.resolve({
    path: router.currentRoute.value.path,
    query: {
      ...router.currentRoute.value.query,
      run: props.summary?.run_id,
      ev: item.ids[0] ?? String(item.number),
    },
  }).href;
}

function inspectEvidence(item: RcaEvidenceEntry) {
  emit("inspect-evidence", item.ids[0] ?? String(item.number), false, props.summary?.run_id);
}

async function write(action: (run: string) => Promise<void>) {
  const run = props.run?.run_id;
  if (!run || sending.value) return;
  sending.value = true;
  writeFailed.value = false;
  try {
    await action(run);
  } catch {
    if (props.run?.run_id === run) writeFailed.value = true;
  } finally {
    sending.value = false;
  }
}

function disprove() {
  const hypothesis = leadId.value;
  if (!hypothesis || !disproveAllowed.value) return;
  void write(async (run) => {
    const { data } = await incidents.steerRca(props.org, props.incident, run, {
      text: "",
      kind: "hypothesis_action",
      action: "disprove",
      hypothesis_id: hypothesis,
    });
    if (data.steer.status === "rejected") {
      if (props.run?.run_id === run) writeFailed.value = true;
      return;
    }
    emit("steered");
  });
}

function answer() {
  const text = answerText.value.trim();
  if (!text) return;
  void write(async (run) => {
    const { data } = await incidents.steerRca(props.org, props.incident, run, {
      kind: "message",
      text,
    });
    if (props.run?.run_id !== run) return;
    if (data.steer.status === "rejected") {
      writeFailed.value = true;
      return;
    }
    if (answerText.value.trim() === text) answerText.value = "";
    emit("steered");
  });
}

function closeEditor() {
  editing.value = undefined;
  feedback.value = "";
  writeFailed.value = false;
}

function submit() {
  const guidance = feedback.value.trim() || undefined;
  if (editing.value === "guidance") {
    emit("trigger", guidance);
    closeEditor();
    return;
  }
  void write(async (run) => {
    const { data } = await incidents.markRunWrong(props.org, props.incident, run, guidance);
    if (props.run?.run_id !== run) return;
    emit("feedback", run, data);
    closeEditor();
  });
}
</script>
