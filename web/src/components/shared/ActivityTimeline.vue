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

<!--
  Domain-agnostic activity feed: a vertical timeline of inline events plus
  comment cards, with a comment composer pinned underneath. It renders purely
  from props — every piece of per-domain meaning (icon, badge, colour, body
  text) is supplied by the caller as a function, so this component never
  needs to know what an "incident" or an "on-call page" is. Incidents
  (IncidentTimeline.vue) and on-call (OnCallActivityTimeline.vue) both wrap
  this to get the same look, feel, and comment-composer behaviour.
-->
<template>
  <div class="flex h-full min-h-60 flex-col">
    <div v-if="loading" class="flex items-center justify-center py-8">
      <OSpinner variant="dots" size="md" />
    </div>

    <div
      v-else-if="events.length === 0"
      class="text-text-muted flex flex-col items-center justify-center py-8"
    >
      <OIcon name="forum" class="mb-2 size-10! opacity-40" />
      <div class="mb-1 text-base font-medium">{{ emptyTitle }}</div>
      <div class="text-text-muted text-sm">{{ emptySubtitle }}</div>
    </div>

    <div v-else class="relative flex min-h-0 flex-1 flex-col">
      <div v-if="showScrollButtons" class="absolute top-1 right-1 z-10 flex flex-col gap-1">
        <OButton
          variant="ghost-muted"
          size="icon-circle-sm"
          @click="scrollToTop"
          :aria-label="scrollTopTooltip"
          :data-test="dataTestScrollTop"
          ><OIcon name="keyboard-arrow-up" size="sm" /><OTooltip :content="scrollTopTooltip"
        /></OButton>
        <OButton
          variant="ghost-muted"
          size="icon-circle-sm"
          @click="scrollToBottom"
          :aria-label="scrollBottomTooltip"
          :data-test="dataTestScrollBottom"
          ><OIcon name="keyboard-arrow-down" size="sm" /><OTooltip :content="scrollBottomTooltip"
        /></OButton>
      </div>

      <div ref="timelineContainer" class="min-h-0 flex-1 overflow-y-auto px-1 pt-1 pb-2">
        <div class="relative">
          <div class="bg-border-default absolute top-0 bottom-0 left-3 my-2 w-0.5"></div>

          <div class="relative space-y-3">
            <div v-for="(row, index) in rows" :key="index" class="relative">
              <div
                v-if="row.kind === 'run'"
                class="flex items-start gap-3"
                data-test="activity-run"
              >
                <div class="flex-shrink-0">
                  <div
                    class="bg-surface-subtle border-border-default relative z-10 flex h-6 w-6 items-center justify-center rounded-full border"
                  >
                    <OIcon
                      :name="getEventIcon(row.steps[0])"
                      size="sm"
                      :style="{ color: getEventBadgeColor(lastStep(row)) }"
                    />
                  </div>
                </div>
                <div class="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div class="flex min-h-6 flex-wrap items-center gap-2">
                    <span
                      class="rounded-default inline-flex items-center px-2 py-0.5 text-xs font-semibold"
                      :style="badgeStyle(getEventBadgeColor(lastStep(row)))"
                      data-test="activity-run-badge"
                    >
                      {{ getRunBadgeText?.(row.steps) }}
                    </span>
                    <span class="text-text-body text-sm" data-test="activity-run-text">{{
                      getRunText?.(row.steps, row.ordinal)
                    }}</span>
                    <span class="text-text-secondary text-xs" data-test="activity-run-time">{{
                      runSpan(row)
                    }}</span>
                    <OButton
                      variant="ghost-primary"
                      size="xs"
                      :icon-right="openRuns.has(row.key) ? 'expand-less' : 'expand-more'"
                      :aria-expanded="openRuns.has(row.key)"
                      data-test="activity-run-toggle"
                      @click="toggleRun(row.key)"
                    >
                      {{ openRuns.has(row.key) ? hideStepsLabel : showStepsLabel }}
                    </OButton>
                  </div>
                  <ol
                    v-if="openRuns.has(row.key)"
                    class="border-border-default ms-0.5 flex flex-col gap-1.5 border-s ps-3.5"
                    data-test="activity-run-steps"
                  >
                    <li
                      v-for="(step, i) in row.steps"
                      :key="i"
                      class="flex flex-wrap items-center gap-2"
                    >
                      <template v-if="getUserId(step) !== systemLabel">
                        <span class="text-text-body text-sm font-semibold">{{
                          getUserId(step)
                        }}</span>
                        <span
                          class="rounded-default inline-flex items-center px-2 py-0.5 text-xs font-semibold"
                          :style="badgeStyle(getEventBadgeColor(step))"
                          >{{ getEventBadgeText(step) }}</span
                        >
                      </template>
                      <slot name="inline-text" :event="step" :html="getInlineHtml(step)">
                        <span class="text-text-body text-sm" v-html="getInlineHtml(step)"></span>
                      </slot>
                      <span class="text-text-secondary text-xs">
                        {{ formatRelativeTime(getTimestamp(step)) }}
                        <OTooltip
                          v-if="getTooltip && getTooltip(step)"
                          side="bottom"
                          align="start"
                          :max-width="'24rem'"
                          :content="getTooltip(step) ?? undefined"
                        />
                      </span>
                    </li>
                  </ol>
                </div>
              </div>
              <!-- INLINE EVENTS -->
              <template v-else-if="!isCommentEvent(row.event)">
                <div class="flex items-center gap-3">
                  <div class="flex-shrink-0">
                    <div
                      v-if="getUserId(row.event) !== systemLabel"
                      class="bg-surface-base border-border-default relative z-10 flex h-6 w-6 items-center justify-center rounded-full border"
                    >
                      <OIcon
                        name="person"
                        size="xs"
                        :style="{ color: getAvatarColor(getUserId(row.event)) }"
                      />
                    </div>
                    <div
                      v-else
                      class="bg-surface-subtle border-border-default relative z-10 flex h-6 w-6 items-center justify-center rounded-full border"
                    >
                      <OIcon
                        :name="getEventIcon(row.event)"
                        size="sm"
                        :style="{ color: getEventBadgeColor(row.event) }"
                      />
                    </div>
                  </div>

                  <div class="flex-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span
                        v-if="getUserId(row.event) !== systemLabel"
                        class="text-sm font-semibold"
                        :class="'text-text-body'"
                      >
                        {{ getUserId(row.event) }}
                      </span>

                      <span
                        v-if="getEventLayout(row.event) === 'before'"
                        class="rounded-default inline-flex items-center px-2 py-0.5 text-xs font-semibold"
                        :style="badgeStyle(getEventBadgeColor(row.event))"
                      >
                        {{
                          isAiLabelledOf(row.event) ? aiSreBadgeText : getEventBadgeText(row.event)
                        }}
                        <OTooltip
                          v-if="getTooltip && getTooltip(row.event)"
                          side="bottom"
                          align="start"
                          :max-width="'24rem'"
                          :content="getTooltip(row.event) ?? undefined"
                        />
                      </span>

                      <slot name="inline-text" :event="row.event" :html="getInlineHtml(row.event)">
                        <span
                          class="text-sm"
                          :class="'text-text-body'"
                          v-html="getInlineHtml(row.event)"
                        ></span>
                      </slot>

                      <span
                        v-if="getEventLayout(row.event) === 'after'"
                        class="rounded-default inline-flex items-center px-2 py-0.5 text-xs font-semibold"
                        :style="badgeStyle(getEventBadgeColor(row.event))"
                      >
                        {{ getEventBadgeText(row.event) }}
                      </span>

                      <span class="text-xs" :class="'text-text-secondary'">
                        {{ formatRelativeTime(getTimestamp(row.event)) }}
                      </span>
                    </div>
                  </div>
                </div>
              </template>

              <!-- COMMENT EVENTS -->
              <template v-else>
                <div class="flex gap-3">
                  <div class="flex-shrink-0">
                    <div
                      class="bg-surface-base border-border-default relative z-10 flex h-6 w-6 items-center justify-center rounded-full border"
                    >
                      <OIcon
                        name="person"
                        size="xs"
                        :style="{ color: getAvatarColor(getUserId(row.event)) }"
                      />
                    </div>
                  </div>

                  <div class="min-w-0 flex-1">
                    <div
                      class="rounded-default bg-surface-base border-border-default overflow-hidden border transition-shadow hover:shadow-md"
                    >
                      <div
                        class="bg-surface-subtle border-b-border-default flex flex-wrap items-center gap-x-2 border-b px-3 py-1.5"
                      >
                        <span class="text-sm font-semibold" :class="'text-text-body'">
                          {{ getUserId(row.event) }}
                        </span>
                        <span class="text-xs" :class="'text-text-secondary'">
                          {{ commentedPrefix }} {{ formatRelativeTime(getTimestamp(row.event)) }}
                        </span>
                      </div>

                      <div class="px-3 py-2">
                        <div
                          class="text-sm leading-relaxed break-words whitespace-pre-wrap"
                          :class="'text-text-body'"
                        >
                          {{ getCommentBody(row.event) }}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </template>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Comment Input -->
    <div class="pt-2" :class="composerClass">
      <div class="flex gap-3">
        <div class="flex-shrink-0 pt-1">
          <div
            class="bg-surface-base border-border-default flex h-6 w-6 items-center justify-center rounded-full border"
          >
            <OIcon name="person" size="xs" :style="{ color: getAvatarColor(currentUserId) }" />
          </div>
        </div>

        <div class="relative flex-1">
          <OTextarea
            :model-value="commentText"
            @update:model-value="$emit('update:commentText', $event)"
            :placeholder="commentPlaceholder"
            :rows="3"
            @keydown="onTextareaKeydown"
            :data-test="dataTestCommentInput"
          />

          <div class="absolute right-3 bottom-3">
            <OButton
              variant="primary"
              size="icon-circle-sm"
              :disabled="!commentText.trim() || submitting"
              :loading="submitting"
              @click="onSubmit"
              :aria-label="sendTooltip"
              :data-test="dataTestCommentSend"
              ><OIcon name="send" size="sm" /><OTooltip :content="sendTooltip"
            /></OButton>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script lang="ts" setup>
import { computed, ref } from "vue";
import { useTheme } from "@/composables/useTheme";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import { raw, type I18nText } from "@/types/i18n";
import { activityRows, type ActivityRow } from "@/utils/activityTimeline";

type EventLayout = "no-badge" | "before" | "after";

interface Props {
  events: any[];
  loading?: boolean;
  submitting?: boolean;
  commentText: string;
  systemLabel?: string;
  /** Off in a compact host (e.g. a table row expansion) where the feed is
   *  short enough that jump-to-top/bottom controls are just clutter. */
  showScrollButtons?: boolean;

  isCommentEvent: (event: any) => boolean;
  getUserId: (event: any) => string;
  getAvatarColor: (userId: string) => string;
  getTimestamp: (event: any) => number;
  formatRelativeTime: (timestamp: number) => string;

  getEventIcon: (event: any) => string;
  getEventBadgeColor: (event: any) => string;
  getEventBadgeText: (event: any) => string;
  getEventLayout: (event: any) => EventLayout;
  /** True only for the fixed-label investigation badge (uses aiSreBadgeText
   * instead of getEventBadgeText). Optional — most domains don't need it. */
  isAiLabelled?: (event: any) => boolean;
  aiSreBadgeText?: I18nText;
  getTooltip?: (event: any) => I18nText | undefined | null;
  /** Pre-sanitized HTML for the inline (non-comment) event text. */
  getInlineHtml: (event: any) => string;

  getCommentBody: (event: any) => string;

  /** Events sharing a key fold into one run row whose steps open on demand; null keeps an event on its own. */
  getRunKey?: (event: any) => string | null;
  getRunBadgeText?: (steps: any[]) => I18nText;
  /** `ordinal` is the run's place among the feed's runs, so a later run can read "again". */
  getRunText?: (steps: any[], ordinal: number) => I18nText;
  /** A run's first-to-last time; defaults to both times through formatRelativeTime. */
  formatSpan?: (fromTimestamp: number, toTimestamp: number) => string;
  showStepsLabel?: I18nText;
  hideStepsLabel?: I18nText;

  currentUserId: string;
  emptyTitle: I18nText;
  emptySubtitle: I18nText;
  commentPlaceholder: I18nText;
  commentedPrefix: I18nText;
  sendTooltip: I18nText;
  scrollTopTooltip: I18nText;
  scrollBottomTooltip: I18nText;
  dataTestScrollTop: string;
  dataTestScrollBottom: string;
  dataTestCommentInput: string;
  dataTestCommentSend: string;
  /** Extra classes on the note box, e.g. to keep it stuck to a scrolling page's foot. */
  composerClass?: string;
}

const props = withDefaults(defineProps<Props>(), {
  loading: false,
  submitting: false,
  systemLabel: "System",
  showScrollButtons: true,
  isAiLabelled: undefined,
  aiSreBadgeText: () => raw(""),
  getTooltip: undefined,
  getRunKey: undefined,
  getRunBadgeText: undefined,
  getRunText: undefined,
  formatSpan: undefined,
  showStepsLabel: () => raw(""),
  hideStepsLabel: () => raw(""),
  composerClass: "",
});

const emit = defineEmits<{
  "update:commentText": [value: string];
  submit: [];
}>();

const { isDark } = useTheme();

const timelineContainer = ref<HTMLElement | null>(null);

const rows = computed(() => activityRows(props.events, props.getRunKey));
const openRuns = ref(new Set<string>());
type RunRow = Extract<ActivityRow<any>, { kind: "run" }>;
const lastStep = (row: RunRow) => row.steps[row.steps.length - 1];
const toggleRun = (key: string) => {
  const next = new Set(openRuns.value);
  if (!next.delete(key)) next.add(key);
  openRuns.value = next;
};
const runSpan = (row: RunRow) => {
  const from = props.getTimestamp(row.steps[0]);
  const to = props.getTimestamp(lastStep(row));
  if (from === to) return props.formatRelativeTime(from);
  return props.formatSpan
    ? props.formatSpan(from, to)
    : `${props.formatRelativeTime(from)} → ${props.formatRelativeTime(to)}`;
};

const scrollToTop = () => {
  if (timelineContainer.value) timelineContainer.value.scrollTop = 0;
};

const scrollToBottom = () => {
  if (timelineContainer.value)
    timelineContainer.value.scrollTop = timelineContainer.value.scrollHeight;
};

const onSubmit = () => {
  if (!props.commentText.trim() || props.submitting) return;
  emit("submit");
};

const onTextareaKeydown = (event: KeyboardEvent) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    onSubmit();
  }
};

const isAiLabelledOf = (event: any) => (props.isAiLabelled ? props.isAiLabelled(event) : false);

const badgeStyle = (c: string) => ({
  backgroundColor: `color-mix(in srgb, ${c} ${isDark.value ? "19%" : "8%"}, transparent)`,
  // eslint-disable-next-line local/no-hardcoded-px -- hairline: a 1-device-pixel rule must not scale with text or it smears at fractional zoom
  border: `1px solid color-mix(in srgb, ${c} ${isDark.value ? "31%" : "19%"}, transparent)`,
  color: isDark.value ? "var(--color-grey-0)" : c,
});

defineExpose({ scrollToTop, scrollToBottom });
</script>
