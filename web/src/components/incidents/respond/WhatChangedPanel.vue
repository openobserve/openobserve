<template>
  <div data-test="incident-what-changed">
    <RespondCardState
      :loading="loading"
      :error="error"
      skeleton-class="h-25"
      @retry="emit('retry')"
    >
      <ol v-if="rows.length" class="divide-border-subtle divide-y">
        <li
          v-for="{ row, rollback, details } in rows"
          :key="changeRowKey(row)"
          data-test="incident-change-row"
          class="text-compact grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 py-1.5"
        >
          <OBadge variant="default-soft" size="sm" shape="rounded" :icon="icons[row.kind]">
            {{ t(`alerts.incidents.v2.respond.changes.kind.${row.kind}`) }}
          </OBadge>
          <div class="min-w-0 wrap-anywhere">
            <p v-if="(row.kind === 'flag' || row.kind === 'config') && row.summary">
              {{ row.summary }}
            </p>
            <div v-else class="flex flex-wrap items-baseline gap-x-1">
              <span class="text-text-heading font-semibold">{{ row.service }}</span>
              <span v-if="references(row)">{{ references(row) }}</span>
              <span v-else-if="row.summary">{{ row.summary }}</span>
            </div>
            <p
              v-if="details"
              class="text-text-secondary text-xs"
              :title="
                onset === undefined ? undefined : t('alerts.incidents.v2.respond.changes.bandHint')
              "
            >
              {{ details }}
            </p>
            <p v-if="row.integration_created_by" class="text-text-secondary text-xs">
              {{
                t("alerts.incidents.v2.respond.changes.createdBy", {
                  name: row.integration_created_by,
                })
              }}
            </p>
          </div>
          <div class="flex flex-wrap items-center justify-end gap-1">
            <OBadge v-if="rollback" variant="default-soft" size="sm" shape="rounded">
              {{ rollbackLabel(rollback.at) }}
            </OBadge>
            <template v-else>
              <RespondAiBadge
                v-if="isSuspect(row)"
                :label="t('alerts.incidents.v2.respond.changes.suspect')"
              />
              <OTooltip v-if="verdict(row)" :content="verdictHint(row)">
                <OTag
                  type="versionVerdict"
                  :value="row.verdict"
                  size="sm"
                  shape="rounded"
                  tabindex="0"
                >
                  {{ verdict(row) }}
                </OTag>
              </OTooltip>
            </template>
            <time
              class="text-text-secondary text-xs tabular-nums"
              :datetime="new Date(row.at_us / 1000).toISOString()"
              :title="respondTime(row.at_us, 'UTC', 'yyyy-MM-dd HH:mm ZZZZ')"
            >
              {{ respondTime(row.at_us, timezone) }}
            </time>
          </div>
        </li>
      </ol>
      <p v-else-if="!missing" class="text-text-secondary text-compact">
        {{ t("alerts.incidents.v2.respond.changes.empty") }}
      </p>
      <p v-if="missing" class="text-text-secondary mt-1 text-xs">{{ missing }}</p>
      <p v-for="stream in hidden" :key="stream" class="text-text-secondary mt-1 text-xs">
        {{ t("alerts.incidents.v2.respond.hidden", { stream }) }}
      </p>
      <RouterLink v-if="setupRoute" :to="setupRoute" class="text-accent text-xs underline">
        {{ t("alerts.incidents.v2.respond.changes.setup") }}
      </RouterLink>
    </RespondCardState>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { RouteLocationRaw } from "vue-router";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import type { ChangeRow, RcaRunSummary } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { changeRowKey } from "@/utils/incidents/nextActions";
import { respondTime } from "@/utils/incidents/respondAdapter";
import type { RespondLayout } from "@/utils/incidents/respondRules.types";
import RespondAiBadge from "./RespondAiBadge.vue";
import RespondCardState from "./RespondCardState.vue";

const props = defineProps<{
  changes?: readonly ChangeRow[];
  onset?: number;
  timezone: string;
  run?: RcaRunSummary | null;
  hidden?: readonly string[];
  missing?: string;
  setupRoute?: RouteLocationRaw;
  rollbacks?: RespondLayout["rollbackConfirmations"];
  failedRollback?: boolean;
  historical?: boolean;
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();
const { t } = useI18nTyped();
const rows = computed(() =>
  [...(props.changes ?? [])]
    .sort((a, b) => b.at_us - a.at_us)
    .slice(0, 3)
    .map((row) => ({
      row,
      rollback: props.rollbacks?.find((item) => item.optionKey === changeRowKey(row)),
      details: changeDetails(row),
    })),
);
const icons: Record<ChangeRow["kind"], IconName> = {
  deploy: "rocket-launch",
  rollback: "undo",
  redeploy: "rocket-launch",
  config: "settings",
  flag: "flag",
  infra: "dns",
  schema: "schema",
  other: "history",
};

function changeDetails(row: ChangeRow) {
  if (row.onset_relation === "before") return undefined;
  const source = row.source
    ? t(`alerts.incidents.v2.respond.changes.source.${row.source}`)
    : undefined;
  if (props.onset === undefined) return source;
  const band = t(`alerts.incidents.v2.respond.changes.${row.onset_relation}`, {
    time: respondTime(props.onset, props.timezone),
  });
  return source ? t("alerts.incidents.v2.respond.join", { first: band, second: source }) : band;
}

function rollbackLabel(at: number) {
  const key = props.historical
    ? "alerts.incidents.v2.respond.changes.pastRollback"
    : props.failedRollback
      ? "alerts.incidents.v2.respond.changes.failedRollback"
      : "alerts.incidents.v2.respond.why.rollbackObserved";
  return t(key, { time: respondTime(at, props.timezone) });
}

function references(row: ChangeRow) {
  const from = row.from_ref ?? row.from_image;
  const to = row.ref ?? row.to_image;
  return from && to ? t("alerts.incidents.v2.respond.changes.refs", { from, to }) : (to ?? from);
}

function knownVerdict(row: ChangeRow) {
  const value = row.verdict;
  return value === "regressed" || value === "ok" || value === "watch" ? value : undefined;
}

function verdict(row: ChangeRow) {
  const value = knownVerdict(row);
  return value ? t(`alerts.incidents.v2.respond.changes.verdict.${value}`) : undefined;
}

function verdictHint(row: ChangeRow) {
  const value = knownVerdict(row);
  return value ? t(`alerts.incidents.v2.respond.changes.definition.${value}`) : undefined;
}

function isSuspect(row: ChangeRow) {
  const suspect = props.run?.state === "completed" ? props.run.card.suspect_change : undefined;
  if (!suspect?.reference || suspect.occurred_at !== row.at_us) return false;
  return (
    (suspect.kind === row.kind ||
      (suspect.kind === "commit" && row.kind === "deploy") ||
      (suspect.kind === "config_change" && row.kind === "config") ||
      (suspect.kind === "feature_flag" && row.kind === "flag")) &&
    [row.ref, row.to_image, row.url].includes(suspect.reference)
  );
}
</script>
