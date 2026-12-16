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
  <ConfigProvider :dir="layoutDirection">
    <TooltipProvider
      :delay-duration="TOOLTIP_DELAY_MS"
      :skip-delay-duration="TOOLTIP_SKIP_DELAY_MS"
    >
      <router-view></router-view>
      <OToastProvider />
      <ConfirmDialogProvider />
      <CreateAlertDialogProvider />
      <UpdatePasswordDialog />
    </TooltipProvider>
  </ConfigProvider>
</template>

<script lang="ts">
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { defineAsyncComponent, onMounted, watch } from "vue";
import { applyCurrentTheme } from "@/utils/themeManager";
import { getLocale, isRtlLocale } from "@/locales";
import { ConfigProvider, TooltipProvider } from "reka-ui";
import { TOOLTIP_DELAY_MS, TOOLTIP_SKIP_DELAY_MS } from "@/lib/styles/motion";
import OToastProvider from "@/lib/feedback/Toast/OToastProvider.vue";

// Closed until asked for, so they stay off the first-load bundle; their state lives in module refs, so a late mount loses nothing.
const ConfirmDialogProvider = defineAsyncComponent(
  () => import("@/components/ConfirmDialogProvider.vue"),
);
const CreateAlertDialogProvider = defineAsyncComponent(
  () => import("@/components/alerts/CreateAlertDialogProvider.vue"),
);
const UpdatePasswordDialog = defineAsyncComponent(
  () => import("@/components/common/UpdatePasswordDialog.vue"),
);

export default {
  components: {
    ConfigProvider,
    TooltipProvider,
    OToastProvider,
    ConfirmDialogProvider,
    CreateAlertDialogProvider,
    UpdatePasswordDialog,
  },
  setup() {
    const store = useStore();
    const router = useRouter();
    const creds = localStorage.getItem("creds");
    const layoutDirection: "rtl" | "ltr" = isRtlLocale(getLocale()) ? "rtl" : "ltr";
    if (creds) {
      router.push("/logs");
    }

    // Initialize theme colors on app mount
    // This runs once when the app loads and applies the correct theme colors
    // based on priority: tempThemeColors > localStorage > org settings > defaults
    // The theme is already applied synchronously before mount by bootstrapTheme()
    // in main.ts (which also runs the legacy id→name migration). Re-applying here
    // is a no-op safety net once the store is available.
    onMounted(() => {
      initializeThemeColors();
    });

    // Watch for theme mode changes (light ↔ dark toggle) and reapply colors.
    // Resolution uses per-mode priority (preview > selected name > custom > org > default),
    // so switching modes always applies the correct colors for that mode.
    watch(
      () => store.state.theme,
      () => {
        initializeThemeColors();
      },
    );

    // Org settings (incl. the org theme colors) are loaded asynchronously by
    // MainLayout after the first paint, so reapply once they arrive or change.
    // A live preview from General Settings must not be overridden.
    watch(
      [
        () => store.state.organizationData?.organizationSettings?.light_mode_theme_color,
        () => store.state.organizationData?.organizationSettings?.dark_mode_theme_color,
      ],
      () => {
        const temp = store.state.tempThemeColors;
        if (temp?.light || temp?.dark) return;
        initializeThemeColors();
      },
    );

    /**
     * Resolve and apply theme colors for the current mode. Priority is handled
     * centrally by the theme manager / registry:
     *   1. Vuex tempThemeColors (live preview from General Settings)
     *   2. Selected predefined theme — resolved by NAME from the registry
     *   3. Selected custom theme — the persisted hex color
     *   4. Org-level theme color from the organization settings
     *   5. Default theme (O2 Signature) — resolved by NAME from the registry
     */
    const initializeThemeColors = () => {
      applyCurrentTheme(store);
    };

    return {
      store,
      layoutDirection,
      TOOLTIP_DELAY_MS,
      TOOLTIP_SKIP_DELAY_MS,
    };
  },
};
</script>
