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
  <AssistantChipTray ref="tray" :items="shownChips" :hidden="hiddenChips">
    <template #leading>
      <AssistantChipPopover
        v-if="tokenCard"
        :chip="tokenCard.chip"
        :open="true"
        :anchor="tokenCard.anchor"
        :open-label="openLabelOf(tokenCard.chip)"
        passive
        @update:open="(open) => !open && closeTokenCard()"
        @open-source="openSource(tokenCard.chip)"
        @remove="remove(tokenCard.chip)"
        @card-pointer="(over) => sid && (composerUi(sid).tokenCardHovered = over)"
      />
    </template>
    <template #chip="{ item }">
      <AssistantContextChip
        :chip="item"
        compact
        :short-label="item.short"
        :image-src="imageSrcOf(item)"
        :expanded="openId === item.id"
        @open="openChip(item)"
        @remove="remove(item)"
        @move="(direction) => move(item.id, direction)"
      />
      <AssistantChipPopover
        :chip="item"
        :open="openId === item.id"
        :anchor="openId === item.id ? openAnchor : null"
        :image-src="imageSrcOf(item)"
        :open-label="openLabelOf(item)"
        @update:open="(open) => (openId = open ? item.id : null)"
        @open-source="openSource(item)"
        @paste-inline="pasteInline(item)"
        @remove="remove(item)"
        @remove-row="(index) => removeRow(item, index)"
        @trim="(include) => trim(item, include)"
        @tab-out="tabOut(item.id)"
      />
    </template>
    <template #hidden-item="{ item }">
      <AssistantHiddenChipRow :chip="item" :image-src="imageSrcOf(item)" @remove="remove(item)" />
    </template>
  </AssistantChipTray>
</template>

<script lang="ts">
import type { Sid } from "@/composables/assistant";

export interface AssistantContextTrayProps {
  sid: Sid | null;
}

export { trayChipLimit } from "./AssistantChipTray.vue";
</script>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, type ComponentPublicInstance } from "vue";
import { useRoute } from "vue-router";

import { imageChipOf } from "@/components/ai-assistant/composer/composerImages";
import {
  announceComposer,
  composerUi,
  useComposerLayout,
} from "@/components/ai-assistant/composer/composerUi";
import { explorerLabel } from "@/components/ai-assistant/evidence/evidenceText";
import {
  approvalTargetRoute,
  byteSize,
  useAssistantContext,
  useAssistantStore,
  type ContextChip,
  type RouteTarget,
} from "@/composables/assistant";
import { trackAssistant } from "@/services/assistantAnalytics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

import { chipOpenQuery } from "@/composables/assistant/pure";
import { explorerOf } from "@/utils/assistant/explorerRoutes";

import AssistantChipPopover from "./AssistantChipPopover.vue";
import AssistantChipTray, { useChipCollapse } from "./AssistantChipTray.vue";
import AssistantContextChip from "./AssistantContextChip.vue";
import AssistantHiddenChipRow from "./AssistantHiddenChipRow.vue";
import { inlineMentionIds } from "./mentionTokens";

const props = defineProps<AssistantContextTrayProps>();

const { t } = useI18nTyped();
const store = useAssistantStore();
const route = useRoute();
const layout = useComposerLayout();
const context = useAssistantContext(() => props.sid, { store });
// A generic SFC has no constructor type, and only its root element is read.
const tray = ref<ComponentPublicInstance | null>(null);
const root = computed<HTMLElement | null>(() => tray.value?.$el ?? null);
const openId = ref<string | null>(null);
// The open chip's element, which its popover sits on and returns focus to.
const openAnchor = shallowRef<Element | null>(null);

// Another user+org's chat is never shown or edited here (D21, F8).
const session = computed(() => {
  const found = store.state.sessions[props.sid ?? ""];
  return found && found.userOrgKey === store.state.userOrgKey ? found : null;
});

// Page context shows in the `i` and the placeholder; chips are only what the user added (composer §1).
const imageChips = computed(() => (session.value?.composer.images ?? []).map(imageChipOf));
// A mention whose `@label` is in the text shows there as a token, not as a chip.
const inlineIds = computed(() =>
  inlineMentionIds(session.value?.composer.text ?? "", context.chips.value),
);
const allChips = computed(() => [
  ...context.chips.value.filter(
    (chip) => chip.kind !== "time" && chip.provenance !== "page" && !inlineIds.value.has(chip.id),
  ),
  ...imageChips.value,
]);
const { shown: shownChips, hidden: hiddenChips } = useChipCollapse(allChips, layout);

// An inline mention has no pill, so its card opens on the token the composer draws.
const tokenCard = computed(() => {
  const card = props.sid ? composerUi(props.sid).tokenCard : null;
  const chip = card ? context.chips.value.find((c) => c.id === card.chipId) : undefined;
  return card && chip ? { chip, anchor: card.anchor } : null;
});

function closeTokenCard(): void {
  if (!props.sid) return;
  composerUi(props.sid).tokenCard = null;
  composerUi(props.sid).tokenCardHovered = false;
}

function changed(
  action: "remove" | "add_back" | "swap_time" | "trim",
  chip: ContextChip,
  bytes = chip.sizeBytes,
): void {
  trackAssistant("ai_context_changed", { action, kind: chip.kind, count: chip.count ?? 1, bytes });
}

function openChip(chip: ContextChip): void {
  openId.value = openId.value === chip.id ? null : chip.id;
  if (!openId.value) return;
  const index = shownChips.value.findIndex((c) => c.id === chip.id);
  openAnchor.value = chipButtons()[index]?.closest("[data-assistant-chip]") ?? null;
  trackAssistant("ai_context_inspected", { target: "chip", kind: chip.kind });
}

async function remove(chip: ContextChip): Promise<void> {
  const current = session.value;
  const sid = current?.sid;
  if (!sid || !current) return;
  const order = allChips.value.map((c) => c.id);
  const next = order[order.indexOf(chip.id) + 1] ?? null;
  if (chip.kind === "image") store.removeImage(sid, chip.id);
  else store.removeChip(sid, chip.id);
  openId.value = null;
  announceComposer(sid, t("assistant.context.removed", { label: chip.label }));
  changed("remove", chip);
  await nextTick();
  focusChip(next === chip.id ? null : next);
}

// The text joins the end of the draft on its own line, so nothing typed is overwritten.
function pasteInline(chip: ContextChip): void {
  const current = session.value;
  if (!current || typeof chip.data !== "string") return;
  const typed = current.composer.text;
  store.removeChip(current.sid, chip.id);
  store.setDraft(current.sid, { text: typed ? `${typed}\n${chip.data}` : chip.data });
  openId.value = null;
  changed("remove", chip);
}

function imageSrcOf(chip: ContextChip): string | undefined {
  if (chip.kind !== "image") return undefined;
  const image = session.value?.composer.images.find((row) => (row.id ?? row.filename) === chip.id);
  return image ? `data:${image.mimeType};base64,${image.data}` : undefined;
}

// Tab past the popover's last control lands on the control after its chip (APG non-modal popover, U3).
async function tabOut(id: string): Promise<void> {
  await nextTick();
  const button = chipButtons()[shownChips.value.findIndex((c) => c.id === id)];
  const tabbable = Array.from(
    root.value?.querySelectorAll<HTMLElement>("button:not([disabled]), [tabindex='0']") ?? [],
  );
  const next = button ? tabbable[tabbable.indexOf(button) + 1] : undefined;
  (next ?? button)?.focus();
}

function trim(chip: ContextChip, includeInternal: boolean): void {
  const current = session.value;
  const sid = current?.sid;
  if (!sid || !current) return;
  const chips = current.composer.chips.map((c) =>
    c.id === chip.id ? { ...c, includeInternal } : c,
  );
  store.setDraft(sid, { chips });
  const updated = chips.find((c) => c.id === chip.id) ?? chip;
  changed("trim", chip, byteSize(updated.data));
}

function removeRow(chip: ContextChip, index: number): void {
  const sid = session.value?.sid;
  const current = session.value;
  if (!sid || !current || !Array.isArray(chip.data)) return;
  const rows = chip.data.filter((_row, i) => i !== index);
  if (rows.length === 0) return void remove(chip);
  const data = rows.length === 1 ? rows[0] : rows;
  const label = chip.kind === "log_row" ? logRowsLabel(chip, rows.length) : chip.label;
  const chips = current.composer.chips.map((c) =>
    c.id === chip.id
      ? {
          ...c,
          label,
          data,
          count: rows.length > 1 ? rows.length : undefined,
          sizeBytes: byteSize(data),
        }
      : c,
  );
  store.setDraft(sid, { chips });
  changed("remove", chip);
}

// A door chip names its stream in `short`, a legacy one in `secondary`.
function logRowsLabel(chip: ContextChip, count: number): I18nText {
  const name = chip.short ?? chip.secondary;
  return name
    ? t("assistant.context.chip.logRows", { count, name }, count)
    : t("assistant.context.chip.logRowsPlain", { count }, count);
}

function chipButtons(): HTMLElement[] {
  return Array.from(
    root.value?.querySelectorAll<HTMLElement>('[data-test="assistant-context-chip-button"]') ?? [],
  );
}

function move(id: string, direction: -1 | 1): void {
  const order = shownChips.value.map((chip) => chip.id);
  focusChip(order[order.indexOf(id) + direction] ?? null);
}

// Focus goes to the chip with this id, else the textbox, so a keyboard removal never strands focus (CT-08 AC 4).
function focusChip(id: string | null): void {
  const order = shownChips.value.map((chip) => chip.id);
  const target = id ? chipButtons()[order.indexOf(id)] : undefined;
  if (target) return target.focus();
  root.value
    ?.closest("[data-assistant-root]")
    ?.querySelector<HTMLElement>("[data-assistant-composer]")
    ?.focus();
}

defineExpose({ focusLast: () => chipButtons().at(-1)?.focus() });

function openQueryOf(chip: ContextChip) {
  const sid = props.sid;
  const org = sid ? store.state.sessions[sid]?.org : null;
  return org ? chipOpenQuery(chip, org) : null;
}

// The incident page reads `?tab` only on load, so on that incident's own page the action would do nothing.
function incidentRouteOf(chip: ContextChip): RouteTarget | null {
  const id = chip.ref?.type === "incident" ? chip.ref.id : undefined;
  if (!id || id.startsWith("door:")) return null;
  if (route?.name === "incidentDetail" && route.params.id === id) return null;
  return { name: "incidentDetail", params: { id }, query: { tab: "incidentAnalysis" } };
}

// A mentioned alert carries its detail route, folder included, since alerts of one name differ only by folder.
function alertRouteOf(chip: ContextChip): RouteTarget | null {
  const target = chip.kind === "alert" ? chip.ref?.route : undefined;
  if (!target) return null;
  const here = route?.name === target.name && route.params.alert_id === target.params?.alert_id;
  return here ? null : target;
}

function openLabelOf(chip: ContextChip): I18nText | null {
  if (incidentRouteOf(chip)) return t("assistant.rca.runAnalysis");
  if (alertRouteOf(chip)) return t("assistant.link.openUnnamed.alert");
  const query = openQueryOf(chip);
  if (query)
    return t("assistant.context.openSource", { page: explorerLabel(explorerOf(query), t) });
  const object = objectOf(chip);
  return object ? t(`assistant.link.openUnnamed.${object.type}`) : null;
}

// A mentioned dashboard or alert opens its own page, as an answer's link to it does.
function objectOf(chip: ContextChip): {
  type: "dashboard" | "alert";
  route: NonNullable<ReturnType<typeof approvalTargetRoute>>;
} | null {
  const org = props.sid ? store.state.sessions[props.sid]?.org : null;
  const id = chip.ref?.id;
  const type =
    chip.kind === "alert" ? "alert" : chip.ref?.type === "dashboard" ? "dashboard" : null;
  if (!org || !id || !type) return null;
  // On the alert's own page there is nothing to open, whichever route the chip carries.
  if (type === "alert" && route?.name === "alertDetail" && route.params.alert_id === id)
    return null;
  const target = approvalTargetRoute(org, {
    type,
    id,
    name: String(chip.label),
    folder: chip.ref?.folder,
  });
  return target ? { type, route: target } : null;
}

// Through the explorer applier, so a docked container opens a new tab and nothing runs.
async function openSource(chip: ContextChip): Promise<void> {
  const incident = incidentRouteOf(chip);
  if (incident) return openRoute(chip, incident, t("assistant.rca.runAnalysis"));
  const alert = alertRouteOf(chip);
  if (alert) return openRoute(chip, alert, t("assistant.link.openUnnamed.alert"));
  const query = openQueryOf(chip);
  const sid = props.sid;
  const object = query ? null : objectOf(chip);
  if (sid && object) {
    openId.value = null;
    closeTokenCard();
    void store.dispatch(sid, { kind: "navigate", target: object.route, label: chip.label });
    return;
  }
  if (!sid || !query) return;
  openId.value = null;
  const result = await store.dispatch(sid, {
    kind: "open_in_explorer",
    query,
    explorer: explorerOf(query),
  });
  if (!result.ok && result.reason === "other_org")
    announceComposer(sid, t("assistant.evidence.otherOrg", { org: raw(query.org) }));
}

async function openRoute(chip: ContextChip, target: RouteTarget, label: I18nText): Promise<void> {
  const sid = props.sid;
  const org = sid ? store.state.sessions[sid]?.org : null;
  if (!sid || !org) return;
  openId.value = null;
  // The navigation sets the session's org, so a chip from another org must not open under it.
  if (chip.ref?.org && chip.ref.org !== org) {
    announceComposer(sid, t("assistant.evidence.otherOrg", { org: raw(chip.ref.org) }));
    return;
  }
  const result = await store.dispatch(sid, { kind: "navigate", target, label });
  if (!result.ok && result.reason === "other_org")
    announceComposer(sid, t("assistant.evidence.otherOrg", { org: raw(chip.ref?.org ?? org) }));
}
</script>
