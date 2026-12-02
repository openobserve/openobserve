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
  stdout and stderr of one script execution, redacted and capped at 64 KiB by
  the agent. Plain text in a <pre>: no highlighting, which would freeze the
  page on 64 KiB and would render through v-html.
-->
<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import type { ScriptRunInfo } from "@/composables/synthetics/syntheticResultsSchema";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";

defineProps<{ info: ScriptRunInfo }>();
const { t } = useI18nTyped();
</script>

<template>
  <div class="flex flex-col gap-3 p-2" data-test="synthetics-run-detail-script-output">
    <OBanner
      v-if="info.stdoutTruncated || info.stderrTruncated"
      variant="info"
      dense
      :content="t('synthetics.script.run.outputTruncated')"
      data-test="synthetics-run-detail-output-truncated"
    />
    <section class="flex flex-col gap-1">
      <h4 class="m-0 font-mono text-xs font-semibold">{{ t("synthetics.script.run.stdout") }}</h4>
      <pre
        class="bg-surface-subtle rounded-default m-0 max-h-96 overflow-auto p-2 text-xs whitespace-pre-wrap"
        data-test="synthetics-run-detail-stdout"
        >{{ info.stdout || t("synthetics.script.run.noOutput") }}</pre
      >
    </section>
    <section class="flex flex-col gap-1">
      <h4 class="m-0 font-mono text-xs font-semibold">{{ t("synthetics.script.run.stderr") }}</h4>
      <pre
        class="bg-surface-subtle rounded-default m-0 max-h-96 overflow-auto p-2 text-xs whitespace-pre-wrap"
        data-test="synthetics-run-detail-stderr"
        >{{ info.stderr || t("synthetics.script.run.noOutput") }}</pre
      >
    </section>
  </div>
</template>
