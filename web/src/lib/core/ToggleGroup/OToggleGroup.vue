<script setup lang="ts">
import type {
  ToggleGroupProps,
  ToggleGroupEmits,
  ToggleGroupSlots,
  ToggleGroupContext,
} from "./OToggleGroup.types";
import { ToggleGroupAnimatedKey, TOGGLE_GROUP_CONTEXT_KEY } from "./OToggleGroup.types";
import { ToggleGroupRoot, type AcceptableValue } from "reka-ui";
import {
  computed,
  provide,
  ref,
  watch,
  nextTick,
  onMounted,
  onBeforeUnmount,
  useAttrs,
  useId,
} from "vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OToggleGroupMenuScope from "./OToggleGroupMenuScope.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import useNarrowPage from "@/composables/useNarrowPage";

const props = withDefaults(defineProps<ToggleGroupProps>(), {
  type: "single",
  disabled: false,
  orientation: "horizontal",
  variant: "default",
  labelPosition: "left",
  reorderable: false,
  reorderGrip: "always",
  mobileDropdown: false,
  deselectable: false,
});

defineOptions({ inheritAttrs: false });

const emit = defineEmits<ToggleGroupEmits>();

const slots = defineSlots<ToggleGroupSlots>();

// reka-ui's ToggleGroupRoot omits `boolean` from its model type; our public API
// allows it (boolean-valued groups round-trip fine), so narrow at the boundary.
const rekaModelValue = computed(() => props.modelValue as AcceptableValue | AcceptableValue[]);

const hasLabel = computed(() => Boolean(slots.label) || props.label !== undefined);

const { isMobile } = useBreakpoint();
const narrowPage = props.mobileDropdown === "narrow" ? useNarrowPage() : isMobile;
const attrs = useAttrs();
const labelId = useId();
// A description belongs to the group a screen reader enters, not to the layout wrapper around it.
const describedBy = computed(() => attrs["aria-describedby"] as string | undefined);
const rootAttrs = computed(() => {
  const { "aria-describedby": _describedBy, ...rest } = attrs;
  return rest;
});
const asDropdown = computed(
  () =>
    props.mobileDropdown &&
    narrowPage.value &&
    props.type === "single" &&
    props.orientation !== "vertical",
);
const dropdownTestId = computed(() =>
  attrs["data-test"] ? `${attrs["data-test"]}-dropdown-btn` : "o-toggle-group-dropdown-btn",
);
const isActiveValue = (value: AcceptableValue | boolean) => props.modelValue === value;
const selectValue = (value: AcceptableValue | boolean) => emit("update:modelValue", value);

// Sliding-selection indicator ------------------------------------------------
// On by default for every single-select group (one active item to track). A
// multiple-select group has no single active item, so it keeps per-item fills.
const animate = computed(() => props.type === "single");

// Tell descendant items to defer their active fill to the shared indicator.
provide(ToggleGroupAnimatedKey, animate);

const indicatorRef = ref<HTMLElement | null>(null);
// Runtime, per-render geometry of the active item — inherently pixel values from
// layout, so they live in an inline :style binding (there is no token/utility that
// can express "wherever the active item currently sits"). Mirrors the OToast
// progress-bar precedent for genuinely runtime style longhands.
const indicatorStyle = ref<Record<string, string>>({});
const indicatorVisible = ref(false);
// True once the indicator holds a real, laid-out position. Until then (and after
// any reveal) the next placement snaps rather than slides.
const hasValidPosition = ref(false);
// Drives whether the transition is present in the *after-change* style: only a
// genuine selection change turns it on, so mount/reveal/reflow snap into place.
const transitionOn = ref(false);

let resizeObserver: ResizeObserver | null = null;
let mutationObserver: MutationObserver | null = null;
let settleRaf = 0;

/**
 * Place the indicator over the active item.
 * @param animated slide to the new position (a real selection change) vs. snap
 *   instantly (mount, reveal, or reflow — never animate those).
 */
const measure = (animated: boolean) => {
  const indicator = indicatorRef.value;
  const track = indicator?.parentElement;
  if (!indicator || !track) return;

  const active = track.querySelector<HTMLElement>('[data-state="on"]');
  // A value matching no item: hide the pill rather than leave it on the last choice.
  if (!active) {
    indicatorVisible.value = false;
    return;
  }
  // Skip while the group (or an ancestor) is hidden / not laid out — e.g. a tab
  // panel that isn't the visible one. Measuring here would store a bogus
  // 0-position, and revealing later would slide the pill in from the corner
  // (the "random animation" bug). Keep the last valid position instead.
  if (active.offsetParent === null) return;

  // Position relative to the track's padding box (where an absolute left:0/top:0
  // child originates), subtracting the track border so the bordered variant lines
  // up as exactly as the borderless one.
  const trackRect = track.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();
  if (activeRect.width === 0) return; // laid out but zero-sized → not ready yet
  const trackStyle = getComputedStyle(track);
  const borderLeft = parseFloat(trackStyle.borderLeftWidth) || 0;
  const borderTop = parseFloat(trackStyle.borderTopWidth) || 0;
  // A scrolling track places absolute children in scrolled content, not on screen.
  const x = activeRect.left - trackRect.left - borderLeft + track.scrollLeft;
  const y = activeRect.top - trackRect.top - borderTop + track.scrollTop;

  // Transition only when asked AND we already had a valid position (i.e. the group
  // was already visible). The very first placement always snaps. Setting the flag
  // and the style in the same tick means the transition property and the transform
  // update together, so `false` reliably suppresses the slide.
  transitionOn.value = animated && hasValidPosition.value;
  hasValidPosition.value = true;
  indicatorVisible.value = true;
  indicatorStyle.value = {
    width: `${activeRect.width}px`,
    height: `${activeRect.height}px`,
    transform: `translate(${x}px, ${y}px)`,
  };
};

/**
 * Snap-measure now and again on the next frame: a mutation callback can sample
 * layout mid-update, and a placement taken then would never self-correct.
 */
const measureSettled = () => {
  measure(false);
  cancelAnimationFrame(settleRaf);
  settleRaf = requestAnimationFrame(() => measure(false));
};

// Slide when the selection changes …
watch(
  () => props.modelValue,
  async () => {
    if (!animate.value) return;
    await nextTick();
    measure(true);
  },
);

const detachIndicator = () => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  mutationObserver?.disconnect();
  mutationObserver = null;
};

const attachIndicator = async () => {
  if (!animate.value || asDropdown.value) return;
  await nextTick();
  detachIndicator();
  measure(false);
  // … but only snap when item sizes/visibility change (responsive icon-only mode,
  // items shown/hidden, the group being revealed) — these are not user selections.
  const track = indicatorRef.value?.parentElement;
  if (track && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => measure(false));
    resizeObserver.observe(track);
  }
  // A drag-to-reorder (or an item added/removed) moves the active item without
  // changing the track's size, so the ResizeObserver above never fires and the
  // pill would keep the previous item's position/width while the active text
  // colour follows the moved item. Watch the child list for that.
  // Attributes are deliberately not observed: `data-state` flips on a real
  // selection change, which the modelValue watcher already handles with a
  // slide, and snapping here would cancel it.
  if (track && typeof MutationObserver !== "undefined") {
    mutationObserver = new MutationObserver(measureSettled);
    mutationObserver.observe(track, { childList: true });
  }
};

onMounted(attachIndicator);
watch(asDropdown, (dropdown) => (dropdown ? detachIndicator() : attachIndicator()));

onBeforeUnmount(() => {
  detachIndicator();
  cancelAnimationFrame(settleRaf);
});

const indicatorClasses = computed(() => [
  // An inset ring paints inside the measured box, so the edge moves neither the pill nor the items.
  "pointer-events-none absolute left-0 top-0 rounded-default bg-toggle-item-active-bg ring-1 ring-inset ring-toggle-item-active-border shadow-xs",
  transitionOn.value &&
    "transition-[transform,width,height] duration-300 ease-out motion-reduce:transition-none",
  indicatorVisible.value ? "opacity-100" : "opacity-0",
]);

// Wrapper layout depends on label position: top stacks vertically, left/right
// sits inline. When there is no label, render only the ToggleGroupRoot.
const wrapperClasses = computed(() => {
  if (!hasLabel.value) return "";
  return [
    "inline-flex gap-2",
    props.labelPosition === "top"
      ? "flex-col items-start"
      : props.labelPosition === "right"
        ? "flex-row-reverse items-center"
        : "flex-row items-center",
  ].join(" ");
});

// ── Drag-to-reorder (opt-in via `reorderable`) ─────────────────────────────
// Handlers are delegated on the ToggleGroupRoot: drag events bubble up from the
// draggable items. State is reactive (not imperative DOM styling) so the
// dragged item dims and the drop target shows an insertion line via
// OToggleGroupItem. OToggleGroup doesn't own the item list, so on drop it only
// reports the intended move (by item value + side) via `reorder`; the parent
// applies it to its data.
const isVertical = computed(() => props.orientation === "vertical");

const draggingValue = ref<string | null>(null);
const dropTargetValue = ref<string | null>(null);
const dropBefore = ref(true);

function clearDrag(): void {
  draggingValue.value = null;
  dropTargetValue.value = null;
}

function itemElFromEvent(e: DragEvent): HTMLElement | null {
  return (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-otoggle-value]") ?? null;
}

function onItemDragStart(e: DragEvent): void {
  if (!props.reorderable) return;
  const el = itemElFromEvent(e);
  const value = el?.dataset.otoggleValue ?? null;
  if (value == null) return;
  draggingValue.value = value;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", value);
  }
}

function onItemDragOver(e: DragEvent): void {
  if (!props.reorderable || draggingValue.value == null) return;
  e.preventDefault(); // required to allow a drop
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  const el = itemElFromEvent(e);
  const value = el?.dataset.otoggleValue ?? null;
  if (el == null || value == null || value === draggingValue.value) {
    dropTargetValue.value = null;
    return;
  }
  // Pointer past the item's midpoint → drop after it, else before it.
  const rect = el.getBoundingClientRect();
  dropBefore.value = isVertical.value
    ? e.clientY < rect.top + rect.height / 2
    : e.clientX < rect.left + rect.width / 2;
  dropTargetValue.value = value;
}

function onItemDrop(e: DragEvent): void {
  if (!props.reorderable) return;
  e.preventDefault();
  const from = draggingValue.value ?? e.dataTransfer?.getData("text/plain") ?? null;
  const to = dropTargetValue.value;
  if (from != null && to != null && from !== to) {
    emit("reorder", { from, to, before: dropBefore.value });
  }
  clearDrag();
}

function onItemDragEnd(): void {
  clearDrag();
}

/**
 * Listeners are attached only in reorderable mode so non-reorderable groups
 * keep their existing (listener-free) DOM contract.
 */
const dragListeners = computed(() =>
  props.reorderable
    ? {
        onDragstart: onItemDragStart,
        onDragover: onItemDragOver,
        onDrop: onItemDrop,
        onDragend: onItemDragEnd,
      }
    : {},
);

/** Provide drag state to OToggleGroupItem descendants */
const context = computed<ToggleGroupContext>(() => ({
  reorderable: props.reorderable,
  reorderGrip: props.reorderGrip,
  draggingValue: draggingValue.value,
  dropTargetValue: dropTargetValue.value,
  dropBefore: dropBefore.value,
  isVertical: isVertical.value,
}));

provide(TOGGLE_GROUP_CONTEXT_KEY, context);
</script>

<template>
  <!-- With label: wrap in a flex container so the label and toggle bar sit
       together. Without label: render the ToggleGroupRoot directly to keep
       the existing inline-flex/sizing contract. -->
  <ODropdown v-if="asDropdown" v-bind="rootAttrs" side="bottom" align="start">
    <template #trigger>
      <OButton
        variant="outline"
        size="sm-toolbar"
        icon-right="arrow-drop-down"
        class="shrink-0"
        :disabled="disabled"
        :aria-describedby="describedBy"
        :data-test="dropdownTestId"
      >
        <OToggleGroupMenuScope mode="trigger" :is-active="isActiveValue" :select="selectValue">
          <slot />
        </OToggleGroupMenuScope>
      </OButton>
    </template>
    <OToggleGroupMenuScope mode="menu" :is-active="isActiveValue" :select="selectValue">
      <slot />
    </OToggleGroupMenuScope>
  </ODropdown>

  <div v-else-if="hasLabel" v-bind="rootAttrs" :class="wrapperClasses">
    <span
      :id="labelId"
      :class="[
        'o-input-label text-compact leading-tight select-none',
        disabled
          ? 'text-input-label-text-disabled font-normal'
          : 'text-input-label-text font-medium',
      ]"
    >
      <slot name="label">{{ label }}</slot>
    </span>

    <ToggleGroupRoot
      :type="type"
      :model-value="rekaModelValue"
      :disabled="disabled"
      :orientation="orientation"
      :data-variant="variant"
      :aria-labelledby="labelId"
      :aria-disabled="disabled ? 'true' : undefined"
      :aria-describedby="describedBy"
      :class="[
        'relative inline-flex items-stretch',
        orientation === 'vertical' ? 'flex-col' : 'flex-row',
        'bg-toggle-track-bg rounded-default p-0.5',
        orientation !== 'vertical' &&
          'max-md:max-w-full max-md:overflow-x-auto @max-4xl/page:max-w-full @max-4xl/page:overflow-x-auto',
      ]"
      v-bind="dragListeners"
      @update:model-value="
        (v) => {
          if (type === 'single' && (v === null || v === undefined || v === '')) {
            if (deselectable) emit('update:modelValue', null);
            return;
          }
          emit('update:modelValue', v);
        }
      "
    >
      <!-- Sliding active-selection indicator (opt-in via animatedSelection) -->
      <div
        v-if="animate"
        ref="indicatorRef"
        aria-hidden="true"
        :class="indicatorClasses"
        :style="indicatorStyle"
      />
      <slot />
    </ToggleGroupRoot>
  </div>

  <ToggleGroupRoot
    v-else
    :type="type"
    :model-value="rekaModelValue"
    :disabled="disabled"
    :orientation="orientation"
    :data-variant="variant"
    :class="[
      'relative inline-flex items-stretch',
      orientation === 'vertical' ? 'flex-col' : 'flex-row',
      'bg-toggle-track-bg rounded-default p-0.5',
      'border-toggle-border border',
      // Wrapped toggle chips read as two unrelated controls, so the strip scrolls within its track.
      orientation !== 'vertical' &&
        'max-md:max-w-full max-md:overflow-x-auto @max-4xl/page:max-w-full @max-4xl/page:overflow-x-auto',
    ]"
    :aria-describedby="describedBy"
    v-bind="{ ...rootAttrs, ...dragListeners }"
    @update:model-value="
      (v) => {
        if (type === 'single' && (v === null || v === undefined || v === '')) {
          if (deselectable) emit('update:modelValue', null);
          return;
        }
        emit('update:modelValue', v);
      }
    "
  >
    <!-- Sliding active-selection indicator (opt-in via animatedSelection) -->
    <div
      v-if="animate"
      ref="indicatorRef"
      aria-hidden="true"
      :class="indicatorClasses"
      :style="indicatorStyle"
    />
    <slot />
  </ToggleGroupRoot>
</template>
