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
  <nav
    class="flex min-h-0 flex-col"
    :aria-label="t('terraformExport.fileTree')"
    data-test="terraform-export-files"
  >
    <div class="border-border-default flex h-10 shrink-0 items-center gap-2 border-b px-3">
      <OIcon name="inventory-2" size="sm" class="text-text-secondary shrink-0" />
      <OTruncatedText class="font-mono text-xs font-semibold" data-test="terraform-export-root">{{
        root
      }}</OTruncatedText>
    </div>
    <ul class="min-h-0 flex-1 overflow-y-auto py-1" role="tree">
      <li v-for="row in rows" :key="row.node.path" role="treeitem" :aria-level="row.depth + 1">
        <OButton
          variant="row"
          block
          :active="row.node.kind === 'file' && row.node.path === selected"
          :aria-current="row.node.path === selected ? 'true' : undefined"
          :aria-expanded="row.node.kind === 'folder' ? !collapsed.has(row.node.path) : undefined"
          class="h-7 rounded-none px-0!"
          :data-test="`terraform-export-file-${row.node.path}`"
          @click="activate(row.node)"
        >
          <span class="flex h-full w-full min-w-0 items-center gap-1.5 ps-3 pe-3">
            <span
              v-for="depth in row.depth"
              :key="depth"
              class="border-border-default h-full w-3 shrink-0 border-s"
              aria-hidden="true"
            />
            <OIcon
              v-if="row.node.kind === 'folder'"
              :name="collapsed.has(row.node.path) ? 'chevron-right' : 'expand-more'"
              size="xs"
              class="text-text-secondary shrink-0"
            />
            <OIcon
              :name="iconOf(row.node)"
              size="xs"
              class="shrink-0"
              :class="iconTone(row.node)"
            />
            <OTruncatedText class="min-w-0 flex-1 text-start font-mono text-xs">{{
              row.node.name
            }}</OTruncatedText>
            <span
              class="text-2xs shrink-0 tabular-nums"
              :class="isActive(row.node) ? 'opacity-80' : 'text-text-muted'"
              >{{ formatBytes(row.node.size) }}</span
            >
          </span>
        </OButton>
      </li>
    </ul>
  </nav>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { useI18nTyped } from "@/types/i18n";
import { formatBytes } from "@/utils/formatters";
import type { FileTreeNode } from "@/utils/terraformExport/fileTree";

const props = defineProps<{
  root: string;
  nodes: readonly FileTreeNode[];
  selected: string;
}>();

const emit = defineEmits<{ select: [path: string] }>();

const { t } = useI18nTyped();

const collapsed = ref(new Set<string>());

/** The visible rows in display order, each with its nesting depth. */
const rows = computed(() => {
  const out: { node: FileTreeNode; depth: number }[] = [];
  const walk = (nodes: readonly FileTreeNode[], depth: number) => {
    for (const node of nodes) {
      out.push({ node, depth });
      if (node.kind === "folder" && !collapsed.value.has(node.path)) walk(node.children, depth + 1);
    }
  };
  walk(props.nodes, 0);
  return out;
});

const activate = (node: FileTreeNode) => {
  if (node.kind === "file") {
    emit("select", node.path);
    return;
  }
  const next = new Set(collapsed.value);
  if (next.has(node.path)) next.delete(node.path);
  else next.add(node.path);
  collapsed.value = next;
};

const isActive = (node: FileTreeNode) => node.kind === "file" && node.path === props.selected;

const iconTone = (node: FileTreeNode) => {
  if (isActive(node)) return "";
  return node.kind === "folder" ? "text-text-secondary" : "text-accent";
};

const iconOf = (node: FileTreeNode): IconName => {
  if (node.kind === "folder") return collapsed.value.has(node.path) ? "folder" : "folder-open";
  if (node.path.endsWith(".tf")) return "code";
  if (node.path.endsWith(".json")) return "data-object";
  if (node.path.endsWith(".sh")) return "terminal";
  if (node.path.endsWith(".js")) return "javascript";
  if (node.path.endsWith(".vrl")) return "function";
  return "description";
};
</script>
