<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <section :aria-labelledby="headingId">
    <div class="flex items-center gap-2">
      <h3 :id="headingId" class="text-text-heading font-semibold">
        {{ t("alerts.incidents.review.sections.timeline") }}
      </h3>
      <OBadge v-if="review.timeline.length" variant="default-soft" size="sm">
        {{ t("alerts.incidents.review.edited") }}
      </OBadge>
      <OButton
        v-if="canEdit"
        class="ms-auto"
        size="xs"
        variant="ghost"
        icon-left="add"
        :disabled="busy"
        @click="openMarker()"
      >
        {{ t("alerts.incidents.review.addMarker") }}
      </OButton>
    </div>
    <ol v-if="review.timeline.length" class="mt-2 flex flex-col gap-2">
      <li
        v-for="(entry, index) in review.timeline"
        :key="index"
        class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 text-sm sm:grid-cols-[auto_6rem_minmax(0,1fr)_auto]"
      >
        <time
          class="text-text-secondary text-xs"
          :datetime="new Date(entry.at / 1_000).toISOString()"
        >
          {{ time(entry.at) }}
        </time>
        <OBadge variant="default-soft" size="sm" class="justify-self-start">
          {{ kindLabel(entry.kind) }}
        </OBadge>
        <p class="col-span-2 row-start-2 wrap-break-word sm:col-span-1 sm:row-start-1">
          {{ entry.text }}
        </p>
        <OButton
          v-if="canEdit"
          size="icon-xs"
          variant="ghost"
          icon-left="edit"
          :aria-label="t('alerts.incidents.review.editMarker')"
          :disabled="busy"
          @click="openMarker(index)"
        />
      </li>
    </ol>
    <p v-else class="text-text-secondary mt-2 text-sm">{{ t("alerts.incidents.review.empty") }}</p>
    <p v-if="!readonly && !canEdit" class="text-text-secondary mt-2 text-xs">
      {{ t("alerts.incidents.review.restrictedTimeline") }}
    </p>
    <ODialog
      v-if="canEdit"
      :open="!!base"
      size="sm"
      :title="
        t(
          index === undefined
            ? 'alerts.incidents.review.addMarker'
            : 'alerts.incidents.review.editMarker',
        )
      "
      :primary-button-label="t('alerts.incidents.review.save')"
      :primary-button-disabled="!parsedAt.isValid || !description.trim()"
      :secondary-button-label="t('alerts.incidents.review.cancel')"
      @update:open="!$event && close()"
      @click:primary="saveMarker"
      @click:secondary="close"
    >
      <div class="flex flex-col gap-3">
        <OInput
          v-model="at"
          type="datetime-local"
          step="1"
          :label="t('alerts.incidents.review.markerAt', { zone: timezone })"
        />
        <OSelect
          :model-value="kind"
          :options="options"
          :label="t('alerts.incidents.review.markerType')"
          @update:model-value="typeof $event === 'string' && (kind = $event)"
        />
        <OTextarea
          v-model="description"
          :label="t('alerts.incidents.review.markerText')"
          :rows="3"
        />
        <OButton
          v-if="index !== undefined"
          variant="ghost-destructive"
          class="self-start"
          @click="removeMarker"
        >
          {{ t("alerts.incidents.review.removeMarker") }}
        </OButton>
      </div>
    </ODialog>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef } from "vue";
import { DateTime } from "luxon";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { Review, ReviewTimelineEntry } from "@/ts/interfaces/incidentReview";
import { raw, useI18nTyped } from "@/types/i18n";
import { timelineHasHiddenContext, type ReviewEdit } from "./reviewSections";

const props = defineProps<{
  review: Review;
  headingId: string;
  readonly: boolean;
  busy: boolean;
  timezone: string;
  time: (at: number) => string;
}>();
const emit = defineEmits<{ save: [edit: ReviewEdit, base: Review] }>();
const { t } = useI18nTyped();
const kinds = ["detection", "diagnosis", "mitigation", "recovery", "key_moment"] as const;
const options = computed(() => kinds.map((value) => ({ value, label: kindLabel(value) })));
const base = shallowRef<Review>();
const index = ref<number>();
const at = ref<string | number>("");
const kind = ref<string>("key_moment");
const description = ref("");
const parsedAt = computed(() => DateTime.fromISO(String(at.value), { zone: props.timezone }));
const canEdit = computed(() => !props.readonly && !timelineHasHiddenContext(props.review.timeline));

function kindLabel(kind: string) {
  const known = kinds.find((value) => kind === value);
  return known ? t(`alerts.incidents.review.markerKinds.${known}`) : raw(kind);
}

function openMarker(row?: number) {
  base.value = props.review;
  index.value = row;
  const existing = row === undefined ? undefined : props.review.timeline[row];
  const clock = existing ? DateTime.fromMillis(existing.at / 1_000) : DateTime.now();
  at.value = clock.setZone(props.timezone).toFormat("yyyy-MM-dd'T'HH:mm:ss");
  kind.value = existing?.kind ?? "key_moment";
  description.value = existing?.text ?? "";
}

function close() {
  base.value = undefined;
}

function changeTimeline(update: (timeline: ReviewTimelineEntry[]) => void) {
  if (!base.value || !canEdit.value || props.busy) return;
  const timeline = [...base.value.timeline];
  update(timeline);
  timeline.sort((left, right) => left.at - right.at);
  emit("save", { section: "timeline", timeline }, base.value);
  close();
}

function saveMarker() {
  if (!parsedAt.value.isValid || !description.value.trim()) return;
  changeTimeline((timeline) => {
    const row = index.value;
    const previous = row === undefined ? undefined : timeline[row];
    const timestamp = parsedAt.value.toMillis() * 1_000;
    const entry: ReviewTimelineEntry = {
      ...previous,
      at:
        previous && Math.floor(previous.at / 1_000_000) * 1_000_000 === timestamp
          ? previous.at
          : timestamp,
      kind: kind.value,
      text: description.value.trim(),
    };
    if (row === undefined) timeline.push(entry);
    else timeline.splice(row, 1, entry);
  });
}

function removeMarker() {
  const row = index.value;
  if (row !== undefined) changeTimeline((timeline) => timeline.splice(row, 1));
}
</script>
