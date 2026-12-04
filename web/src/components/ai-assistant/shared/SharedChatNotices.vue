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
  <div
    v-if="reasons.length || status"
    class="flex flex-col items-start gap-2"
    data-test="assistant-shared-notices"
  >
    <OPopover v-if="reasons.length" align="start" :aria-label="t('assistant.shared.hiddenSummary')">
      <template #trigger>
        <OButton
          variant="ghost-muted"
          size="xs"
          :icon-left="assistantGlyph.info"
          data-test="assistant-shared-hidden-summary"
          >{{ t("assistant.shared.hiddenSummary") }}</OButton
        >
      </template>
      <ul
        class="text-text-secondary m-0 flex max-w-80 list-disc flex-col gap-1 py-2 ps-7 pe-3 text-xs"
        data-test="assistant-shared-hidden-reasons"
      >
        <li
          v-for="reason in reasons"
          :key="reason.kind"
          data-test="assistant-shared-notice"
          :data-kind="reason.kind"
        >
          {{ reason.text }}
        </li>
      </ul>
    </OPopover>
    <OBanner
      v-if="status"
      :variant="status.kind === 'offline' ? 'warning' : 'info'"
      dense
      inline-actions
      class="w-full"
      :content="status.text"
      data-test="assistant-shared-notice"
      :data-kind="status.kind"
    >
      <template v-if="status.kind === 'offline'" #actions>
        <OButton
          variant="outline"
          size="sm"
          class="max-md:min-h-11"
          data-test="assistant-shared-notice-retry"
          @click="emit('retry')"
          >{{ t("common.retry") }}</OButton
        >
      </template>
    </OBanner>
  </div>
</template>

<script lang="ts">
import type { SharedChat } from "@/services/ai_chat_share";

import type { PollState } from "./usePollShared";

export type SharedNoticeKind =
  "redacted" | "attachments" | "truncated" | "streamHidden" | "offline" | "rateLimited";

export interface SharedChatNoticesProps {
  chat: SharedChat;
  polling: PollState;
  /** IANA zone every time on the page renders in. */
  timezone: string;
}
</script>

<script setup lang="ts">
import { computed } from "vue";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";

type Notice = { kind: SharedNoticeKind; text: I18nText };

const props = defineProps<SharedChatNoticesProps>();

const emit = defineEmits<{ retry: [] }>();

const { t } = useI18nTyped();

const reasons = computed<Notice[]>(() => {
  const chat = props.chat;
  const list: Notice[] = [];
  if (chat.redact_tools) list.push({ kind: "redacted", text: t("assistant.shared.redacted") });
  if (chat.hide_attachments) {
    list.push({ kind: "attachments", text: t("assistant.shared.attachmentsHidden") });
  }
  if (chat.truncated) list.push({ kind: "truncated", text: t("assistant.shared.truncated") });
  // Only the server knows what this reader may read, so its `hidden` map is the sole signal.
  if (chat.hidden && Object.keys(chat.hidden).length) {
    list.push({ kind: "streamHidden", text: t("assistant.shared.streamHidden") });
  }
  return list;
});

const status = computed<Notice | null>(() => {
  const polling = props.polling;
  if (polling.status === "offline" && polling.loadedAt) {
    const time = formatOrgTime(polling.loadedAt, {
      timeZone: props.timezone || undefined,
      showZone: true,
    });
    return { kind: "offline", text: t("assistant.shared.offline", { time }) };
  }
  if (polling.status === "rateLimited") {
    return {
      kind: "rateLimited",
      text: t("assistant.shared.rateLimited", { seconds: polling.retryInSecs ?? 60 }),
    };
  }
  return null;
});
</script>
