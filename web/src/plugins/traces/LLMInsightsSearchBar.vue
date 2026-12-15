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

<!-- A trace matches when any of its spans matches the WHERE clause. -->
<template>
  <div class="min-w-64 flex-1" data-test="llm-insights-search">
    <div
      class="rounded-default bg-input-bg focus-within:border-input-border-focus focus-within:ring-focus-ring-accent flex h-[2.125rem] w-full items-center gap-1.5 border ps-2 pe-1 transition-[color,background-color,border-color,box-shadow] duration-150 focus-within:ring-[0.0625rem]"
      :class="error ? 'border-error-600' : 'border-input-border hover:border-input-border-hover'"
    >
      <OIcon name="search" size="sm" class="shrink-0" />
      <div
        v-if="clauses.length"
        class="flex max-w-[60%] shrink-0 items-center gap-1 overflow-x-auto"
        data-test="llm-insights-search-chips"
      >
        <span
          v-for="(clause, i) in clauses"
          :key="`${i}-${clause}`"
          class="rounded-default border-border-default bg-surface-subtle text-text-body inline-flex h-6 max-w-96 min-w-24 items-center gap-0.5 border ps-1.5 font-mono text-xs"
          data-test="llm-insights-search-chip"
        >
          <OTruncatedText as="span" class="block min-w-0 flex-1">{{ clause }}</OTruncatedText>
          <OButton
            variant="ghost"
            size="icon-xs-sq"
            class="shrink-0"
            :aria-label="t('llmInsightsDrill.searchRemoveClause', { clause })"
            data-test="llm-insights-search-chip-remove"
            @click="removeClause(i)"
          >
            <OIcon name="close" size="xs" />
          </OButton>
        </span>
      </div>
      <div class="llm-insights-search-editor relative h-full min-w-0 flex-1 py-1.5">
        <CodeQueryEditor
          ref="editorRef"
          editor-id="llm-insights-search-editor"
          v-model:query="draft"
          :keywords="effectiveKeywords"
          :suggestions="effectiveSuggestions"
          :field-value-resolver="resolveFieldValues"
          :values-time-range="valuesTimeRange"
          :show-line-numbers="false"
          :sticky-scroll="false"
          :debounce-time="100"
          filter-mode
          language="sql"
          @run-query="apply"
          @focus="bindEnter"
        />
        <span
          v-if="!draft && !clauses.length"
          class="text-input-placeholder pointer-events-none absolute inset-y-0 start-0 flex items-center overflow-hidden ps-2 text-sm whitespace-nowrap"
        >
          {{ t("llmInsightsDrill.searchPlaceholder") }}
        </span>
      </div>
      <span
        v-if="error"
        tabindex="0"
        role="img"
        class="text-error-600 flex shrink-0 items-center"
        :aria-label="t('llmInsightsDrill.searchFailed', { reason: error })"
        data-test="llm-insights-search-error"
      >
        <OIcon name="error-outline" size="sm" />
        <OTooltip :content="t('llmInsightsDrill.searchFailed', { reason: error })" />
      </span>
      <OButton
        v-if="draft || clauses.length"
        variant="ghost"
        size="icon-xs-sq"
        :aria-label="t('llmInsightsDrill.searchClear')"
        data-test="llm-insights-search-clear"
        @click="clear"
      >
        <OIcon name="close" size="sm" />
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import CodeQueryEditor from "@/components/CodeQueryEditor.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import useSqlSuggestions from "@/composables/useSuggestions";
import useStreams from "@/composables/useStreams";

const props = defineProps<{
  stream: string;
  /** The filter the page runs with now. */
  applied: string;
  /** The page's window (µs); value completion looks inside it. */
  startTime: number;
  endTime: number;
  /** Why the page's queries failed with this filter applied, or why it was refused. */
  error?: string;
  /** A filter the page took back off; the box shows it again to be fixed. */
  rejected?: string;
}>();
const emit = defineEmits<{ (e: "apply", query: string): void }>();

const { t } = useI18nTyped();
const store = useStore();
const { getStream } = useStreams(t);
const {
  autoCompleteData,
  effectiveKeywords,
  effectiveSuggestions,
  updateFieldKeywords,
  resolveFieldValues,
  setValuesTimeRange,
} = useSqlSuggestions();

const editorRef = ref<{ getValue?: () => string; editorObj?: any } | null>(null);
/** Splits a WHERE filter at its top-level ANDs; `or` reports a top-level OR. */
function scanTopLevel(query: string): { parts: string[]; or: boolean } {
  const parts: string[] = [];
  let or = false;
  let depth = 0;
  let quote = "";
  let start = 0;
  // The AND of `BETWEEN x AND y` belongs to the range, not the clause list.
  let inBetween = false;
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && /^\sor\s/i.test(query.slice(i, i + 4))) or = true;
    else if (depth === 0 && /^\sbetween\s/i.test(query.slice(i, i + 9))) inBetween = true;
    else if (depth === 0 && /^\sand\s/i.test(query.slice(i, i + 5))) {
      if (inBetween) inBetween = false;
      else {
        parts.push(query.slice(start, i));
        start = i + 5;
      }
      i += 4;
    }
  }
  parts.push(query.slice(start));
  return { parts, or };
}

/** Top-level AND clauses of a WHERE filter; a top-level OR keeps the filter whole, as removing one side would change its meaning. */
function splitClauses(query: string): string[] {
  const { parts, or } = scanTopLevel(query);
  if (or) return query.trim() ? [query.trim()] : [];
  return parts.map((p) => p.trim()).filter(Boolean);
}

// AND binds tighter than OR, so a clause with a top-level OR is bracketed before joining.
function joinClauses(list: string[]): string {
  if (list.length < 2) return list.join("");
  return list.map((c) => (scanTopLevel(c).or ? `(${c})` : c)).join(" and ");
}

const clauses = computed(() => splitClauses(props.applied));
// The box edits the next clause; applied ones show as chips beside it.
const draft = ref("");
// Monaco is set too: its debounced model update would otherwise write the old text back.
function setText(text: string) {
  editorRef.value?.editorObj?.setValue?.(text);
  draft.value = text;
}
// Kept until the page takes the filter, so a refused one stays here to fix.
watch(
  () => props.applied,
  () => setText(""),
);
watch(
  () => props.rejected,
  (text) => {
    if (text) setText(text);
  },
);

const valuesTimeRange = computed(() => ({ startTime: props.startTime, endTime: props.endTime }));
watch(valuesTimeRange, (range) => setValuesTimeRange(range), { immediate: true });
onUnmounted(() => setValuesTimeRange(null));

// Field completion comes from the stream's schema; value completion asks the stream.
watch(
  () => props.stream,
  async (stream) => {
    autoCompleteData.value.org = store.state.selectedOrganization?.identifier ?? "";
    autoCompleteData.value.streamType = "traces";
    autoCompleteData.value.streamName = stream;
    if (!stream) {
      updateFieldKeywords([]);
      return;
    }
    const schema = await getStream(stream, "traces", true).catch(() => null);
    if (stream === props.stream) updateFieldKeywords(schema?.schema ?? []);
  },
  { immediate: true },
);

// Read from the editor: its model update is debounced, so a quick Enter would apply stale text.
function apply() {
  const text = (editorRef.value?.getValue?.() ?? draft.value).trim();
  const next = joinClauses([...new Set([...clauses.value, ...splitClauses(text)])]);
  // Both sides rebuilt, so an applied "a AND b" matches its own " and " join and does not reload.
  if (next === joinClauses(clauses.value)) setText("");
  else emit("apply", next);
}

function removeClause(index: number) {
  emit("apply", joinClauses(clauses.value.filter((_, i) => i !== index)));
}

function clear() {
  setText("");
  // An empty apply also drops a refused filter's error.
  if (props.applied || props.error) emit("apply", "");
}

defineExpose({ focus: () => editorRef.value?.editorObj?.focus?.() });

// Bound on first focus: the editor exists only once Monaco has loaded.
let enterBound = false;
async function bindEnter() {
  const editor = editorRef.value?.editorObj;
  if (enterBound || !editor?.addAction) return;
  enterBound = true;
  const { KeyCode } = await import("monaco-editor/esm/vs/editor/editor.api");
  editor.addAction({
    id: "o2.llmInsightsSearch.apply",
    label: t("llmInsightsDrill.searchApply"),
    keybindings: [KeyCode.Enter],
    // An open suggest list with nothing picked would otherwise take Enter as a newline; inside a value quote Enter closes the quote.
    precondition: "textInputFocus && !suggestWidgetHasFocusedSuggestion && !o2InValueQuote",
    run: apply,
  });
}
</script>

<style scoped>
/* keep(lib-override:code-query-editor): the search box draws surface and focus ring. */
.llm-insights-search-editor :deep(.logs-query-editor),
.llm-insights-search-editor :deep(.monaco-editor .scroll-decoration) {
  background: transparent;
  box-shadow: none;
}
.llm-insights-search-editor :deep(.monaco-editor),
.llm-insights-search-editor :deep(.monaco-editor-background),
.llm-insights-search-editor :deep(.monaco-editor .margin) {
  background-color: transparent;
}
/* One line: a vertical scrollbar only shows when the line is taller than the box. */
.llm-insights-search-editor :deep(.scrollbar.vertical) {
  display: none;
}
</style>
