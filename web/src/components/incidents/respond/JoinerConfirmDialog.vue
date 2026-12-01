<template>
  <ODialog
    open
    size="md"
    data-test="joiner-confirm-dialog"
    :bottom-sheet="phone"
    :title="t('alerts.incidents.record.joinerTitle', { name })"
    :persistent="busy"
    initial-focus="secondary"
    primary-button-variant="outline"
    secondary-button-variant="outline"
    primary-button-data-test="joiner-confirm-supersede"
    secondary-button-data-test="joiner-confirm-cancel"
    :primary-button-label="t('alerts.incidents.record.joinerSupersede', { verb, check })"
    :secondary-button-label="t('alerts.incidents.record.joinerCancel')"
    :primary-button-loading="busy"
    @update:open="!$event && emit('cancel')"
    @click:primary="emit('supersede')"
    @click:secondary="emit('cancel')"
  >
    <div class="grid gap-3">
      <div
        class="border-border-subtle bg-surface-subtle rounded-surface flex items-start gap-2 border p-3"
      >
        <OAvatar
          v-if="attempt.applied_by"
          :value="attempt.applied_by"
          :name="name"
          :tooltip="false"
        />
        <p class="text-compact text-text-secondary wrap-anywhere">{{ detail }}</p>
      </div>
      <p class="text-compact text-text-heading font-medium">
        {{
          action
            ? t("alerts.incidents.record.joinerQuestion", { action })
            : t("alerts.incidents.record.joinerQuestionOther")
        }}
      </p>
      <p v-if="error" class="text-compact text-badge-error-soft-text" role="alert">{{ error }}</p>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OAvatar from "@/lib/core/Avatar/OAvatar.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { IncidentCurrentAttempt } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { respondTime } from "@/utils/incidents/respondAdapter";
import { mitigationKind } from "@/utils/incidents/recordRecovery";

const props = defineProps<{
  attempt: IncidentCurrentAttempt;
  name: string;
  currentKind?: string;
  kind: string;
  action: string;
  unit?: string;
  now: number;
  timezone: string;
  phone: boolean;
  busy: boolean;
  error?: string;
}>();
const emit = defineEmits<{ cancel: []; supersede: [] }>();
const { t } = useI18nTyped();
const verb = computed(() => t(`alerts.incidents.record.verb.${mitigationKind(props.kind)}`));
const currentKind = computed(() => props.attempt.kind ?? props.currentKind);
const check = computed(() =>
  t(`alerts.incidents.record.checkKind.${mitigationKind(currentKind.value)}`),
);
const detail = computed(() => {
  const attempt = props.attempt;
  const minutes = Math.max(
    0,
    Math.floor((props.now - (attempt.at ?? props.now * 1_000) / 1_000) / 60_000),
  );
  const parts: string[] = [
    attempt.at == null
      ? t("alerts.incidents.record.joinerTitle", { name: props.name })
      : t("alerts.incidents.record.joinerRecorded", {
          name: props.name,
          check: check.value,
          minutes,
        }),
  ];
  if (!currentKind.value && attempt.summary) parts.push(attempt.summary);
  if (attempt.check_at != null) {
    const remaining = Math.max(0, Math.ceil((attempt.check_at / 1_000 - props.now) / 60_000));
    parts.push(
      t(
        remaining ? "alerts.incidents.record.joinerCheckIn" : "alerts.incidents.record.joinerCheck",
        { time: respondTime(attempt.check_at, props.timezone), minutes: remaining },
      ),
    );
  }
  if (attempt.value != null) {
    const unit =
      attempt.unit && attempt.unit !== "%"
        ? ` ${attempt.unit}`
        : (attempt.unit ?? props.unit ?? "");
    parts.push(
      t("alerts.incidents.record.joinerValue", {
        value: Number(attempt.value.toFixed(2)),
        unit,
      }),
    );
  }
  return parts.join(" · ");
});
</script>
