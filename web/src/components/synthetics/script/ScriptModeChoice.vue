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
  The mode choice of a new browser check: record steps or a Playwright script.
  A saved check shows the mode locked, because the mode cannot change after save.
  A blocked script option stays visible and disabled, with the reason under it.
-->
<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OText from "@/lib/core/Typography/OText.vue";

export type CheckMode = "record" | "script";

const props = defineProps<{
  modelValue: CheckMode;
  /** The server flag; false hides nothing but disables the script option. */
  scriptsEnabled: boolean;
  /** The Q1 permission: may this user create or edit a script check. */
  canAuthor: boolean;
  /** A saved check: the mode cannot change. */
  locked?: boolean;
}>();
const emit = defineEmits<{ "update:modelValue": [value: CheckMode] }>();

const { t } = useI18nTyped();
const aboutOpen = ref(false);

/** Scripts off wins over the permission copy: no one can turn it on from here. */
const blocked = computed<"scripts-off" | "no-permission" | null>(() => {
  if (props.locked) return null;
  if (!props.scriptsEnabled) return "scripts-off";
  if (!props.canAuthor) return "no-permission";
  return null;
});

const mode = computed({
  get: () => props.modelValue,
  set: (v: CheckMode) => {
    if (props.locked) return;
    if (v === "script" && blocked.value) return;
    if (v === "record" || v === "script") emit("update:modelValue", v);
  },
});
</script>

<template>
  <div class="flex flex-col gap-2">
    <div class="flex flex-wrap items-center gap-2">
      <span class="text-text-label text-sm font-medium">{{
        t("synthetics.script.mode.label")
      }}</span>
      <div :data-test="locked ? 'synthetics-create-mode-locked' : undefined">
        <OToggleGroup
          v-model="mode"
          type="single"
          :disabled="locked"
          data-test="synthetics-create-mode-toggle"
        >
          <OToggleGroupItem value="record" size="sm" data-test="synthetics-create-mode-record">
            {{ t("synthetics.script.mode.record") }}
          </OToggleGroupItem>
          <OToggleGroupItem
            value="script"
            size="sm"
            :disabled="!!blocked"
            focusable-unavailable
            data-test="synthetics-create-mode-script"
          >
            {{ t("synthetics.script.mode.script") }}
          </OToggleGroupItem>
        </OToggleGroup>
        <OTooltip v-if="locked" :content="t('synthetics.script.mode.locked')" side="bottom" />
      </div>
      <OPopover
        v-model:open="aboutOpen"
        side="bottom"
        align="start"
        :aria-label="t('synthetics.script.mode.about')"
      >
        <template #trigger>
          <OButton
            variant="ghost"
            size="xs"
            icon-left="info-outline"
            data-test="synthetics-create-mode-about-btn"
          >
            <span class="max-md:sr-only">{{ t("synthetics.script.mode.about") }}</span>
          </OButton>
        </template>
        <p class="w-96 max-w-[calc(100vw-1.5rem)] p-3 leading-5">
          <OText variant="meta">{{ t("synthetics.script.mode.aboutBody") }}</OText>
        </p>
      </OPopover>
    </div>
    <OBanner
      v-if="blocked === 'scripts-off'"
      variant="info"
      dense
      :content="t('synthetics.script.blocked.scriptsOff')"
      data-test="synthetics-create-scripts-off"
    />
    <OBanner
      v-else-if="blocked === 'no-permission'"
      variant="info"
      dense
      :content="t('synthetics.script.blocked.noPermission')"
      data-test="synthetics-create-script-no-permission"
    />
  </div>
</template>
