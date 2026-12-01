<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <section :aria-labelledby="headingId" class="min-w-0">
    <div class="flex flex-wrap items-center gap-2">
      <h3 :id="headingId" class="text-text-heading font-semibold">
        {{ t(`alerts.incidents.review.sections.${section}`) }}
      </h3>
      <OBadge
        v-if="section === 'trigger' && causeReviewer"
        variant="default-soft"
        icon="check"
        size="sm"
      >
        {{ t("alerts.incidents.review.reviewedBy", { name: causeReviewer }) }}
      </OBadge>
      <RespondAiBadge v-if="ai" :label="t('alerts.incidents.review.aiDraft')" />
      <OBadge v-else-if="hasContent && !(section === 'trigger' && causeReviewer)" size="sm">
        {{ t("alerts.incidents.review.edited") }}
      </OBadge>
      <OBadge v-if="section === 'trigger' && !causeReviewer && value.trim()" size="sm">
        {{
          t(
            causeReviewed
              ? "alerts.incidents.review.reviewed"
              : "alerts.incidents.review.unconfirmed",
          )
        }}
      </OBadge>
      <OButton
        v-if="!readonly && !editing"
        ref="editButton"
        data-test="review-edit-section"
        class="ms-auto"
        variant="ghost"
        size="xs"
        icon-left="edit"
        :disabled="busy"
        @click="start"
      >
        {{ t("alerts.incidents.review.edit") }}
      </OButton>
    </div>

    <div v-if="editing && !readonly" class="mt-2 flex flex-col gap-2">
      <OTextarea v-model="text" :label="textLabel" :rows="4" :maxlength="maxLength" autofocus />
      <OTextarea
        v-if="section === 'went_well'"
        v-model="hard"
        :label="t('alerts.incidents.review.sections.hard')"
        :rows="3"
      />
      <div class="flex justify-end gap-2">
        <OButton variant="outline" size="sm" :disabled="busy" @click="cancel">
          {{ t("alerts.incidents.review.cancel") }}
        </OButton>
        <OButton
          size="sm"
          data-test="review-save-section"
          :loading="busy"
          :disabled="text === initialText && (section !== 'went_well' || hard === initialHard)"
          @click="save"
        >
          {{ t("alerts.incidents.review.save") }}
        </OButton>
      </div>
    </div>
    <template v-else>
      <slot name="facts" />
      <ul v-if="list && value" class="text-text-body mt-1 list-disc space-y-1 ps-5">
        <li v-for="(line, index) in value.split('\n')" :key="index">{{ line }}</li>
      </ul>
      <div v-else-if="section === 'went_well'" class="mt-1 grid gap-2 sm:grid-cols-2">
        <div>
          <h4 class="text-compact font-medium">{{ textLabel }}</h4>
          <p class="whitespace-pre-wrap">{{ value || t("alerts.incidents.review.empty") }}</p>
        </div>
        <div>
          <h4 class="text-compact font-medium">{{ t("alerts.incidents.review.sections.hard") }}</h4>
          <p class="whitespace-pre-wrap">{{ hardValue || t("alerts.incidents.review.empty") }}</p>
        </div>
      </div>
      <p v-else class="mt-1 wrap-break-word whitespace-pre-wrap">
        {{ value || t("alerts.incidents.review.empty") }}
      </p>
    </template>
    <p v-if="warning" class="text-badge-warning-soft-text mt-2 flex items-start gap-1 text-xs">
      <OIcon name="info" size="xs" />
      {{ t("alerts.incidents.review.blameless") }}
    </p>
    <p v-if="section === 'customer_statement'" class="text-text-secondary mt-2 text-xs">
      {{ t("alerts.incidents.review.customerNotice") }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watch } from "vue";
import RespondAiBadge from "../respond/RespondAiBadge.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import type { Review } from "@/ts/interfaces/incidentReview";
import { useI18nTyped } from "@/types/i18n";
import { sectionText, type ReviewEdit, type ReviewTextSection } from "./reviewSections";

const props = defineProps<{
  review: Review;
  section: ReviewTextSection;
  readonly: boolean;
  busy: boolean;
  causeReviewer?: string;
  causeReviewed?: boolean;
  saveToken: number;
}>();
const emit = defineEmits<{ save: [edit: ReviewEdit, base: Review] }>();
const { t } = useI18nTyped();
const headingId = useId();
const base = shallowRef<Review>();
const editButton = ref<InstanceType<typeof OButton>>();
const editing = computed(() => !!base.value);
const text = ref("");
const hard = ref("");
const list = computed(() => props.section === "contributing" || props.section === "ruled_out");
const value = computed(() => sectionText(props.review, props.section));
const hardValue = computed(() => props.review.sections.hard);
const hasContent = computed(() =>
  Boolean(value.value.trim() || (props.section === "went_well" && hardValue.value.trim())),
);
const initialText = computed(() => (base.value ? sectionText(base.value, props.section) : ""));
const initialHard = computed(() => base.value?.sections.hard ?? "");
const textLabel = computed(() =>
  t(
    props.section === "went_well"
      ? "alerts.incidents.review.wentWell"
      : `alerts.incidents.review.sections.${props.section}`,
  ),
);
const ai = computed(
  () =>
    props.review.ai_sections.includes(props.section) ||
    (props.section === "went_well" && props.review.ai_sections.includes("hard")),
);
const maxLength = computed(() => (props.section === "leadership_summary" ? 1500 : undefined));
const warning = computed(
  () =>
    (props.section === "trigger" || props.section === "contributing") &&
    props.review.warnings.some((message) => message.startsWith(`${props.section} `)),
);

function start() {
  base.value = props.review;
  text.value = value.value;
  hard.value = hardValue.value;
}

async function cancel() {
  if (!base.value) return;
  base.value = undefined;
  await nextTick();
  editButton.value?.$el.focus();
}

function save() {
  if (!base.value || props.readonly || props.busy) return;
  emit("save", { section: props.section, text: text.value, hard: hard.value }, base.value);
}

watch(() => props.saveToken, cancel);
watch(
  () => props.readonly,
  (readonly) => {
    if (readonly) cancel();
  },
);
</script>
