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

<!-- The runbook of one of the incident's alerts: where it is, with copy and open. -->
<template>
  <div
    class="rounded-default border-border-default flex min-w-0 items-center gap-3 border px-3 py-2"
    data-test="incident-runbook-row"
  >
    <span
      class="rounded-default bg-icon-chip-success-bg text-icon-chip-success-text grid size-8 shrink-0 place-items-center"
      aria-hidden="true"
    >
      <OIcon name="menu-book" size="sm" />
    </span>
    <div class="min-w-0 flex-1">
      <OTruncatedText
        as="p"
        :lines="2"
        class="text-text-heading m-0 text-sm font-semibold wrap-anywhere"
      >
        {{ t("alerts.incidents.v8.overview.nextSteps.runbookFor", { alert: runbook.alertName }) }}
      </OTruncatedText>
      <OTruncatedText
        as="p"
        class="text-text-secondary m-0 text-xs"
        data-test="incident-runbook-address"
      >
        {{ raw(runbook.address) }}
      </OTruncatedText>
    </div>
    <OButton
      variant="ghost"
      size="icon-sm"
      icon-left="content-copy"
      class="shrink-0"
      :aria-label="
        t('alerts.incidents.v8.overview.nextSteps.copyRunbook', { alert: runbook.alertName })
      "
      data-test="incident-runbook-copy"
      @click="copyLink"
    />
    <OButton
      as="a"
      variant="outline"
      size="sm"
      icon-left="open-in-new"
      class="shrink-0"
      :href="runbook.url"
      target="_blank"
      rel="noopener noreferrer"
      data-test="incident-runbook-open"
    >
      {{ t("alerts.incidents.v8.overview.nextSteps.openRunbook") }}
    </OButton>
  </div>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import type { IncidentRunbook } from "./incidentRunbooks";

const props = defineProps<{ runbook: IncidentRunbook }>();

const { t } = useI18nTyped();

const copyLink = () =>
  copyToClipboard(props.runbook.url, t, {
    successMessage: t("alerts.incidents.v8.overview.nextSteps.runbookCopied"),
  });
</script>
