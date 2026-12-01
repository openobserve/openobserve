<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <ODrawer
    v-model:open="open"
    size="lg"
    :title="t('settings.incidents.workflows.runLogFor', { name: workflow.name })"
    :secondary-button-label="t('common.close')"
    secondary-button-variant="outline"
    data-test="workflow-runs-drawer"
    @click:secondary="open = false"
  >
    <p v-if="query.isPending.value" class="text-text-secondary text-sm" role="status">
      {{ t("settings.incidents.loading") }}
    </p>
    <p v-else-if="unavailable" class="text-text-secondary text-sm">
      {{ t("settings.incidents.workflows.unavailable") }}
    </p>
    <div v-else class="flex flex-col gap-3">
      <p v-if="query.isSuccess.value && !runs.length" class="text-text-secondary text-sm">
        {{ t("settings.incidents.workflows.noRuns") }}
      </p>
      <ul v-if="runs.length" class="flex flex-col gap-3">
        <li
          v-for="run in runs"
          :key="run.id"
          class="border-border-default rounded-default flex flex-col gap-2 border p-3"
        >
          <div class="flex flex-wrap items-start gap-2 text-sm">
            <OBadge :variant="runStateTones[run.state]" size="sm">
              {{ t(`settings.incidents.workflows.runState.${run.state}`) }}
            </OBadge>
            <div class="min-w-0 flex-1 wrap-anywhere">
              <RouterLink
                v-if="hasIncidentRoute"
                :to="workflowIncidentRoute(org, run.incident_id)"
                class="text-text-link-hover underline hover:no-underline"
              >
                {{ workflowIncidentRef(run.incident_id) }}
              </RouterLink>
              <span v-else>{{ workflowIncidentRef(run.incident_id) }}</span>
              <span v-if="run.title"> · {{ run.title }}</span>
            </div>
            <time
              :datetime="new Date(run.created_at / 1000).toISOString()"
              class="text-text-secondary text-xs"
            >
              {{ workflowDate(run.created_at, locale, true) }}
            </time>
          </div>
          <ul
            v-if="run.actions.length"
            class="border-border-subtle flex flex-col gap-2 border-t pt-2"
          >
            <li
              v-for="action in run.actions"
              :key="action.position"
              class="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm"
            >
              <span class="text-text-secondary">{{ action.position + 1 }}.</span>
              <span>{{ actionLabel(action.action) }}</span>
              <OBadge :variant="runStateTones[action.state]" size="sm">
                {{ t(`settings.incidents.workflows.runState.${action.state}`) }}
              </OBadge>
              <p
                v-if="action.error"
                class="text-badge-error-soft-text basis-full text-xs wrap-anywhere"
              >
                {{ action.error }}
              </p>
            </li>
          </ul>
        </li>
      </ul>
      <p v-if="query.isError.value" class="text-badge-error-soft-text text-sm" role="alert">
        {{
          t(
            query.isFetchNextPageError.value
              ? "settings.incidents.workflows.moreRunsError"
              : "settings.incidents.workflows.runsLoadError",
          )
        }}
      </p>
      <OButton
        v-if="query.hasNextPage.value"
        variant="outline"
        size="sm"
        class="self-start"
        :loading="query.isFetchingNextPage.value"
        :disabled="query.isFetching.value"
        data-test="workflow-runs-load-more-btn"
        @click="query.fetchNextPage()"
      >
        {{ t("settings.incidents.workflows.loadMore") }}
      </OButton>
      <OButton
        v-else-if="query.isError.value"
        variant="outline"
        size="sm"
        class="self-start"
        :loading="query.isFetching.value"
        @click="query.refetch()"
      >
        {{ t("common.retry") }}
      </OButton>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { useInfiniteQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useRouter } from "vue-router";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import { incidentWorkflowRunsQuery, isWorkflowUnavailable } from "@/services/incidentSettings";
import type { Workflow } from "@/ts/interfaces/incidentWorkflows";
import { useI18nTyped } from "@/types/i18n";
import {
  actionKinds,
  runStateTones,
  workflowDate,
  workflowIncidentRef,
  workflowIncidentRoute,
} from "./workflowDisplay";

const props = defineProps<{ org: string; workflow: Workflow }>();
const open = defineModel<boolean>("open", { required: true });
const { t, locale } = useI18nTyped();
const hasIncidentRoute = useRouter().hasRoute("incidentDetail");
const query = useInfiniteQuery(() => ({
  ...incidentWorkflowRunsQuery(props.org, props.workflow.id),
  enabled: open.value,
}));
const unavailable = computed(() => isWorkflowUnavailable(query.error.value));
const runs = computed(() => query.data.value?.pages.flatMap(({ runs }) => runs) ?? []);

function actionLabel(name: string) {
  const kind = actionKinds.find((kind) => kind === name);
  return kind ? t(`settings.incidents.workflows.actionKinds.${kind}`) : name;
}
</script>
