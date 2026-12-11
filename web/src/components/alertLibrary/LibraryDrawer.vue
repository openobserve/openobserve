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
  LibraryDrawer — one library alert in full: what it detects, and the query it
  would run.

  Opening it is the second (and only other) GET the library makes: the gallery
  renders entirely from the manifest, and the query arrives with the file.

  It never rewrites query text. The library stores exports of real alerts, so
  the query is shown exactly as published and handed to "Customize in editor"
  for any change (settled decision 2).
-->
<template>
  <ODrawer
    :open="open"
    size="xl"
    :title="drawerTitle"
    :sub-title="drawerSubtitle"
    title-data-test="alert-library-drawer-title"
    data-test="alert-library-drawer"
    @update:open="emit('update:open', $event)"
  >
    <LibraryDetail
      ref="detailRef"
      :open="open"
      :entry="entry"
      :ready="ready"
      :data-state="dataState"
      :last-ingested-micros="lastIngestedMicros"
      :stream-swap="streamSwap"
      :preset-file="presetFile"
    />

    <template #footer>
      <div v-if="mode === 'form'" class="flex w-full justify-end gap-2">
        <OButton
          variant="outline"
          size="sm-action"
          data-test="alert-library-drawer-back"
          @click="emit('update:open', false)"
        >
          {{ t("common.back") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          :disabled="!file"
          data-test="alert-library-drawer-use"
          @click="useInForm"
        >
          {{ t("alerts.librarySuggest.use") }}
        </OButton>
      </div>
      <div v-else class="flex w-full justify-end gap-2">
        <!-- The editor prefill speaks the scheduled alert shape only. -->
        <OButton
          v-if="!isAnomaly"
          variant="outline"
          size="sm-action"
          icon-left="edit"
          :disabled="!file"
          :title="t('alert_library.drawer.customizeHint')"
          data-test="alert-library-drawer-customize"
          @click="customize"
        >
          {{ t("alert_library.drawer.customize") }}
        </OButton>
        <OButton
          variant="primary"
          size="sm-action"
          icon-left="download"
          :disabled="!file"
          data-test="alert-library-drawer-install"
          @click="install"
        >
          {{ t("alert_library.drawer.install") }}
        </OButton>
      </div>
    </template>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";

import OButton from "@/lib/core/Button/OButton.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import type { AlertLibraryEntry, AlertLibraryFile, StreamDataState } from "@/types/alertLibrary";
import { raw, useI18nTyped } from "@/types/i18n";

import LibraryDetail from "./LibraryDetail.vue";
import { categoryLabel, packLabel } from "./libraryFacets";
import { fileForInstall } from "./libraryTunables";
import { useLibraryCustomize } from "./useLibraryCustomize";

const props = defineProps<{
  open: boolean;
  /** `null` while nothing is selected — the drawer keeps its mount, not its data. */
  entry: AlertLibraryEntry | null;
  /** Whether every stream this alert queries exists in the org. */
  ready: boolean;
  /** What those streams would actually give it — see streamDataState. */
  dataState?: StreamDataState;
  /** Microsecond epoch of their oldest last-ingest, when they have one. */
  lastIngestedMicros?: number | null;
  /** `form`: opened from the alert form, whose footer fills the form instead of installing. */
  mode?: "page" | "form";
  /** The form's stream replaces the one the entry was written for. */
  streamSwap?: { written_for: string; will_use: string } | null;
  /** The alert as the server already shaped it for this stream; nothing is fetched. */
  presetFile?: AlertLibraryFile | null;
}>();

const emit = defineEmits<{
  (e: "update:open", value: boolean): void;
  /** The wizard owns install; this hands it the file the drawer fetched. */
  (e: "install", payload: { entry: AlertLibraryEntry; file: AlertLibraryFile }): void;
  /** Form mode: fill the open alert form from this entry. */
  (e: "use", payload: { entry: AlertLibraryEntry; file: AlertLibraryFile }): void;
}>();

const { t } = useI18nTyped();
const { customizeInEditor } = useLibraryCustomize();

const detailRef = ref<{ file: AlertLibraryFile | null; isAnomaly: boolean } | null>(null);
const file = computed(() => detailRef.value?.file ?? null);
const isAnomaly = computed(() => detailRef.value?.isAnomaly ?? false);

const drawerTitle = computed(() => raw(props.entry?.title ?? ""));

const drawerSubtitle = computed(() => {
  const entry = props.entry;
  if (!entry) return raw("");
  return raw(
    [entry.id, categoryLabel(entry.category), packLabel(entry.pack)].filter(Boolean).join(" · "),
  );
});

// ── actions ────────────────────────────────────────────────────────────────
const customize = async () => {
  if (!props.entry || !file.value) return;
  if (await customizeInEditor(props.entry, file.value)) emit("update:open", false);
};

const install = () => {
  if (!props.entry || !file.value) return;
  emit("install", { entry: props.entry, file: fileForInstall(props.entry, file.value) });
};

const useInForm = () => {
  if (!props.entry || !file.value) return;
  emit("use", { entry: props.entry, file: file.value });
  emit("update:open", false);
};
</script>
