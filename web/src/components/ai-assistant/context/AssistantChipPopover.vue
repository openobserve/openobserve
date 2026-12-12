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
  <OPopover
    :open="open"
    :anchor="anchor"
    side="top"
    align="start"
    :collision-padding="8"
    :collision-boundary="panel"
    :z-index="zIndex"
    :aria-label="chip.label"
    content-class="flex w-[min(24rem,calc(100vw-1.5rem))] max-w-(--reka-popper-available-width) max-h-[min(28rem,70vh)] flex-col overflow-y-auto p-3"
    @pointer-down-outside="focusReturn.onPointerDownOutside"
    @update:open="(value) => (value ? emit('update:open', true) : close())"
    @open-auto-focus="(event: Event) => passive && event.preventDefault()"
  >
    <div
      ref="body"
      data-test="assistant-chip-popover"
      :data-passive="passive ? '' : undefined"
      @pointerenter="emit('card-pointer', true)"
      @pointerleave="emit('card-pointer', false)"
      data-dd-privacy="mask"
      data-assistant-surface
      class="flex min-w-0 flex-col gap-2"
    >
      <header class="flex min-w-0 items-start gap-2">
        <OIcon :name="chipGlyph[chip.kind]" size="sm" class="text-text-secondary mt-0.5 shrink-0" />
        <div class="flex min-w-0 flex-1 flex-col">
          <OText variant="body-strong" class="break-words">{{ chip.label }}</OText>
          <OText variant="meta" class="text-text-body!" data-test="assistant-chip-provenance">{{
            provenance
          }}</OText>
        </div>
        <span
          v-if="chip.withheldAt"
          tabindex="0"
          class="text-text-secondary rounded-default focus-visible:ring-focus-ring-accent mt-0.5 inline-flex shrink-0 outline-none focus-visible:ring-2"
          data-test="assistant-chip-withheld"
        >
          <OIcon :name="assistantGlyph.info" size="sm" />
          <span class="sr-only">{{ withheldLine }}</span>
          <OTooltip :content="withheldLine" />
        </span>
      </header>

      <template v-if="chip.kind !== 'time'">
        <img
          v-if="chip.kind === 'image' && imageSrc"
          :src="imageSrc"
          :alt="chip.label"
          class="rounded-default max-h-80 max-w-full self-start object-contain"
          data-test="assistant-chip-image"
        />
        <ul v-else-if="rows.length > 1" class="flex flex-col" data-test="assistant-chip-rows">
          <li
            v-for="(row, index) in rows"
            :key="index"
            class="group/row hover:bg-surface-subtle rounded-default flex min-w-0 items-start gap-1 px-1"
          >
            <OCollapsible :label="rowTitle(row, index)" class="min-w-0 flex-1">
              <AssistantFieldList :row="row" :hide-internal="hideInternal" />
            </OCollapsible>
            <AssistantIconButton
              v-if="!readonly"
              :label="t('assistant.context.removeRow', { n: index + 1 })"
              :icon="assistantGlyph.close"
              no-tooltip
              :class="ROW_REMOVE_CLASS"
              data-test="assistant-chip-remove-row"
              @click="emit('remove-row', index)"
            />
          </li>
        </ul>
        <AssistantFieldList
          v-else-if="rows.length === 1"
          :row="rows[0]"
          :hide-internal="hideInternal"
        />
        <OCode
          v-else-if="codeText"
          block
          class="max-h-60 overflow-auto whitespace-pre-wrap"
          data-test="assistant-chip-code"
          >{{ codeText }}</OCode
        >
        <OText
          v-if="chip.truncated?.length"
          variant="meta"
          class="text-text-body!"
          data-test="assistant-chip-truncated"
        >
          {{ t("assistant.context.truncatedFields", { fields: truncatedList }) }}
        </OText>

        <div v-if="!readonly" class="flex min-w-0 items-center gap-1 pt-1" data-chip-actions>
          <OSwitch
            v-if="hasInternal"
            :model-value="hideInternal"
            :label="t('assistant.context.trimInternal')"
            size="sm"
            data-test="assistant-chip-trim-internal"
            @update:model-value="(on) => emit('trim', !on)"
          />
          <span class="ms-auto flex shrink-0 items-center gap-1">
            <AssistantIconButton
              v-if="chip.kind === 'pasted_text' && typeof chip.data === 'string'"
              :label="t('assistant.context.pasteInlineShort')"
              :icon="assistantGlyph.chipPastedText"
              data-test="assistant-chip-paste-inline"
              @click="emit('paste-inline')"
            />
            <OButton
              v-if="openLabel"
              variant="ghost"
              size="sm"
              :icon-right="assistantGlyph.openSource"
              class="max-md:min-h-11 pointer-coarse:min-h-11"
              data-test="assistant-chip-open-source"
              @click="emit('open-source')"
            >
              {{ openLabel }}
            </OButton>
            <OButton
              variant="ghost"
              size="sm"
              class="max-md:min-h-11 pointer-coarse:min-h-11"
              data-test="assistant-chip-remove"
              @click="emit('remove')"
            >
              {{ t("common.remove") }}
            </OButton>
          </span>
        </div>
      </template>
    </div>
  </OPopover>
</template>

<script lang="ts">
import type { ContextChip } from "@/composables/assistant";

export interface AssistantChipPopoverProps {
  chip: ContextChip;
  open: boolean;
  /** The chip the popover sits on; focus returns to its first control on close. */
  anchor?: Element | null;
  readonly?: boolean;
  /** `data:` URL of an image chip. */
  imageSrc?: string;
  /** "Open in Logs": shown when the chip names something the explorer can open. */
  openLabel?: I18nText | null;
  /** Shown while the pointer or caret is on a token: it never takes focus from the field. */
  passive?: boolean;
}

export interface AssistantChipPopoverEmits {
  (e: "update:open", open: boolean): void;
  (e: "remove"): void;
  (e: "remove-row", index: number): void;
  /** `true` sends `_o2_id` and `_original` too. */
  (e: "trim", includeInternal: boolean): void;
  /** Tab past the last control: the tray moves focus to the control after the chip. */
  (e: "tab-out"): void;
  /** Open in {page}: the tray opens it through the explorer applier. */
  (e: "open-source"): void;
  /** A Pasted text chip goes back into the message as plain text (D4 §3.9). */
  (e: "paste-inline"): void;
  /** The pointer entered (`true`) or left the card. */
  (e: "card-pointer", over: boolean): void;
}
</script>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph, chipGlyph } from "@/components/ai-assistant/common/glyphs";
import { INTERNAL_FIELDS } from "@/composables/assistant";
import {
  useAnchorFocusReturn,
  usePopoverZIndex,
} from "@/components/ai-assistant/common/assistantUi";
import OButton from "@/lib/core/Button/OButton.vue";
import OCode from "@/lib/core/Code/OCode.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { formatCount, formatOrgTime } from "@/utils/formatters";

import AssistantFieldList from "./AssistantFieldList.vue";

// Shown on row hover or focus; touch has no hover, so it stays visible there.
const ROW_REMOVE_CLASS =
  "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 max-md:opacity-100";

const TABBABLE =
  "button:not([disabled]), [href], input:not([disabled]), [role='switch'], [tabindex='0']";

const props = withDefaults(defineProps<AssistantChipPopoverProps>(), {
  anchor: null,
  readonly: false,
  imageSrc: undefined,
  openLabel: null,
  passive: false,
});

const emit = defineEmits<AssistantChipPopoverEmits>();

const { t } = useI18nTyped();
const body = ref<HTMLElement | null>(null);
const zIndex = usePopoverZIndex();
const focusReturn = useAnchorFocusReturn(() => props.anchor);
// A side panel or a window is narrower than the page, so the popover stays within the chat it belongs to.
const panel = computed(() => props.anchor?.closest("[data-assistant-root]") ?? null);

function close(): void {
  if (!props.passive) focusReturn.onClose();
  emit("update:open", false);
}

// The body mounts with the open popover; focus then lands on the first action, not a scroll box.
watch(body, async (el, _old, onCleanup) => {
  if (!el || props.passive) return;
  el.addEventListener("keydown", onTab);
  onCleanup(() => el.removeEventListener("keydown", onTab));
  await nextTick();
  const first =
    el.querySelector("[data-chip-actions]")?.querySelector<HTMLElement>(TABBABLE) ?? tabbables()[0];
  first?.focus();
});

function tabbables(): HTMLElement[] {
  return Array.from(body.value?.querySelectorAll<HTMLElement>(TABBABLE) ?? []);
}

// The popover is non-modal and portalled, so Tab at its edges goes back to the tray (APG, U3).
function onTab(event: KeyboardEvent): void {
  if (event.key !== "Tab") return;
  const items = tabbables();
  if (items.length === 0) return;
  const active = document.activeElement;
  if (event.shiftKey && active === items[0]) {
    event.preventDefault();
    close();
  } else if (!event.shiftKey && active === items[items.length - 1]) {
    event.preventDefault();
    emit("update:open", false);
    emit("tab-out");
  }
}

const hideInternal = computed(() => !props.chip.includeInternal);

const rows = computed<Record<string, unknown>[]>(() => {
  const data = props.chip.data;
  if (props.chip.kind === "image" || props.chip.kind === "time") return [];
  const isRow = (row: unknown): row is Record<string, unknown> =>
    !!row && typeof row === "object" && !Array.isArray(row);
  if (Array.isArray(data) && data.every(isRow)) return data;
  return isRow(data) && props.chip.kind !== "query" ? [data] : [];
});

const hasInternal = computed(() =>
  rows.value.some((row) => Object.keys(row).some((key) => INTERNAL_FIELDS.has(key))),
);

const codeText = computed(() => {
  const data = props.chip.data;
  if (rows.value.length > 0 || data === undefined || data === null) return "";
  return typeof data === "string" ? data : JSON.stringify(data, null, 2);
});

const LEVEL_LABEL = {
  schema: "assistant.settings.data.levelSchema",
  aggregates: "assistant.settings.data.levelAggregates",
  raw: "assistant.settings.data.levelRaw",
} as const;

const withheldLine = computed(() =>
  props.chip.withheldAt
    ? t("assistant.context.withheldLine", { level: t(LEVEL_LABEL[props.chip.withheldAt]) })
    : raw(""),
);

const truncatedList = computed(() => raw((props.chip.truncated ?? []).join(", ")));

const provenance = computed<I18nText>(() => {
  const from =
    props.chip.provenance === "page"
      ? t("assistant.context.fromPage")
      : t("assistant.context.fromChat");
  const parts: string[] = [from];
  if (props.chip.secondary) parts.push(props.chip.secondary);
  const characters = characterCount(props.chip.data);
  if (characters > 0 && props.chip.kind !== "time" && props.chip.kind !== "image")
    parts.push(
      t("assistant.context.characters", { count: raw(formatCount(characters)) }, characters),
    );
  return raw(parts.join(" · "));
});

// Characters of the attached value as the assistant reads it, not its UTF-8 bytes.
function characterCount(data: unknown): number {
  if (data === undefined || data === null) return 0;
  return typeof data === "string" ? data.length : (JSON.stringify(data)?.length ?? 0);
}

function rowTitle(row: Record<string, unknown>, index: number): I18nText {
  const ts = Number(row._timestamp);
  const time =
    Number.isFinite(ts) && ts > 0
      ? formatOrgTime(ts > 1e14 ? ts / 1000 : ts, { precision: "second" })
      : String(index + 1);
  const service = typeof row.service_name === "string" ? ` · ${row.service_name}` : "";
  return raw(`${time}${service}`);
}
</script>
