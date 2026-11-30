<template>
  <div data-test="incident-next-action" class="text-compact max-h-82.5 overflow-y-auto">
    <RespondCardState
      :loading="loading"
      :error="error"
      skeleton-class="h-82.5"
      @retry="emit('retry')"
    >
      <p
        v-if="!hasFact"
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
        <OButton
          v-if="nextCheckUrl"
          as="a"
          :href="nextCheckUrl.href"
          icon-left="open-in-new"
          variant="outline"
          size="sm"
          class="self-start"
        >
          {{ nextCheckUrl.label }}
        </OButton>
      </div>
      <ol v-if="options.length" class="flex flex-col gap-2">
        <li
          v-for="({ option, rollback, source }, index) in displayedOptions"
          :key="option.key"
          :data-test="`incident-next-option-${index + 1}`"
          class="bg-surface-subtle border-border-subtle rounded-surface flex flex-col gap-1.5 border p-2.5"
          :class="index === 0 && option.tier !== 5 ? 'border-accent/60' : ''"
        >
          <div v-if="option.tier === 5" class="flex flex-wrap items-center gap-2">
            <span v-if="!hasFact && !nextCheck && index === 0" class="text-text-secondary">{{
              t("alerts.incidents.v2.respond.next.check")
            }}</span>
            <RespondAiBadge :label="t('alerts.incidents.v2.respond.next.ai')" />
          </div>
          <div class="flex flex-wrap items-start gap-2" :class="{ 'flex-col': phone }">
            <span class="text-text-heading min-w-0 flex-1 font-semibold wrap-anywhere">
              {{ label(option.label) }}
            </span>
            <OBadge
              v-if="option.tier === 3"
              variant="default-soft"
              shape="pill"
              size="sm"
              class="self-start"
            >
              {{ t("alerts.incidents.v2.respond.next.runbook") }}
            </OBadge>
            <OTag
              v-else-if="option.change?.verdict === 'regressed' && !rollback"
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
            v-if="index === 0 && option.reason"
            variant="default-soft"
            shape="rounded"
            size="sm"
            class="self-start"
          >
            {{ label(option.reason) }}
          </OBadge>
          <OBadge
            v-if="option.tier === 4 && onset !== undefined"
            variant="default-soft"
            shape="rounded"
            size="sm"
            class="self-start"
          >
            {{
              t("alerts.incidents.v2.respond.changes.after", { time: respondTime(onset, timezone) })
            }}
          </OBadge>
          <template v-if="rollback">
            <p class="text-text-secondary text-xs">
              {{
                t("alerts.incidents.v2.respond.why.rollbackObserved", {
                  time: respondTime(rollback.at, timezone),
                })
              }}
            </p>
          </template>
          <template v-else-if="applied?.key === option.key">
            <p class="text-text-secondary text-xs">
              {{
                t("alerts.incidents.v2.respond.next.applied", {
                  time: respondTime(applied.at, timezone),
                })
              }}
            </p>
          </template>
          <template v-else>
            <template v-if="option.command">
              <p class="text-text-secondary text-xs">
                {{ t("alerts.incidents.v2.respond.next.terminal") }}
              </p>
              <pre
                class="bg-surface-base border-border-subtle rounded-default border p-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
                >{{ option.command }}</pre>
            </template>
            <p v-if="source" class="text-text-secondary text-xs">{{ label(source) }}</p>
            <div
              v-if="option.command || option.change || option.href"
              class="flex flex-wrap gap-2"
              :class="{ 'flex-col gap-3': phone }"
            >
              <OButton
                v-if="option.command"
                data-test="incident-next-copy"
                :variant="
                  option.filled && !ownershipPrimary && !copied.has(option.key)
                    ? 'primary'
                    : 'outline'
                "
                :aria-label="t('alerts.incidents.v2.respond.next.copyLabel')"
                :disabled="!canCopy(option.key, option.command)"
                focusable-unavailable
                icon-left="content-copy"
                size="sm"
                :class="{ 'min-h-11! w-full whitespace-normal': phone }"
                @click="copy(option.key, option.command)"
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
                v-else
                :as="option.href ? 'a' : 'button'"
                :href="option.href"
                :target="option.href ? '_blank' : undefined"
                :rel="option.href ? 'noopener noreferrer' : undefined"
                :variant="option.filled && !ownershipPrimary ? 'primary' : 'outline'"
                icon-left="open-in-new"
                size="sm"
                :class="{ 'min-h-11! w-full whitespace-normal': phone }"
                @click="!option.href && (opened = option.change)"
              >
                {{
                  t(
                    option.tier === 3
                      ? "alerts.incidents.v2.respond.next.openRunbook"
                      : "alerts.incidents.v2.respond.next.openChange",
                  )
                }}
              </OButton>
              <div
                v-if="ownershipTarget && option.tier !== 5"
                :class="{ 'border-border-subtle w-full border-t pt-3': phone }"
              >
                <OButton
                  variant="secondary"
                  size="sm"
                  icon-left="check"
                  disabled
                  focusable-unavailable
                  :aria-describedby="ownershipTarget"
                  :class="{ 'min-h-11! w-full whitespace-normal': phone }"
                  data-test="incident-next-record"
                >
                  {{
                    t(
                      option.tier === 1
                        ? "alerts.incidents.owner.recordRollback"
                        : "alerts.incidents.owner.recordApplied",
                    )
                  }}
                </OButton>
              </div>
            </div>
            <p
              v-else-if="option.detail"
              class="text-text-secondary text-xs wrap-anywhere whitespace-pre-wrap"
            >
              {{ option.detail }}
            </p>
          </template>
        </li>
      </ol>
      <div
        v-if="ownershipTarget && options.length"
        class="mt-2 flex flex-wrap items-center gap-2 text-xs"
      >
        <span class="text-text-secondary">{{ t("alerts.incidents.owner.didSomethingElse") }}</span>
        <OButton
          variant="secondary"
          size="xs"
          disabled
          focusable-unavailable
          :aria-describedby="ownershipTarget"
          :class="{ 'min-h-11! w-full': phone }"
          data-test="incident-record-other"
        >
          {{ t("alerts.incidents.owner.recordOther") }}
        </OButton>
      </div>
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
import { computed, ref } from "vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { ChangeRow } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { changeTitle, type NextActionOption } from "@/utils/incidents/nextActions";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { formatRespondMessage, respondMessage } from "@/utils/incidents/respondRules";
import type { RespondLayout, RespondMessage } from "@/utils/incidents/respondRules.types";
import RespondAiBadge from "./RespondAiBadge.vue";
import RespondCardState from "./RespondCardState.vue";

const props = defineProps<{
  options: readonly NextActionOption[];
  nextCheck?: string;
  nextCheckUrl?: { href: string; label: string };
  timezone: string;
  onset?: number;
  rollbacks?: RespondLayout["rollbackConfirmations"];
  canCopy: (key: string, command: string) => boolean;
  applied?: { key: string; at: number };
  phone?: boolean;
  ownershipTarget?: string;
  ownershipPrimary?: boolean;
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();
const { t } = useI18nTyped();
const displayedOptions = computed(() =>
  props.options.map((option) => ({
    option,
    rollback: props.rollbacks?.find((item) => item.optionKey === option.key),
    source: optionSource(option),
  })),
);
const hasFact = computed(() => props.options.some((option) => option.tier !== 5));
const label = (message: RespondMessage) => formatRespondMessage(t, message, props.timezone);
const opened = ref<ChangeRow>();
const copied = ref(new Set<string>());

function optionSource(option: NextActionOption) {
  if (option.source) return option.source;
  const integration = option.change?.integration_name;
  if (integration) return respondMessage("next.origin", { params: { integration } });
  return option.change?.source === "detected" ? respondMessage("next.marker") : undefined;
}

async function copy(key: string, command?: string) {
  if (!command || !props.canCopy(key, command)) return;
  try {
    await navigator.clipboard.writeText(command);
    copied.value.add(key);
    toast({ message: t("alerts.incidents.v2.respond.next.copied"), variant: "success" });
  } catch {
    toast({ message: t("alerts.incidents.v2.respond.next.copyFailed"), variant: "error" });
  }
}
</script>
