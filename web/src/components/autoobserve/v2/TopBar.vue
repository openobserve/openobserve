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
  <nav class="flex items-center gap-1" data-test="autoobserve2-nav">
    <ViewSwitch class="me-1" />
    <div
      class="items-center"
      :class="searchOpen || !narrow ? 'flex' : 'hidden'"
      data-test="autoobserve2-nav-search"
    >
      <label :for="SEARCH_ID" class="sr-only">{{ t("autoobserve2.nav.searchLabel") }}</label>
      <OInput
        :id="SEARCH_ID"
        v-model="search"
        size="sm"
        class="w-44"
        :placeholder="t('autoobserve2.nav.searchPlaceholder')"
        data-test="autoobserve2-nav-search-input"
        @keydown.enter="submit"
        @blur="collapse"
      >
        <template #icon-left>
          <OIcon name="search" size="sm" class="text-text-secondary" />
        </template>
      </OInput>
    </div>
    <OButton
      v-if="narrow && !searchOpen"
      variant="ghost-muted"
      size="icon-sm"
      :aria-label="t('autoobserve2.nav.searchLabel')"
      data-test="autoobserve2-nav-search-open"
      @click="openSearch"
    >
      <OIcon name="search" size="sm" />
    </OButton>
    <ODropdown v-if="narrow" align="end">
      <template #trigger>
        <OButton
          variant="ghost-muted"
          size="icon-sm"
          :aria-label="t('common.more')"
          data-test="autoobserve2-nav-more"
        >
          <OIcon name="more-vert" size="sm" />
        </OButton>
      </template>
      <ODropdownItem
        v-for="item in MENU"
        :key="item.drawer"
        :data-test="`autoobserve2-nav-${item.test}`"
        @select="emit('open', item.drawer)"
      >
        <template #icon-left><OIcon :name="item.icon" size="sm" /></template>
        {{ t(item.label) }}
      </ODropdownItem>
    </ODropdown>
    <template v-else>
      <OButton
        variant="ghost-muted"
        size="sm"
        icon-left="history"
        data-test="autoobserve2-nav-history"
        @click="emit('open', 'history')"
      >
        {{ t("autoobserve2.nav.history") }}
      </OButton>
      <OButton
        variant="ghost-muted"
        size="icon-sm"
        :aria-label="t('autoobserve2.nav.settings')"
        data-test="autoobserve2-nav-settings"
        @click="emit('open', 'settings')"
      >
        <OIcon name="settings" size="sm" />
        <OTooltip :content="t('autoobserve2.nav.settings')" />
      </OButton>
      <OButton
        variant="ghost-muted"
        size="icon-sm"
        :aria-label="t('autoobserve2.nav.howItWorks')"
        data-test="autoobserve2-nav-how-it-works"
        @click="emit('open', 'howItWorks')"
      >
        <OIcon name="help-outline" size="sm" />
        <OTooltip :content="t('autoobserve2.nav.howItWorks')" />
      </OButton>
    </template>
  </nav>
</template>

<script setup lang="ts">
import { nextTick, ref } from "vue";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import useNarrowPage from "@/composables/useNarrowPage";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ViewSwitch from "./ViewSwitch.vue";

type NavDrawer = "history" | "settings" | "howItWorks";

const emit = defineEmits<{
  open: [drawer: NavDrawer];
  search: [query: string];
}>();

const { t } = useI18nTyped();
const narrow = useNarrowPage();

const MENU: { drawer: NavDrawer; test: string; icon: IconName; label: I18nKey }[] = [
  { drawer: "history", test: "history", icon: "history", label: "autoobserve2.nav.history" },
  { drawer: "settings", test: "settings", icon: "settings", label: "autoobserve2.nav.settings" },
  {
    drawer: "howItWorks",
    test: "how-it-works",
    icon: "help-outline",
    label: "autoobserve2.nav.howItWorks",
  },
];

const SEARCH_ID = "autoobserve2-nav-search-field";

const search = ref("");
// Below the sm breakpoint the field hides behind an icon button until asked for.
const searchOpen = ref(false);

const openSearch = async () => {
  searchOpen.value = true;
  await nextTick();
  document.getElementById(SEARCH_ID)?.focus();
};

const collapse = () => {
  if (!search.value.trim()) searchOpen.value = false;
};

const submit = () => {
  const query = search.value.trim();
  if (query) emit("search", query);
};
</script>
