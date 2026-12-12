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
    :aria-label="label"
    :show-icon="false"
    :submit-on-enter="false"
    :aria-busy="pending ? 'true' : undefined"
    :class="[TARGET_CLASS, pending && 'opacity-70']"
    :data-test="dataTest"
    @edit-start="onEditStart"
    @commit="commit"
    @cancel="onCancel"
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

const TARGET_CLASS =
  "[&_[data-inline-edit-trigger]]:max-md:min-h-11 [&_[data-inline-edit-trigger]]:max-md:min-w-11 [&_[data-inline-edit-trigger]]:pointer-coarse:min-h-11 [&_[data-inline-edit-trigger]]:pointer-coarse:min-w-11";
</script>

<script setup lang="ts">
import { computed, ref } from "vue";

import { editableTitle } from "@/components/ai-assistant/history/chatStatus";
import OInlineEdit from "@/lib/forms/InlineEdit/OInlineEdit.vue";
import { raw, useI18nTyped } from "@/types/i18n";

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
const editing = ref(false);
// A title the server cut shows its ellipsis; only a rename starts without it.
const editable = computed(() => editableTitle(props.title));
const shown = computed(() => (editing.value ? editable.value : props.title));

// A button's accessible name must contain its visible text; the field keeps the plain label.
const label = computed(() =>
  editing.value || !props.title.trim()
    ? t("assistant.thread.renameLabel")
    : raw(`${t("assistant.thread.renameLabel")}: ${props.title}`),
);

function onEditStart(): void {
  editing.value = true;
  emit("edit-start");
}

function onCancel(): void {
  editing.value = false;
  emit("cancel");
}

// Opening and leaving the field untouched must not rename a chat to its display form.
function commit(value: string): void {
  editing.value = false;
  if (value !== editable.value) emit("commit", value);
}

defineExpose({ focus: () => field.value?.focus() });
</script>
