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
  <div>
    <!-- Loading state -->
    <!-- eslint-disable local/no-hardcoded-px -- 1px container border — a border width, optical not layout; scaling it with text thickens the rule -->
    <div
      v-if="isLoadingTranslation"
      data-test="rum-pretty-stack-trace-loading"
      class="loading-container rounded-default flex min-h-50 flex-col items-center justify-center p-6 text-center"
      :style="{ 'background-color': backgroundColor, border: `1px solid ${borderColor}` }"
    >
      <!-- eslint-enable local/no-hardcoded-px -->
      <OSpinner variant="dots" size="lg" />
      <div class="text-text-secondary mt-3 font-medium" style="font-size: var(--text-sm)">
        {{ t("rum.translatingStackTrace") }}
      </div>
      <div class="text-text-secondary mt-1" style="font-size: var(--text-xs)">
        {{ t("rum.translatingStackTraceHint") }}
      </div>
    </div>

    <!-- Uploaded JS source maps cannot resolve native mobile frames -->
    <OEmptyState
      v-else-if="isMobileError"
      size="block"
      :title="t('rum.mobileSourceMapsNotApplicable')"
      :description="t('rum.mobileSourceMapsNotApplicableBody', { tab: t('rum.stackTraceRaw') })"
      :hide-action="true"
      data-test="rum-pretty-stack-trace-mobile-unsupported"
    >
      <template #illustration>
        <OIcon name="code-off" size="xl" />
      </template>
    </OEmptyState>

    <!-- No source maps available message -->
    <!-- eslint-disable local/no-hardcoded-px -- 1px container border — a border width, optical not layout; it must not thicken with the message text -->
    <div
      v-else-if="allSourceInfoNull"
      data-test="rum-pretty-stack-trace-unavailable"
      class="no-source-maps-container rounded-default flex flex-col items-center justify-center p-3 px-6 py-5 text-center"
      :style="{ 'background-color': backgroundColor, border: `1px solid ${borderColor}` }"
    >
      <!-- eslint-enable local/no-hardcoded-px -->
      <OIcon name="code-off" size="lg" class="mb-2" />
      <div class="text-text-secondary mb-1 text-base font-medium">
        {{ t("rum.sourceMapsNotAvailable") }}
      </div>
      <div
        class="text-text-secondary text-sm"
        style="max-width: 31.25rem; margin: 0 auto; font-size: var(--text-compact)"
      >
        {{ t("rum.sourceMapsNotAvailableBody") }}
      </div>
      <div
        v-if="props.error.service || props.error.version"
        class="mt-2 mb-2 flex items-center justify-center gap-2"
      >
        <span
          v-if="props.error.service"
          class="service-version-badge service-badge rounded-default bg-badge-purple-soft-bg text-badge-purple-soft-text inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium"
        >
          <span class="badge-label opacity-80">{{ t("rum.serviceBadge") }}</span>
          <span class="badge-value font-semibold">{{ props.error.service }}</span>
        </span>
        <span
          v-if="props.error.version"
          class="service-version-badge version-badge rounded-default bg-badge-blue-soft-bg text-badge-blue-soft-text inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium"
        >
          <span class="badge-label opacity-80">{{ t("rum.versionBadge") }}</span>
          <span class="badge-value font-semibold">{{ props.error.version }}</span>
        </span>
      </div>
      <OButton
        variant="primary"
        size="sm-action"
        icon-left="upload"
        class="my-2"
        @click="navigateToUpload"
      >
        {{ t("rum.uploadSourceMaps") }}
      </OButton>
    </div>

    <!-- Pretty formatted view -->
    <div
      v-else-if="translatedStackTrace.length > 0"
      data-test="rum-pretty-stack-trace-container"
      class="pretty-stack-container"
    >
      <template v-for="(stackTrace, traceIndex) in translatedStackTrace" :key="traceIndex">
        <!-- Error message -->
        <div
          v-if="stackTrace.error"
          class="error-header rounded-t-default -mb-px border border-solid !px-4 px-3 !py-2.5 py-2 text-sm font-bold font-semibold [letter-spacing:0.01em] shadow-sm"
          :style="{
            'background-color': errorHeaderBackground,
            color: errorHeaderColor,
            'border-color': borderColor,
          }"
        >
          {{ stackTrace.error }}
        </div>

        <!-- First stack frame - expandable/collapsible -->
        <!-- eslint-disable local/no-hardcoded-px -- 1px frame borders plus a box-shadow offset and blur — optical effects, not layout; scaling them with text thickens the rule and makes elevation bloom -->
        <div
          v-if="stackTrace.stack.length > 0"
          class="stack-frame-wrapper rounded-b-default mt-0 overflow-hidden shadow-sm"
          :style="{
            'border-top': `1px solid ${borderColor}`,
            'border-bottom': `1px solid ${borderColor}`,
            'border-left': `1px solid ${borderColor}`,
            'border-right': `1px solid ${borderColor}`,
            'border-radius': stackTrace.stack.length === 1 ? '0 0 0.25rem 0.25rem' : '',
            'background-color': backgroundColor,
          }"
        >
          <!-- eslint-enable local/no-hardcoded-px -->
          <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- the role is bound: only a frame with source is a button -->
          <div
            :role="stackTrace.stack[0].source_info ? 'button' : undefined"
            :tabindex="stackTrace.stack[0].source_info ? 0 : undefined"
            :aria-expanded="
              stackTrace.stack[0].source_info ? isFrameExpanded(traceIndex, 0) : undefined
            "
            class="frame-header hover:bg-surface-subtle focus-visible:ring-accent cursor-pointer !px-4 px-3 !py-3 py-2 transition-all duration-200 ease-in-out focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            @click="toggleFrame(traceIndex, 0)"
            @keydown.enter.self.prevent="toggleFrame(traceIndex, 0)"
            @keydown.space.self.prevent="toggleFrame(traceIndex, 0)"
          >
            <div class="frame-header-content flex items-center gap-2">
              <OIcon
                :name="isFrameExpanded(traceIndex, 0) ? 'expand-more' : 'chevron-right'"
                size="xs"
                class="text-icon-color me-1"
              />
              <div
                v-if="stackTrace.stack[0].line"
                data-test="rum-pretty-stack-trace-frame-line"
                class="stack-line-header text-compact flex-1 font-mono [line-height:1.5] font-medium break-all"
                :style="{ color: textColor }"
              >
                {{ stackTrace.stack[0].line }}
              </div>
            </div>
          </div>

          <!-- Expandable source code context -->
          <div
            v-if="isFrameExpanded(traceIndex, 0) && stackTrace.stack[0].source_info"
            data-test="rum-pretty-stack-trace-source-context"
            class="source-context bg-code-block-bg !px-4 !pt-0 !pb-4"
          >
            <!-- File location -->
            <div
              class="source-location-header text-text-secondary text-2xs !mb-2.5 text-xs font-semibold [letter-spacing:0.02em] opacity-80"
            >
              {{ t("rum.stackLine") }} {{ stackTrace.stack[0].source_info.stack_line }}:{{
                stackTrace.stack[0].source_info.stack_col
              }}
              <span class="ms-1">
                ({{ t("rum.stackLines") }}
                {{ stackTrace.stack[0].source_info.source_line_start }}-{{
                  stackTrace.stack[0].source_info.source_line_end
                }})
              </span>
            </div>

            <!-- Source code snippet with syntax highlighting -->
            <div
              class="source-code-box rounded-default h-50 overflow-hidden border border-solid shadow-sm"
              :style="{ 'border-color': borderColor }"
            >
              <CodeQueryEditor
                :ref="(el: any) => setEditorRef(traceIndex, 0, el)"
                :editor-id="`source-frame-${traceIndex}-0`"
                :query="snippetText(stackTrace.stack[0].source_info.source)"
                :read-only="true"
                language="javascript"
                style="height: 12.5rem"
              />
            </div>
          </div>
        </div>

        <!-- Remaining frames - collapsed by default -->
        <!-- eslint-disable local/no-hardcoded-px -- 1px bottom/side borders plus a box-shadow offset and blur — optical effects, not layout; the collapsed panel must not gain weight with its text -->
        <div
          v-if="stackTrace.stack.length > 1"
          class="remaining-frames rounded-b-default shadow-sm"
          :style="{
            'border-bottom': `1px solid ${borderColor}`,
            'border-left': `1px solid ${borderColor}`,
            'border-right': `1px solid ${borderColor}`,
            'border-radius': '0 0 0.25rem 0.25rem',
            'background-color': backgroundColor,
          }"
        >
          <!-- eslint-enable local/no-hardcoded-px -->
          <!-- Show more button - only visible when frames are hidden -->
          <!-- eslint-disable local/no-hardcoded-px -- hairline: a 1-device-pixel top rule must not scale with text or it smears at fractional zoom -->
          <div
            v-if="!expandedTraces[traceIndex]"
            role="button"
            tabindex="0"
            class="show-more-button hover:bg-surface-subtle focus-visible:ring-accent flex cursor-pointer items-center gap-1.5 !px-4 px-3 !py-2.5 py-2 text-xs font-medium transition-all duration-200 ease-in-out focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            :style="{ 'border-top': `1px solid ${borderColor}` }"
            @click="showFrames(traceIndex)"
            @keydown.enter.self.prevent="showFrames(traceIndex)"
            @keydown.space.self.prevent="showFrames(traceIndex)"
          >
            <!-- eslint-enable local/no-hardcoded-px -->
            <OIcon name="expand-more" size="xs" class="me-1" />
            <span class="text-text-secondary text-xs">
              {{ t("rum.showMoreFrame", { count: stackTrace.stack.length - 1 }) }}
            </span>
          </div>

          <!-- Collapsed frames - shown after clicking show more -->
          <div v-if="expandedTraces[traceIndex]">
            <!-- eslint-disable local/no-hardcoded-px -- 1px divider border between collapsed frames — a border width, optical not layout; it must not thicken with the frame text -->
            <div
              v-for="(frame, frameIndex) in stackTrace.stack.slice(1)"
              :key="frameIndex + 1"
              class="collapsed-frame-wrapper"
              :style="{ 'border-top': `1px solid ${borderColor}` }"
            >
              <!-- eslint-enable local/no-hardcoded-px -->
              <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions -- the role is bound: only a frame with source is a button -->
              <div
                :role="frame.source_info ? 'button' : undefined"
                :tabindex="frame.source_info ? 0 : undefined"
                :aria-expanded="
                  frame.source_info ? isFrameExpanded(traceIndex, frameIndex + 1) : undefined
                "
                class="collapsed-frame-header hover:bg-surface-subtle focus-visible:ring-accent cursor-pointer !px-4 px-3 !py-2.5 py-1 transition-all duration-200 ease-in-out focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                :style="{ 'background-color': backgroundColor }"
                @click="toggleFrame(traceIndex, frameIndex + 1)"
                @keydown.enter.self.prevent="toggleFrame(traceIndex, frameIndex + 1)"
                @keydown.space.self.prevent="toggleFrame(traceIndex, frameIndex + 1)"
              >
                <div class="collapsed-frame-content flex items-center gap-2">
                  <OIcon
                    :name="
                      isFrameExpanded(traceIndex, frameIndex + 1) ? 'expand-more' : 'chevron-right'
                    "
                    size="xs"
                    class="text-icon-color me-1"
                  />
                  <div
                    v-if="frame.line"
                    data-test="rum-pretty-stack-trace-frame-line"
                    class="stack-line-collapsed text-2xs flex-1 font-mono [line-height:1.5] break-all opacity-85"
                    :style="{ color: mutedTextColor }"
                  >
                    {{ frame.line }}
                  </div>
                </div>
              </div>

              <!-- Expandable source code context -->
              <div
                v-if="isFrameExpanded(traceIndex, frameIndex + 1) && frame.source_info"
                class="source-context bg-code-block-bg !px-4 !pt-0 !pb-4"
              >
                <div
                  class="source-location-header text-text-secondary text-2xs ms-4 !mb-2.5 text-xs font-semibold [letter-spacing:0.02em] opacity-80"
                >
                  {{ t("rum.stackLine") }} {{ frame.source_info.stack_line }}:{{
                    frame.source_info.stack_col
                  }}
                  <span class="ms-1">
                    ({{ t("rum.stackLines") }} {{ frame.source_info.source_line_start }}-{{
                      frame.source_info.source_line_end
                    }})
                  </span>
                </div>

                <div
                  class="source-code-box rounded-default ms-4 h-50 overflow-hidden border border-solid shadow-sm"
                  :style="{ 'border-color': borderColor }"
                >
                  <CodeQueryEditor
                    :ref="(el: any) => setEditorRef(traceIndex, frameIndex + 1, el)"
                    :editor-id="`source-frame-${traceIndex}-${frameIndex + 1}`"
                    :query="snippetText(frame.source_info.source)"
                    :read-only="true"
                    language="javascript"
                    style="height: 12.5rem"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>

    <!-- Error state -->
    <div v-else data-test="rum-pretty-stack-trace-error" class="text-text-muted p-3 text-center">
      <div v-if="translationError" class="text-status-error-text">
        {{ translationError }}
      </div>
      <div v-else>
        {{ t("rum.unableToTranslateStackTrace") }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onMounted, nextTick, computed } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { useI18nTyped } from "@/types/i18n";
import sourcemapsService from "@/services/sourcemaps";
import CodeQueryEditor from "@/components/CodeQueryEditor.vue";
import OButton from "@/lib/core/Button/OButton.vue";

import {
  generateCacheKey,
  getCachedTranslation,
  setCachedTranslation,
} from "@/utils/stackTraceCache";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";

const store = useStore();
const router = useRouter();
const { t } = useI18nTyped();

// Theme-reactive colors as CSS custom properties — the browser resolves them per
// theme (light/dark) via dark.css, so no JS theme read is needed here.
const borderColor = "var(--color-border-default)";
const backgroundColor = "var(--color-surface-base)";
const errorHeaderBackground = "var(--color-banner-warning-bg)";
const errorHeaderColor = "var(--color-status-error-text)";
const textColor = "var(--color-text-body)";
const mutedTextColor = "var(--color-text-secondary)";

const props = defineProps({
  error_stack: {
    type: Array,
    required: true,
  },
  error: {
    type: Object,
    required: true,
  },
});

interface StackFrame {
  line?: string;
  source?: string;
  source_line_start?: number;
  source_line_end?: number;
  stack_line?: number;
  stack_col?: number;
  source_info?: {
    source: string;
    source_line_start: number;
    source_line_end: number;
    stack_line: number;
    stack_col: number;
  };
}

interface StackTraceFrame {
  error: string;
  stack: StackFrame[];
}

const isMobileError = computed(() => ["ios", "android"].includes(props.error.source));

const isLoadingTranslation = ref(false);
const translatedStackTrace = ref<StackTraceFrame[]>([]);
const translationError = ref<string>("");
const expandedTraces = ref<Record<number, boolean>>({});
const expandedFrames = ref<Record<string, boolean>>({});
const editorRefs = ref<Record<string, any>>({});

// Check if all source_info values are null (source maps not available)
const allSourceInfoNull = computed(() => {
  if (translatedStackTrace.value.length === 0) return false;

  return translatedStackTrace.value.every((trace) =>
    trace.stack.every((frame) => !frame.source_info),
  );
});

const showFrames = (traceIndex: number) => {
  expandedTraces.value[traceIndex] = true;
};

const getFrameKey = (traceIndex: number, frameIndex: number) => {
  return `${traceIndex}-${frameIndex}`;
};

const toggleFrame = async (traceIndex: number, frameIndex: number) => {
  const key = getFrameKey(traceIndex, frameIndex);
  expandedFrames.value[key] = !isFrameExpanded(traceIndex, frameIndex);

  // If expanding, highlight the error line after the editor is mounted
  if (expandedFrames.value[key]) {
    await nextTick();
    // Give the editor time to fully initialize before highlighting
    setTimeout(() => {
      highlightErrorLine(traceIndex, frameIndex);
    }, 500);
  }
};

const isFrameExpanded = (traceIndex: number, frameIndex: number) => {
  const key = getFrameKey(traceIndex, frameIndex);
  // First frame (index 0) is expanded by default
  if (frameIndex === 0 && expandedFrames.value[key] === undefined) {
    return true;
  }
  return expandedFrames.value[key] || false;
};

const setEditorRef = (traceIndex: number, frameIndex: number, el: any) => {
  if (el) {
    const key = getFrameKey(traceIndex, frameIndex);
    editorRefs.value[key] = el;
  }
};

// CodeQueryEditor trims text on setup but not on a prop update, so leading blank lines must not reach it.
const leadingBlankLines = (source: string) =>
  source.slice(0, source.length - source.trimStart().length).split("\n").length - 1;

const snippetText = (source: string) =>
  source.split("\n").slice(leadingBlankLines(source)).join("\n");

const highlightErrorLine = (traceIndex: number, frameIndex: number) => {
  const key = getFrameKey(traceIndex, frameIndex);
  const editorComponent = editorRefs.value[key];

  if (!editorComponent) {
    console.warn(`Editor not found for ${key}`);
    return;
  }

  const stackTrace = translatedStackTrace.value[traceIndex];
  if (!stackTrace) return;

  const frame = stackTrace.stack[frameIndex];
  if (!frame?.source_info) return;

  // Calculate the relative line number within the displayed source snippet
  const { source, stack_line, source_line_start } = frame.source_info;

  // source_line_start is 0-based and stack_line 1-based, so the difference is Monaco's 1-based line.
  const relativeLineNumber = stack_line - source_line_start - leadingBlankLines(source);

  // Use the decorateRanges method to highlight the error line
  if (editorComponent.decorateRanges) {
    editorComponent.decorateRanges([
      {
        startLine: relativeLineNumber,
        endLine: relativeLineNumber,
      },
    ]);
  }
};

const translateStackTrace = async () => {
  if (isMobileError.value) return;

  if (!props.error_stack || props.error_stack.length === 0) {
    console.warn("No error stack available");
    return;
  }

  isLoadingTranslation.value = true;
  translationError.value = "";
  translatedStackTrace.value = [];

  try {
    // Join the stack trace array into a single string
    const stacktraceString = props.error_stack.join("\n");

    // Extract metadata
    const service = props.error.service;
    const version = props.error.version;
    const env = props.error.env;

    // Generate cache key
    const cacheKey = generateCacheKey(
      stacktraceString,
      store.state.selectedOrganization.identifier,
      service,
      version,
      env,
    );

    // Check cache first
    const cachedTranslation = getCachedTranslation(cacheKey);
    if (cachedTranslation) {
      translatedStackTrace.value = cachedTranslation;
      isLoadingTranslation.value = false;

      // Highlight the first frame after the editors are mounted
      await nextTick();
      setTimeout(() => {
        translatedStackTrace.value.forEach((trace, traceIndex) => {
          if (trace.stack.length > 0 && trace.stack[0].source_info) {
            highlightErrorLine(traceIndex, 0);
          }
        });
      }, 500);
      return;
    }

    // Prepare the request payload
    const payload: any = {
      stacktrace: stacktraceString,
    };

    // Add optional fields if they exist in the error object
    if (service) {
      payload.service = service;
    }
    if (version) {
      payload.version = version;
    }
    if (env) {
      payload.env = env;
    }

    // Call the API
    const response = await sourcemapsService.translateStackTrace(
      store.state.selectedOrganization.identifier,
      payload,
    );

    if (response.data && response.data.stacktrace) {
      // Check if stacktrace is already an array, if not wrap it in an array
      const translatedData = Array.isArray(response.data.stacktrace)
        ? response.data.stacktrace
        : [response.data.stacktrace];

      translatedStackTrace.value = translatedData;

      // Store in cache
      setCachedTranslation(cacheKey, translatedData);

      // Highlight the first frame after the editors are mounted
      await nextTick();
      setTimeout(() => {
        translatedStackTrace.value.forEach((trace, traceIndex) => {
          if (trace.stack.length > 0 && trace.stack[0].source_info) {
            highlightErrorLine(traceIndex, 0);
          }
        });
      }, 500); // Give editors time to fully initialize
    } else {
      console.warn("No stacktrace in response:", response.data);
    }
  } catch (error: any) {
    console.error("Error translating stack trace:", error);
    console.error("Error response:", error?.response);
    console.error("Error response data:", error?.response?.data);
    translationError.value =
      error?.response?.data?.message || error?.message || t("rum.failedToTranslateStackTrace");
  } finally {
    isLoadingTranslation.value = false;
  }
};

// Navigate to upload source maps page
const navigateToUpload = () => {
  const query: any = {
    org_identifier: store.state.selectedOrganization.identifier,
  };

  // Pre-fill service, version, and environment if available
  if (props.error.service) {
    query.service = props.error.service;
  }
  if (props.error.version) {
    query.version = props.error.version;
  }
  if (props.error.env) {
    query.environment = props.error.env;
  }

  router.push({
    name: "UploadSourceMaps",
    query,
  });
};

// Translate when component mounts (lazy loaded when tab switches to "pretty")
onMounted(() => {
  translateStackTrace();
});

// Re-translate if error_stack changes
watch(
  () => props.error_stack,
  () => {
    translateStackTrace();
  },
);
</script>
