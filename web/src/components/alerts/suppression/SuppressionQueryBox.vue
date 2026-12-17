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

<!-- The optional pass-2 query: an inline SQL box, with the full editor one click away. -->
<template>
  <div class="flex flex-col gap-1" data-test="alert-suppression-query">
    <div
      class="rounded-default bg-surface-overlay flex flex-col border"
      :class="error ? 'border-status-error-text' : 'border-border-default'"
    >
      <div class="border-border-subtle flex items-center gap-2 border-b px-3 py-1.5">
        <span class="text-text-heading text-compact font-medium">{{
          t("alerts.suppressWhen.query")
        }}</span>
        <span
          v-if="stream"
          class="text-text-secondary flex min-w-0 items-center gap-1 text-xs"
          data-test="alert-suppression-query-stream"
        >
          <OIcon name="database" size="xs" class="shrink-0" />
          <OTruncatedText>{{ raw(stream) }}</OTruncatedText>
        </span>
        <span class="flex-1" />
        <OButton
          variant="ghost"
          size="sm"
          icon-left="open-in-new"
          data-test="alert-suppression-query-open-editor"
          @click="editorOpen = true"
        >
          {{ t("alerts.suppressWhen.openInEditor") }}
        </OButton>
        <OButton
          variant="ghost-destructive"
          size="icon-sm"
          icon-left="close"
          :aria-label="t('alerts.suppressWhen.removeQuery')"
          data-test="alert-suppression-query-remove"
          @click="emit('remove')"
        />
      </div>
      <div class="h-24 min-h-0" data-test="alert-suppression-query-editor">
        <UnifiedQueryEditor
          :query="sql"
          :languages="['sql']"
          default-language="sql"
          editor-height="6rem"
          hide-nl-toggle
          :show-auto-complete="false"
          :placeholder="placeholder"
          data-test-prefix="alert-suppression-query"
          editor-id="alert-suppression-query-editor"
          @update:query="(value: string) => emit('update:sql', value)"
        />
      </div>
      <div
        class="border-border-subtle text-text-secondary flex items-start gap-2 border-t px-3 py-1.5 text-xs"
      >
        <OIcon name="info-outline" size="xs" class="mt-0.5 shrink-0" />
        <span>{{ t("alerts.suppressWhen.queryHelp", { window: windowText }) }}</span>
      </div>
    </div>
    <div
      v-if="error"
      class="text-input-error-text flex items-center gap-1 text-xs"
      role="alert"
      data-test="alert-suppression-query-error"
    >
      <OIcon name="error-outline" size="xs" class="shrink-0" />
      <span>{{ error }}</span>
    </div>
    <div
      v-else-if="bareAggregate"
      class="text-status-warning-text flex items-center gap-1 text-xs"
      data-test="alert-suppression-query-warning"
    >
      <OIcon name="warning" size="xs" class="shrink-0" />
      <span>{{ t("alerts.suppressWhen.bareAggregate") }}</span>
    </div>

    <QueryEditorDialog
      v-if="editorOpen"
      v-model="editorOpen"
      tab="sql"
      :sql-query="sql"
      :stream-name="stream ?? ''"
      :stream-type="streamType"
      :period="periodMinutes || undefined"
      @update:sql-query="(value: string) => emit('update:sql', value)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { isBareAggregate, sqlStream } from "@/utils/alerts/suppression";

const UnifiedQueryEditor = defineAsyncComponent(() => import("@/components/QueryEditor.vue"));
const QueryEditorDialog = defineAsyncComponent(
  () => import("@/components/alerts/QueryEditorDialog.vue"),
);

const props = withDefaults(
  defineProps<{
    sql: string;
    streamType?: string;
    periodMinutes?: number;
    /** The alert's own window in words, e.g. "15 minutes". */
    windowText: I18nText;
    error?: I18nText;
  }>(),
  { streamType: "logs", periodMinutes: 0, error: undefined },
);

const emit = defineEmits<{ "update:sql": [sql: string]; remove: [] }>();
const { t } = useI18nTyped();

const editorOpen = ref(false);
const stream = computed(() => sqlStream(props.sql));
const bareAggregate = computed(() => isBareAggregate(props.sql));
const placeholder = 'SELECT 1 FROM "stream" WHERE …';
</script>
