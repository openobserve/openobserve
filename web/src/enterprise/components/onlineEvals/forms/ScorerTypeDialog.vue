<!--
  Copyright 2026 OpenObserve Inc.

  New-scorer type picker. Standard ODialog (the shared overlay) — the panel,
  scrim, close button, Esc/overlay-dismiss and open animation all come from
  ODialog, so this only supplies the intro + the selectable type cards.

  Controlled component: the parent keeps it mounted and drives `open` (v-model),
  so ODialog can play its close animation on dismiss — a `v-if` would unmount the
  panel synchronously and cut the exit animation. Emits `select` with the chosen
  ScorerType.
-->
<template>
  <ODialog
    :open="open"
    :title="t('onlineEvals.scorerTypeDialog.title')"
    size="lg"
    data-test="scorer-type-dialog"
    @update:open="(v: boolean) => emit('update:open', v)"
  >
    <div class="grid grid-cols-3 gap-3 max-md:grid-cols-1">
      <OButton
        v-for="opt in typeOptions"
        :key="opt.type"
        variant="locked-body"
        class="flex-col! items-start! justify-start! gap-2.5! px-4! py-4!"
        :data-test="`scorer-type-${opt.testKey}`"
        @click="select(opt.type)"
      >
        <span
          class="rounded-default bg-icon-chip-primary-bg text-icon-chip-primary-text inline-flex h-9 w-9 items-center justify-center"
        >
          <OIcon :name="opt.icon" size="md" />
        </span>
        <span class="text-text-heading text-sm font-semibold">{{ opt.title }}</span>
        <span class="text-text-secondary text-xs leading-normal">{{ opt.description }}</span>
      </OButton>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { ScorerType } from "@/services/online-evals.service";

defineProps<{ open?: boolean }>();

const emit = defineEmits<{
  (e: "update:open", value: boolean): void;
  (e: "select", type: ScorerType): void;
}>();

const { t } = useI18nTyped();

function select(type: ScorerType) {
  emit("select", type);
}

interface TypeOption {
  type: ScorerType;
  testKey: string;
  icon: IconName;
  title: I18nText;
  description: I18nText;
}

const typeOptions = computed<TypeOption[]>(() => [
  {
    type: "llm_judge",
    testKey: "llm-judge",
    icon: "smart-toy",
    title: t("onlineEvals.scorerTypeDialog.llmJudgeTitle"),
    description: t("onlineEvals.scorerTypeDialog.llmJudgeDescription"),
  },
  {
    type: "code",
    testKey: "code",
    icon: "code",
    title: t("codeScorer.typeTitle"),
    description: t("codeScorer.typeDescription"),
  },
  {
    type: "remote",
    testKey: "remote",
    icon: "cloud",
    title: t("onlineEvals.scorerTypeDialog.remoteTitle"),
    description: t("onlineEvals.scorerTypeDialog.remoteDescription"),
  },
]);
</script>
