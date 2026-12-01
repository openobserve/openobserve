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
  <OInlineEdit
    ref="field"
    :model-value="shown"
    :size="size"
    :readonly="readonly"
    :maxlength="maxlength"
    :aria-label="t('assistant.thread.renameLabel')"
    :show-icon="false"
    :submit-on-enter="false"
    :aria-busy="pending ? 'true' : undefined"
    :class="['max-md:min-h-11 pointer-coarse:min-h-11', pending && 'opacity-70']"
    :data-test="dataTest"
    @edit-start="emit('edit-start')"
    @commit="commit"
    @cancel="emit('cancel')"
  />
</template>

<script lang="ts">
export interface AssistantTitleEditProps {
  title: string;
  readonly?: boolean;
  /** A rename is saving; the title stays clickable so a second one queues behind it. */
  pending?: boolean;
  maxlength?: number;
  dataTest?: string;
  /** `lg` heads a page of its own; `md` sits under a page header; `sm` in a panel or window bar. */
  size?: "lg" | "md" | "sm";
}
</script>

<script setup lang="ts">
import { computed, ref } from "vue";

import { editableTitle } from "@/components/ai-assistant/history/chatStatus";
import OInlineEdit from "@/lib/forms/InlineEdit/OInlineEdit.vue";
import { useI18nTyped } from "@/types/i18n";

const props = withDefaults(defineProps<AssistantTitleEditProps>(), {
  readonly: false,
  pending: false,
  maxlength: undefined,
  dataTest: "assistant-thread-heading-edit",
  size: "lg",
});

const emit = defineEmits<{
  (_e: "commit", _value: string): void;
  (_e: "edit-start"): void;
  (_e: "cancel"): void;
}>();

const { t } = useI18nTyped();
const field = ref<InstanceType<typeof OInlineEdit> | null>(null);
// A title stored with a trailing ellipsis was cut by an older writer; the field truncates on its own.
const shown = computed(() => editableTitle(props.title));

// Opening and leaving the field untouched must not rename a chat to its display form.
function commit(value: string): void {
  if (value !== shown.value) emit("commit", value);
}

defineExpose({ focus: () => field.value?.focus() });
</script>
