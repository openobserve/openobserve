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
  The read-only script of a run with one line decoration on the error line.
  Monaco, not OCodeBlock: OCodeBlock has no line highlight and renders through
  v-html. A line is marked only when the error file is the script file and the
  source shown is the source that ran.
-->
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18nTyped } from "@/types/i18n";
import { highlightLine, scriptChangedSinceRun } from "@/utils/synthetics/playwrightScript";
import CodeQueryEditor from "@/components/CodeQueryEditor.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";

/** The reply of `GET /synthetics/{id}/script`. */
export interface ScriptSource {
  filename: string;
  source: string;
  script_sha256: string;
  updated_at: number;
}

const props = defineProps<{
  source: ScriptSource;
  errorLocation: string | null;
  /** `script_sha256` of the run. */
  runSha: string;
}>();

const { t } = useI18nTyped();

const changed = computed(() => scriptChangedSinceRun(props.runSha, props.source.script_sha256));
const line = computed(() =>
  highlightLine(
    props.errorLocation,
    props.source.filename,
    props.runSha,
    props.source.script_sha256,
  ),
);

const editorRef = ref<InstanceType<typeof CodeQueryEditor> | null>(null);
let decorationIds: string[] = [];

/** One decoration at a time: a new selection replaces the old mark instead of adding one. */
function applyDecoration() {
  const editor = (editorRef.value as any)?.editorObj;
  if (!editor) return;
  const target = line.value;
  decorationIds = editor.deltaDecorations(
    decorationIds,
    target
      ? [
          {
            range: { startLineNumber: target, startColumn: 1, endLineNumber: target, endColumn: 1 },
            options: { isWholeLine: true, className: "highlight-error" },
          },
        ]
      : [],
  );
  if (target) editor.revealLineInCenter?.(target);
}

watch([line, () => (editorRef.value as any)?.editorReady], () => applyDecoration(), {
  flush: "post",
});
</script>

<template>
  <div class="flex flex-col gap-2">
    <OBanner
      v-if="changed"
      variant="info"
      dense
      :content="t('synthetics.script.run.scriptChanged')"
      data-test="synthetics-run-detail-script-changed"
    />
    <div class="flex items-center gap-2 text-xs">
      <span class="font-medium">{{ t("synthetics.script.run.source") }}</span>
      <span class="text-text-secondary font-mono">{{ source.filename }}</span>
      <span
        v-if="line"
        class="text-status-error-text font-mono"
        data-test="synthetics-run-detail-script-highlight-line"
        :data-line="line"
        >:{{ line }}</span
      >
    </div>
    <div
      class="rounded-default border-border-default h-80 overflow-hidden border"
      data-test="synthetics-run-detail-script-source"
    >
      <CodeQueryEditor
        ref="editorRef"
        editor-id="synthetics-run-detail-script-source"
        language="typescript"
        :query="source.source"
        read-only
        :show-auto-complete="false"
        class="h-full"
      />
    </div>
  </div>
</template>
