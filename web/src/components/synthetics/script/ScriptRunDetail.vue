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
  The Steps tab of a Playwright script run: the test and step tree, the
  selected row's error and screenshot, and the read-only script with the
  error line marked. Every title, error and output string comes from the
  script, so it renders as text in a <pre>, never as HTML.
-->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { ScriptRunInfo } from "@/composables/synthetics/syntheticResultsSchema";
import {
  buildScriptTree,
  firstFailedRow,
  flattenScriptTree,
  formatOffset,
  formatSeconds,
  rowScreenshotKey,
  SCRIPT_ROW_LABEL_KEY,
  scriptRowLabel,
  type ScriptRowLabel,
  type ScriptRowRaw,
  type ScriptTreeRow,
} from "@/utils/synthetics/playwrightScript";
import OTable from "@/lib/core/Table/OTable.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ScriptSourceView, { type ScriptSource } from "./ScriptSourceView.vue";

const props = defineProps<{
  rows: ScriptRowRaw[];
  info: ScriptRunInfo;
  /** The run ended in an execution error (interrupted, timeout, report errors). */
  executionError?: string | null;
  /** The current script, or "forbidden" when the reader may not see it, or null while loading. */
  source: ScriptSource | "forbidden" | "error" | null;
  /** Builds an artifact link; script artifacts always go through the server proxy. */
  artifactUrl: (key: string) => string;
}>();

const { t } = useI18nTyped();

const tree = computed(() => buildScriptTree(props.rows));
const flat = computed(() => flattenScriptTree(tree.value));
const expandedIds = ref<string[]>([]);
watch(
  tree,
  (roots) => {
    expandedIds.value = flattenScriptTree(roots)
      .filter((r) => r.children.length)
      .map((r) => r.id);
  },
  { immediate: true },
);

const selectedId = ref<string | null>(null);
watch(
  tree,
  (roots) => {
    if (selectedId.value && flattenScriptTree(roots).some((r) => r.id === selectedId.value)) return;
    selectedId.value = firstFailedRow(roots)?.id ?? null;
  },
  { immediate: true },
);
const selected = computed(() => flat.value.find((r) => r.id === selectedId.value) ?? null);

const screenshotKey = computed(() =>
  selected.value ? rowScreenshotKey(selected.value, flat.value) : null,
);

const LABEL_VARIANT: Record<
  ScriptRowLabel,
  "success-outline" | "error-outline" | "default-outline" | "warning-outline"
> = {
  passed: "success-outline",
  failed: "error-outline",
  failedAsExpected: "default-outline",
  timedOut: "error-outline",
  skipped: "default-outline",
  interrupted: "warning-outline",
  flaky: "warning-outline",
  unknown: "default-outline",
};

function openArtifact(key: string) {
  window.open(props.artifactUrl(key), "_blank", "noopener");
}

function labelOf(row: ScriptTreeRow) {
  return scriptRowLabel(row);
}

const columns = computed<OTableColumnDef<ScriptTreeRow>[]>(() => [
  { id: "title", header: t("synthetics.script.run.colTitle"), accessorKey: "title" },
  { id: "status", header: t("synthetics.script.run.colStatus"), size: 150 },
  { id: "start", header: t("synthetics.script.run.colStart"), size: 90 },
  { id: "duration", header: t("synthetics.script.run.colDuration"), size: 90 },
]);

const withheldDetails = computed(() => props.info.artifactsWithheld);
// A syntax or import error has no row; the run's own location marks the source line.
const markedLocation = computed(
  () => selected.value?.errorLocation ?? (props.info.errorLocation || null),
);
</script>

<template>
  <div class="flex flex-col gap-2 p-2" data-test="synthetics-run-detail-script">
    <!-- Above the tree: an interrupted run still shows the rows it got. -->
    <OBanner
      v-if="executionError"
      variant="error-soft"
      dense
      data-test="synthetics-run-detail-execution-error-banner"
    >
      <pre class="m-0 font-sans text-sm whitespace-pre-wrap">{{ executionError }}</pre>
    </OBanner>
    <OBanner
      v-if="withheldDetails"
      variant="info"
      dense
      data-test="synthetics-run-detail-artifacts-withheld"
    >
      <span v-if="withheldDetails.length === 1">
        {{ t("synthetics.script.run.artifactsWithheld", { reason: withheldDetails[0] }) }}
      </span>
      <template v-else>
        <span>{{ t("synthetics.script.run.artifactsWithheldGeneric") }}</span>
        <ul v-if="withheldDetails.length" class="m-0 mt-1 ps-4">
          <li
            v-for="(detail, i) in withheldDetails"
            :key="i"
            data-test="synthetics-run-detail-artifacts-withheld-detail"
          >
            {{ detail }}
          </li>
        </ul>
      </template>
    </OBanner>

    <template v-if="!rows.length">
      <p class="text-text-secondary m-0 p-2 text-sm">
        {{ t("synthetics.script.run.noRows") }}
      </p>
      <template v-if="info.errorLocation">
        <span
          class="text-text-secondary px-2 font-mono text-xs"
          data-test="synthetics-run-detail-run-error-location"
          >{{ t("synthetics.script.run.errorLocation", { location: info.errorLocation }) }}</span
        >
        <ScriptSourceView
          v-if="source && source !== 'error' && source !== 'forbidden'"
          :source="source"
          :error-location="info.errorLocation"
          :run-sha="info.sha256"
        />
      </template>
    </template>

    <div v-else class="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
      <OTable
        :data="tree"
        :columns="columns"
        row-key="id"
        pagination="none"
        :show-global-filter="false"
        tree
        tree-column-id="title"
        :expanded-ids="expandedIds"
        :default-columns="false"
        class="o2-table o2-row-md w-full"
        data-test="synthetics-run-detail-script-tree"
        @update:expanded-ids="(ids: string[]) => (expandedIds = ids)"
        @row-click="(row: ScriptTreeRow) => (selectedId = row.id)"
      >
        <template #cell-title="{ row }">
          <span
            class="inline-flex min-w-0 items-center gap-1.5"
            :class="row.id === selectedId ? 'font-semibold' : undefined"
            :data-test="`synthetics-run-detail-tree-row-${row.id}`"
            :aria-current="row.id === selectedId ? 'true' : undefined"
          >
            <OBadge variant="default" size="xs">{{
              row.kind === "test"
                ? t("synthetics.script.run.test")
                : t("synthetics.script.run.step")
            }}</OBadge>
            <span class="truncate">{{ row.title }}</span>
          </span>
        </template>
        <template #cell-status="{ row }">
          <OBadge
            :variant="LABEL_VARIANT[labelOf(row)]"
            size="xs"
            :data-test="`synthetics-run-detail-tree-status-${row.id}`"
          >
            {{ t(SCRIPT_ROW_LABEL_KEY[labelOf(row)]) }}
          </OBadge>
        </template>
        <template #cell-start="{ row }">
          <span class="text-text-secondary text-xs">{{ formatOffset(row.startOffsetMs) }}</span>
        </template>
        <template #cell-duration="{ row }">
          <span class="text-xs">{{ formatSeconds(row.durationMs) }}</span>
        </template>
      </OTable>

      <!-- The detail follows the selected row; it stacks under the tree below lg. -->
      <section class="flex min-w-0 flex-col gap-2" data-test="synthetics-run-detail-script-detail">
        <p v-if="!selected" class="text-text-secondary m-0 text-sm">
          {{ t("synthetics.script.run.selectRow") }}
        </p>
        <template v-else>
          <h4 class="m-0 text-sm font-semibold">
            <pre class="m-0 font-sans whitespace-pre-wrap">{{ selected.title }}</pre>
          </h4>
          <template v-if="selected.error">
            <pre
              class="bg-surface-subtle rounded-default text-status-error-text m-0 max-h-64 overflow-auto p-2 text-xs whitespace-pre-wrap"
              data-test="synthetics-run-detail-step-error"
              >{{ selected.error }}</pre>
            <span
              v-if="selected.errorLocation"
              class="text-text-secondary font-mono text-xs"
              data-test="synthetics-run-detail-error-location"
              >{{
                t("synthetics.script.run.errorLocation", { location: selected.errorLocation })
              }}</span
            >
          </template>
          <div v-if="screenshotKey" class="flex items-end gap-2">
            <img
              :src="artifactUrl(screenshotKey)"
              :alt="t('synthetics.script.run.screenshot')"
              class="rounded-default border-border-default max-h-40 border"
              data-test="synthetics-run-detail-screenshot"
            />
            <OButton
              variant="outline"
              size="xs"
              icon-left="download"
              data-test="synthetics-run-detail-screenshot-download-btn"
              @click="openArtifact(screenshotKey)"
            >
              {{ t("synthetics.script.run.downloadScreenshot") }}
            </OButton>
          </div>
        </template>

        <OEmptyState
          v-if="source === 'forbidden'"
          preset="no-access"
          size="compact"
          :title="t('synthetics.script.run.forbiddenTitle')"
          :description="t('synthetics.script.run.forbiddenBody')"
          data-test="synthetics-run-detail-script-forbidden"
        />
        <ScriptSourceView
          v-else-if="source && source !== 'error'"
          :source="source"
          :error-location="markedLocation"
          :run-sha="info.sha256"
        />
      </section>
    </div>
  </div>
</template>
