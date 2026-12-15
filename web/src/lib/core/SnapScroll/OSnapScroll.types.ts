// Copyright 2026 OpenObserve Inc.

/**
 * OSnapScroll — tracks which of its sections is in view and scrolls to one on
 * request. Children mark sections with `data-snap-section="<id>"` and, inside
 * one, the heading that takes focus after a jump with `data-snap-heading`.
 */
export interface OSnapScrollProps {
  /** Id of the section currently in view (v-model:active). */
  active?: string;
}

export interface OSnapScrollEmits {
  (e: "update:active", id: string): void;
}

export interface OSnapScrollSlots {
  default: () => unknown;
}

export interface OSnapScrollExpose {
  /** Scroll so the section's start is at the top and focus its `[data-snap-heading]`, if any. */
  scrollToSection: (id: string) => void;
  /** Bring a descendant into view, centred, without animating. */
  revealElement: (el: HTMLElement) => void;
}
