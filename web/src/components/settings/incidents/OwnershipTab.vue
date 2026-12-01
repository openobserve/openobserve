<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <div ref="content" class="flex flex-col gap-3" tabindex="-1">
    <OStatStrip :items="stats" :loading="coverage.isPending.value" />
    <p class="text-text-secondary flex items-center gap-2 text-sm">
      <OIcon name="info-outline" size="sm" />
      {{ t("settings.incidents.ownership.description") }}
    </p>
    <OTable
      :data="rows"
      :columns="columns"
      :loading="coverage.isPending.value || rules.isPending.value"
      :forbidden="forbidden"
      :error="failed ? t('settings.incidents.ownership.loadError') : undefined"
      :scroll-label="t('settings.incidents.tabs.ownership')"
      :expanded-ids="editing ? [editing.id] : []"
      expansion="single"
      :get-row-expansion-enabled="(row) => row.id === editing?.id"
      @update:expanded-ids="
        (ids) => {
          if (!ids.length && !saving) closeEditor();
        }
      "
      row-key="id"
      pagination="client"
      sorting="none"
      :default-columns="false"
      horizontal-scroll
      dense
    >
      <template #toolbar>
        <OToggleGroup
          :model-value="view"
          :aria-label="t('settings.incidents.ownership.filter')"
          @update:model-value="selectView"
        >
          <OToggleGroupItem value="unowned" size="sm">
            {{ t("settings.incidents.ownership.noOwner") }}
            <span v-if="allRows">{{ gapCount }}</span>
          </OToggleGroupItem>
          <OToggleGroupItem value="all" size="sm">
            {{ t("common.all") }} <span v-if="allRows">{{ allRows.length }}</span>
          </OToggleGroupItem>
        </OToggleGroup>
        <OSearchInput
          v-model="search"
          :placeholder="t('settings.incidents.ownership.search')"
          :aria-label="t('settings.incidents.ownership.search')"
          :debounce="200"
          size="sm"
          class="w-56"
        />
      </template>
      <template #toolbar-trailing>
        <ORefreshButton
          :loading="coverage.isFetching.value || rules.isFetching.value"
          @click="refresh"
        />
      </template>
      <template #cell-service="{ row }"
        ><strong>{{ row.service }}</strong></template
      >
      <template #cell-team="{ row }">
        <span v-if="row.teamId" class="flex items-center gap-2">
          <OIcon name="group" size="sm" />
          {{ teamNames.get(row.teamId) ?? row.teamId }}
        </span>
        <span v-else class="text-badge-warning-soft-text flex items-center gap-1">
          <OIcon name="warning" size="sm" />
          {{ t("settings.incidents.ownership.noOwner") }}
        </span>
      </template>
      <template #cell-rule="{ row }">
        <code v-if="row.rule">{{ dimensionsSentence(row.rule.dimensions) }}</code>
        <span v-else>{{ blank }}</span>
      </template>
      <template #cell-schedule="{ row }">{{ scheduleName(row.teamId) }}</template>
      <template #cell-actions="{ row }">
        <OButton
          v-if="!readOnly && teams.isSuccess.value && (!row.teamId || row.rule)"
          :id="`incident-ownership-edit-${row.id}`"
          :variant="row.teamId ? 'ghost' : 'outline'"
          size="xs"
          :disabled="saving"
          :aria-expanded="editing?.id === row.id"
          :icon-left="row.teamId ? 'edit' : 'add'"
          @click="openEditor(row)"
        >
          {{
            t(
              row.teamId
                ? "settings.incidents.ownership.edit"
                : "settings.incidents.ownership.addRule",
            )
          }}
        </OButton>
      </template>
      <template #expansion="{ row }">
        <OForm
          v-if="editing?.id === row.id && !readOnly"
          :key="row.id"
          :form="form"
          class="flex flex-wrap items-start gap-2"
        >
          <span class="text-text-secondary py-2 text-sm">
            {{
              t(
                editing.ruleId
                  ? "settings.incidents.ownership.editRule"
                  : "settings.incidents.ownership.newRule",
              )
            }}
          </span>
          <OFormInput
            name="expression"
            :aria-label="t('settings.incidents.ownership.rule')"
            :disabled="saving"
            class="w-52 font-mono"
            autofocus
          />
          <OFormSelect
            name="team"
            :options="teamOptions"
            :aria-label="t('settings.incidents.ownership.team')"
            :placeholder="t('settings.incidents.ownership.team')"
            :disabled="saving"
            class="w-44"
            searchable
          />
          <OInput
            :model-value="scheduleName(formTeam)"
            :aria-label="t('settings.incidents.ownership.schedule')"
            :title="t('settings.incidents.ownership.schedule')"
            class="w-40"
            readonly
          />
          <span class="text-text-secondary py-2 text-xs">
            {{ t("settings.incidents.ownership.matches", row.incidents) }}
          </span>
          <OButton variant="outline" size="sm-action" :disabled="saving" @click="closeEditor">
            {{ t("common.cancel") }}
          </OButton>
          <OButton type="submit" variant="primary" size="sm-action" :loading="saving">
            {{ t("settings.incidents.ownership.saveRule") }}
          </OButton>
          <p v-if="error" role="alert" class="text-badge-error-soft-text basis-full text-sm">
            {{ error }}
          </p>
        </OForm>
      </template>
      <template #empty>
        <OEmptyState :title="t('settings.incidents.ownership.empty')" size="compact" />
      </template>
    </OTable>
    <p role="status" class="sr-only">{{ notice }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useMutation, useQueries, useQuery } from "@tanstack/vue-query";
import { z } from "zod";
import { isAxiosError } from "axios";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ORefreshButton from "@/lib/core/RefreshButton/ORefreshButton.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem } from "@/lib/data/StatStrip/OStatStrip.types";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import OInput from "@/lib/forms/Input/OInput.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OFormSelect from "@/lib/forms/Select/OFormSelect.vue";
import {
  incidentOwnershipCoverageQuery,
  type IncidentServiceCoverage,
} from "@/services/incidentsSettings.queries";
import {
  createOwnershipRuleMutation,
  oncallTeamsQuery,
  ownershipRulesQuery,
  teamContextQuery,
  updateOwnershipRuleMutation,
} from "@/services/oncall.queries";
import analytics from "@/services/product_analytics";
import type { OwnershipRule } from "@/ts/interfaces/oncall";
import { raw, useI18nTyped } from "@/types/i18n";
import { dimensionsSentence } from "@/utils/oncall";

const props = defineProps<{ org: string; readOnly: boolean }>();
const { t, locale } = useI18nTyped();
const coverage = useQuery(() => incidentOwnershipCoverageQuery(props.org));
const rules = useQuery(() => ownershipRulesQuery(props.org));
const teams = useQuery(() => oncallTeamsQuery(props.org));
const create = useMutation(() => createOwnershipRuleMutation(props.org));
const update = useMutation(() => updateOwnershipRuleMutation(props.org));
const saving = computed(() => create.isPending.value || update.isPending.value);
const failures = computed(() => [coverage.error.value, rules.error.value, teams.error.value]);
const forbidden = computed(() =>
  failures.value.some((failure) => isAxiosError(failure) && failure.response?.status === 403),
);
const failed = computed(() => !forbidden.value && failures.value.some(Boolean));
const view = ref<"all" | "unowned">("all");
const search = ref("");
const editing = ref<{ id: string; ruleId?: string }>();
const content = ref<HTMLElement>();
const error = ref<string>();
const notice = ref("");
const blank = t("alerts.incidents.review.list.emptyValue");
type OwnershipRow = IncidentServiceCoverage & { rule?: OwnershipRule };
const allRows = computed<OwnershipRow[] | undefined>(() =>
  coverage.data.value?.map((row) => {
    const rule = matchingRule(row);
    return { ...row, rule, teamId: rule?.team_id ?? row.teamId };
  }),
);
const gapCount = computed(() => allRows.value?.filter((row) => !row.teamId).length ?? 0);
const stats = computed<StatItem[]>(() => {
  if (!allRows.value) return [];
  const unowned = allRows.value.reduce((count, row) => count + row.unowned, 0);
  return [
    {
      key: "total",
      label: t("settings.incidents.ownership.services"),
      value: allRows.value.length,
    },
    {
      key: "owned",
      label: t("settings.incidents.ownership.owned"),
      value: allRows.value.length - gapCount.value,
    },
    {
      key: "unowned",
      label: t("settings.incidents.ownership.unowned"),
      value: gapCount.value,
      sub: t("settings.incidents.ownership.unownedIncidents", unowned),
      tone: gapCount.value ? "warning" : "neutral",
    },
  ];
});
const rows = computed(() => {
  const term = search.value.trim().toLocaleLowerCase(locale.value);
  return (allRows.value ?? [])
    .filter(
      (row) =>
        (view.value === "all" || !row.teamId) &&
        row.service.toLocaleLowerCase(locale.value).includes(term),
    )
    .sort(
      (left, right) =>
        Number(!!left.teamId) - Number(!!right.teamId) ||
        left.service.localeCompare(right.service, locale.value),
    );
});
const teamNames = computed(
  () => new Map((teams.data.value ?? []).map(({ id, name }) => [id, name])),
);
const teamOptions = computed(() =>
  (teams.data.value ?? []).map(({ id, name }) => ({ value: id, label: raw(name) })),
);
const schema = z.object({
  expression: z
    .string()
    .refine((value) => !!dimensions(value), t("settings.incidents.ownership.invalidRule")),
  team: z.string().min(1, t("settings.incidents.ownership.teamRequired")),
});
const form = useOForm<z.infer<typeof schema>>({
  defaultValues: { expression: "", team: "" },
  schema,
  onSubmit: saveRule,
});
const formTeam = form.useStore((state) => state.values.team);
const scheduleQueries = useQueries({
  queries: computed(() => {
    const ids = new Set((allRows.value ?? []).flatMap((row) => (row.teamId ? [row.teamId] : [])));
    if (editing.value && formTeam.value) ids.add(formTeam.value);
    const sorted = [...ids].sort();
    const groups = [];
    for (let offset = 0; offset < sorted.length; offset += 200) {
      groups.push(teamContextQuery(props.org, sorted.slice(offset, offset + 200), false));
    }
    return groups;
  }),
});
const schedules = computed(
  () =>
    new Map(
      scheduleQueries.value.flatMap(({ data }) =>
        (data ?? []).map(({ team_id, schedule }) => [team_id, schedule] as const),
      ),
    ),
);
const columns: OTableColumnDef<OwnershipRow>[] = [
  {
    id: "service",
    accessorKey: "service",
    header: t("settings.incidents.ownership.service"),
    size: 170,
  },
  { id: "team", header: t("settings.incidents.ownership.team"), size: 170 },
  { id: "rule", header: t("settings.incidents.ownership.matchedRule"), minSize: 190 },
  {
    id: "incidents",
    accessorKey: "incidents",
    header: t("settings.incidents.ownership.incidents"),
    size: 115,
  },
  { id: "schedule", header: t("settings.incidents.ownership.schedule"), size: 180 },
  { id: "actions", header: t("settings.incidents.ownership.actions"), size: 115 },
];
watch(
  () => props.readOnly,
  (readOnly) => {
    if (readOnly) closeEditor();
  },
);

function dimensions(expression: string) {
  const entries = expression.split("·").map((pair) =>
    pair
      .split(/=(.*)/s)
      .slice(0, 2)
      .map((part) => part.trim()),
  );
  if (
    entries.some(
      ([key, value]) => !key || !value || value === "*" || value.slice(0, -1).includes("*"),
    )
  )
    return undefined;
  if (new Set(entries.map(([key]) => key)).size !== entries.length) return undefined;
  return Object.fromEntries<string>(entries.map(([key, value]) => [key, value]));
}

function matchingRule(row: IncidentServiceCoverage) {
  const candidates = rules.data.value?.filter((rule) =>
    Object.entries(rule.dimensions).every(([key, expected]) => {
      const actual = row.dimensions[key];
      return expected.endsWith("*")
        ? actual?.startsWith(expected.slice(0, -1))
        : actual === expected;
    }),
  );
  return candidates?.length === 1 ? candidates[0] : undefined;
}

function scheduleName(teamId?: string) {
  return (
    (teamId &&
      schedules.value
        .get(teamId)
        ?.rotations.map(({ name }) => name)
        .join(", ")) ||
    blank
  );
}

function selectView(value: unknown) {
  if (value === "all" || value === "unowned") view.value = value;
}

function refresh() {
  void Promise.all([
    coverage.refetch(),
    rules.refetch(),
    teams.refetch(),
    ...scheduleQueries.value.map((query) => query.refetch()),
  ]);
}

function openEditor(row: OwnershipRow) {
  if (props.readOnly || saving.value) return;
  form.reset({
    expression: dimensionsSentence(row.rule?.dimensions ?? { service: row.id }),
    team: row.teamId ?? "",
  });
  editing.value = { id: row.id, ruleId: row.rule?.id };
  error.value = undefined;
  notice.value = "";
}

function closeEditor() {
  const id = editing.value?.id;
  editing.value = undefined;
  error.value = undefined;
  if (id) {
    void nextTick(() => {
      (document.getElementById(`incident-ownership-edit-${id}`) ?? content.value)?.focus();
    });
  }
}

async function saveRule(value: z.infer<typeof schema>) {
  const row = editing.value;
  const pairs = dimensions(value.expression);
  if (!row || !pairs || props.readOnly || saving.value || !teamNames.value.has(value.team)) return;
  const data = { team_id: value.team, dimensions: pairs };
  try {
    if (row.ruleId) {
      await update.mutateAsync({ ruleId: row.ruleId, data });
      analytics.track("oncall_ownership_rule_updated");
    } else {
      await create.mutateAsync(data);
    }
    await rules.refetch();
    notice.value = t("settings.incidents.ownership.saved");
    closeEditor();
  } catch (failure) {
    error.value = t(
      isAxiosError(failure) && failure.response?.status === 409
        ? "settings.incidents.ownership.conflict"
        : "settings.incidents.ownership.saveError",
    );
  }
}
</script>
