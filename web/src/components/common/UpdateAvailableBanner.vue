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
  <OBanner
    v-if="showBanner && availableUpdate"
    bar
    variant="info"
    icon="info"
    data-test="update-available-banner"
  >
    {{
      t("updateAvailable.banner", {
        version: raw(availableUpdate.latest_version),
        current: raw(currentVersion),
      })
    }}

    <template #actions>
      <div class="flex flex-wrap items-center gap-3">
        <OButton
          variant="banner-dismiss"
          size="sm"
          data-test="update-available-banner-view"
          @click="openRelease"
        >
          {{ t("updateAvailable.viewRelease") }}
        </OButton>
        <OButton
          variant="banner-dismiss"
          size="sm"
          data-test="update-available-banner-dismiss"
          @click="dismiss"
        >
          {{ t("updateAvailable.dismiss") }}
        </OButton>
      </div>
    </template>
  </OBanner>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { isSafeNavigableUrl } from "@/utils/safeUrl";

interface AvailableUpdate {
  latest_version: string;
  release_url: string;
}

const DISMISSED_VERSION_KEY = "o2_dismissed_update_version";

// Restricted browser storage must never break layout rendering.
const readDismissedVersion = (): string | null => {
  try {
    return window.sessionStorage.getItem(DISMISSED_VERSION_KEY);
  } catch {
    return null;
  }
};

const writeDismissedVersion = (version: string): void => {
  try {
    window.sessionStorage.setItem(DISMISSED_VERSION_KEY, version);
  } catch {
    // Ignore storage errors so dismissal still works for the current view.
  }
};

const { t } = useI18nTyped();
const store = useStore();
const dismissedVersion = ref<string | null>(readDismissedVersion());

const availableUpdate = computed<AvailableUpdate | null>(() => {
  const candidate = store.state.zoConfig?.available_update;
  if (
    !candidate ||
    typeof candidate.latest_version !== "string" ||
    !candidate.latest_version.trim() ||
    !isSafeNavigableUrl(candidate.release_url)
  ) {
    return null;
  }
  return candidate;
});

const currentVersion = computed(() => String(store.state.zoConfig?.version ?? ""));

const showBanner = computed(() => {
  const update = availableUpdate.value;
  if (!update) return false;
  return dismissedVersion.value !== update.latest_version;
});

const openRelease = () => {
  const url = availableUpdate.value?.release_url;
  if (!url || !isSafeNavigableUrl(url)) return;
  window.open(url, "_blank", "noopener,noreferrer");
};

const dismiss = () => {
  const version = availableUpdate.value?.latest_version;
  if (!version) return;
  dismissedVersion.value = version;
  writeDismissedVersion(version);
};
</script>
