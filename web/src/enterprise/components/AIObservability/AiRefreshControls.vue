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
  <!-- A page header's refresh is the primary Refresh, as on Dashboards, with its age placed by the page; toolbars and drawers keep the refresh-with-age button. -->
  <OTooltip
    v-if="primary && !showCancel"
    :content="lastRefreshedText"
    :shortcut-id="shownShortcutId"
  >
    <OButton
      ref="buttonRef"
      variant="primary"
      size="sm-toolbar"
      icon-left="refresh"
      class="h-8.5! md:min-w-26"
      :loading="isLoading"
      :disabled="isLoading"
      :aria-label="t('refreshButton.refresh')"
      :data-test="`${dataTest}-refresh-btn`"
      @click="onClick"
    >
      <span class="max-md:sr-only">{{ t("refreshButton.refresh") }}</span>
    </OButton>
  </OTooltip>
  <!-- One shared min width for every state, so buttons beside it never shift. -->
  <ORefreshButton
    v-else-if="!showCancel"
    ref="buttonRef"
    layout="inline"
    variant="outline"
    class="md:min-w-26"
    :size="size"
    :last-run-at="shownRunAt"
    :loading="isLoading"
    :shortcut-id="shownShortcutId"
    :data-test="`${dataTest}-refresh-btn`"
    @click="onClick"
  />
  <OButton
    v-else
    ref="buttonRef"
    variant="cancel-query"
    size="sm-toolbar"
    :class="['md:min-w-26', size === 'header' && 'h-8.5!']"
    :data-test="`${dataTest}-refresh-btn`"
    @click="onClick"
  >
    <OIcon name="cancel" size="sm" class="md:hidden" />
    <span class="max-md:sr-only">{{ t("common.cancel") }}</span>
  </OButton>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, toRef, watch, type ComponentPublicInstance } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useAiCancelViewState } from "@/enterprise/composables/useAiCancelView";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { getShortcutDef } from "@/lib/vue-shortcut-manager/shortcutRegistry";

const props = withDefaults(
  defineProps<{
    /** Prefix of `${dataTest}-refresh-btn`. */
    dataTest: string;
    isLoading: boolean;
    /** While loading, the button is an enabled Cancel that emits `cancel`. */
    cancellable?: boolean;
    /** Epoch-ms of the last load; the button shows its age and the tooltip its exact time. */
    lastRunAt?: number | null;
    shortcutId?: string;
    /** `header` matches the date picker's height beside it. */
    size?: "toolbar" | "header";
    /** In a detail drawer: R refreshes the drawer, not the page behind it, while it is mounted. */
    inDrawer?: boolean;
  }>(),
  {
    cancellable: true,
    lastRunAt: null,
    shortcutId: undefined,
    size: "toolbar",
    inDrawer: false,
  },
);

const emit = defineEmits<{
  (e: "refresh"): void;
  (e: "cancel"): void;
}>();

const { t } = useI18nTyped();

const showCancel = computed(() => props.cancellable && props.isLoading);
const primary = computed(() => props.size === "header" && !props.inDrawer);

// The page's Cancel rule (useAiCancelView), when the page has one.
const cancelView = useAiCancelViewState();

// Cancel keeps the age of the data still shown; undefined = not frozen.
const frozenRunAt = ref<number | null | undefined>(undefined);
function freeze() {
  frozenRunAt.value = props.lastRunAt ?? null;
}
// Sync, so the stamp is taken before the cancelled load's own stamp reaches this prop.
if (cancelView) watch(cancelView.cancelCount, freeze, { flush: "sync" });
watch(
  () => props.isLoading,
  (loading) => {
    if (loading) frozenRunAt.value = undefined;
  },
);
const shownRunAt = computed(() => {
  if (cancelView?.cancelled.value) return null;
  return frozenRunAt.value === undefined ? (props.lastRunAt ?? null) : frozenRunAt.value;
});

const lastRefreshedText = computed(() =>
  shownRunAt.value
    ? t("refreshButton.lastRefreshed", { time: new Date(shownRunAt.value).toLocaleTimeString() })
    : t("refreshButton.notYetRefreshed"),
);

const buttonRef = ref<ComponentPublicInstance | null>(null);
function buttonEl(): HTMLElement | null {
  // A fragment root starts at a comment or text node, so walk to the first element.
  let node: Node | null = buttonRef.value?.$el ?? null;
  while (node && !(node instanceof HTMLElement)) node = node.nextSibling;
  if (!node) return null;
  return node.matches("button") ? node : node.querySelector("button");
}
// Refresh and Cancel are two elements, so focus is carried across the swap for keyboard users.
watch(
  showCancel,
  () => {
    const el = buttonEl();
    if (!el || el !== document.activeElement) return;
    void nextTick(() => buttonEl()?.focus());
  },
  { flush: "pre" },
);

const shownShortcutId = computed(() =>
  props.inDrawer ? (props.shortcutId ?? "aiDrawerRefresh") : props.shortcutId,
);

// Registered without the registry id, so a drawer that unmounts after the next one mounts cannot remove the newcomer's R.
const drawerRefresh = getShortcutDef("aiDrawerRefresh");
useShortcuts(
  drawerRefresh?.key
    ? [
        {
          key: drawerRefresh.key,
          scope: drawerRefresh.scope,
          allowInDialog: drawerRefresh.allowInDialog,
          description: raw(drawerRefresh.descriptionKey),
          handler: () => {
            if (!props.isLoading) onClick();
          },
        },
      ]
    : [],
  undefined,
  { active: toRef(props, "inDrawer") },
);

function onClick() {
  if (!showCancel.value) {
    cancelView?.onRefresh();
    emit("refresh");
    return;
  }
  freeze();
  cancelView?.onCancel();
  emit("cancel");
}
</script>
