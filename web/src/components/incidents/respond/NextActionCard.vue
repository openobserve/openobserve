<template>
  <div data-test="incident-next-action" class="text-compact max-h-82.5 overflow-y-auto">
    <slot name="autoresolve" />
    <RespondCardState
      :loading="loading"
      :error="error"
      skeleton-class="h-82.5"
      @retry="emit('retry')"
    >
      <p
        v-if="!hasFact && !$slots.autoresolve"
        class="text-text-heading font-semibold"
        :class="nextCheck || options.length ? 'mb-2' : ''"
      >
        {{ t("alerts.incidents.v2.respond.next.empty") }}
      </p>
      <div
        v-if="!hasFact && nextCheck"
        class="border-border-subtle rounded-surface mb-2 flex flex-col gap-1.5 border p-2.5"
      >
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-text-secondary">{{ t("alerts.incidents.v2.respond.next.check") }}</span>
          <RespondAiBadge :label="t('alerts.incidents.v2.respond.next.ai')" />
        </div>
        <p>{{ nextCheck }}</p>
        <div v-if="nextCheckEvidence?.length" class="flex flex-wrap gap-1">
          <OButton
            v-for="item in nextCheckEvidence"
            :key="item.number"
            :as="item.href ? 'a' : 'button'"
            :href="item.href"
            variant="outline"
            size="icon-xs-sq"
            class="font-mono"
            :aria-label="t('alerts.incidents.rcaSummary.openEvidence', { number: item.number })"
            @click.prevent="emit('inspect-evidence', item.runId, item.number)"
          >
            {{ item.number }}
          </OButton>
        </div>
      </div>
      <div
        v-for="{ option, rollback } in observed"
        :key="option.key"
        class="bg-surface-subtle border-border-subtle rounded-surface mb-2 flex flex-wrap items-center gap-2 border p-2.5"
      >
        <span class="text-text-heading">
          {{
            t("alerts.incidents.record.observed", {
              service: rollback.target,
              time: respondTime(rollback.at, timezone),
            })
          }}
        </span>
        <OButton
          v-if="recordable && !rollback.restartCheck && applied?.key !== option.key"
          data-test="incident-observed-confirm"
          variant="outline"
          size="sm"
          :disabled="!!ownershipTarget || busy"
          :description-id="ownershipTarget"
          focusable-unavailable
          @click="emit('record', option, rollback.ref)"
        >
          {{ t("alerts.incidents.record.confirmObserved") }}
        </OButton>
      </div>
      <div v-if="rows.length" class="flex flex-col gap-2">
        <template v-for="row in rows" :key="row.key">
          <div
            v-if="row.kind === 'applied'"
            data-test="incident-applied-attempt"
            class="bg-surface-subtle border-border-subtle text-text-secondary rounded-surface flex flex-col gap-1 border p-2.5"
          >
            <p class="font-medium wrap-anywhere">{{ row.attempt.summary }}</p>
            <p v-if="row.attempt.at != null" class="text-xs">
              {{
                t("alerts.incidents.v2.respond.next.applied", {
                  time: respondTime(row.attempt.at, timezone),
                })
              }}
            </p>
          </div>
          <div
            v-else
            :data-test="`incident-next-option-${row.slot}`"
            class="bg-surface-subtle border-border-subtle rounded-surface flex flex-col gap-1.5 border p-2.5"
            :class="row.slot === 1 && row.option.tier !== 5 ? 'border-accent/60' : ''"
          >
            <div v-if="row.option.tier === 5" class="flex flex-wrap items-center gap-2">
              <span v-if="!hasFact && !nextCheck && row.slot === 1" class="text-text-secondary">{{
                t("alerts.incidents.v2.respond.next.check")
              }}</span>
              <RespondAiBadge :label="t('alerts.incidents.v2.respond.next.ai')" />
            </div>
            <div class="flex flex-wrap items-start gap-2" :class="{ 'flex-col': phone }">
              <span class="text-text-heading min-w-0 flex-1 font-semibold wrap-anywhere">
                {{ label(row.option.label) }}
              </span>
              <OBadge
                v-if="row.option.tier === 3"
                variant="default-soft"
                shape="pill"
                size="sm"
                class="self-start"
              >
                {{ t("alerts.incidents.v2.respond.next.runbook") }}
              </OBadge>
              <OTag
                v-else-if="row.option.change?.verdict === 'regressed' && !row.rollback"
                type="versionVerdict"
                value="regressed"
                shape="pill"
                size="sm"
                class="self-start"
              >
                {{ t("alerts.incidents.v2.respond.changes.verdict.regressed") }}
              </OTag>
            </div>
            <OBadge
              v-if="row.slot === 1 && row.option.reason"
              variant="default-soft"
              shape="rounded"
              size="sm"
              class="self-start"
            >
              {{ label(row.option.reason) }}
            </OBadge>
            <OBadge
              v-if="row.option.tier === 4 && onset !== undefined"
              variant="default-soft"
              shape="rounded"
              size="sm"
              class="self-start"
            >
              {{
                t("alerts.incidents.v2.respond.changes.after", {
                  time: respondTime(onset, timezone),
                })
              }}
            </OBadge>
            <div
              v-if="row.citations.length"
              class="text-text-secondary flex flex-wrap items-center gap-1 text-xs"
            >
              {{ t("alerts.incidents.v2.respond.next.citations") }}
              <OButton
                v-for="item in row.citations"
                :key="item.number"
                :as="item.href ? 'a' : 'button'"
                :href="item.href"
                variant="outline"
                size="icon-xs-sq"
                class="font-mono"
                :aria-label="t('alerts.incidents.rcaSummary.openEvidence', { number: item.number })"
                @click.prevent="emit('inspect-evidence', item.runId, item.number)"
              >
                {{ item.number }}
              </OButton>
              · {{ t("alerts.incidents.v2.respond.timeline.unconfirmed") }}
            </div>
            <p
              v-if="row.option.pastFix?.source_ref"
              class="text-text-secondary text-xs wrap-anywhere"
            >
              {{
                t("alerts.incidents.v2.respond.similar.targetRef", {
                  ref: row.option.pastFix.source_ref,
                })
              }}
            </p>
            <pre
              v-if="row.option.pastFix?.command"
              class="bg-surface-base border-border-subtle rounded-default border p-2 text-xs wrap-anywhere whitespace-pre-wrap"
            ><code>{{ row.option.pastFix.command }}</code></pre>
            <template v-if="row.rollback">
              <p class="text-text-secondary text-xs">
                {{
                  t("alerts.incidents.v2.respond.why.rollbackObserved", {
                    time: respondTime(row.rollback.at, timezone),
                  })
                }}
              </p>
            </template>
            <template v-else-if="applied?.key === row.option.key && applied.at != null">
              <p class="text-text-secondary text-xs">
                {{
                  t("alerts.incidents.v2.respond.next.applied", {
                    time: respondTime(applied.at, timezone),
                  })
                }}
              </p>
            </template>
            <template v-else>
              <template v-if="row.option.command">
                <p class="text-text-secondary text-xs">
                  {{ t("alerts.incidents.v2.respond.next.terminal") }}
                </p>
                <pre
                  class="bg-surface-base border-border-subtle rounded-default border p-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
                  >{{ row.option.command }}</pre>
              </template>
              <p v-if="row.source" class="text-text-secondary text-xs">{{ row.source }}</p>
              <div
                v-if="row.option.command || row.option.change || row.openHref || recordable"
                class="flex flex-wrap gap-2"
                :class="{ 'flex-col gap-3': phone }"
              >
                <OButton
                  v-if="row.option.command"
                  data-test="incident-next-copy"
                  :variant="
                    row.option.filled && !ownershipPrimary && !taskPressed ? 'primary' : 'outline'
                  "
                  :aria-label="t('alerts.incidents.v2.respond.next.copyLabel')"
                  :disabled="!canCopy(row.option.key, row.option.command)"
                  focusable-unavailable
                  icon-left="content-copy"
                  size="sm"
                  :class="{ 'min-h-11! w-full whitespace-normal': phone }"
                  @click="copy(row.option.key, row.option.command)"
                >
                  {{
                    t(
                      phone
                        ? "alerts.incidents.owner.copyCommand"
                        : "alerts.incidents.v2.respond.next.copy",
                    )
                  }}
                </OButton>
                <OButton
                  v-else-if="row.option.change || row.openHref"
                  :as="row.openHref ? 'a' : 'button'"
                  :href="row.openHref"
                  :target="row.openHref ? '_blank' : undefined"
                  :rel="row.openHref ? 'noopener noreferrer' : undefined"
                  :variant="
                    row.option.filled && !ownershipPrimary && !taskPressed ? 'primary' : 'outline'
                  "
                  icon-left="open-in-new"
                  size="sm"
                  :class="{ 'min-h-11! w-full whitespace-normal': phone }"
                  @click="openOption(row.option)"
                >
                  {{
                    t(openLabel[row.option.tier] ?? "alerts.incidents.v2.respond.next.openChange")
                  }}
                </OButton>
                <div
                  v-if="recordable"
                  :class="{
                    'border-border-subtle w-full border-t pt-3':
                      phone && (row.option.command || row.openHref || row.option.change),
                  }"
                >
                  <OButton
                    :data-test="`incident-record-btn-${row.slot}`"
                    :variant="
                      row.option.tier !== 5 && row.slot === 1 && taskPressed && !ownershipPrimary
                        ? 'primary'
                        : 'secondary'
                    "
                    size="sm"
                    icon-left="check"
                    :disabled="!!ownershipTarget || busy"
                    focusable-unavailable
                    :description-id="ownershipTarget"
                    :class="{ 'min-h-11! w-full whitespace-normal': phone }"
                    @click="emit('record', row.option)"
                  >
                    {{
                      t(
                        `alerts.incidents.record.action.${mitigationKind(row.option.mitigationKind)}`,
                      )
                    }}
                  </OButton>
                </div>
              </div>
              <p
                v-if="row.option.detail"
                class="text-text-secondary text-xs wrap-anywhere whitespace-pre-wrap"
              >
                {{ row.option.detail }}
              </p>
            </template>
            <div
              v-if="recordable && !row.rollback && applied?.key !== row.option.key"
              class="flex flex-wrap items-center justify-between gap-2"
            >
              <PageTeamAction
                v-if="row.team?.team_id"
                :key="row.team.team_id"
                :org="org"
                :incident-id="incidentId"
                :team-id="row.team.team_id"
                :team="row.team.team_name ?? row.team.team_id"
                :option-slot="row.slot"
                :timezone="timezone"
                :already-on-incident="row.team.on_incident"
                :claim-actors="row.claims.map((claim) => claim.actor)"
                :known-team-member="
                  teamResponders?.some(
                    (responder) =>
                      responder.team_id === row.team?.team_id &&
                      row.claims.some((claim) => claim.actor === responder.responder),
                  )
                "
                :events="events"
                @paged="emit('paged')"
              />
              <span v-if="row.claims[0]" class="text-accent text-xs">
                {{
                  t("alerts.incidents.record.claimed", {
                    name: nameOf(row.claims[0].actor),
                    time: respondTime(row.claims[0].at, timezone),
                  })
                }}
              </span>
              <OButton
                v-else
                :data-test="`incident-working-on-it-${row.slot}`"
                variant="ghost"
                size="xs"
                :disabled="busy"
                focusable-unavailable
                @click="emit('claim', row.option)"
              >
                {{ t("alerts.incidents.record.working") }}
              </OButton>
            </div>
          </div>
        </template>
      </div>
      <div
        v-if="recordable && !recordInHeader"
        class="mt-2 flex flex-wrap items-center gap-2 text-xs"
      >
        <span class="text-text-secondary">{{ t("alerts.incidents.owner.didSomethingElse") }}</span>
        <OButton
          variant="link"
          size="xs"
          :disabled="!!ownershipTarget || busy"
          focusable-unavailable
          :description-id="ownershipTarget"
          :class="{ 'min-h-11! w-full': phone }"
          data-test="incident-record-it"
          @click="emit('record-other')"
        >
          {{ t("alerts.incidents.owner.recordOther") }}
        </OButton>
      </div>
      <p v-if="actionError" role="alert" class="text-badge-error-soft-text mt-2">
        {{ actionError }}
      </p>
    </RespondCardState>
    <ODialog
      :open="!!opened"
      :title="raw(opened && changeTitle(opened))"
      @update:open="!$event && (opened = undefined)"
    >
      <div v-if="opened" class="text-compact grid gap-1">
        <p v-if="opened.summary">{{ opened.summary }}</p>
        <p class="text-text-secondary">
          {{ respondTime(opened.at_us, timezone, "yyyy-MM-dd HH:mm") }}
        </p>
        <p v-if="opened.from_ref && opened.ref">
          {{
            t("alerts.incidents.v2.respond.changes.refs", { from: opened.from_ref, to: opened.ref })
          }}
        </p>
      </div>
    </ODialog>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from "vue";
import { useRouter } from "vue-router";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type {
  ChangeRow,
  IncidentBrief,
  IncidentEvent,
  IncidentOwningTeam,
} from "@/services/incidents";
import { raw, useI18nTyped, type I18nKey } from "@/types/i18n";
import { changeRowKey, changeTitle, type NextActionOption } from "@/utils/incidents/nextActions";
import {
  activeFixClaims,
  appliedMitigationOption,
  mitigationKind,
  legacyObservedRolloutKey,
} from "@/utils/incidents/recordRecovery";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { formatRespondMessage } from "@/utils/incidents/respondRules";
import type { RespondLayout, RespondMessage } from "@/utils/incidents/respondRules.types";
import RespondAiBadge from "./RespondAiBadge.vue";
import RespondCardState from "./RespondCardState.vue";

const PageTeamAction = defineAsyncComponent(() => import("./PageTeamAction.vue"));

type EvidenceCitation = { number: number; runId: string; href?: string };

const props = defineProps<{
  org: string;
  incidentId: string;
  now: number;
  nameOf: (email: string) => string;
  events?: readonly IncidentEvent[];
  teams?: readonly IncidentOwningTeam[];
  teamResponders?: IncidentBrief["responders"];
  recordable?: boolean;
  recordInHeader?: boolean;
  actionError?: string;
  busy?: boolean;
  options: readonly NextActionOption[];
  changes?: readonly ChangeRow[];
  nextCheck?: string;
  nextCheckEvidence?: readonly EvidenceCitation[];
  optionCitations?: Record<string, readonly EvidenceCitation[]>;
  timezone: string;
  onset?: number;
  rollbacks?: RespondLayout["rollbackConfirmations"];
  canCopy: (key: string, command: string) => boolean;
  applied?: { key?: string; at?: number; summary: string };
  showAppliedAttempt?: boolean;
  phone?: boolean;
  ownershipTarget?: string;
  ownershipPrimary?: boolean;
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{
  retry: [];
  record: [option: NextActionOption, observedRef?: string];
  "record-other": [];
  claim: [option: NextActionOption];
  paged: [];
  "inspect-evidence": [runId: string, number: number];
}>();
const { t } = useI18nTyped();
const router = useRouter();
const openLabel: Partial<Record<NextActionOption["tier"], I18nKey>> = {
  2: "alerts.incidents.v2.respond.next.openPastIncident",
  3: "alerts.incidents.v2.respond.next.openRunbook",
};
const displayedOptions = computed(() =>
  props.options.flatMap((option, index) => {
    if (props.showAppliedAttempt && (index === 1 || option.key === props.applied?.key)) {
      return [];
    }
    const legacy = option.rollbackTarget && legacyObservedRolloutKey(option.rollbackTarget);
    const legacyRecordKey =
      legacy && appliedMitigationOption(props.options, legacy) === option ? legacy : undefined;
    return [
      {
        option,
        slot: index + 1,
        team:
          option.tier !== 5
            ? props.teams?.find((row) => row.service === option.service)
            : undefined,
        claims: activeFixClaims(props.events ?? [], option, props.now * 1_000, legacyRecordKey),
        rollback: props.rollbacks?.find((item) => item.optionKey === option.key),
        source: optionSource(option),
        openHref: option.pastIncidentId
          ? router.resolve({
              name: "incidentDetail",
              params: { id: option.pastIncidentId },
              query: { org_identifier: props.org },
            }).href
          : option.href,
        citations: props.optionCitations?.[option.key] ?? [],
      },
    ];
  }),
);
const rows = computed(() => {
  const options = displayedOptions.value.map((row) => ({
    ...row,
    kind: "option" as const,
    key: row.option.key,
  }));
  if (!props.showAppliedAttempt || !props.applied) return options;
  return [
    ...options.slice(0, 1),
    { kind: "applied" as const, key: "applied-attempt", attempt: props.applied },
    ...options.slice(1),
  ];
});
const observed = computed(() =>
  displayedOptions.value.flatMap(({ option, rollback }) =>
    rollback ? [{ option, rollback }] : [],
  ),
);
const hasFact = computed(() => props.options.some((option) => option.tier !== 5));
const label = (message: RespondMessage) => formatRespondMessage(t, message, props.timezone);
const opened = ref<ChangeRow>();
const taskPressed = ref(false);

function openOption(option: NextActionOption) {
  if (option.filled) taskPressed.value = true;
  if (!option.href) opened.value = option.change;
}

function optionSource(option: NextActionOption) {
  if (option.source) return label(option.source);
  const integration = option.change?.integration_name;
  const change = option.change
    ? props.changes?.find((row) => changeRowKey(row) === option.key)
    : undefined;
  const creator = change?.integration_created_by;
  if (integration) {
    return creator
      ? t("alerts.incidents.v2.respond.next.originWithCreator", { integration, creator })
      : t("alerts.incidents.v2.respond.next.origin", { integration });
  }
  if (creator) return t("alerts.incidents.v2.respond.changes.createdBy", { name: creator });
  return option.change?.source === "detected"
    ? t("alerts.incidents.v2.respond.next.marker")
    : undefined;
}

async function copy(key: string, command?: string) {
  if (!command || !props.canCopy(key, command)) return;
  try {
    await navigator.clipboard.writeText(command);
    if (props.options[0]?.key === key) taskPressed.value = true;
    toast({ message: t("alerts.incidents.v2.respond.next.copied"), variant: "success" });
  } catch {
    toast({ message: t("alerts.incidents.v2.respond.next.copyFailed"), variant: "error" });
  }
}
</script>
