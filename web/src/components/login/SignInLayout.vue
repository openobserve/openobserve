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
import { computed } from "vue";
import { useStore } from "vuex";
import config from "@/aws-exports";
import { useTheme } from "@/composables/useTheme";
import { useI18nTyped } from "@/types/i18n";
import { getImageURL } from "@/utils/zincutils";

import LoginBrandPanel from "./LoginBrandPanel.vue";

withDefaults(defineProps<{ title?: string; wide?: boolean; brandPanel?: boolean }>(), {
  title: "",
  wide: false,
  brandPanel: false,
});

const store = useStore();
const { t } = useI18nTyped();
const { isDark } = useTheme();

const zoConfig = computed(() => store.state.zoConfig ?? {});
const enterprise = config.isEnterprise == "true";
const customText = computed<string>(() => (enterprise && zoConfig.value.custom_logo_text) || "");
const customImg = computed<string | null>(() =>
  enterprise ? (zoConfig.value.custom_logo_img ?? null) : null,
);
const logoWidth = computed(() => (zoConfig.value.custom_logo_text ? "w-37.5" : "w-62.5"));
const logoSrc = computed(() =>
  getImageURL(
    isDark.value
      ? "images/common/openobserve_latest_dark_2.svg"
      : "images/common/openobserve_latest_light_2.svg",
  ),
);
</script>

<template>
  <!-- dvh, not vh: mobile browser chrome overlaps a 100vh box. -->
  <main
    class="bg-card-glass-bg h-[100vh] w-[100vw] max-md:h-dvh max-md:w-full"
    :class="brandPanel ? 'grid max-md:overflow-y-auto lg:grid-cols-2' : 'overflow-y-auto'"
  >
    <LoginBrandPanel v-if="brandPanel" class="max-lg:hidden" />
    <div
      :class="
        brandPanel
          ? 'flex min-h-0 items-center justify-center overflow-y-auto p-6 max-md:items-start'
          : 'contents'
      "
    >
      <div
        class="mx-auto p-3"
        :class="[wide ? 'max-w-140' : 'max-w-100', brandPanel ? 'w-full max-md:pt-16' : 'pt-25']"
      >
        <div v-if="customText || customImg" class="flex justify-center text-center">
          <span v-if="customText" class="me-2 w-full cursor-pointer p-0 text-xl font-semibold">{{
            customText
          }}</span>
          <span class="flex w-full justify-center">
            <img
              v-if="customImg"
              :alt="t('common.customLogoAlt')"
              :src="`data:image; base64, ` + customImg"
              class="max-h-7.75 max-w-37.5"
            />
          </span>
          <a
            v-if="zoConfig.custom_hide_self_logo === false"
            href="https://openobserve.ai/"
            target="_blank"
            rel="noopener noreferrer"
          >
            <img
              class="appLogo h-auto"
              :class="logoWidth"
              :src="logoSrc"
              :alt="t('login.openObserveLogoAlt')"
            />
          </a>
        </div>
        <div v-else class="mb-4 flex justify-center" :class="{ 'lg:hidden': brandPanel }">
          <a href="https://openobserve.ai/" target="_blank" rel="noopener noreferrer">
            <img
              class="appLogo h-auto"
              :class="logoWidth"
              :alt="t('login.openObserveLogoAlt')"
              :src="logoSrc"
            />
          </a>
        </div>
        <h1 v-if="title" class="w-full pb-3 text-center text-xl leading-8">{{ title }}</h1>
        <slot />
      </div>
    </div>
  </main>
</template>
