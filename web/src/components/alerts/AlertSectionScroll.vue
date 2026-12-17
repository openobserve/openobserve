<!-- Copyright 2026 OpenObserve Inc. -->

<!-- Tracks which form section is in view and scrolls to one: children mark it with `data-snap-section`, its heading with `data-snap-heading`. -->

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";

const props = defineProps<{
  /** Id of the section in view (v-model:active). */
  active?: string;
}>();
const emit = defineEmits<{ "update:active": [id: string] }>();

const root = ref<HTMLElement | null>(null);
const content = ref<HTMLElement | null>(null);

// The section whose start has crossed this share of the viewport is the current one.
const SPY_BAND = 0.3;
// A reveal hands focus to the element at once; a dropdown opened during a smooth glide closes on its next scroll event.
const REVEAL_BEHAVIOR: ScrollBehavior = "instant";
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

const motionBehavior = (): ScrollBehavior =>
  window.matchMedia?.(REDUCED_MOTION)?.matches === true ? "instant" : "smooth";

const sections = (): HTMLElement[] =>
  root.value ? Array.from(root.value.querySelectorAll<HTMLElement>("[data-snap-section]")) : [];

// Focus follows the jump so the next Tab starts in the picked section.
const scrollToSection = (id: string): void => {
  const section = sections().find((el) => el.dataset.snapSection === id);
  if (!section) return;
  section.scrollIntoView({ behavior: motionBehavior(), block: "start" });
  section.querySelector<HTMLElement>("[data-snap-heading]")?.focus({ preventScroll: true });
};

/** Brings a descendant into view, centred, without animating. */
const revealElement = (el: HTMLElement): void => {
  if (!root.value?.contains(el)) return;
  el.scrollIntoView({ behavior: REVEAL_BEHAVIOR, block: "center" });
};

const updateActive = (): void => {
  const list = sections();
  if (!list.length) return;
  let id = list[0].dataset.snapSection ?? "";
  const band = window.innerHeight * SPY_BAND;
  for (const section of list) {
    if (section.getBoundingClientRect().top <= band) id = section.dataset.snapSection ?? id;
  }
  if (id && id !== props.active) emit("update:active", id);
};

let frame = 0;
const onAnyScroll = (): void => {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    updateActive();
  });
};

let resizeObserver: ResizeObserver | null = null;
onMounted(() => {
  document.addEventListener("scroll", onAnyScroll, { capture: true, passive: true });
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(updateActive);
    if (root.value) resizeObserver.observe(root.value);
    if (content.value) resizeObserver.observe(content.value);
  }
  updateActive();
});

onBeforeUnmount(() => {
  document.removeEventListener("scroll", onAnyScroll, { capture: true });
  resizeObserver?.disconnect();
  if (frame) cancelAnimationFrame(frame);
});

defineExpose({ scrollToSection, revealElement });
</script>

<template>
  <div ref="root" data-test="alert-section-scroll" class="min-h-0">
    <div ref="content">
      <slot />
    </div>
  </div>
</template>
