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

<script setup lang="ts">
import { provide } from "vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import {
  SETTING_ROW_BARE_KEY,
  SETTING_ROW_GRID_KEY,
} from "@/lib/core/SettingRow/OSettingRow.types";
import type { AlertSectionId } from "./alertFormSections";

defineProps<{
  id: AlertSectionId;
  title: I18nText;
  /** What the section asks for, opened from the info button beside the title. */
  help: I18nText;
  /** Set while an earlier section is unfinished: the header stays, the body hides behind this line. */
  lockedText?: I18nText;
  /** Errors in the section, shown in the header so a scrolled-past section still says so. */
  errorText?: I18nText;
  /** Nothing to set for this alert type: hidden, and no scroll stop, but its slots stay mounted. */
  skipped?: boolean;
}>();

const { t } = useI18nTyped();

// The key also tells nested steps to drop their own card; the body restores the S4 rule and padding.
provide(SETTING_ROW_BARE_KEY, true);
provide(SETTING_ROW_GRID_KEY, true);
</script>

<!-- The header band is the sticky header (data-snap-sticky), so a stuck card shows one header, never two.
     The body hides with v-show: steps teleport slices into it, so it stays mounted while locked. -->
<template>
  <section
    v-show="!skipped"
    :data-snap-section="skipped ? undefined : id"
    :data-test="`add-alert-section-${id}`"
    :data-locked="lockedText ? '' : undefined"
    class="flex flex-col px-4 max-lg:px-3 [&_[data-snap-stop]]:scroll-mt-20"
    :class="lockedText ? 'py-1' : 'py-2'"
  >
    <div v-if="$slots.lead" class="px-1 pb-2" :data-test="`add-alert-section-${id}-lead`">
      <slot name="lead" />
    </div>
    <div
      class="border-border-default rounded-surface flex flex-col border"
      :class="lockedText ? '' : 'bg-surface-overlay'"
      :data-test="`add-alert-section-${id}-card`"
    >
      <header
        data-snap-sticky
        class="border-border-default sticky top-0 z-30 flex flex-wrap items-center gap-x-2 px-4 max-lg:static max-lg:z-auto"
        :class="
          lockedText
            ? 'rounded-surface min-h-8 py-0'
            : 'bg-surface-subtle rounded-t-surface min-h-9 border-b py-0.5'
        "
      >
        <h2
          class="m-0 text-sm focus:outline-none"
          :class="
            lockedText ? 'text-text-secondary font-medium' : 'text-text-heading font-semibold'
          "
          tabindex="-1"
          data-snap-heading
          :data-test="`add-alert-section-${id}-title`"
        >
          {{ title }}
        </h2>
        <OPopover
          v-if="!lockedText"
          side="bottom"
          align="start"
          :aria-label="t('alerts.sections.aboutStep')"
        >
          <template #trigger>
            <OButton
              variant="ghost"
              size="icon-xs-sq"
              icon-left="info-outline"
              :aria-label="t('alerts.sections.aboutStep')"
              :data-test="`add-alert-section-${id}-about`"
            />
          </template>
          <p
            class="text-text-body text-compact m-0 w-80 max-w-[calc(100vw-1.5rem)] p-3"
            :data-test="`add-alert-section-${id}-help`"
          >
            {{ help }}
          </p>
        </OPopover>
        <span
          v-if="lockedText"
          class="text-text-secondary flex items-center gap-1.5 text-xs"
          :data-test="`add-alert-section-${id}-locked`"
          ><OIcon name="lock" size="xs" />{{ lockedText }}</span
        >
        <!-- Last and pushed right; beside an error line it sits after it instead. -->
        <div
          v-else-if="$slots.tools"
          class="order-last flex min-w-0 items-center"
          :class="errorText ? 'ms-2' : 'ms-auto'"
        >
          <slot name="tools" />
        </div>
        <span
          v-if="errorText"
          class="text-status-error-text ms-auto text-xs whitespace-nowrap"
          :data-test="`add-alert-section-${id}-errors`"
          >{{ errorText }}</span
        >
      </header>
      <div
        v-show="!lockedText"
        class="[&_[data-o-setting-row]]:border-border-default [&_[data-landed]]:bg-accent/8 -mt-px flex flex-col px-4 pb-2 [&_[data-o-setting-row]]:border-t [&_[data-o-setting-row]]:py-2 motion-safe:[&_[data-o-setting-row]]:transition-colors"
        data-section-body
      >
        <slot />
      </div>
    </div>
  </section>
</template>
