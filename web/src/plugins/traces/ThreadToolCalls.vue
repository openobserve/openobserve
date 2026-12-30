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
  <div v-if="toolCalls.length > 0" class="thread-tools-thread">
    <!-- One-way reveal (collapsed mode): clicking shows the calls and removes the pill. -->
    <button v-if="!shown" class="tt-toggle" @click="shown = true">
      <span class="tt-zz bg-border-strong"></span>
      <span class="tt-pill border-border-default bg-surface-base border">
        <span class="tt-count text-text-secondary">
          {{ toolCalls.length }}
          {{
            toolCalls.length === 1
              ? t("traces.threadToolCalls.toolCall")
              : t("traces.threadToolCalls.toolCalls")
          }}
          · {{ formatTraceDuration(totalToolDuration(toolCalls)) }}
        </span>
        <span class="tt-link text-thread-tool-link">{{
          t("traces.threadToolCalls.showCalls")
        }}</span>
      </span>
      <span class="tt-zz bg-border-strong"></span>
    </button>

    <div v-else class="tt-body">
      <div
        v-for="tool in shownCalls"
        :key="tool.span_id"
        class="thread-tool relative before:absolute before:inset-y-0 before:start-0 before:w-0.5 before:rounded-full before:content-['']"
        :class="{
          'thread-tool--open': expandedTools.has(tool.span_id),
          'thread-tool--failed before:bg-status-error-text': failed(tool),
          'thread-tool--ok before:bg-status-success-text': !failed(tool) && !tool.synthetic,
        }"
        :data-test="`thread-tool-${tool.span_id}`"
      >
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- the row click is a mouse shortcut; the chevron button inside is the keyboard control -->
        <div class="thread-tool-row text-text-secondary" @click="toggleTool(tool.span_id)">
          <OButton
            variant="ghost-muted"
            size="icon-chip"
            :icon-left="expandedTools.has(tool.span_id) ? 'expand-more' : 'chevron-right'"
            :aria-expanded="expandedTools.has(tool.span_id)"
            :aria-label="
              expandedTools.has(tool.span_id) ? t('common.collapse') : t('common.expand')
            "
            :data-test="`thread-tool-toggle-${tool.span_id}`"
            @click.stop="toggleTool(tool.span_id)"
          />
          <OIcon name="build" size="xs" class="thread-tool-row__icon" />
          <span
            class="thread-tool-row__name"
            :class="failed(tool) ? 'text-status-error-text' : 'text-text-body'"
            >{{ toolName(tool) }}</span
          >
          <!-- Collapsed card: one summary line of the arguments. -->
          <span
            v-if="!expandedTools.has(tool.span_id)"
            class="text-2xs text-text-secondary min-w-0 flex-1 truncate font-mono"
            >{{ summaryLine(tool) }}</span
          >
          <span v-else class="flex-1" />
          <OBadge
            v-if="failed(tool)"
            variant="error-outline"
            size="xs"
            :data-test="`thread-tool-error-${tool.span_id}`"
            >{{ t("common.error") }}</OBadge
          >
          <span
            v-if="!tool.synthetic"
            class="text-2xs text-text-secondary shrink-0 font-mono"
            :data-test="`thread-tool-duration-${tool.span_id}`"
            >{{ formatTraceDuration(Number(tool.duration)) }}</span
          >
          <OButton
            v-if="!tool.synthetic"
            variant="ghost-muted"
            size="icon-chip"
            icon-left="open-in-new"
            class="thread-tool-row__view"
            :aria-label="t('traces.threadToolCalls.openSpanDetails')"
            @click.stop="emit('span-selected', tool.span_id, String(tool.trace_id))"
          >
            <OTooltip :content="t('traces.threadToolCalls.openSpanDetails')" />
          </OButton>
        </div>

        <div
          v-if="expandedTools.has(tool.span_id)"
          class="thread-tool-body bg-surface-base border-border-default border-t border-dashed"
        >
          <div
            v-if="failed(tool)"
            class="thread-tool-body__section"
            :data-test="`thread-tool-error-type-${tool.span_id}`"
          >
            <div class="thread-tool-body__label text-text-secondary">
              {{ t("traces.threadToolCalls.errorType") }}
            </div>
            <div class="thread-tool-body__pre border-border-default text-text-heading">
              <span v-if="errorOf(tool)" class="thread-tool-body__error text-status-error-text">{{
                errorOf(tool)
              }}</span>
              <span v-else class="text-text-secondary">—</span>
            </div>
          </div>
          <div class="thread-tool-body__section" data-test="thread-tool-arguments">
            <div class="thread-tool-body__label text-text-secondary">
              {{ t("traces.threadToolCalls.arguments") }}
            </div>
            <div class="thread-tool-body__pre border-border-default text-text-heading">
              <template v-if="payloads.get(tool.span_id)?.args">
                <div v-for="(line, i) in payloads.get(tool.span_id)!.args" :key="i">
                  <span class="thread-tool-body__key text-text-link">{{ line.key + ": " }}</span
                  ><span class="text-text-heading">{{ line.value }}</span>
                </div>
              </template>
              <template v-else>{{ payloads.get(tool.span_id)?.argsText ?? "" }}</template>
            </div>
          </div>
          <div class="thread-tool-body__section" data-test="thread-tool-result">
            <div class="thread-tool-body__label text-text-secondary">
              {{ t("traces.threadToolCalls.result") }}
            </div>
            <div class="thread-tool-body__pre border-border-default text-text-heading">
              <template v-if="payloads.get(tool.span_id)?.result">
                <div v-for="(line, i) in shownResultLines(tool.span_id)" :key="i">
                  <span class="thread-tool-body__key text-text-link">{{ line.key + ": " }}</span
                  ><span class="text-text-heading">{{ line.value }}</span>
                </div>
                <div v-if="resultCut(tool)">…</div>
              </template>
              <template v-else>{{ shownResult(tool) }}</template>
            </div>
            <OButton
              v-if="resultCut(tool)"
              variant="link"
              class="text-2xs mt-1 self-start"
              :data-test="`thread-tool-show-json-${tool.span_id}`"
              @click="showFullResult(tool.span_id)"
            >
              {{ t("traces.threadToolCalls.showJson", { n: resultLineCount(tool) }) }}
            </OButton>
          </div>
          <BehindThisStep v-if="explain(tool.span_id)" :step="explain(tool.span_id)!" />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { getInputRaw, getOutputRaw } from "./threadView.utils";
import BehindThisStep from "./BehindThisStep.vue";
import { REQUEST_TIMELINE_KEY, stepToExplain } from "./timeAttribution";
import {
  firstPayloadLines,
  payloadLineCount,
  payloadLines,
  toolErrorType,
  type PayloadLine,
} from "./toolPayload";
import { formatTraceDuration } from "@/utils/formatters";

const props = defineProps<{
  /** The turn's tool calls: execute_tool spans (name/args/result/status/duration). */
  toolCalls: any[];
  /** Start behind the "N tool calls · Show calls" pill (Session Detail collapsed body). */
  collapsed?: boolean;
  /** Only the failed calls: the thread's Errors filter. */
  failedOnly?: boolean;
  /** Error text by span id, where the caller read it with the shared error-text rule. */
  errorTexts?: ReadonlyMap<string, string>;
}>();
const emit = defineEmits<{ (e: "span-selected", spanId: string, traceId: string): void }>();

const { t } = useI18nTyped();

const RESULT_LINES = 6;

// Provided by TraceDetails only: a call that failed or ran slow shows what was behind it.
const timeline = inject(REQUEST_TIMELINE_KEY, null);
const explain = (spanId: string) => stepToExplain(timeline, spanId);

// One-way reveal for the whole group; per-tool rows expand independently.
const shown = ref(!props.collapsed);
const expandedTools = ref<Set<string>>(new Set());
const fullResults = ref<Set<string>>(new Set());

let seenCallIds = new Set<string>();
watch(
  () => props.toolCalls,
  (calls) => {
    const nextExpanded = new Set<string>();
    const nextSeen = new Set<string>();
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      nextSeen.add(c.span_id);
      if (seenCallIds.has(c.span_id)) {
        if (expandedTools.value.has(c.span_id)) nextExpanded.add(c.span_id);
      } else if (i === 0 || c.span_status === "ERROR" || explain(c.span_id)) {
        nextExpanded.add(c.span_id);
      }
    }
    seenCallIds = nextSeen;
    expandedTools.value = nextExpanded;
  },
  { immediate: true },
);

function failed(tool: { span_status?: unknown }): boolean {
  return tool.span_status === "ERROR";
}

function errorOf(tool: Record<string, unknown>): string | undefined {
  return props.errorTexts?.get(String(tool.span_id)) || toolErrorType(tool);
}

const shownCalls = computed(() =>
  props.failedOnly ? props.toolCalls.filter(failed) : props.toolCalls,
);

function toolName(tool: any): string {
  return tool.tool_name || tool.gen_ai_tool_name || tool.operation_name || "";
}

function toolArgs(tool: any): unknown {
  return getInputRaw(tool) || tool.gen_ai_tool_call_arguments || tool.tool_args;
}

function renderPreviewValue(item: unknown, limit: number): string {
  if (item === null || item === undefined) return String(item);
  if (typeof item === "string") return JSON.stringify(item.slice(0, limit));
  if (typeof item === "object") return Array.isArray(item) ? "[…]" : "{…}";
  return String(item);
}

function boundedObjectPreview(value: unknown, limit = 512): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return String(value).slice(0, limit);
  const parts: string[] = [];
  let length = 0;
  let truncated = false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (length >= limit) {
        truncated = true;
        break;
      }
      const piece = renderPreviewValue(value[i], limit);
      parts.push(piece);
      length += piece.length + 2;
    }
    return `[${parts.join(", ")}${truncated ? ", …" : ""}]`;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    if (length >= limit) {
      truncated = true;
      break;
    }
    const piece = `${JSON.stringify(key)}: ${renderPreviewValue(record[key], limit)}`;
    parts.push(piece);
    length += piece.length + 2;
  }
  return `{${parts.join(", ")}${truncated ? ", …" : ""}}`;
}

function summaryLine(tool: any): string {
  const args = toolArgs(tool);
  // Slice before trimming so huge leading/trailing strings are never copied in full.
  const preview =
    typeof args === "string" ? args.slice(0, 2048).trim() : boundedObjectPreview(args);
  return preview.replace(/\s+/g, " ").slice(0, 160);
}

function resultPayload(tool: Record<string, unknown>): unknown {
  return getOutputRaw(tool) || tool.gen_ai_tool_call_result;
}

interface ToolPayload {
  args?: PayloadLine[];
  argsText: string;
  result?: PayloadLine[];
  resultText: string;
  resultPreview: string;
  count: number;
}

interface CachedToolPayload {
  argsRaw: unknown;
  resultRaw: unknown;
  statusMessage: unknown;
  synthetic: unknown;
  payload: ToolPayload;
}

const payloadCache = new Map<string, CachedToolPayload>();

const payloads = computed(() => {
  const expanded = new Map<string, ToolPayload>();
  const activeIds = new Set<string>();
  for (const tool of shownCalls.value) {
    activeIds.add(tool.span_id);
    if (!expandedTools.value.has(tool.span_id)) continue;
    const argsRaw = toolArgs(tool);
    const resultRaw = resultPayload(tool);
    const cached = payloadCache.get(tool.span_id);
    if (
      cached &&
      cached.argsRaw === argsRaw &&
      cached.resultRaw === resultRaw &&
      cached.statusMessage === tool.status_message &&
      cached.synthetic === tool.synthetic
    ) {
      expanded.set(tool.span_id, cached.payload);
      continue;
    }
    const args = payloadLines(argsRaw);
    const result = payloadLines(resultRaw);
    const text = result
      ? ""
      : plainPayload(resultRaw) ||
        tool.status_message ||
        (tool.synthetic ? t("traces.threadToolCalls.noResult") : t("traces.threadToolCalls.empty"));
    const textLines = result ? [] : text.split("\n");
    const payload: ToolPayload = {
      args,
      argsText: args ? "" : plainPayload(argsRaw),
      result,
      resultText: text,
      resultPreview:
        textLines.length <= RESULT_LINES
          ? text
          : `${textLines.slice(0, RESULT_LINES).join("\n")}\n…`,
      count: result ? payloadLineCount(result) : textLines.length,
    };
    payloadCache.set(tool.span_id, {
      argsRaw,
      resultRaw,
      statusMessage: tool.status_message,
      synthetic: tool.synthetic,
      payload,
    });
    expanded.set(tool.span_id, payload);
  }
  for (const id of payloadCache.keys()) {
    if (!activeIds.has(id)) payloadCache.delete(id);
  }
  return expanded;
});

function resultLineCount(tool: { span_id: string }): number {
  return payloads.value.get(tool.span_id)?.count ?? 0;
}

function resultCut(tool: { span_id: string }): boolean {
  return resultLineCount(tool) > RESULT_LINES && !fullResults.value.has(tool.span_id);
}

function shownResultLines(spanId: string): PayloadLine[] {
  const lines = payloads.value.get(spanId)?.result ?? [];
  return fullResults.value.has(spanId) ? lines : firstPayloadLines(lines, RESULT_LINES);
}

function shownResult(tool: any): string {
  const payload = payloads.value.get(tool.span_id);
  if (!payload) return "";
  return fullResults.value.has(tool.span_id) ? payload.resultText : payload.resultPreview;
}

function showFullResult(spanId: string) {
  fullResults.value = new Set(fullResults.value).add(spanId);
}

function toggleTool(spanId: string) {
  const next = new Set(expandedTools.value);
  if (next.has(spanId)) next.delete(spanId);
  else next.add(spanId);
  expandedTools.value = next;
}

/** Summed span `duration`s, in microseconds. */
function totalToolDuration(tools: any[]): number {
  let sum = 0;
  for (const t of tools) sum += Number(t.duration) || 0;
  return sum;
}

// `payloadLines` is undefined only for text it could not read, so parsing it again cannot help.
function plainPayload(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
</script>

<style scoped>
/* keep(complex-state): the tiled SVG zigzag artwork (masked so it takes a theme
   token) plus the nested per-tool open/hover state cascade the utility layer
   cannot express. */
/* Tool thread — collapsed "Show calls" pill (redesign mockup .tools-thread). */
.thread-tools-thread {
  margin: 0.5rem 0;

  .tt-toggle {
    display: flex;
    align-items: center;
    width: 100%;
    background: none;
    border: 0;
    padding: 0.125rem 0;
    cursor: pointer;
  }

  /* Zigzag rule: the SVG is a MASK (stroke=black → alpha 1), so the visible
     colour comes from background-color and follows the theme token. A colour
     baked into the data-URI could not. */
  .tt-zz {
    flex: 1;
    min-width: 1rem;
    height: 0.75rem;
    --tt-zz-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='8' height='12'%3E%3Cpath d='M0 9L4 3L8 9' fill='none' stroke='black' stroke-width='1.4'/%3E%3C/svg%3E")
      repeat-x center;
    -webkit-mask: var(--tt-zz-mask);
    mask: var(--tt-zz-mask);
    opacity: 0.7;
  }

  .tt-pill {
    flex: none;
    margin: 0 0.75rem;
    display: inline-flex;
    flex-direction: column;
    align-items: center;
    gap: 0.125rem;
    padding: 0.5rem 1.125rem;
    border-radius: 0.625rem;
    box-shadow: var(--shadow-glow-2xs-geom) color-mix(in srgb, var(--color-black) 4%, transparent);
    transition:
      box-shadow 0.15s ease,
      border-color 0.15s ease;
  }

  .tt-toggle:hover .tt-pill {
    box-shadow: var(--shadow-glow-md-geom) color-mix(in srgb, var(--color-black) 10%, transparent);
  }

  .tt-count {
    font-size: var(--text-xs);
    font-weight: 600;
    white-space: nowrap;
  }

  .tt-link {
    font-size: var(--text-xs);
    font-weight: 650;
  }

  .tt-body {
    padding-top: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }
}

/* Dash0-style rows: a bar on the left says how the call ended; only a failed one colours its name. */
.thread-tool-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.45rem 0.5rem 0.45rem 0.25rem;
  border-radius: var(--radius-default);
  font-size: var(--text-xs);
  cursor: pointer;
  transition: background 120ms ease;

  &:hover {
    background: color-mix(in srgb, var(--color-text-body) 5%, transparent);
  }
}

.thread-tool-row__icon {
  width: 1.125rem;
  height: 1.125rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--text-base);
}

.thread-tool-row__name {
  font-family: var(--font-mono);
  font-weight: 500;
}

.thread-tool-body {
  padding: 0.75rem 0.875rem;
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}

.thread-tool-body__section {
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}

.thread-tool-body__label {
  font-size: var(--text-3xs);
  font-weight: 600;
  letter-spacing: 0.06rem;
  text-transform: uppercase;
}

.thread-tool-body__pre {
  margin: 0;
  padding: 0.5rem 0.625rem;
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel panel border must not scale with text or it smears at fractional zoom */
  border-width: 1px;
  border-style: solid;
  border-radius: 0.25rem;
  background: color-mix(in srgb, var(--color-text-body) 4%, transparent);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 17.5rem;
  overflow: auto;
}

.thread-tool-body__key,
.thread-tool-body__error {
  font-weight: 600;
}
</style>
