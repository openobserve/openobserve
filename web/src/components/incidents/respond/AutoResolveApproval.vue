<template>
  <ORadioGroup
    v-model="selectedId"
    :label="t('alerts.incidents.v2.autoresolve.options')"
    :disabled="busy"
    class="flex flex-col gap-2"
  >
    <ORadio
      v-for="option in plan.options"
      :key="option.id"
      :value="option.id"
      variant="card"
      size="sm"
      class="min-w-0"
    >
      <template #label>
        <span class="flex flex-col gap-1">
          <span class="flex flex-wrap items-center gap-2">
            <span class="text-text-heading flex-1 font-semibold wrap-anywhere">{{
              option.title
            }}</span>
            <RespondAiBadge
              v-if="option.band"
              :label="
                t('alerts.incidents.v2.autoresolve.graded', {
                  band: t(`alerts.incidents.rcaRun.band.${option.band}`),
                })
              "
            />
          </span>
          <span v-if="option.reason" class="text-text-secondary text-xs wrap-anywhere">
            {{ option.reason }}
          </span>
          <span
            v-for="(step, index) in option.steps"
            :key="step.id"
            class="flex items-start gap-2 text-xs"
          >
            <code class="min-w-0 flex-1 wrap-anywhere">
              {{ index + 1 }}. {{ step.connection.name }} · {{ step.tool }}
              {{ toolArguments(step.arguments) }}
            </code>
            <OTag
              :label="t(`alerts.incidents.v2.autoresolve.step.${step.kind}`)"
              :variant="step.kind === 'change' ? 'warning-soft' : 'default-soft'"
              size="xs"
            />
          </span>
          <span v-if="selectedId === option.id" class="text-text-secondary text-xs">
            {{ t("alerts.incidents.v2.autoresolve.agentThenChecks") }}
          </span>
        </span>
      </template>
    </ORadio>
  </ORadioGroup>
  <div class="text-text-secondary flex items-start gap-2 text-xs">
    <OIcon name="show-chart" size="xs" class="shrink-0" />
    <div class="flex flex-col gap-1">
      <p>
        {{
          condition
            ? t("alerts.incidents.v2.autoresolve.approvalNote", { condition })
            : t("alerts.incidents.v2.autoresolve.approvalNoteNoCondition")
        }}
      </p>
      <p>{{ t("alerts.incidents.v2.autoresolve.ownCheck") }}</p>
    </div>
  </div>

  <div
    v-if="refusal"
    class="border-border-subtle rounded-surface flex flex-col gap-1 border p-2.5 text-xs"
  >
    <p role="alert">{{ refusalText }}</p>
    <p v-if="refusal.reason === 'forbidden' && refusal.approvers.length">
      {{ t("autoresolve.approval.canApprove", { names: approversSentence(refusal.approvers, t) }) }}
    </p>
  </div>
  <p v-else-if="run.error || decisionFailed" class="text-text-secondary text-xs" role="status">
    {{ decisionFailed ? t("alerts.incidents.v2.autoresolve.decisionFailed") : run.error }}
  </p>
  <p
    v-if="!refusal && !run.can_approve && run.approvers.length"
    class="text-text-secondary text-xs"
  >
    {{ t("autoresolve.approval.canApprove", { names: approversSentence(run.approvers, t) }) }}
  </p>
  <div class="flex flex-wrap items-center gap-2">
    <OButton
      icon-left="check"
      size="sm-action"
      :loading="approveMutation.isPending.value"
      :disabled="
        busy ||
        !run.can_approve ||
        !selected ||
        selected.uses_removed_connection ||
        expired ||
        refusal?.reason === 'forbidden'
      "
      @click="approve"
    >
      {{ approveLabel }}
    </OButton>
    <OButton
      v-if="confirmationNeeded"
      size="sm-action"
      variant="outline"
      :disabled="busy"
      @click="resetConfirmation"
    >
      {{
        refusal?.reason === "supersede" && refusal.current_attempt
          ? t("alerts.incidents.v2.autoresolve.keepCurrent")
          : t("common.cancel")
      }}
    </OButton>
    <template v-else>
      <OButton
        size="sm-action"
        variant="outline"
        :disabled="busy || expired"
        :loading="declineMutation.isPending.value"
        @click="decide('decline')"
      >
        {{ t("autoresolve.approval.decline") }}
      </OButton>
      <OButton
        size="sm-action"
        variant="ghost"
        icon-left="replay"
        :disabled="busy || expired"
        :loading="replanMutation.isPending.value"
        @click="decide('replan')"
      >
        {{ t("alerts.incidents.v2.autoresolve.replan") }}
      </OButton>
    </template>
  </div>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { computed, ref, watch } from "vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import {
  incidentApprovalRefusal,
  type AutoResolvePlan,
  type AutoResolveRun,
} from "@/services/autoresolve";
import {
  approveAutoResolveRunMutation,
  declineAutoResolveRunMutation,
  replanAutoResolveRunMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
import type {
  IncidentApprovalConfirmation,
  IncidentApprovalRefusal,
} from "@/ts/interfaces/incidentAutoResolve";
import { useI18nTyped } from "@/types/i18n";
import { approversSentence } from "@/utils/autoresolve/autoresolveText";
import { respondTime } from "@/utils/incidents/respondAdapter";
import RespondAiBadge from "./RespondAiBadge.vue";

const props = defineProps<{
  org: string;
  run: AutoResolveRun;
  plan: AutoResolvePlan;
  timezone: string;
  now: number;
  condition?: string;
  nameOf: (email: string) => string;
}>();
const emit = defineEmits<{ changed: [] }>();
const { t, te } = useI18nTyped();

const selectedId = ref<string | number | boolean | undefined>(props.plan.options[0]?.id);
const selectedIndex = computed(() =>
  props.plan.options.findIndex(({ id }) => id === selectedId.value),
);
const selected = computed(() => props.plan.options[selectedIndex.value]);
const expired = computed(
  () =>
    props.run.approval_deadline_us != null && props.now * 1_000 >= props.run.approval_deadline_us,
);
const refusal = ref<IncidentApprovalRefusal>();
const confirmation = ref<IncidentApprovalConfirmation>();
const decisionFailed = ref(false);
const finished = ref(false);
const approveMutation = useMutation(() => approveAutoResolveRunMutation(props.org));
const declineMutation = useMutation(() => declineAutoResolveRunMutation(props.org));
const replanMutation = useMutation(() => replanAutoResolveRunMutation(props.org));
const busy = computed(
  () =>
    finished.value ||
    approveMutation.isPending.value ||
    declineMutation.isPending.value ||
    replanMutation.isPending.value,
);
const confirmationNeeded = computed(
  () => refusal.value?.reason === "needs_ownership" || refusal.value?.reason === "supersede",
);
const approveLabel = computed(() => {
  const option = selectedIndex.value + 1;
  if (refusal.value?.reason === "needs_ownership")
    return t("alerts.incidents.v2.autoresolve.takeOwnershipAndApprove");
  if (refusal.value?.reason === "supersede" && refusal.value.current_attempt)
    return t("alerts.incidents.v2.autoresolve.supersedeAndApprove");
  return t("alerts.incidents.v2.autoresolve.approveOption", { option });
});
const refusalText = computed(() => {
  const reason = refusal.value;
  if (reason?.reason === "needs_ownership")
    return t("alerts.incidents.v2.autoresolve.needsOwnership");
  if (reason?.reason === "supersede") {
    const attempt = reason.current_attempt;
    if (!attempt) return t("alerts.incidents.v2.autoresolve.attemptGone");
    const stateKey = `alerts.incidents.v2.autoresolve.verdict.${attempt.check_state}`;
    const record = [
      attempt.recorded_by &&
        t("alerts.incidents.v2.autoresolve.recordedBy", {
          name: props.nameOf(attempt.recorded_by),
        }),
      attempt.recorded_at_us != null && respondTime(attempt.recorded_at_us, props.timezone),
    ]
      .filter(Boolean)
      .join(" ");
    const facts = [
      attempt.summary || attempt.kind,
      record,
      attempt.check_state && (te(stateKey) ? t(stateKey) : attempt.check_state),
    ].filter(Boolean);
    return facts.length
      ? t("alerts.incidents.v2.autoresolve.supersedeDetails", { attempt: facts.join(" · ") })
      : t("alerts.incidents.v2.autoresolve.supersede");
  }
  if (reason?.reason === "forbidden" && reason.missing?.startsWith("source:")) {
    return t("alerts.incidents.v2.autoresolve.missingSource", {
      stream: reason.missing.slice("source:".length),
    });
  }
  if (reason?.reason === "forbidden") return t("alerts.incidents.v2.autoresolve.forbidden");
  return t("alerts.incidents.v2.autoresolve.approvalFailed");
});

function resetConfirmation() {
  refusal.value = undefined;
  confirmation.value = undefined;
  decisionFailed.value = false;
}
watch(selectedId, resetConfirmation);

function toolArguments(args: unknown) {
  if (args == null) return "";
  return typeof args === "string" ? args : JSON.stringify(args);
}

async function approve() {
  const option = selected.value;
  if (
    !option ||
    busy.value ||
    expired.value ||
    !props.run.can_approve ||
    option.uses_removed_connection
  )
    return;
  const ask = refusal.value;
  if (ask?.reason === "forbidden") return;
  if (ask?.reason === "needs_ownership")
    confirmation.value = { ...confirmation.value, take_ownership: true };
  if (ask?.reason === "supersede")
    confirmation.value = {
      ...confirmation.value,
      confirm_supersede_attempt_id: ask.current_attempt?.attempt_id,
    };
  refusal.value = undefined;
  decisionFailed.value = false;
  try {
    await approveMutation.mutateAsync({
      id: props.run.id,
      optionId: option.id,
      fingerprint: props.plan.fingerprint,
      confirmation: confirmation.value,
    });
    finished.value = true;
    productAnalytics.track("autoresolve_run_approved", { option_count: props.plan.options.length });
    toast({ message: t("alerts.incidents.v2.autoresolve.approved"), variant: "success" });
    emit("changed");
  } catch (error) {
    refusal.value = incidentApprovalRefusal(error);
  }
}

async function decide(action: "decline" | "replan") {
  if (busy.value || expired.value) return;
  resetConfirmation();
  const id = props.run.id;
  try {
    if (action === "decline")
      await declineMutation.mutateAsync({ id, fingerprint: props.plan.fingerprint });
    else await replanMutation.mutateAsync({ id, body: { note: "" } });
    finished.value = true;
    emit("changed");
  } catch {
    decisionFailed.value = true;
  }
}
</script>
