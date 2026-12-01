<template>
  <div
    class="border-border-subtle border-s-badge-purple-soft-text rounded-surface mb-2 flex flex-col gap-2 border border-s-2 p-2.5"
    data-test="incident-autoresolve-next-action"
  >
    <div class="flex flex-wrap items-center gap-2">
      <OIcon name="auto-awesome" size="xs" class="text-text-secondary" />
      <span class="text-text-heading flex-1 font-semibold">{{
        t("alerts.incidents.v2.autoresolve.title")
      }}</span>
      <OTag
        v-if="waiting"
        :label="waitingLabel"
        variant="blue-soft"
        icon="hourglass-empty"
        size="xs"
      />
      <OTag
        v-else-if="replan"
        :label="t('alerts.incidents.v2.autoresolve.replanning')"
        variant="blue-soft"
        icon="sync"
        size="xs"
      />
      <OTag v-else type="autoresolveRunState" :value="run.state" size="xs" />
    </div>
    <div class="text-text-secondary flex flex-wrap items-baseline gap-x-1 text-xs">
      <span class="min-w-0 wrap-anywhere">
        {{
          t("alerts.incidents.v2.autoresolve.runMeta", {
            goal: run.goal,
            trigger:
              run.trigger.kind === "person"
                ? t("alerts.incidents.v2.autoresolve.startedBy", { name: nameOf(run.requester) })
                : run.trigger.label,
            time: respondTime(run.created_at_us, timezone),
          })
        }}
      </span>
      <RouterLink v-slot="{ href, navigate }" :to="autoResolveRunRoute(org, run.id)" custom>
        <OButton :href="href" as="a" variant="link" size="xs" @click="navigate">
          {{ t("autoresolve.incident.openRun") }}
        </OButton>
      </RouterLink>
    </div>
    <AutoResolveApproval
      v-if="waiting && run.plan?.options.length && !resolved"
      :key="`${run.plan.fingerprint}:${run.approval_deadline_us}`"
      :org="org"
      :run="run"
      :plan="run.plan"
      :condition="condition"
      :timezone="timezone"
      :now="now"
      :name-of="nameOf"
      @changed="emit('changed')"
    />
    <template v-else-if="replan">
      <div class="text-text-secondary flex items-start gap-2 text-xs">
        <OIcon name="replay" size="xs" class="shrink-0" />
        <p>{{ replanMessage }}</p>
      </div>
      <dl class="text-text-secondary flex flex-col gap-1 text-xs">
        <div v-if="replan.fix" class="flex flex-wrap items-center gap-2">
          <dt>{{ t("alerts.incidents.v2.autoresolve.earlierFix") }}</dt>
          <dd class="text-text-heading">{{ replan.fix }}</dd>
          <OTag
            v-if="recoveryVerdict"
            type="incidentAutoResolveVerdict"
            :value="recoveryVerdict"
            :label="
              t('alerts.incidents.v2.autoresolve.incidentCheck', {
                verdict: t(`alerts.incidents.v2.autoresolve.verdict.${recoveryVerdict}`),
              })
            "
            size="xs"
          />
        </div>
        <div v-if="replan.agentVerdict" class="flex flex-wrap items-center gap-2">
          <dt>{{ t("alerts.incidents.v2.autoresolve.agentCheckLabel") }}</dt>
          <dd>{{ priorAgentCheck }}</dd>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <dt>{{ t("alerts.incidents.v2.autoresolve.replanLimit") }}</dt>
          <dd>{{ t("alerts.incidents.v2.autoresolve.replanLimitValue") }}</dd>
        </div>
      </dl>
    </template>
    <p v-else-if="run.state === 'investigating'" class="text-text-secondary text-xs">
      {{ t("alerts.incidents.v2.autoresolve.investigating") }}
    </p>
    <p v-else-if="run.state === 'outcome_unknown'" class="text-text-secondary text-xs">
      {{ t("alerts.incidents.v2.autoresolve.unknown") }}
    </p>
    <p v-else-if="run.error" class="text-text-secondary text-xs">{{ run.error }}</p>
    <OButton
      v-if="canReplan"
      class="self-start"
      icon-left="replay"
      size="sm-action"
      variant="ghost"
      :loading="replanMutation.isPending.value"
      :disabled="starting"
      @click="replanRun"
    >
      {{ t("alerts.incidents.v2.autoresolve.replan") }}
    </OButton>
    <p v-if="replanFailed" class="text-text-secondary text-xs" role="alert">
      {{ t("alerts.incidents.v2.autoresolve.decisionFailed") }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { useMutation } from "@tanstack/vue-query";
import { computed, ref } from "vue";
import { RouterLink } from "vue-router";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { AutoResolveRun } from "@/services/autoresolve";
import { replanAutoResolveRunMutation } from "@/services/autoresolve.queries";
import { useI18nTyped } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { formatIncidentElapsed } from "../useIncidentPoll";
import AutoResolveApproval from "./AutoResolveApproval.vue";
import { autoResolveRunRoute, recoveryReplan } from "./useIncidentAutoResolve";

const props = defineProps<{
  org: string;
  run: AutoResolveRun;
  resolved?: boolean;
  canReplan?: boolean;
  timezone: string;
  now: number;
  condition?: string;
  relapsedAt?: number;
  verifiedAt?: number;
  worse?: boolean;
  nameOf: (email: string) => string;
}>();
const emit = defineEmits<{ changed: [] }>();
const { t } = useI18nTyped();

const waiting = computed(() => props.run.state === "waiting_approval");
const waitingLabel = computed(() => {
  const deadline = props.run.approval_deadline_us;
  const minutes = deadline == null ? 0 : Math.ceil((deadline / 1_000 - props.now) / 60_000);
  return minutes > 0
    ? t("alerts.incidents.v2.autoresolve.approvalMinutes", { minutes })
    : t(
        deadline == null
          ? "alerts.incidents.v2.autoresolve.waiting"
          : "alerts.incidents.v2.autoresolve.approvalExpired",
      );
});
const replan = computed(() => recoveryReplan(props.run));
const replanMessage = computed(() => {
  const { relapsedAt, verifiedAt, worse, timezone } = props;
  if (relapsedAt !== undefined && verifiedAt !== undefined && verifiedAt <= relapsedAt) {
    return t("alerts.incidents.v2.autoresolve.relapseReplan", {
      time: respondTime(relapsedAt, timezone),
      elapsed: formatIncidentElapsed((relapsedAt - verifiedAt) / 1_000, t),
    });
  }
  if (worse) return t("alerts.incidents.v2.autoresolve.worseReplan");
  return replan.value?.note
    ? t("alerts.incidents.v2.autoresolve.replanningWithNote", { note: replan.value.note })
    : t("alerts.incidents.v2.autoresolve.replanningNotice");
});
const recoveryVerdict = computed(() => {
  if (props.relapsedAt !== undefined) return "relapsed";
  if (props.worse) return "worse";
  return props.run.platform_verdict;
});
const priorAgentCheck = computed(() => {
  const prior = replan.value;
  if (!prior?.agentVerdict) return;
  const verdict = t(`alerts.incidents.v2.autoresolve.verdict.${prior.agentVerdict}`);
  return prior.agentCheckedAt != null
    ? t("alerts.incidents.v2.autoresolve.agentCheckAt", {
        verdict,
        time: respondTime(prior.agentCheckedAt, props.timezone),
      })
    : t("alerts.incidents.v2.autoresolve.agentCheckValue", { verdict });
});

const replanMutation = useMutation(() => replanAutoResolveRunMutation(props.org));
const replanFailed = ref(false);
const starting = ref(false);
async function replanRun() {
  if (starting.value) return;
  starting.value = true;
  replanFailed.value = false;
  try {
    await replanMutation.mutateAsync({ id: props.run.id, body: { note: "" } });
    emit("changed");
  } catch {
    starting.value = false;
    replanFailed.value = true;
  }
}
</script>
