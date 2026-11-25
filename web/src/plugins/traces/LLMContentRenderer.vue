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
  <div v-if="hasValidContent" class="llm-content-renderer h-full w-full">
    <!-- Tool-specific rendering -->
    <div v-if="isToolObservation && toolContent !== null" class="tool-content flex h-full flex-col">
      <div v-if="toolMetadata" class="mb-2 flex flex-wrap items-center gap-2">
        <OTag v-if="toolMetadata.name" type="toolMeta" value="tool" class="me-2">{{
          t("traces.lLMContentRenderer.tool", { name: toolMetadata.name })
        }}</OTag>
        <OTag v-if="toolMetadata.callId" type="toolMeta" value="callid">{{
          t("traces.lLMContentRenderer.callId", { callId: toolMetadata.callId })
        }}</OTag>
      </div>
      <div class="tool-data flex-1">
        <CodeQueryEditor
          :editor-id="`${editorIdPrefix}tool-json-viewer-${span?.llm_tool_call_id || 'unknown'}`"
          :query="toolContentJson"
          language="json"
          :read-only="true"
          :show-auto-complete="false"
          :show-line-numbers="false"
          :sticky-scroll="false"
          class="rounded-default h-full! max-h-full! min-h-25 w-full overflow-hidden"
        />
      </div>
    </div>

    <!-- Regular content rendering -->
    <div v-else class="content-wrapper" :class="shouldFillFormattedContent && 'h-full'">
      <!-- Truncated view -->
      <div
        v-if="!isExpanded && contentStats.shouldTruncate"
        :class="shouldFillFormattedContent && 'h-full'"
      >
        <!-- Formatted mode -->
        <div v-if="props.viewMode === 'formatted'" :class="shouldFillFormattedContent && 'h-full'">
          <div
            v-if="shouldRenderAsMessages"
            class="messages-view"
            :class="shouldFillSingleJsonMessage && 'h-full'"
          >
            <!-- eslint-disable local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom -->
            <div
              v-for="(msg, idx) in previewMessages"
              :key="idx"
              class="message-item mb-2"
              :class="shouldFillSingleJsonMessage && 'mb-0 flex h-full flex-col'"
              :style="{
                border: '1px solid var(--color-border-default)',
                borderRadius: '0.5rem',
              }"
            >
              <!-- eslint-enable local/no-hardcoded-px -->
              <!-- eslint-disable local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom -->
              <div
                class="message-role p-2 text-xs font-semibold capitalize"
                :style="{
                  backgroundColor: roleColor(msg.role),
                  borderBottom: '1px solid var(--color-border-default)',
                }"
              >
                <!-- eslint-enable local/no-hardcoded-px -->
                {{ roleLabel(msg.role) }}
              </div>
              <div
                v-if="isMessageJson(msg.content)"
                class="message-content-json text-compact bg-code-bg min-h-0 flex-1 p-2"
              >
                <CodeQueryEditor
                  :editor-id="`${editorIdPrefix}msg-json-editor-${idx}`"
                  :query="stringifyMessageContent(msg.content)"
                  language="json"
                  :read-only="true"
                  :show-auto-complete="false"
                  :show-line-numbers="false"
                  :sticky-scroll="false"
                  class="rounded-default h-full! max-h-full! min-h-25 w-full overflow-hidden"
                />
              </div>
              <div
                v-else
                class="message-content markdown-body bg-code-bg max-w-full min-w-0 overflow-x-auto p-2 wrap-anywhere"
                v-html="renderMarkdown(msg.content)"
              />
            </div>
          </div>
          <div v-else-if="isPlainText" class="text-content">
            <pre
              class="plain-text-content text-compact bg-code-bg rounded-default m-0 overflow-x-auto p-2 font-mono leading-normal wrap-break-word whitespace-pre-wrap"
              >{{ contentStats.previewText }}</pre>
          </div>
          <div v-else class="json-content">
            <CodeQueryEditor
              :editor-id="`truncated-formatted-json-viewer-${editorIdPrefix}`"
              :query="parsedContentJson"
              language="json"
              :read-only="true"
              :show-auto-complete="false"
              :show-line-numbers="false"
              :sticky-scroll="false"
              class="rounded-default h-full! max-h-full! min-h-25 w-full overflow-hidden"
            />
          </div>
        </div>

        <!-- JSON mode -->
        <div v-else class="json-content h-full!">
          <CodeQueryEditor
            :editor-id="`truncated-json-mode-viewer-${editorIdPrefix}`"
            :query="parsedContentJson"
            language="json"
            :read-only="true"
            :show-auto-complete="false"
            :show-line-numbers="false"
            :sticky-scroll="false"
            class="rounded-default h-full! max-h-full! min-h-25 w-full overflow-hidden"
          />
        </div>

        <div class="mt-2 text-center">
          <OButton
            variant="ghost-primary"
            size="sm"
            data-test="traces-llm-content-renderer-expand-btn"
            @click="isExpanded = true"
          >
            {{ t("traces.lLMContentRenderer.expandMore", { count: contentStats.remainingChars }) }}
          </OButton>
        </div>
      </div>

      <!-- Full content view -->
      <div v-else :class="shouldFillFormattedContent && 'h-full'">
        <!-- Formatted mode -->
        <div v-if="props.viewMode === 'formatted'" :class="shouldFillFormattedContent && 'h-full'">
          <div
            v-if="shouldRenderAsMessages"
            class="messages-view"
            :class="shouldFillSingleJsonMessage && 'h-full'"
          >
            <!-- eslint-disable local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom -->
            <div
              v-for="(msg, idx) in fullMessages"
              :key="idx"
              class="message-item mb-2"
              :class="shouldFillSingleJsonMessage && 'mb-0 flex h-full flex-col'"
              :style="{
                border: '1px solid var(--color-border-default)',
                borderRadius: '0.5rem',
              }"
            >
              <!-- eslint-enable local/no-hardcoded-px -->
              <!-- eslint-disable local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom -->
              <div
                class="message-role p-2 text-xs font-semibold capitalize"
                :style="{
                  backgroundColor: roleColor(msg.role),
                  borderBottom: '1px solid var(--color-border-default)',
                }"
              >
                <!-- eslint-enable local/no-hardcoded-px -->
                {{ roleLabel(msg.role) }}
              </div>
              <div
                v-if="msg.isJson"
                ref="jsonBoxes"
                class="message-content-json text-compact bg-code-bg flex-1 p-2"
                :class="shouldFillSingleJsonMessage ? 'min-h-0' : 'min-h-29'"
                :data-json-idx="idx"
              >
                <CodeQueryEditor
                  v-if="
                    shouldFillSingleJsonMessage || !canObserveVisibility || liveEditors.has(idx)
                  "
                  :editor-id="`${editorIdPrefix}msg-json-editor-full-${idx}`"
                  :query="msg.prettyJson"
                  language="json"
                  :read-only="true"
                  :show-auto-complete="false"
                  :show-line-numbers="false"
                  :sticky-scroll="false"
                  class="rounded-default h-full! max-h-full! min-h-25 w-full overflow-hidden"
                />
                <pre
                  v-else
                  data-test="traces-llm-content-renderer-json-placeholder"
                  class="text-text-body bg-card-glass-bg rounded-default m-0 h-25 w-full overflow-hidden ps-6.5 pt-0.75 font-mono text-xs leading-4.5 wrap-anywhere whitespace-pre-wrap"
                  >{{ msg.jsonPreview }}</pre>
              </div>
              <div
                v-else
                class="message-content markdown-body bg-code-bg max-w-full min-w-0 overflow-x-auto p-2 wrap-anywhere"
                v-html="msg.html"
              />
            </div>
          </div>
          <div v-else-if="isPlainText" class="text-content">
            <pre
              class="plain-text-content text-compact bg-code-bg rounded-default m-0 overflow-x-auto p-2 font-mono leading-normal wrap-break-word whitespace-pre-wrap"
              >{{ fullText }}</pre>
          </div>
          <div v-else class="json-content h-full">
            <CodeQueryEditor
              :editor-id="`full-formatted-json-viewer-${editorIdPrefix}`"
              :query="parsedContentJson"
              language="json"
              :read-only="true"
              :show-auto-complete="false"
              :show-line-numbers="false"
              :sticky-scroll="false"
              class="rounded-default h-full max-h-full! min-h-25 w-full overflow-hidden"
            />
          </div>
        </div>

        <!-- JSON mode -->
        <div v-else class="json-content">
          <CodeQueryEditor
            :editor-id="`full-json-mode-viewer-${editorIdPrefix}`"
            :query="parsedContentJson"
            language="json"
            :read-only="true"
            :show-auto-complete="false"
            :show-line-numbers="false"
            :sticky-scroll="false"
            class="rounded-default h-full max-h-full min-h-25 w-full overflow-hidden"
          />
        </div>

        <div v-if="contentStats.shouldTruncate" class="mt-2 text-center">
          <OButton variant="ghost-primary" size="sm" @click="isExpanded = false">
            {{ t("traces.lLMContentRenderer.collapse") }}
          </OButton>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  shallowRef,
  toRaw,
  watch,
} from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { extractGenAiPartText } from "./genAiParts";

const { t } = useI18nTyped();

const CodeQueryEditor = defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue"));
import OButton from "@/lib/core/Button/OButton.vue";
import OTag from "@/lib/core/Badge/OTag.vue";

const INITIAL_LINE_LIMIT = 15;
// The placeholder box fits five lines; a sixth is cut in half.
const JSON_PREVIEW_LINES = 5;
// An editor mounts just before its box scrolls into view.
// eslint-disable-next-line local/no-hardcoded-px -- IntersectionObserver margins parse px/% only — a rem value throws SyntaxError
const EDITOR_MOUNT_MARGIN = "200px 0px";
// The most recently viewed JSON messages keep their editor, so folds, selection and scroll
// position survive scrolling away and back. The cap keeps a long conversation from piling them up.
const MAX_LIVE_EDITORS = 50;

const props = defineProps({
  content: {
    type: [String, Object, Array],
    default: null,
  },
  observationType: {
    type: String,
    default: "span",
  },
  contentType: {
    type: String as () => "input" | "output",
    default: "input",
  },
  span: {
    type: Object,
    default: null,
  },
  viewMode: {
    type: String as () => "formatted" | "json",
    default: "formatted",
  },
  instanceId: {
    type: String,
    default: "",
  },
});

const editorIdPrefix = computed(() => (props.instanceId ? `${props.instanceId}-` : ""));

const isExpanded = ref(false);

// Tool observation type handling
const isToolObservation = computed(() => {
  return props.observationType === "execute_tool";
});

const toolMetadata = computed(() => {
  if (!isToolObservation.value || !props.span) return null;
  return {
    name: props.span.gen_ai_tool_name,
    callId: props.span.gen_ai_tool_call_id,
  };
});

const toolContent = computed(() => {
  if (!isToolObservation.value) return null;

  let content = null;
  if (props.span) {
    if (props.contentType === "input") {
      content = props.span.gen_ai_tool_call_arguments;
    } else {
      content = props.span.gen_ai_tool_call_result;
    }
  }

  // If tool-specific field is null/undefined, fall back to props.content
  if (content === null || content === undefined) {
    content = props.content;
  }

  // Check if content is the string "null"
  if (typeof content === "string") {
    const trimmed = content.trim();
    if (trimmed.toLowerCase() === "null" || trimmed === "") {
      return null;
    }
    // Try to parse string content as JSON
    try {
      return JSON.parse(content);
    } catch {
      return content;
    }
  }

  // Handle nested content structure: {content: [{type: "text", text: "..."}]}
  if (content && typeof content === "object") {
    // Check if it has the Anthropic content format
    if (content.content && Array.isArray(content.content) && content.content.length > 0) {
      const firstContent = content.content[0];
      if (firstContent.type === "text" && firstContent.text) {
        // Try to parse the inner text as JSON
        try {
          return JSON.parse(firstContent.text);
        } catch {
          // If parsing fails, return the text as-is
          return firstContent.text;
        }
      }
    }
  }

  return content;
});

// Check if we have valid content to render
const hasValidContent = computed(() => {
  // For tool observations, check toolContent instead
  if (isToolObservation.value) {
    return toolContent.value !== null && toolContent.value !== undefined;
  }

  // For regular content
  if (!props.content) return false;

  if (typeof props.content === "string") {
    const trimmed = props.content.trim();
    if (trimmed === "" || trimmed.toLowerCase() === "null") return false;
  }

  return true;
});

// Parse content
const parsedContent = computed(() => {
  if (!props.content) return null;

  try {
    if (typeof props.content === "string") {
      // Check for explicit "null" string before parsing
      const trimmed = props.content.trim();
      if (trimmed.toLowerCase() === "null" || trimmed === "") {
        return null;
      }
      // Try to parse as JSON
      const parsed = JSON.parse(props.content);
      // If parsing results in null, return null
      if (parsed === null) {
        return null;
      }
      return parsed;
    }

    // Handle nested content structure: {content: [{type: "text", text: "..."}]}
    if (props.content && typeof props.content === "object") {
      // Arrays fall through this branch; the cast only widens for the key lookup.
      const contentObj = props.content as Record<string, any>;
      // Check if it has the Anthropic content format
      if (
        contentObj.content &&
        Array.isArray(contentObj.content) &&
        contentObj.content.length > 0
      ) {
        const firstContent = contentObj.content[0];
        if (firstContent.type === "text" && firstContent.text) {
          // Try to parse the inner text as JSON
          try {
            const innerParsed = JSON.parse(firstContent.text);
            return innerParsed;
          } catch {
            // If parsing fails, return the text as-is
            return firstContent.text;
          }
        }
      }
    }

    return props.content;
  } catch {
    // Plain text
    return props.content;
  }
});

// Detect content type
const isMessagesArray = computed(() => {
  return (
    Array.isArray(parsedContent.value) &&
    parsedContent.value.length > 0 &&
    parsedContent.value.every((item: any) => item && typeof item === "object" && "role" in item)
  );
});

// Detect single message object (for output)
const isSingleMessage = computed(() => {
  return (
    parsedContent.value &&
    typeof parsedContent.value === "object" &&
    !Array.isArray(parsedContent.value) &&
    "role" in parsedContent.value
  );
});

// Detect content parts array (OpenAI/Anthropic output format: [{type: 'text', text: '...'}])
// This handles cases where the output is just an array of content parts without a role wrapper
const isContentPartsArray = computed(() => {
  return (
    Array.isArray(parsedContent.value) &&
    parsedContent.value.length > 0 &&
    parsedContent.value.every(
      (item: any) =>
        item &&
        typeof item === "object" &&
        "type" in item &&
        (item.type === "text" || item.type === "image_url" || item.type === "image"),
    )
  );
});

// Check if content should be rendered as messages (any format)
const shouldRenderAsMessages = computed(() => {
  return isMessagesArray.value || isSingleMessage.value || isContentPartsArray.value;
});

const isPlainText = computed(() => {
  // If parsedContent is different from original content, it means we successfully parsed JSON
  if (typeof props.content === "string") {
    try {
      JSON.parse(props.content);
      return false; // It's valid JSON, not plain text
    } catch {
      return true; // Can't parse as JSON, so it's plain text
    }
  }
  return false;
});

// Helper function to format content (handles string, array of parts, or object)
const formatContent = (content: any): string => {
  // Handle array content (OpenAI multimodal format: [{type: 'text', text: '...'}, {type: 'image_url', image_url: {...}}])
  //
  // The "[Image: …]" markers below stay English: renderMarkdown() matches them
  // with /\[Image: (https?:\/\/[^\]]+)\]/ to turn them into real markdown image
  // syntax, so a translated marker would never be rendered as an image.
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      const genAiText = extractGenAiPartText(part);
      if (part.type === "text" && part.text) {
        parts.push(part.text);
      } else if (genAiText != null) {
        // OTel GenAI v5 parts (reasoning, tool_call, tool_call_response, ...) —
        // kept in sync with the Thread tab via genAiParts.ts.
        parts.push(genAiText);
      } else if (part.type === "image_url" && part.image_url?.url) {
        parts.push(raw(`[Image: ${part.image_url.url}]`));
      } else if (part.type === "image" && part.source) {
        // Handle Anthropic-style image content
        parts.push(raw(`[Image: ${part.source.type || "base64"}]`));
      } else if (part.type === "blob") {
        // OTel GenAI v5 BlobPart — never show the raw base64 payload.
        parts.push(raw(`[${part.modality ?? "Blob"}: ${part.mime_type ?? "binary"}]`));
      } else if (part.type === "file") {
        parts.push(raw(`[File: ${part.file_id ?? part.mime_type ?? "unknown"}]`));
      } else if (part.type === "uri") {
        parts.push(raw(`[${part.modality ?? "Uri"}: ${part.uri ?? ""}]`));
      } else if (typeof part?.type === "string") {
        // Unrecognised part type — same "[type]" marker as the Thread tab
        // (threadView.utils.ts), not a raw JSON dump.
        parts.push(raw(`[${part.type}]`));
      } else {
        // No `type` at all to build a marker from — last-resort raw dump.
        parts.push(JSON.stringify(part));
      }
    }
    return parts.join("\n\n");
  } else if (typeof content === "string") {
    return content;
  } else if (content) {
    return JSON.stringify(content, null, 2);
  }
  return "";
};

// Stringified versions for CodeQueryEditor (expects string query prop)
const toolContentJson = computed(() => {
  if (toolContent.value === null || toolContent.value === undefined) return "";
  return JSON.stringify(toolContent.value, null, 2);
});

const parsedContentJson = computed(() => {
  if (parsedContent.value === null || parsedContent.value === undefined) return "";
  return JSON.stringify(parsedContent.value, null, 2);
});

// A message body is either the legacy `content` field or, for OTel GenAI
// semconv v5 messages, the `parts` array — `formatContent` already knows how
// to render both shapes.
const messageBody = (msg: any) => formatContent(msg.content ?? msg.parts);

// Extract messages
const parsedMessages = computed(() => {
  // Handle array of messages (input format)
  if (isMessagesArray.value) {
    return (parsedContent.value as any[]).map((msg: any) => ({
      role: msg.role || "unknown",
      content: messageBody(msg),
    }));
  }

  // Handle single message object (output format: {role: 'assistant', content: '...'})
  if (isSingleMessage.value) {
    const msg = parsedContent.value as any;
    return [
      {
        role: msg.role || "assistant",
        content: messageBody(msg),
      },
    ];
  }

  // Handle direct content parts array (output format: [{type: 'text', text: '...'}])
  if (isContentPartsArray.value) {
    return [
      {
        role: "assistant",
        content: formatContent(parsedContent.value),
      },
    ];
  }

  return [];
});

// Get text content for truncation
const fullText = computed(() => {
  if (typeof props.content === "string") {
    return props.content;
  }
  if (props.content) {
    return JSON.stringify(props.content, null, 2);
  }
  return "";
});

// Calculate content stats for truncation
const contentStats = computed(() => {
  let text = "";

  if (shouldRenderAsMessages.value) {
    // For messages, concatenate all message contents
    text = parsedMessages.value.map((m: any) => `${m.role}: ${m.content}`).join("\n");
  } else {
    text = fullText.value;
  }

  const lines = text.split("\n");
  const chars = text.length;

  const previewLines = lines.slice(0, INITIAL_LINE_LIMIT);
  const previewText = previewLines.join("\n");
  const remainingChars = chars - previewText.length;

  return {
    totalLines: lines.length,
    totalChars: chars,
    shouldTruncate: lines.length > INITIAL_LINE_LIMIT,
    previewText,
    remainingChars,
  };
});

// Preview messages (first 15 lines worth)
const previewMessages = computed(() => {
  if (!shouldRenderAsMessages.value) return [];

  let lineCount = 0;
  const preview: any[] = [];

  for (const msg of parsedMessages.value) {
    const msgLines = msg.content.split("\n").length;
    if (lineCount + msgLines > INITIAL_LINE_LIMIT) {
      // Include partial message if possible
      const remainingLines = INITIAL_LINE_LIMIT - lineCount;
      if (remainingLines > 0) {
        const truncatedContent = msg.content.split("\n").slice(0, remainingLines).join("\n");
        preview.push({
          ...msg,
          content: truncatedContent + "...",
        });
      }
      break;
    }
    preview.push(msg);
    lineCount += msgLines;
  }

  return preview;
});

// Message item helpers
const roleColor = (role: string) => {
  const colors: Record<string, string> = {
    user: "rgba(25, 118, 210, 0.1)",
    assistant: "rgba(76, 175, 80, 0.1)",
    system: "rgba(255, 152, 0, 0.1)",
    tool: "rgba(156, 39, 176, 0.1)",
  };
  return colors[role] || "rgba(158, 158, 158, 0.1)";
};

const roleLabel = (role: string) => {
  const labels: Record<string, string> = {
    user: t("traces.lLMContentRenderer.roleUser"),
    assistant: t("traces.lLMContentRenderer.roleAssistant"),
    system: t("traces.lLMContentRenderer.roleSystem"),
    tool: t("traces.lLMContentRenderer.roleTool"),
  };
  return labels[role] || role;
};

const toMarkdown = (content: string): string => {
  return content.replace(/\[Image: (https?:\/\/[^\]]+)\]/g, "![Image]($1)");
};

const isMessageJson = (content: string): boolean => {
  try {
    JSON.parse(content);
    return true;
  } catch {
    return false;
  }
};

const stringifyMessageContent = (content: string): string => {
  return JSON.stringify(JSON.parse(content), null, 2);
};

const shouldFillSingleJsonMessage = computed(() => {
  return parsedMessages.value.length === 1 && isMessageJson(parsedMessages.value[0].content);
});

const shouldFillFormattedContent = computed(() => {
  return (
    props.viewMode === "formatted" &&
    ((!shouldRenderAsMessages.value && !isPlainText.value) || shouldFillSingleJsonMessage.value)
  );
});

const renderMarkdown = (content: string): string => {
  const markdownContent = toMarkdown(content);
  return DOMPurify.sanitize(marked.parse(markdownContent) as string);
};

// Computed once per message: a template call would redo the whole list on every editor swap.
const fullMessages = computed(() =>
  parsedMessages.value.map((msg) => {
    const isJson = isMessageJson(msg.content);
    const prettyJson = isJson ? stringifyMessageContent(msg.content) : "";
    return {
      role: msg.role,
      isJson,
      prettyJson,
      jsonPreview: prettyJson.split("\n", JSON_PREVIEW_LINES).join("\n"),
      html: isJson ? "" : renderMarkdown(msg.content),
    };
  }),
);

// Template refs, not a DOM query: message text can carry its own data-json-idx through v-html.
const jsonBoxes = shallowRef<HTMLElement[]>([]);
const canObserveVisibility = typeof IntersectionObserver !== "undefined";
// Only recently viewed JSON messages hold a Monaco editor; one per message freezes the tab on long lists.
const liveEditors = reactive(new Set<number>());
let editorObserver: IntersectionObserver | null = null;

const markViewed = (idx: number) => {
  // Reordered through the raw Set: membership is unchanged, so nothing has to re-render.
  const viewOrder = toRaw(liveEditors);
  if (viewOrder.delete(idx)) viewOrder.add(idx);
  else liveEditors.add(idx);
};

const observeJsonBoxes = () => {
  editorObserver?.disconnect();
  editorObserver = null;
  liveEditors.clear();
  const boxes = jsonBoxes.value;
  if (!canObserveVisibility || !boxes.length) return;
  // scrollMargin as well as rootMargin: the messages scroll inside a pane, and that pane clips
  // a box before rootMargin is applied.
  const options: IntersectionObserverInit & { scrollMargin: string } = {
    rootMargin: EDITOR_MOUNT_MARGIN,
    scrollMargin: EDITOR_MOUNT_MARGIN,
  };
  // A released box gets no new callback until it leaves and re-enters, so one near the screen
  // is never released.
  const nearScreen = new Set<number>();
  editorObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const idx = Number((entry.target as HTMLElement).dataset.jsonIdx);
      if (entry.isIntersecting) {
        nearScreen.add(idx);
        markViewed(idx);
      } else nearScreen.delete(idx);
    }
    for (const leastRecent of toRaw(liveEditors)) {
      if (liveEditors.size <= MAX_LIVE_EDITORS) break;
      if (!nearScreen.has(leastRecent)) liveEditors.delete(leastRecent);
    }
  }, options);
  boxes.forEach((box) => editorObserver?.observe(box));
};

onMounted(observeJsonBoxes);
// A rebuilt list gets new editors under the same indexes, so they are dropped before it renders.
watch([isExpanded, parsedMessages, () => props.viewMode, isToolObservation], async () => {
  liveEditors.clear();
  await nextTick();
  observeJsonBoxes();
});
onBeforeUnmount(() => editorObserver?.disconnect());
</script>

<style scoped>
/* keep(generated-content): styles the markdown DOM injected via v-html into
   .message-content, which never receives the scope attribute — reached with
   :deep(). Tailwind cannot target these runtime-generated nodes. */
.messages-view .message-item .message-content {
  font-size: var(--text-compact);
  line-height: 1.6;
}

.messages-view .message-item .message-content :deep(p) {
  margin: 0 0 0.5rem 0;
}

.messages-view .message-item .message-content :deep(p:last-child) {
  margin-bottom: 0;
}

.messages-view .message-item .message-content :deep(img) {
  max-width: 50%;
  max-height: 25rem;
  object-fit: contain;
  display: block;
  margin: 0.5rem 0;
  border-radius: 0.25rem;
}

.messages-view .message-item .message-content :deep(pre) {
  background-color: color-mix(in srgb, var(--color-black) 5%, transparent);
  padding: 0.5rem;
  border-radius: 0.25rem;
  overflow-x: auto;
  margin: 0.5rem 0;
}

.messages-view .message-item .message-content :deep(code) {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  background-color: color-mix(in srgb, var(--color-black) 5%, transparent);
  padding: 0.125rem 0.25rem;
  border-radius: 0.1875rem;
}

.messages-view .message-item .message-content :deep(pre code) {
  background-color: transparent;
  padding: 0;
}

.messages-view .message-item .message-content :deep(ul),
.messages-view .message-item .message-content :deep(ol) {
  margin: 0.5rem 0;
  padding-left: 1.5rem;
}

.messages-view .message-item .message-content :deep(li) {
  margin: 0.25rem 0;
}

.messages-view .message-item .message-content :deep(a) {
  color: var(--color-theme-accent);
  text-decoration: none;
}

.messages-view .message-item .message-content :deep(a:hover) {
  text-decoration: underline;
}

.messages-view .message-item .message-content :deep(blockquote) {
  border-left: 0.1875rem solid var(--color-border-default);
  margin: 0.5rem 0;
  padding-left: 0.75rem;
  color: var(--color-text-secondary);
}

.messages-view .message-item .message-content :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 0.5rem 0;
}

.messages-view .message-item .message-content :deep(table th),
.messages-view .message-item .message-content :deep(table td) {
  /* eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel table rule must not scale with text or it smears at fractional zoom */
  border: 1px solid var(--color-border-default);
  padding: 0.375rem 0.5rem;
  text-align: left;
}

.messages-view .message-item .message-content :deep(table th) {
  background-color: color-mix(in srgb, var(--color-black) 5%, transparent);
}

.messages-view .message-item .message-content :deep(h1),
.messages-view .message-item .message-content :deep(h2),
.messages-view .message-item .message-content :deep(h3),
.messages-view .message-item .message-content :deep(h4) {
  font-weight: 600;
  margin: 0.625rem 0 0.375rem 0;
  line-height: 1.4;
}

.messages-view .message-item .message-content :deep(h1) {
  font-size: var(--text-lg);
}

.messages-view .message-item .message-content :deep(h2) {
  font-size: var(--text-base);
}

.messages-view .message-item .message-content :deep(h3) {
  font-size: var(--text-base);
}

.messages-view .message-item .message-content :deep(h4) {
  font-size: var(--text-sm);
}
</style>
