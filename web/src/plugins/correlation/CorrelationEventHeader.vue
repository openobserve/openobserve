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
  <!-- Source Event Banner -->
  <div
    v-if="sourceEvent && (sourceEvent.timestamp || sourceEvent.message)"
    class="border-card-glass-border bg-card-glass-bg @container flex flex-wrap items-start gap-x-3 gap-y-1 border-b border-solid py-2"
    :class="edgePadding"
  >
    <OTag
      v-if="sourceEvent.severity"
      type="logLevel"
      :value="sourceEvent.severity"
      class="shrink-0"
    />
    <span class="text-typography-meta shrink-0 font-mono text-xs">
      {{ formatEventTimestamp(sourceEvent.timestamp) }}
    </span>
    <OSeparator v-if="sourceEvent.message" vertical class="mx-0 @max-xl:hidden" />
    <OTruncatedText
      v-if="sourceEvent.message"
      :lines="2"
      class="text-typography-meta flex-1 font-mono text-xs leading-[1.4] wrap-break-word whitespace-normal @max-xl:basis-full"
    >
      {{ sourceEvent.message }}
    </OTruncatedText>
  </div>

  <!-- Chips Row -->
  <div
    v-if="hasChips || $slots['chip-actions']"
    class="border-card-glass-border flex items-center gap-6 border-b border-solid"
    :class="edgePadding"
  >
    <!-- Context chips (Correlated by) — flex-1 so it occupies exactly the space
         left after the shrink-0 subject section (toggles + dynamic badge). Its
         measured width drives the responsive overflow math. -->
    <div
      v-if="(contextChips && contextChips.length > 0) || droppedCount > 0 || placeScope"
      ref="containerRef"
      class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5 py-2"
    >
      <div class="flex min-w-0 items-center gap-3">
        <span class="text-2! text-typography-meta m-0 shrink-0">{{
          t("correlation.correlatedBy")
        }}</span>
        <div class="flex min-w-0 items-center gap-2 overflow-hidden">
          <template v-if="placeScope">
            <ODimensionChip
              :dim-key="SERVICE_GROUP_ID"
              :key-label="dimensionLabel(SERVICE_GROUP_ID)"
              :value="placeScope.service"
              data-test="correlation-event-header-service"
            />
            <ODimensionChip
              v-for="id in chosenKeys"
              :key="id"
              :dim-key="id"
              :key-label="dimensionLabel(id)"
              :value="placeScope.chosen?.[id] ?? ''"
              removable
              :remove-label="
                t('correlation.showAllPlaces', { kind: placeKind ?? t('correlation.place') })
              "
              remove-data-test="correlation-event-header-all-places"
              @remove="placeScope.choose(null)"
            />
          </template>
          <ODimensionChip
            v-for="chip in displayedChips"
            :key="chip.key"
            :dim-key="chip.key"
            :key-label="chip.label"
            :value="chip.value"
            :tooltip="false"
            class="min-w-0"
            :data-test="`correlation-event-header-chip-${chip.key}`"
          />

          <span v-if="hiddenChipCount > 0" class="contents">
            <OTag
              type="correlationChip"
              value="overflow"
              class="cursor-default"
              :data-test="`correlation-event-header-overflow-${hiddenChipCount}`"
            >
              <template v-if="hiddenChipCount !== contextChips?.length">+</template
              >{{ hiddenChipCount
              }}<template v-if="hiddenChipCount === contextChips?.length"
                >&nbsp;{{ t("correlation.fieldsLabel") }}</template
              >
            </OTag>
            <OTooltip side="top" :disabled="hiddenChipCount === 0">
              <template #content>
                <div class="flex flex-col items-start gap-1">
                  <ODimensionChip
                    v-for="chip in hiddenChips"
                    :key="chip.key"
                    :dim-key="chip.key"
                    :key-label="chip.label"
                    :value="chip.value"
                    :tooltip="false"
                    :data-test="`correlation-event-header-hidden-chip-${chip.key}`"
                  />
                </div>
              </template>
            </OTooltip>
          </span>
          <OButton
            v-if="droppedCount > 0"
            ref="droppedTriggerRef"
            variant="ghost"
            size="chip"
            class="text-text-secondary shrink-0 text-xs underline decoration-dotted underline-offset-2"
            aria-haspopup="dialog"
            :aria-expanded="droppedOpen"
            data-test="correlation-event-header-dropped"
            @mouseenter="droppedOpen = true"
            @mouseleave="droppedOpen = false"
            @focus="droppedOpen = true"
            @blur="droppedOpen = false"
            @click="droppedOpen = true"
            >{{ t("correlation.droppedCount", { count: droppedCount }, droppedCount) }}</OButton
          >
          <OPopover
            v-if="droppedCount > 0"
            v-model:open="droppedOpen"
            :anchor="droppedTriggerEl"
            side="bottom"
            align="start"
            :aria-label="t('correlation.droppedTitle')"
            @open-auto-focus="(e: Event) => e.preventDefault()"
            @pointer-down-outside="keepOpenOnTrigger"
            @focus-outside="keepOpenOnTrigger"
          >
            <div
              class="flex max-w-[min(26rem,calc(100vw-1.5rem))] flex-col gap-2 p-3"
              data-test="correlation-event-header-dropped-popover"
            >
              <span class="text-text-heading text-sm font-medium">{{
                t("correlation.droppedTitle")
              }}</span>
              <div
                v-for="dim in droppedDimensions"
                :key="dim.id"
                class="flex items-center gap-3 text-xs"
                :data-test="`correlation-event-header-dropped-${dim.field}`"
              >
                <code
                  class="bg-surface-subtle rounded-default text-text-body min-w-0 shrink px-1.5 py-0.5 font-mono"
                  >{{ dim.field }}</code
                >
                <span class="text-text-secondary">{{
                  dim.reason === "relaxed"
                    ? t("correlation.droppedNoRows", { value: dim.value ?? "" })
                    : t("correlation.droppedNoField")
                }}</span>
              </div>
            </div>
          </OPopover>
        </div>
      </div>
      <CorrelationPlaceNote
        v-if="placeScope && showPlaceNote"
        wrap
        class="-my-0.5"
        :scope="placeScope"
        :semantic-groups="semanticGroups ?? []"
      />
    </div>

    <div v-if="showSubjectSection" class="flex shrink-0 items-center gap-3">
      <OSeparator v-if="contextChips && contextChips.length > 0" vertical class="my-2" />
      <span class="text-2! text-typography-meta m-0">{{ t("correlation.viewBy") }}</span>
      <OToggleGroup
        :model-value="activeSubject ?? undefined"
        type="single"
        size="xs"
        class="h-7!"
        @update:model-value="
          (v: boolean | AcceptableValue | AcceptableValue[]) =>
            emit('update:activeSubject', typeof v === 'string' ? v : null)
        "
      >
        <OToggleGroupItem
          v-for="chip in subjectChips"
          :key="chip.key"
          :value="chip.key"
          size="sm"
          class="h-5.5!"
          :disabled="!!chip.disabled"
          :data-test="`correlation-event-header-subject-${chip.key}`"
        >
          {{ getSubjectButtonLabel ? getSubjectButtonLabel(chip.key) : chip.label }}
          <OTooltip :content="raw(`${chip.label} = ${chip.value}`)" side="top" />
          <template v-if="chip.disabled">
            <OTooltip
              :content="t('correlation.noMetricStreamsFor', { kind: chip.label.toLowerCase() })"
              side="top"
            />
          </template>
        </OToggleGroupItem>
      </OToggleGroup>

      <!-- Selected subject as a "label = value" badge (when it carries a value) -->
      <OTag
        v-if="activeSubjectChip && activeSubjectBadge"
        type="correlationChip"
        value="subject"
        :data-test="`correlation-event-header-active-subject-${activeSubjectChip.key}`"
      >
        {{ activeSubjectChip.label }} = {{ activeSubjectChip.value }}
      </OTag>
    </div>

    <!-- Slot for actions co-located with the chip row (e.g. wrap-text button) -->
    <div v-if="$slots['chip-actions']" class="ms-auto shrink-0">
      <slot name="chip-actions" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from "vue";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import type { AcceptableValue } from "reka-ui";
import {
  convertTimeFromNsToMs,
  convertTimeFromMicroToMilli,
  timestampToTimezoneDate,
} from "@/utils/zincutils";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  correlatedByLabel,
  placeOptions,
  repeatsChip,
  type DroppedDimension,
  type PlaceScope,
} from "./correlationHeader";
import { SERVICE_GROUP_ID } from "./correlationVersions";
import CorrelationPlaceNote from "./CorrelationPlaceNote.vue";
import type { FieldAlias } from "@/services/service_streams";

const { t } = useI18nTyped();

type ChipKind = "context" | "subject";

export type DimensionChip = {
  key: string;
  label: I18nText;
  value: string;
  kind: ChipKind;
  active: boolean;
  disabled?: boolean;
};

const props = withDefaults(
  defineProps<{
    sourceEvent?: {
      timestamp?: number | string;
      severity?: string;
      message?: I18nText;
    };
    contextChips?: DimensionChip[];
    subjectChips?: DimensionChip[];
    activeSubject?: string | null;
    semanticGroups?: FieldAlias[];
    overflowMode?: "responsive" | "threshold";
    overflowThreshold?: number;
    getSubjectButtonLabel?: (id: string) => string;
    droppedDimensions?: DroppedDimension[];
    /** Set when the streams cover more than the record's own place; it brings the note. */
    placeScope?: PlaceScope | null;
    /** Doubles the side inset for hosts whose table runs edge to edge inside a padded page. */
    indent?: boolean;
  }>(),
  {
    overflowMode: "threshold",
    overflowThreshold: 4,
  },
);

const edgePadding = computed(() => (props.indent ? "px-6" : "px-page-edge"));

const emit = defineEmits<{
  "update:activeSubject": [value: string | null];
}>();

// ── Responsive overflow (ResizeObserver) ─────────────────────────────────────

const containerRef = ref<HTMLElement>();
const containerWidth = ref(0);

const CHIP_GAP = 8; // gap-2 = 0.5rem = 8px
const OVERFLOW_INDICATOR_WIDTH = 40;

function estimateChipWidth(chip: DimensionChip): number {
  const text = `${chip.label} = ${chip.value}`;
  const labelWidth = Math.min(Math.ceil(text.length * 7.5), 200);
  return labelWidth + 10; // padding + dot space
}

watch(
  containerRef,
  (el, _prev, onCleanup) => {
    if (!el || props.overflowMode !== "responsive") return;
    const updateWidth = () => {
      containerWidth.value = el.getBoundingClientRect().width;
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  },
  { flush: "post" },
);

onBeforeUnmount(() => {
  containerWidth.value = 0;
});

// ── Derived display state ─────────────────────────────────────────────────────

// A switch whose only option is disabled offers no choice, so it is hidden rather than greyed.
const showSubjectSection = computed(() => {
  const chips = props.subjectChips ?? [];
  return chips.length > 1 || (chips.length === 1 && !chips[0].disabled);
});

// The currently-selected subject chip, shown as a "label = value" badge after the
// View-by toggles. Only meaningful when it carries a concrete value (trace/log);
// incidents' valueless subjects leave this null so no empty badge renders.
const activeSubjectChip = computed<DimensionChip | undefined>(() =>
  props.subjectChips?.find((c) => c.key === props.activeSubject),
);

const activeSubjectBadge = computed(
  () =>
    !!activeSubjectChip.value?.value &&
    !repeatsChip(
      props.contextChips,
      activeSubjectChip.value.key,
      activeSubjectChip.value.value,
      props.semanticGroups ?? [],
    ),
);

const showPlaceNote = computed(() => !!props.placeScope && !props.placeScope.chosen);
const placeKind = computed(
  () => placeOptions(props.placeScope?.places ?? [], props.semanticGroups ?? []).kind,
);
const chosenKeys = computed(() =>
  props.placeScope?.chosen
    ? placeOptions(props.placeScope.places, props.semanticGroups ?? []).keys
    : [],
);
const dimensionLabel = (id: string) => correlatedByLabel(id, props.semanticGroups ?? []) ?? id;
const shownContextChips = computed(() =>
  (props.contextChips ?? []).filter(
    ({ key, value }) =>
      !chosenKeys.value.some((id) =>
        repeatsChip(
          [{ key, value }],
          id,
          props.placeScope?.chosen?.[id],
          props.semanticGroups ?? [],
        ),
      ),
  ),
);

const droppedCount = computed(() => props.droppedDimensions?.length ?? 0);
const droppedOpen = ref(false);
const droppedTriggerRef = ref<{ $el: Element } | null>(null);
const droppedTriggerEl = computed(() => droppedTriggerRef.value?.$el ?? null);

// The trigger sits outside the popover, so its own clicks and focus must not dismiss it.
const keepOpenOnTrigger = (event: Event) => {
  const target = event.target;
  if (target instanceof Node && droppedTriggerEl.value?.contains(target)) event.preventDefault();
};

const hasChips = computed(
  () =>
    (props.contextChips?.length ?? 0) > 0 ||
    droppedCount.value > 0 ||
    showSubjectSection.value ||
    !!props.placeScope,
);

const displayedChips = computed<DimensionChip[]>(() => {
  const chips = shownContextChips.value;
  if (chips.length === 0) return [];

  if (props.overflowMode === "responsive") {
    // containerRef is the flex-1 context wrapper, so its measured width already
    // excludes the (dynamic) subject section + badge — no need to reserve for them.
    const labelWidth = 90; // "Correlated by:" label
    const paddingAndGaps = 8;
    const available = containerWidth.value - labelWidth - paddingAndGaps;

    let usedWidth = 0;
    let visibleCount = 0;
    for (let i = 0; i < chips.length; i++) {
      const chipWidth = estimateChipWidth(chips[i]);
      const remaining = chips.length - i - 1;
      const overflowSpace = remaining > 0 ? OVERFLOW_INDICATOR_WIDTH + CHIP_GAP : 0;
      const neededWidth = chipWidth + (i > 0 ? CHIP_GAP : 0) + overflowSpace;
      if (usedWidth + neededWidth > available) break;
      usedWidth += chipWidth + (i > 0 ? CHIP_GAP : 0);
      visibleCount++;
    }
    return chips.slice(0, visibleCount);
  }

  return chips.slice(0, props.overflowThreshold);
});

const hiddenChips = computed<DimensionChip[]>(() => {
  return shownContextChips.value.slice(displayedChips.value.length);
});

const hiddenChipCount = computed(() => hiddenChips.value.length);

// ── Source event banner helpers ───────────────────────────────────────────────

const store = useStore();

const TS_NS_MIN = 1e17;
const TS_US_MIN = 1e14;
const TS_MS_MIN = 1e11;
const TS_S_MIN = 1e9;

const formatEventTimestamp = (ts: number | string | undefined): string => {
  if (ts == null || ts === "") return "";
  if (typeof ts === "string" && !/^\d+$/.test(ts.trim())) return ts;
  const n = typeof ts === "number" ? ts : Number(ts);
  if (!Number.isFinite(n) || n <= 0) return String(ts);
  let ms: number;
  if (n >= TS_NS_MIN) ms = convertTimeFromNsToMs(n);
  else if (n >= TS_US_MIN) ms = convertTimeFromMicroToMilli(n);
  else if (n >= TS_MS_MIN) ms = n;
  else if (n >= TS_S_MIN) ms = n * 1000;
  else ms = n;
  try {
    const timezone = store.state.timezone || "UTC";
    return `${timestampToTimezoneDate(ms, timezone, "yyyy-MM-dd HH:mm:ss.SSS")} ${timezone}`;
  } catch {
    return String(ts);
  }
};
</script>
