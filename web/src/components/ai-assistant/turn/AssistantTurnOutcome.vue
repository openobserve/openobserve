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
  <OText
    v-if="readonly"
    variant="meta"
    as="p"
    data-test="assistant-turn-outcome"
    :data-kind="kind"
    :data-code="code"
    data-readonly=""
  >
    {{ readonlyLine }}
  </OText>
  <div
    v-else-if="plainLine"
    class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-1 text-xs leading-5"
    data-test="assistant-turn-outcome"
    :data-kind="kind"
  >
    <span :id="titleId" class="min-w-0 break-words" data-test="assistant-turn-outcome-title">
      {{ title }}
    </span>
    <AssistantIconButton
      v-if="rerunIcon"
      :label="actionLabel"
      :icon="assistantGlyph.regenerate"
      :disabled="unavailable"
      :disabled-reason="unavailableReason"
      :aria-describedby="disabledReason ? undefined : titleId"
      data-test="assistant-turn-outcome-action"
      @click="emit('action', action!)"
    />
    <template v-else-if="action">
      <span aria-hidden="true">·</span>
      <OButton
        variant="ghost-primary"
        size="chip"
        :disabled="unavailable"
        :focusable-unavailable="unavailable"
        :class="ACTION_CLASS"
        :aria-describedby="disabledReason ? undefined : titleId"
        data-test="assistant-turn-outcome-action"
        @click="emit('action', action)"
      >
        {{ actionLabel }}
        <template v-if="disabledReason" #unavailable-reason>{{ disabledReason }}</template>
        <OTooltip v-if="disabledReason" :content="disabledReason" />
      </OButton>
    </template>
    <span
      v-for="line in lines"
      :key="line"
      class="w-full min-w-0 break-words"
      data-test="assistant-turn-outcome-body"
    >
      {{ line }}
    </span>
  </div>
  <div
    v-else-if="errorRow"
    :class="[
      'rounded-surface @container flex min-w-0 flex-col gap-1 p-3',
      kind === 'refused' ? 'bg-status-warning-bg' : 'bg-status-error-bg',
    ]"
    data-test="assistant-turn-outcome"
    :data-kind="kind"
    :data-code="code"
  >
    <!-- The one action ends the title row and comes before the meta row in reading and tab order -->
    <AssistantErrorRow
      :tone="kind === 'refused' ? 'refused' : 'failed'"
      data-test="assistant-turn-outcome-row"
    >
      <span
        :id="titleId"
        :class="[
          'block min-w-0 font-semibold break-words',
          kind === 'refused' ? 'text-assistant-refused-text' : 'text-status-error-text',
        ]"
        data-test="assistant-turn-outcome-title"
      >
        {{ title }}
      </span>
      <span
        v-for="line in lines"
        :key="line"
        class="block min-w-0 text-xs break-words"
        data-test="assistant-turn-outcome-body"
      >
        {{ line }}
      </span>
      <span
        v-if="popupBlocked"
        class="block min-w-0 text-xs break-words"
        data-test="assistant-turn-outcome-popup-blocked"
      >
        {{ t("assistant.client.popupBlocked") }}
        <OButton
          variant="ghost-primary"
          size="xs"
          class="max-md:min-h-11 pointer-coarse:min-h-11"
          data-test="assistant-turn-outcome-open-here"
          @click="emit('open-here')"
        >
          {{ t("assistant.outcome.openHere") }}
        </OButton>
      </span>
      <template v-if="action || detailsOnRow" #actions>
        <AssistantErrorDetails
          v-if="detailsOnRow"
          variant="popover"
          :error="error!"
          :at="at ?? now()"
          :is-admin="role === 'admin'"
        />
        <AssistantAskAdminPopover
          v-if="action === 'ask_admin'"
          :kind="askKind"
          :org="org"
          :payer="creditCopy?.payer"
          :agent="askKind === 'agent_access' ? String(refusedAgentName) : undefined"
        >
          <template #trigger>
            <OButton
              variant="ghost-primary"
              size="xs"
              :class="ROW_ACTION_CLASS"
              :aria-describedby="titleId"
              data-test="assistant-turn-outcome-action"
              @click="emit('action', 'ask_admin')"
            >
              {{ actionLabel }}
            </OButton>
          </template>
        </AssistantAskAdminPopover>
        <OButton
          v-else-if="action && newTabHref"
          variant="ghost-primary"
          size="xs"
          as="a"
          :href="newTabHref"
          target="_blank"
          rel="noopener noreferrer"
          :class="ROW_ACTION_CLASS"
          :aria-describedby="titleId"
          data-test="assistant-turn-outcome-action"
          :data-settings="settingsHref ? '' : undefined"
        >
          {{ actionLabel }}
          <span class="sr-only">{{ t("assistant.docs.opensInNewTab") }}</span>
          <template #icon-right><OIcon :name="newTabIcon" size="xs" /></template>
        </OButton>
        <AssistantIconButton
          v-else-if="rerunIcon"
          :label="actionLabel"
          :icon="assistantGlyph.regenerate"
          :disabled="unavailable"
          :disabled-reason="unavailableReason"
          :aria-describedby="disabledReason ? undefined : titleId"
          data-test="assistant-turn-outcome-action"
          @click="emit('action', action!)"
        />
        <OButton
          v-else-if="action"
          variant="ghost-primary"
          size="xs"
          :disabled="unavailable"
          :focusable-unavailable="unavailable"
          :class="ROW_ACTION_CLASS"
          :aria-describedby="disabledReason ? undefined : titleId"
          data-test="assistant-turn-outcome-action"
          @click="emit('action', action)"
        >
          {{ actionLabel }}
          <template v-if="disabledReason" #unavailable-reason>{{ disabledReason }}</template>
          <OTooltip v-if="disabledReason" :content="disabledReason" />
        </OButton>
      </template>
    </AssistantErrorRow>
    <div
      v-if="hint || manualShown || agentFallback || (detailsShown && !detailsOnRow)"
      class="text-text-secondary flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 ps-6 text-xs"
      data-test="assistant-turn-outcome-meta"
    >
      <span v-if="hint" class="min-w-0 break-words" data-test="assistant-turn-outcome-hint">
        {{ hint }}
      </span>
      <OButton
        v-if="manualShown"
        variant="ghost-primary"
        size="xs"
        class="max-md:min-h-11 pointer-coarse:min-h-11"
        data-test="assistant-turn-outcome-manual"
        @click="emit('manual', manualRoute!)"
      >
        {{ manualLabel }}
      </OButton>
      <OButton
        v-if="agentFallback"
        variant="ghost-primary"
        size="xs"
        class="max-md:min-h-11 pointer-coarse:min-h-11"
        data-test="assistant-turn-outcome-agent-fallback"
        @click="useAgentFallback"
      >
        {{ agentFallback.label }}
      </OButton>
      <AssistantErrorDetails
        v-if="detailsShown && !detailsOnRow"
        variant="popover"
        :error="error!"
        :at="at ?? now()"
        :is-admin="role === 'admin'"
      />
    </div>
  </div>
  <OBanner
    v-else
    :variant="look.variant"
    :icon="look.icon"
    dense
    role="presentation"
    data-test="assistant-turn-outcome"
    :data-kind="kind"
  >
    <div class="@container min-w-0">
      <div :class="['flex min-w-0 items-start gap-x-3 gap-y-1.5', '@max-[28rem]:flex-col']">
        <p
          :id="titleId"
          class="min-w-0 flex-1 break-words"
          data-test="assistant-turn-outcome-title"
        >
          {{ title }}
        </p>
        <div v-if="action" class="flex shrink-0 @max-[28rem]:w-full">
          <OButton
            variant="outline"
            size="xs"
            :class="ACTION_CLASS"
            :aria-describedby="titleId"
            data-test="assistant-turn-outcome-action"
            @click="emit('action', action)"
          >
            {{ actionLabel }}
          </OButton>
        </div>
        <AssistantErrorDetails
          v-else-if="kind === 'doneNotSaved' && error"
          variant="popover"
          :error="error"
          :at="at ?? now()"
          :is-admin="role === 'admin'"
        />
      </div>
    </div>
  </OBanner>
</template>

<script lang="ts">
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import type { AskAdminKind } from "@/components/ai-assistant/gate/AssistantAskAdminPopover.vue";
import type { AssistantError, AssistantErrorAction, QueryRef } from "@/composables/assistant/pure";
import type { CreditRefusalContext } from "@/composables/assistant";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";

export type OutcomeKind =
  "failed" | "refused" | "stopped" | "doneNotSaved" | "expired" | "restored" | "cancelledElsewhere";

/** What an outcome's one button asks the host to do. */
export type OutcomeAction = AssistantErrorAction | "continue" | "copy_request";

export interface AssistantTurnOutcomeProps {
  kind: OutcomeKind;
  error?: AssistantError;
  steps?: number;
  role: "admin" | "member";
  /** The non-AI path: the turn's last query, opened through the explorer applier. */
  manualRoute?: QueryRef;
  readonly?: boolean;
  retrySnapshotAvailable: boolean;
  /** When the turn ended, for Details. */
  at?: number;
  /** Answer text is visible above, so "Findings so far are kept above." is true; steps render only from WP-08. */
  partial?: boolean;
  /** A stop another tab or login made; it reads as a stop, worded for either. */
  elsewhere?: boolean;
  cancelUnconfirmed?: boolean;
  /** The values titles name: the org of `credits_exhausted`, the elapsed of `stream_dropped`. */
  org?: string;
  /** The chat this outcome belongs to; its cross-tab lock disables the actions that start a turn. */
  sid?: string;
  elapsedMs?: number;
  online?: boolean;
  /** Server mode: Retry save can apply (`80` §1.3). */
  persistence?: boolean;
  /** `session_expired` after the new-tab sign-in re-probed: the action becomes Retry (`80` §2.3). */
  signedIn?: boolean;
  /** The Sign in tab was blocked; the block offers Open here (`80` §1.7). */
  popupBlocked?: boolean;
  /** The overage and usage reads a 402 is worded by; absent off Cloud. */
  credits?: CreditRefusalContext;
  now?: () => number;
}

export interface AssistantTurnOutcomeEmits {
  (e: "action", action: OutcomeAction): void;
  (e: "open-here"): void;
  /** "Open in Logs instead": the host opens it through the explorer applier. */
  (e: "manual", query: QueryRef): void;
  /** A `retry_after` countdown reached zero; the host's region says it once (`80` §2.4). */
  (e: "retry-ready"): void;
}

/** The codes whose block offers the explorer as the way forward without the assistant. */
const MANUAL_ROUTE_CODES: ReadonlySet<string> = new Set([
  "credits_exhausted",
  "subscription_required",
  "agent_unavailable",
  "provider_error",
  "stream_dropped",
  "stream_oversized",
]);

/** Above this the countdown says "Try again later" instead of counting (`80` §2.4). */
export const COUNTDOWN_MAX_MS = 600_000;

const LOOKS: Record<OutcomeKind, { variant: "info" | "error-soft" | "default"; icon: IconName }> = {
  failed: { variant: "error-soft", icon: assistantGlyph.failed },
  refused: { variant: "info", icon: assistantGlyph.refused },
  stopped: { variant: "default", icon: assistantGlyph.stopped },
  doneNotSaved: { variant: "default", icon: assistantGlyph.notSaved },
  expired: { variant: "default", icon: assistantGlyph.expired },
  restored: { variant: "default", icon: assistantGlyph.restored },
  cancelledElsewhere: { variant: "default", icon: assistantGlyph.elsewhere },
};

// Bodies that claim findings exist are said only when they do (`80` §1.3).
const FINDINGS_BODIES: ReadonlySet<string> = new Set(["agent_unavailable", "stream_dropped"]);

// Bodies that only say "Nothing was changed."; after an applied change the Ask again line replaces them (D7 §3.2).
const NO_CHANGE_BODIES: ReadonlySet<string> = new Set(["provider_error", "stream_oversized"]);

// Full width under a 28 rem container, 2.75 rem tall on phones (D7 §3.1).
const ACTION_CLASS = "max-md:min-h-11 pointer-coarse:min-h-11 @max-[28rem]:w-full";

const ROW_ACTION_CLASS = "max-md:min-h-11 pointer-coarse:min-h-11";

const ROLE_SPLIT_KINDS: Record<string, AskAdminKind> = {
  permission_denied: "access",
  credits_exhausted: "credits",
  subscription_required: "credits",
  consent_still_required: "consent",
  not_enabled: "enable",
  off_for_org: "enable",
  permission_denied_tool: "tool_policy",
  data_level_blocked: "tool_policy",
  agent_disabled: "agent_access",
  agent_not_permitted: "agent_access",
};

const AGENT_REFUSALS: ReadonlySet<string> = new Set([
  "agent_disabled",
  "agent_not_permitted",
  "agent_unreachable",
]);

// `80` §1.3 words these two "Try again"; every other Retry keeps the one shared word.
const TRY_AGAIN_CODES: ReadonlySet<string> = new Set(["agent_unreachable", "handoff_failed"]);

const RETRYING: ReadonlySet<OutcomeAction> = new Set(["retry", "ask_again"]);

const STARTS_TURN: ReadonlySet<OutcomeAction> = new Set([
  "retry",
  "ask_again",
  "continue",
  "edit_resend",
]);

// Billing opens in a new tab so the open thread is never left.
const BILLING_ACTIONS: ReadonlySet<OutcomeAction> = new Set(["manage_usage", "view_plans"]);

/** The Settings › Assistant tab a settings action opens, per code; it opens in a new tab like billing. */
export const SETTINGS_TABS: Readonly<Record<string, string>> = {
  not_enabled: "access",
  off_for_org: "access",
  permission_denied_tool: "permissions",
  data_level_blocked: "data",
  agent_disabled: "access",
};

// A code the client does not know is labelled by its action, never by the unknown code's Retry.
const ACTION_LABEL_KEYS: Partial<Record<OutcomeAction, I18nKey>> = {
  sign_in: "assistant.outcome.actions.signIn",
  ask_admin: "assistant.outcome.actions.askAdmin",
  open_iam_roles: "assistant.outcome.actions.openIamRoles",
  manage_usage: "assistant.outcome.actions.managePaidUsage",
  view_plans: "assistant.outcome.actions.viewPlans",
  copy_request: "assistant.error.credits_exhausted.actionCopy",
  stop_it: "assistant.outcome.actions.stopIt",
  reload_chat: "assistant.outcome.actions.reloadChat",
  send_again: "assistant.outcome.actions.sendAgain",
  open_settings: "assistant.outcome.actions.openSettings",
  change_level: "assistant.outcome.actions.changeLevel",
};

// A bare HTTP reason phrase says no more than the status, so it is not a cause.
const REASON_PHRASES: ReadonlySet<string> = new Set([
  "bad gateway",
  "bad request",
  "gateway timeout",
  "internal server error",
  "service unavailable",
]);
const CAUSE_MAX = 200;

let outcomeSeq = 0;

/** The visible label of an outcome's action; role-split codes word it per role (`80` §1.3). */
export function outcomeActionLabel(
  action: OutcomeAction,
  code: string,
  role: "admin" | "member",
  t: TranslateFn,
  te: (key: string) => boolean,
): I18nText {
  if (action === "continue") return t("assistant.turn.continue");
  if (action === "retry_save") return t("assistant.turn.retrySave");
  if (action === "ask_again") return t("assistant.outcome.askAgain");
  if (action === "edit_resend") return t("assistant.outcome.editResend");
  if (action === "retry" && !TRY_AGAIN_CODES.has(code)) return t("assistant.outcome.retry");
  const split = `assistant.error.${code}.action${role === "admin" ? "Admin" : "Member"}`;
  if (code !== "unknown" && te(split)) return t(split);
  const own = `assistant.error.${code}.action`;
  if (code !== "unknown" && te(own)) return t(own);
  return t(ACTION_LABEL_KEYS[action] ?? "assistant.outcome.retry");
}

/** The server's own first line for an error the client has no copy for; `null` when it adds nothing. */
export function unknownCauseOf(error: AssistantError | undefined): string | null {
  if (error?.code !== "unknown") return null;
  // Only a 4xx names something the user can change; a 5xx line is internal and stays in Details.
  const status = error.httpStatus ?? 0;
  if (status < 400 || status >= 500) return null;
  const line = (error.serverMessage ?? "").trim().split("\n")[0].trim();
  if (!line || REASON_PHRASES.has(line.toLowerCase())) return null;
  return line.length > CAUSE_MAX ? `${line.slice(0, CAUSE_MAX - 1)}…` : line;
}

/** The one action of a block, before the role and the device are applied. */
export function outcomeActionOf(
  kind: OutcomeKind,
  error: AssistantError | undefined,
  opts: { role: "admin" | "member"; persistence: boolean; signedIn: boolean; gated?: boolean },
): OutcomeAction | null {
  if (kind === "stopped") return "continue";
  if (kind === "doneNotSaved")
    return opts.persistence && error?.action !== "none" ? "retry_save" : null;
  if (kind === "expired") return opts.gated ? null : "ask_again";
  if (kind === "restored" || kind === "cancelledElsewhere" || !error) return null;
  // The unsent text is back in the composer, so Send is the retry.
  if (kind === "refused" && error.code === "agent_unreachable") return null;
  if (error.code === "session_expired" && opts.signedIn) return "retry";
  if (error.action === "none" || error.action === "send_again") return null;
  if (ROLE_SPLIT_KINDS[error.code] && opts.role === "member") return "ask_admin";
  return error.action;
}
</script>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject, onBeforeUnmount, ref, watch } from "vue";
import { useRouter } from "vue-router";

import { assistantApprovalsHostKey } from "@/components/ai-assistant/approvals/approvals.types";
import AssistantErrorDetails from "@/components/ai-assistant/common/AssistantErrorDetails.vue";
import AssistantErrorRow from "@/components/ai-assistant/common/AssistantErrorRow.vue";
import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { billingHrefOf } from "@/components/ai-assistant/credits/AssistantCreditManage.vue";
import { explorerLabel } from "@/components/ai-assistant/evidence/evidenceText";
import {
  DEFAULT_AGENT,
  agentIdOf,
  agentName,
  agentStore,
  errorTitle,
  failedAfterChange,
  turnLockKey,
  useAssistantName,
  useTurnLock,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { explorerOf } from "@/utils/assistant/explorerRoutes";
import { formatOrgDay } from "@/utils/formatters";

import { creditsRefusal } from "./creditsRefusal";

// The request flow reads the org's members, so it loads only when a block offers Ask an admin.
const AssistantAskAdminPopover = defineAsyncComponent(
  () => import("@/components/ai-assistant/gate/AssistantAskAdminPopover.vue"),
);

const props = withDefaults(defineProps<AssistantTurnOutcomeProps>(), {
  error: undefined,
  steps: 0,
  manualRoute: undefined,
  readonly: false,
  at: undefined,
  partial: false,
  elsewhere: false,
  cancelUnconfirmed: false,
  org: "",
  elapsedMs: undefined,
  online: true,
  persistence: false,
  signedIn: false,
  popupBlocked: false,
  credits: undefined,
  now: undefined,
});

const emit = defineEmits<AssistantTurnOutcomeEmits>();

const { t, te } = useI18nTyped();
const { product } = useAssistantName();
outcomeSeq += 1;
const titleId = `assistant-turn-outcome-${outcomeSeq}`;
const now = () => (props.now ?? Date.now)();

const code = computed(() => props.error?.code);
const router = useRouter();

const creditCopy = computed(() =>
  props.kind === "refused" || props.kind === "failed"
    ? creditsRefusal(code.value, props.role, props.org, props.credits ?? {}, formatOrgDay)
    : null,
);
const creditParams = computed(() => {
  const params = creditCopy.value?.params;
  return params
    ? { org: raw(params.org), payer: raw(params.payer ?? ""), date: raw(params.date ?? "") }
    : {};
});

const manualShown = computed(
  () =>
    !props.readonly &&
    !connectionLost.value &&
    !!props.manualRoute &&
    !!props.manualRoute.text &&
    MANUAL_ROUTE_CODES.has(code.value ?? ""),
);

const manualLabel = computed(() => {
  const explorer = props.manualRoute ? explorerOf(props.manualRoute) : "logs";
  return t("assistant.outcome.manualRoute", { explorer: explorerLabel(explorer, t) });
});
const look = computed(() => LOOKS[props.kind]);
const errorRow = computed(() => props.kind === "failed" || props.kind === "refused");
// A refusal's Details joins the meta row so its row ends with the one way forward.
const detailsOnRow = computed(() => detailsShown.value && props.kind === "failed");
// Stopped and expired are facts about the turn, not faults, so they read as a line of the answer.
const plainLine = computed(() => props.kind === "stopped" || props.kind === "expired");
const connectionLost = computed(
  () => props.kind === "failed" && code.value === "stream_dropped" && props.partial,
);
const refusedAgentName = computed(() =>
  agentName(agentIdOf(props.error?.agent) ?? DEFAULT_AGENT, t),
);
// A failed hand-off's pick only sets the next Send; a refusal's pick also sends what bounced (`80` §1.3).
const agentFallback = computed(() => {
  const error = props.error;
  if (props.readonly || !props.sid || !error) return null;
  if (error.code === "handoff_failed" && agentIdOf(error.handoffFrom)) {
    const agent = agentIdOf(error.handoffFrom)!;
    return { agent, label: t("assistant.outcome.keepGoingWith", { agent: agentName(agent, t) }) };
  }
  if (!AGENT_REFUSALS.has(error.code) || agentIdOf(error.agent) === DEFAULT_AGENT) return null;
  const agent = DEFAULT_AGENT;
  return { agent, label: t("assistant.outcome.useAgentInstead", { agent: agentName(agent, t) }) };
});
const askKind = computed<AskAdminKind>(() => ROLE_SPLIT_KINDS[code.value ?? ""] ?? "access");

const title = computed<I18nText>(() => {
  switch (props.kind) {
    case "stopped":
      if (props.elsewhere) return t("assistant.turn.stoppedElsewhere");
      return props.steps > 0
        ? t("assistant.turn.stoppedAfter", { n: props.steps }, props.steps)
        : t("assistant.turn.stoppedIncomplete");
    case "doneNotSaved":
      return t("assistant.turn.notSaved");
    case "restored":
      return t("assistant.turn.restored");
    case "cancelledElsewhere":
      return t("assistant.error.cancelled_elsewhere.title");
    case "expired":
      return t("assistant.approval.record.expired");
    default: {
      if (!props.error) return t("assistant.error.unknown.title");
      if (connectionLost.value) return t("assistant.turn.connectionLost");
      if (props.kind === "refused" && code.value === "agent_unreachable")
        return t("assistant.error.agent_unreachable.title", { agent: refusedAgentName.value });
      if (creditCopy.value) return t(creditCopy.value.titleKey, creditParams.value);
      const copy = { t, org: props.org, product, elapsedMs: props.elapsedMs ?? 0 };
      const { key, params } = errorTitle(props.error, copy);
      return t(key, params);
    }
  }
});

const lines = computed<I18nText[]>(() => {
  const out: I18nText[] = [];
  const error = props.error;
  if (props.kind === "stopped" && props.cancelUnconfirmed)
    out.push(t("assistant.turn.cancelUnconfirmed"));
  if (!error || (props.kind !== "failed" && props.kind !== "refused")) return out;
  if (connectionLost.value) return out;
  if (creditCopy.value) return [...out, t(creditCopy.value.bodyKey, creditParams.value)];
  const bodyKey = `assistant.error.${error.code}.body`;
  const claimsFindings = FINDINGS_BODIES.has(error.code);
  const claimsNoChange = NO_CHANGE_BODIES.has(error.code) && failedAfterChange(error);
  if (te(bodyKey) && (!claimsFindings || props.partial) && !claimsNoChange) out.push(t(bodyKey));
  const cause = unknownCauseOf(error);
  if (cause) out.push(raw(cause));
  else if (error.code === "unknown" && error.httpStatus)
    out.push(t("assistant.error.unknown.status", { status: error.httpStatus }));
  const partialKey = `assistant.error.${error.code}.bodyPartial`;
  if (props.partial && te(partialKey)) out.push(t(partialKey));
  if (action.value === "ask_again" || failedAfterChange(error))
    out.push(t("assistant.turn.retryNote"));
  return out;
});

const readonlyLine = computed<I18nText>(() =>
  props.kind === "failed"
    ? t("assistant.outcome.readonlyFailed", { title: title.value })
    : title.value,
);

const approvalsHost = inject(assistantApprovalsHostKey, null);
const action = computed<OutcomeAction | null>(
  () =>
    creditCopy.value?.action ??
    outcomeActionOf(props.kind, props.error, {
      role: props.role,
      persistence: props.persistence,
      signedIn: props.signedIn,
      gated: approvalsHost?.gated?.() === true,
    }),
);
const billingHref = computed(() =>
  action.value && BILLING_ACTIONS.has(action.value) ? billingHrefOf(router, props.org) : null,
);
const settingsHref = computed(() => {
  const tab = SETTINGS_TABS[code.value ?? ""];
  if (!tab || (action.value !== "open_settings" && action.value !== "change_level")) return null;
  const target = {
    name: "assistantSettings",
    params: { tab },
    query: { org_identifier: props.org },
  };
  return router?.hasRoute("assistantSettings") ? router.resolve(target).href : null;
});
const newTabHref = computed(() => billingHref.value ?? settingsHref.value);
const newTabIcon = assistantGlyph.newTab;

// Retry after `retry_after` counts down once a second; the count is never announced (`80` §2.4).
const deadline = ref<number | null>(null);
const tick = ref(0);
let timer: ReturnType<typeof setInterval> | null = null;

const remainingMs = computed(() => {
  void tick.value;
  return deadline.value === null ? 0 : Math.max(0, deadline.value - now());
});

const countingDown = computed(() => RETRYING.has(action.value ?? "none") && remainingMs.value > 0);

const actionLabel = computed<I18nText>(() => {
  const value = action.value;
  if (!value) return t("assistant.error.unknown.action");
  // A 402's per-code labels name only its default action; the split may pick another.
  if (creditCopy.value) return t(ACTION_LABEL_KEYS[value] ?? "assistant.outcome.retry");
  if (countingDown.value) {
    if (remainingMs.value > COUNTDOWN_MAX_MS) return t("assistant.outcome.tryLater");
    return t("assistant.outcome.retryIn", { s: Math.ceil(remainingMs.value / 1000) });
  }
  return outcomeActionLabel(value, code.value ?? "unknown", props.role, t, te);
});

// A signed-out tab, or another tab holding this chat's approval, may not start a turn from here.
const turnLock = useTurnLock(() => props.sid ?? null);

const disabledReason = computed<I18nText | null>(() => {
  if (turnLock.value && STARTS_TURN.has(action.value ?? "none"))
    return t(turnLockKey(turnLock.value));
  if (!RETRYING.has(action.value ?? "none")) return null;
  if (!props.online) return t("assistant.outcome.retryOffline");
  if (!props.retrySnapshotAvailable) return t("assistant.outcome.noSnapshot");
  return null;
});

// While counting down the label itself says why, so the button needs no separate reason.
const unavailable = computed(() => !!disabledReason.value || countingDown.value);

// A re-run is an icon, so a countdown that the label would have shown moves into its tooltip.
const rerunIcon = computed(() => RETRYING.has(action.value ?? "none"));
const unavailableReason = computed(
  () => disabledReason.value ?? (countingDown.value ? actionLabel.value : undefined),
);

const detailsShown = computed(
  () =>
    !!props.error &&
    !connectionLost.value &&
    (props.kind === "failed" || props.kind === "refused" || props.cancelUnconfirmed),
);

// One optional meta-row sentence per code; a 402 words its own lines, so it carries none.
const hint = computed<I18nText | null>(() => {
  const key = `assistant.error.${code.value}.hint`;
  if (!code.value || creditCopy.value || (props.kind !== "failed" && props.kind !== "refused"))
    return null;
  return te(key) ? t(key) : null;
});

function useAgentFallback(): void {
  const fallback = agentFallback.value;
  const store = agentStore();
  if (!fallback || !props.sid || !store) return;
  store.pickAgent(props.sid, fallback.agent, "fallback");
  // Retry resends the refused turn's own snapshot, not whatever the composer holds by now.
  if (props.kind === "refused") void store.retry(props.sid);
}

function stopTimer(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

// The deadline follows `at`, which a host may learn after mount (the refusal's end time on the session).
watch(
  [() => props.error?.retryAfterMs, () => props.at],
  ([ms]) => {
    stopTimer();
    deadline.value = ms ? (props.at ?? now()) + ms : null;
    if (!deadline.value || deadline.value <= now()) return;
    timer = setInterval(() => {
      tick.value += 1;
      if (remainingMs.value > 0) return;
      stopTimer();
      emit("retry-ready");
    }, 1_000);
  },
  { immediate: true },
);

onBeforeUnmount(stopTimer);
</script>
