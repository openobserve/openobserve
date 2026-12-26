<script setup lang="ts">
// Copyright 2026 OpenObserve Inc.
// Internal component — not exported from lib/index.ts directly.
// Rendered recursively by OTree for each node in the tree.

import { computed, inject } from "vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { CheckboxModelValue } from "@/lib/forms/Checkbox/OCheckbox.types";
import { raw } from "@/types/i18n";
import { TREE_CONTEXT_KEY } from "./OTree.context";
import type { TreeNode, TreeNodeKey } from "./OTree.types";

const props = defineProps<{
  node: TreeNode;
  depth: number;
}>();

const ctx = inject(TREE_CONTEXT_KEY)!;

const key = computed<TreeNodeKey>(() => props.node[ctx.nodeKey] as TreeNodeKey);

const isLeaf = computed(() => !props.node.children || props.node.children.length === 0);

const isExpanded = computed(() => ctx.expanded.has(key.value));

const isDisabled = computed(() => !!props.node.disabled);

// ── Visibility (filter) ────────────────────────────────────────────────────

/**
 * Whether this node itself matches the current filter.
 */
const selfMatches = computed((): boolean => {
  if (!ctx.filter) return true;
  return ctx.filterMethod(props.node, ctx.filter);
});

/**
 * Whether any descendant matches — used to keep parent nodes visible
 * even when the parent's own label doesn't match.
 */
function anyDescendantMatches(node: TreeNode): boolean {
  if (!node.children?.length) {
    return ctx.filterMethod(node, ctx.filter);
  }
  return node.children.some(
    (child) => ctx.filterMethod(child, ctx.filter) || anyDescendantMatches(child),
  );
}

const visible = computed((): boolean => {
  if (!ctx.filter) return true;
  return selfMatches.value || anyDescendantMatches(props.node);
});

// ── Tick state ────────────────────────────────────────────────────────────

const leafKeys = computed<TreeNodeKey[]>(() => {
  function collect(node: TreeNode): TreeNodeKey[] {
    if (!node.children?.length) return [node[ctx.nodeKey] as TreeNodeKey];
    return node.children.flatMap(collect);
  }
  return collect(props.node);
});

const tickedSet = computed(() => new Set(ctx.ticked));

/** How many of this node's leaves are ticked */
const tickedLeafCount = computed(() => leafKeys.value.filter((k) => tickedSet.value.has(k)).length);

const checkboxState = computed<boolean | "indeterminate">(() => {
  if (isLeaf.value) return tickedSet.value.has(key.value);
  const count = tickedLeafCount.value;
  if (count === 0) return false;
  if (count === leafKeys.value.length) return true;
  return "indeterminate";
});

// ── Handlers ──────────────────────────────────────────────────────────────

function toggleExpand() {
  if (isLeaf.value) return;
  ctx.toggleExpanded(key.value);
}

function onArrow(expand: boolean, event: KeyboardEvent) {
  if (isLeaf.value || isExpanded.value === expand) return;
  event.preventDefault();
  toggleExpand();
}

function onTickChange(newVal: CheckboxModelValue) {
  const ticked = newVal === true;
  if (isLeaf.value) {
    ctx.setLeafTicked(key.value, ticked);
  } else {
    // Tick or untick all descendant leaves
    const targetState = checkboxState.value !== true;
    ctx.setLeavesTicked(leafKeys.value, targetState);
  }
}
</script>

<template>
  <li
    v-if="visible"
    role="treeitem"
    :aria-selected="checkboxState === true"
    :aria-expanded="!isLeaf ? isExpanded : undefined"
    :data-test="`o-tree-node-${String(key)}`"
    :data-test-checked="
      checkboxState === true
        ? 'true'
        : checkboxState === 'indeterminate'
          ? 'indeterminate'
          : 'false'
    "
    class="m-0 list-none p-0"
  >
    <!-- Node row ────────────────────────────────────────────────────── -->
    <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- Left and Right on the row's checkbox collapse and expand it -->
    <div
      class="rounded-default flex min-h-7 items-center gap-1 px-1 transition-colors duration-100 select-none"
      :class="
        !isLeaf
          ? 'hover:bg-tree-node-hover-bg cursor-pointer'
          : 'hover:bg-tree-node-hover-bg cursor-default'
      "
      @click="toggleExpand"
      @keydown.left="onArrow(false, $event)"
      @keydown.right="onArrow(true, $event)"
    >
      <!-- Expand / collapse arrow (parents only) -->
      <span
        v-if="!isLeaf"
        class="text-text-secondary flex size-4 shrink-0 items-center justify-center transition-transform duration-200 ease-in-out"
        :class="isExpanded ? 'rotate-0' : '-rotate-90'"
        aria-hidden="true"
      >
        <!-- Chevron-down SVG — crisp at all sizes -->
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="currentColor"
          class="size-3.5"
        >
          <path d="M7 10l5 5 5-5z" />
        </svg>
      </span>

      <!-- Leaf connector — └ elbow anchored under the chevron center -->
      <!--
        The children <ul> has ps-5 (1.25rem = 20px) indentation, so the
        connector span starts 20px to the RIGHT of the parent row.
        The parent's chevron (size-4 = 16px) is centered at +8px from the
        parent flex start, so relative to the connector span start:
          chevronCenterX = 8px - 20px = -12px = -0.75rem
        Accounting for the 1px border center (subtract 0.5px):
          left = calc(-0.75rem - 0.5px)
        Arm width from that X to the right edge of the connector span (1rem):
          width = 1rem - (-0.75rem - 0.5px) = calc(1.75rem + 0.5px)
        The negative left overflows into the ul's padding area which is
        NOT clipped by overflow:hidden (clips to padding box, not content box).
      -->
      <span v-else class="relative w-4 shrink-0 self-stretch opacity-35" aria-hidden="true">
        <!-- Elbow connector. The 0.5px offsets are half the 1px hairline, so
             the stroke lands on the same physical line as the sibling connectors.
             `- -0.5px` is deliberate and means `+ 0.5px`: Tailwind's candidate
             scanner drops any class containing a literal `+`, so `w-[calc(…+…)]`
             silently compiles to NOTHING. Subtracting a negative is the only form
             that survives extraction. Verified against the compiled stylesheet. -->
        <!-- eslint-disable local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom -->
        <span
          class="rounded-bl-default absolute top-0 left-[calc(-0.75rem_-_0.5px)] h-[calc(50%_-_-0.5px)] w-[calc(1.75rem_-_-0.5px)] border-s border-b"
        />
        <!-- eslint-enable local/no-hardcoded-px -->
      </span>

      <!-- Checkbox (leaf = real tick; parent = tick-all shortcut) -->
      <OCheckbox
        :model-value="checkboxState"
        :disabled="isDisabled"
        :aria-label="raw(String(node.label ?? key))"
        size="sm"
        class="cursor-pointer"
        @click.stop
        @update:model-value="onTickChange"
      />

      <!-- Label -->
      <OTruncatedText
        class="text-text-body text-sm leading-snug"
        :class="isDisabled ? 'opacity-50' : ''"
      >
        {{ node.label }}
      </OTruncatedText>
    </div>

    <!-- Children (recursive) — animated expand/collapse ──────────── -->
    <div
      v-if="!isLeaf"
      class="grid overflow-hidden transition-[grid-template-rows] duration-200 ease-in-out"
      :style="{ gridTemplateRows: isExpanded ? '1fr' : '0fr' }"
    >
      <ul role="group" class="m-0 min-h-0 list-none overflow-hidden p-0 ps-5">
        <template v-if="isExpanded">
          <OTreeNode
            v-for="child in node.children"
            :key="child[ctx.nodeKey] as TreeNodeKey"
            :node="child"
            :depth="depth + 1"
          />
        </template>
      </ul>
    </div>
  </li>
</template>
