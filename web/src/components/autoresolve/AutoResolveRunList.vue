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

<!-- The newest runs on one alert or one incident, whoever started them. -->
<template>
  <section
    v-if="emptyText || rows.length"
    :aria-labelledby="headingId"
    class="flex flex-col gap-2"
    data-test="autoresolve-run-list"
  >
    <div class="flex min-h-8 flex-wrap items-center justify-between gap-2">
      <h4 :id="headingId" class="text-text-heading m-0 text-sm font-semibold">{{ title }}</h4>
      <slot name="actions" />
    </div>
    <ol
      v-if="rows.length"
      :aria-labelledby="headingId"
      class="rounded-default border-border-default bg-surface-base divide-border-default m-0 list-none divide-y border p-0"
    >
      <li
        v-for="row in rows"
        :key="row.id"
        class="flex items-start gap-3 px-3 py-2.5"
        :data-test="`autoresolve-run-list-row-${row.id}`"
      >
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex flex-wrap items-center gap-2">
            <OTag type="autoresolveRunState" :value="shownRunState(row)" size="sm" />
            <span class="text-text-heading line-clamp-2 text-sm font-semibold wrap-anywhere">
              {{ row.goal }}
            </span>
          </div>
          <div class="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span class="wrap-anywhere">{{ row.trigger.label }}</span>
            <span aria-hidden="true">·</span>
            <OTimeCell
              :value="row.created_at_us"
              unit="us"
              mode="relative"
              :timezone="store.state.timezone"
            />
          </div>
        </div>
        <OButton
          variant="ghost-primary"
          size="sm"
          icon-right="arrow-forward"
          class="shrink-0"
          :data-test="`autoresolve-run-list-open-${row.id}`"
          @click="openRun(row.id)"
        >
          {{ t("autoresolve.incident.openRun") }}
        </OButton>
      </li>
    </ol>
    <OSkeleton
      v-else-if="runs.isPending.value"
      class="h-14 w-full"
      data-test="autoresolve-run-list-loading"
    />
    <OInlineNotice
      v-else-if="runs.isError.value"
      variant="error"
      wrap
      :text="t('emptyState.loadError.description')"
      data-test="autoresolve-run-list-error"
    />
    <p v-else class="text-text-secondary text-compact m-0" data-test="autoresolve-run-list-empty">
      {{ emptyText }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed, useId } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import type { AutoResolveRunOn } from "@/services/autoresolve";
import { autoresolveRunsQuery } from "@/services/autoresolve.queries";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { shownRunState } from "@/utils/autoresolve/autoresolveText";

const props = withDefaults(
  defineProps<{
    org: string;
    /** The alert or the incident whose runs these are. */
    on: AutoResolveRunOn;
    title: I18nText;
    /** Said when there are no runs; without it a list with no runs draws nothing at all. */
    emptyText?: I18nText;
    /** A run the page already shows elsewhere, left out here. */
    exceptRunId?: string;
  }>(),
  { emptyText: undefined, exceptRunId: undefined },
);

const ROWS = 5;

const { t } = useI18nTyped();
const router = useRouter();
const store = useStore();
const headingId = useId();

// The server lists only the last 7 days without a start, and these runs can be older.
const runs = useQuery(() =>
  Object.assign(
    autoresolveRunsQuery(props.org, {
      ...props.on,
      from_us: 0,
      page: 1,
      page_size: props.exceptRunId ? ROWS + 1 : ROWS,
    }),
    { enabled: !!props.org },
  ),
);
const rows = computed(() =>
  (runs.data.value?.runs ?? []).filter((run) => run.id !== props.exceptRunId).slice(0, ROWS),
);

const openRun = (id: string) =>
  void router.push({
    name: "autoresolveRun",
    params: { id },
    query: { org_identifier: props.org },
  });
</script>
