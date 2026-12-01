<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <ODialog
    :open="true"
    size="lg"
    :title="t('alerts.incidents.review.merge.title')"
    :primary-button-label="t('alerts.incidents.review.merge.save')"
    :primary-button-loading="busy"
    :persistent="busy"
    :secondary-button-label="t('alerts.incidents.review.merge.useLatest')"
    initial-focus="secondary"
    @click:primary="save"
    @click:secondary="emit('discard')"
    @update:open="!$event && !busy && emit('close')"
  >
    <p class="text-text-secondary mb-3 text-sm">
      {{ t("alerts.incidents.review.merge.description", { section: label }) }}
    </p>
    <div class="grid gap-4 md:grid-cols-2">
      <section class="min-w-0" :aria-label="t('alerts.incidents.review.merge.mine')">
        <template v-if="edit.section === 'timeline'">
          <h3 class="text-text-heading mb-2 font-semibold">
            {{ t("alerts.incidents.review.merge.mine") }}
          </h3>
          <ol class="space-y-2">
            <li v-for="(entry, index) in edit.timeline" :key="index">
              {{ time(entry.at) }} · {{ entry.text }}
            </li>
          </ol>
        </template>
        <template v-else>
          <OTextarea v-model="text" :label="t('alerts.incidents.review.merge.mine')" :rows="7" />
          <OTextarea
            v-if="edit.section === 'went_well'"
            v-model="hard"
            class="mt-2"
            :label="t('alerts.incidents.review.sections.hard')"
            :rows="4"
          />
        </template>
      </section>
      <section
        class="rounded-surface border-border-default min-w-0 border p-3"
        :aria-label="latestLabel"
      >
        <h3 class="text-text-heading mb-2 text-sm font-semibold">{{ latestLabel }}</h3>
        <ol v-if="edit.section === 'timeline'" class="space-y-2">
          <li v-for="(entry, index) in latest.timeline" :key="index">
            {{ time(entry.at) }} · {{ entry.text }}
          </li>
        </ol>
        <template v-else>
          <p class="wrap-break-word whitespace-pre-wrap">{{ latestText }}</p>
          <template v-if="edit.section === 'went_well'">
            <h4 class="mt-2 font-medium">{{ t("alerts.incidents.review.sections.hard") }}</h4>
            <p class="wrap-break-word whitespace-pre-wrap">{{ latest.sections.hard }}</p>
          </template>
        </template>
      </section>
    </div>
    <p v-if="error" role="alert" class="text-badge-error-soft-text mt-3 text-sm">{{ error }}</p>
  </ODialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import type { Review } from "@/ts/interfaces/incidentReview";
import { useI18nTyped } from "@/types/i18n";
import { sectionText, type ReviewEdit } from "./reviewSections";

const props = defineProps<{
  edit: ReviewEdit;
  latest: Review;
  busy: boolean;
  time: (at: number) => string;
  error?: string;
}>();
const emit = defineEmits<{ save: [edit: ReviewEdit]; discard: []; close: [] }>();
const { t } = useI18nTyped();
const text = ref(props.edit.section === "timeline" ? "" : props.edit.text);
const hard = ref(props.edit.section === "timeline" ? "" : (props.edit.hard ?? ""));
const label = computed(() => t(`alerts.incidents.review.sections.${props.edit.section}`));
const latestLabel = computed(() =>
  t("alerts.incidents.review.merge.latest", { version: props.latest.version }),
);
const latestText = computed(() =>
  props.edit.section === "timeline" ? "" : sectionText(props.latest, props.edit.section),
);

function save() {
  emit(
    "save",
    props.edit.section === "timeline"
      ? props.edit
      : { ...props.edit, text: text.value, hard: hard.value },
  );
}
</script>
