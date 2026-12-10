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

<!-- Every version of a saved AutoResolve, newest first, with the alerts on each. -->
<template>
  <div data-test="autoresolve-saved-versions">
    <OInlineNotice
      v-if="versions.isError.value"
      variant="error"
      wrap
      :text="loadError"
      data-test="autoresolve-saved-versions-error"
    />
    <OSkeleton v-else-if="versions.isPending.value" class="h-16 w-full" />
    <ul
      v-else
      class="divide-border-subtle border-border-subtle m-0 flex list-none flex-col divide-y border-y p-0"
    >
      <li
        v-for="(row, index) in versions.data.value"
        :key="row.n"
        class="flex flex-col gap-2 py-2"
        :data-test="`autoresolve-saved-version-${row.n}`"
      >
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <OTag variant="default-soft" size="sm" :label="versionText(row.n, t)" />
            <OTag
              v-if="index === 0"
              variant="blue-soft"
              size="sm"
              data-test="autoresolve-saved-version-latest"
            >
              {{ t("autoresolve.saved.versions.latest") }}
            </OTag>
            <span
              class="text-text-secondary text-xs wrap-anywhere"
              data-test="autoresolve-saved-version-by"
            >
              {{
                t("autoresolve.saved.versions.savedBy", {
                  name: raw(row.saved_by),
                  time: autoresolveTime(row.saved_at_us, DATE_TIME),
                })
              }}
            </span>
          </span>
          <span
            class="text-text-secondary text-xs wrap-anywhere"
            data-test="autoresolve-saved-version-alerts"
          >
            {{ alertsLine(row) }}
          </span>
          <OButton
            v-if="row.n > 1"
            variant="ghost-primary"
            size="sm"
            :aria-expanded="opened.has(row.n)"
            :aria-label="
              t('autoresolve.saved.versions.seeChangesIn', { version: versionText(row.n, t) })
            "
            data-test="autoresolve-saved-version-see-changes"
            @click="toggle(row.n)"
          >
            {{ t("autoresolve.saved.versions.seeChanges") }}
          </OButton>
        </div>
        <AutoResolveVersionChanges v-if="opened.has(row.n)" :autoresolve-id="saved.id" :n="row.n" />
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import AutoResolveVersionChanges from "@/components/autoresolve/AutoResolveVersionChanges.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorMessage,
  type AutoResolveSaved,
  type AutoResolveVersionRow,
} from "@/services/autoresolve";
import { autoresolveSavedVersionsQuery } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { autoresolveTime, versionText } from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{ saved: AutoResolveSaved }>();

const DATE_TIME = "MMM d, HH:mm";

const { t } = useI18nTyped();
const orgId = useOrgId();

const versions = useQuery(() =>
  Object.assign(autoresolveSavedVersionsQuery(orgId.value, props.saved.id), {
    enabled: !!orgId.value,
  }),
);
const loadError = computed<I18nText>(
  () =>
    raw(autoresolveErrorMessage(versions.error.value)) ||
    t("autoresolve.saved.versions.loadFailed"),
);

const opened = ref(new Set<number>());
const toggle = (n: number) => {
  if (!opened.value.delete(n)) opened.value.add(n);
};

const alertsLine = (row: AutoResolveVersionRow): I18nText => {
  const alerts = row.alerts
    ? t("autoresolve.saved.versions.alerts", { count: row.alerts }, row.alerts)
    : t("autoresolve.saved.versions.noAlerts");
  return row.last_move
    ? t("autoresolve.saved.versions.movedBy", { alerts, name: raw(row.last_move.by) })
    : alerts;
};
</script>
