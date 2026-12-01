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

<template>
  <section
    class="bg-surface-base border-border-default rounded-surface flex min-h-0 flex-col overflow-hidden border"
    :aria-label="t('terraformExport.steps.select')"
    data-test="terraform-export-resources"
  >
    <div class="border-border-default shrink-0 border-b p-3">
      <OSearchInput
        v-model="query"
        :placeholder="t('terraformExport.search')"
        size="sm"
        clearable
        data-test="terraform-export-search"
      />
      <OSwitch
        :model-value="includeDependencies"
        :label="t('terraformExport.objects.includeDependencies')"
        size="sm"
        class="mt-3"
        data-test="terraform-export-include-dependencies"
        @update:model-value="emit('update:includeDependencies', $event === true)"
      />
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <p
        v-if="groups.length === 0"
        class="text-text-secondary px-4 py-8 text-center text-sm"
        data-test="terraform-export-no-match"
      >
        {{ t("terraformExport.noMatch", { query }) }}
      </p>
      <div
        v-for="group in groups"
        :key="group.area"
        class="border-border-subtle border-b last:border-b-0"
        :data-test="`terraform-export-area-${group.area}`"
      >
        <div class="bg-surface-subtle sticky top-0 z-10 flex h-9 items-center gap-1 ps-1 pe-2">
          <OButton
            variant="ghost-neutral"
            size="sm"
            class="min-w-0 flex-1 justify-start gap-1.5"
            :aria-expanded="!closed.has(group.area)"
            :data-test="`terraform-export-area-${group.area}-toggle`"
            @click="toggleGroup(group.area)"
          >
            <OIcon
              name="chevron-right"
              size="xs"
              class="text-text-secondary shrink-0 transition-transform duration-150"
              :class="closed.has(group.area) ? '' : 'rotate-90'"
            />
            <span class="text-text-label truncate text-xs font-semibold">{{
              t(AREA_KEYS[group.area])
            }}</span>
            <span class="text-text-muted text-2xs tabular-nums"
              >{{ group.selectedCount }}/{{ group.defs.length }}</span
            >
          </OButton>
          <OButton
            variant="ghost-subtle"
            size="xs"
            :disabled="!group.defs.some((def) => isSelectable(def.type))"
            :data-test="`terraform-export-area-${group.area}-all`"
            @click="emit('select', group.defs, true)"
          >
            {{ t("terraformExport.selectAll") }}
          </OButton>
          <OButton
            variant="ghost-subtle"
            size="xs"
            :disabled="group.selectedCount === 0"
            :data-test="`terraform-export-area-${group.area}-none`"
            @click="emit('select', group.defs, false)"
          >
            {{ t("terraformExport.selectNone") }}
          </OButton>
        </div>

        <ul v-show="!closed.has(group.area)" class="py-1">
          <li
            v-for="def in group.defs"
            :key="def.type"
            :data-test="`terraform-export-type-${def.type}`"
          >
            <div
              class="hover:bg-surface-subtle-hover flex min-h-10 items-center gap-2 py-1.5 ps-1 pe-3"
              :class="isSelectable(def.type) ? '' : 'opacity-70'"
            >
              <OButton
                variant="ghost"
                size="icon-xs"
                :disabled="!isSelectable(def.type)"
                :aria-expanded="expanded.has(def.type)"
                :aria-label="t('terraformExport.objects.toggle', { type: t(def.labelKey) })"
                :data-test="`terraform-export-type-${def.type}-expand`"
                @click="toggleExpanded(def)"
              >
                <OIcon
                  name="chevron-right"
                  size="xs"
                  class="transition-transform duration-150"
                  :class="expanded.has(def.type) ? 'rotate-90' : ''"
                />
              </OButton>
              <OCheckbox
                :model-value="pickState(def.type).state"
                :disabled="!isSelectable(def.type) && pickState(def.type).picked === 0"
                :aria-label="t(def.labelKey)"
                size="sm"
                :data-test="`terraform-export-type-${def.type}-checkbox`"
                @update:model-value="
                  emit('select', [def], isSelectable(def.type) && $event === true)
                "
              />
              <OIcon
                :name="TYPE_ICONS[def.type] ?? 'code'"
                size="sm"
                class="text-text-secondary shrink-0"
              />
              <div class="flex min-w-0 flex-1 flex-col">
                <OTruncatedText class="text-compact">{{ t(def.labelKey) }}</OTruncatedText>
                <span
                  v-if="detailOf(def.type)"
                  class="text-xs"
                  :class="toneOf(def.type)"
                  :data-test="`terraform-export-type-${def.type}-detail`"
                  >{{ detailOf(def.type) }}</span
                >
              </div>
              <OSkeleton
                v-if="stateOf(def.type).status === 'loading'"
                type="text"
                class="h-5 w-8 shrink-0"
                :data-test="`terraform-export-type-${def.type}-loading`"
              />
              <OBadge
                v-else-if="stateOf(def.type).status === 'ready'"
                :variant="countOf(def.type) ? 'default-soft' : 'default-outline'"
                size="sm"
                shape="pill"
                class="shrink-0 tabular-nums"
                :data-test="`terraform-export-type-${def.type}-count`"
                >{{ countLabel(def.type) }}</OBadge
              >
              <OIcon
                v-else-if="stateOf(def.type).status === 'unavailable'"
                name="lock"
                size="xs"
                class="text-text-muted shrink-0"
                :data-test="`terraform-export-type-${def.type}-locked`"
              />
              <OButton
                v-if="isStranded(def.type)"
                variant="ghost"
                size="icon-xs"
                icon-left="close"
                :aria-label="t('terraformExport.dropPicks', { type: t(def.labelKey) })"
                :data-test="`terraform-export-type-${def.type}-drop`"
                @click="emit('select', [def], false)"
              >
                <OTooltip :content="t('terraformExport.dropPicks', { type: t(def.labelKey) })" />
              </OButton>
              <OButton
                v-if="canRetry(def.type)"
                variant="ghost"
                size="icon-xs"
                icon-left="refresh"
                :aria-label="t('terraformExport.retry')"
                :data-test="`terraform-export-type-${def.type}-retry`"
                @click="emit('retry', def)"
              >
                <OTooltip :content="t('terraformExport.retry')" />
              </OButton>
              <OSpinner
                v-else-if="detailState(def.type)?.status === 'loading'"
                size="xs"
                instant
                :data-test="`terraform-export-type-${def.type}-preparing`"
              />
            </div>
            <TerraformObjectList
              v-if="expanded.has(def.type) && itemsOf(def.type)"
              :type="def.type"
              :items="itemsOf(def.type)!"
              :is-picked="(id) => isPicked(def.type, id)"
              :is-dependency="(id) => isDependency(def.type, id)"
              @toggle="(ids, value) => emit('objects', def, ids, value)"
            />
            <div
              v-else-if="expanded.has(def.type) && detailState(def.type)?.status !== 'error'"
              class="flex flex-col gap-2 ps-10 pe-3 pb-2"
              :data-test="`terraform-export-objects-${def.type}-loading`"
            >
              <OSkeleton v-for="n in 3" :key="n" type="text" class="h-4" />
            </div>
          </li>
        </ul>
      </div>
    </div>

    <footer
      class="border-border-default bg-surface-panel flex h-11 shrink-0 items-center gap-2 border-t px-4"
      data-test="terraform-export-selected-footer"
    >
      <OIcon name="check-circle-outline" size="sm" class="text-text-secondary shrink-0" />
      <span class="text-compact text-text-secondary">{{
        t("terraformExport.selectedFooter", { count: pickedObjects }, pickedObjects)
      }}</span>
      <OBadge
        v-if="dependencyObjects > 0"
        variant="primary-outline"
        size="sm"
        shape="pill"
        data-test="terraform-export-dependency-count"
        >{{
          t(
            "terraformExport.objects.dependencyCount",
            { count: dependencyObjects },
            dependencyObjects,
          )
        }}</OBadge
      >
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSwitch from "@/lib/forms/Switch/OSwitch.vue";
import TerraformObjectList from "./TerraformObjectList.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import type { DetailState, TypeState } from "@/composables/terraformExport/useTerraformInventory";
import type {
  ExportItem,
  ResourceArea,
  ResourceTypeDef,
  UnavailableReason,
} from "@/utils/terraformExport/resourceTypes";

const props = defineProps<{
  types: readonly ResourceTypeDef[];
  states: Record<string, TypeState>;
  details: Record<string, DetailState>;
  selected: ReadonlySet<string>;
  required: ReadonlyMap<string, ReadonlySet<string>>;
  includeDependencies: boolean;
  pickState: (type: string) => { picked: number; state: boolean | "indeterminate" };
  isPicked: (type: string, id: string) => boolean;
}>();

const emit = defineEmits<{
  select: [defs: readonly ResourceTypeDef[], value: boolean];
  objects: [def: ResourceTypeDef, ids: string[], value: boolean];
  expand: [def: ResourceTypeDef];
  retry: [def: ResourceTypeDef];
  "update:includeDependencies": [value: boolean];
}>();

const { t } = useI18nTyped();

const LOADING: TypeState = { status: "loading", rows: 0 };
const AREAS: readonly ResourceArea[] = [
  "alerting",
  "dashboards",
  "pipelines",
  "oncall",
  "access",
  "data",
];

const AREA_KEYS: Record<ResourceArea, I18nKey> = {
  alerting: "terraformExport.areas.alerting",
  dashboards: "terraformExport.areas.dashboards",
  pipelines: "terraformExport.areas.pipelines",
  oncall: "terraformExport.areas.oncall",
  access: "terraformExport.areas.access",
  data: "terraformExport.areas.data",
};

const REASON_KEYS: Record<UnavailableReason, I18nKey> = {
  noAccess: "terraformExport.reasons.noAccess",
  notLicensed: "terraformExport.reasons.notLicensed",
  notAvailable: "terraformExport.reasons.notAvailable",
};

const TYPE_ICONS: Record<string, IconName> = {
  alert: "notifications",
  composite_alert: "merge",
  anomaly_alert: "insights",
  alert_destination: "send",
  alert_template: "article",
  alert_calibration_config: "tune",
  slo: "target",
  synthetic: "monitor-heart",
  status_page: "public",
  downtime: "schedule",
  folder: "folder",
  dashboard: "dashboard",
  report: "assessment",
  saved_view: "bookmark",
  function: "function",
  pipeline: "account-tree",
  pipeline_destination: "webhook",
  regex_pattern: "pattern",
  oncall_team: "groups",
  oncall_schedule: "event",
  oncall_escalation_policy: "alarm",
  incident_integration: "hub",
  role: "shield",
  group: "group",
  org_settings: "settings",
  stream: "database",
};

const query = ref("");
const closed = ref(new Set<string>());

const stateOf = (type: string): TypeState => props.states[type] ?? LOADING;
const detailState = (type: string): DetailState | undefined =>
  props.selected.has(type) || expanded.value.has(type) || props.pickState(type).picked > 0
    ? props.details[type]
    : undefined;

const countOf = (type: string): number => {
  const state = stateOf(type);
  return state.status === "ready" ? state.count : 0;
};

const isSelectable = (type: string) => countOf(type) > 0;

/** The object count, or picked/total while only some objects are picked. */
const countLabel = (type: string) => {
  const pick = props.pickState(type);
  return pick.state === "indeterminate" ? `${pick.picked}/${countOf(type)}` : String(countOf(type));
};

const canRetry = (type: string) =>
  stateOf(type).status === "error" || detailState(type)?.status === "error" || isStranded(type);

/** A picked type that can no longer be listed: its picks can only be retried or dropped. */
const isStranded = (type: string) =>
  stateOf(type).status === "unavailable" && props.pickState(type).picked > 0;

const groups = computed(() => {
  const needle = query.value.trim().toLowerCase();
  return AREAS.map((area) => {
    const defs = props.types.filter(
      (def) =>
        def.area === area &&
        (!needle ||
          String(t(def.labelKey)).toLowerCase().includes(needle) ||
          def.type.includes(needle)),
    );
    return {
      area,
      defs,
      selectedCount: defs.filter((def) => props.pickState(def.type).picked > 0).length,
    };
  }).filter((group) => group.defs.length > 0);
});

const expanded = ref(new Set<string>());

const pickedObjects = computed(() =>
  props.types.reduce((sum, def) => sum + props.pickState(def.type).picked, 0),
);

const dependencyObjects = computed(() => {
  let total = 0;
  for (const ids of props.required.values()) total += ids.size;
  return Math.max(0, total - pickedObjects.value);
});

const itemsOf = (type: string): ExportItem[] | null => {
  const state = stateOf(type);
  return state.status === "ready" ? state.items : null;
};

const isDependency = (type: string, id: string) =>
  !props.isPicked(type, id) && (props.required.get(type)?.has(id) ?? false);

// A refresh or org switch drops a count-only type's items; an open row lists them again.
watch(
  () =>
    props.types.filter(
      (def) =>
        expanded.value.has(def.type) &&
        stateOf(def.type).status === "ready" &&
        itemsOf(def.type) === null &&
        props.details[def.type] === undefined,
    ),
  (relist) => relist.forEach((def) => emit("expand", def)),
);

const toggleExpanded = (def: ResourceTypeDef) => {
  const next = new Set(expanded.value);
  if (next.has(def.type)) next.delete(def.type);
  else {
    next.add(def.type);
    emit("expand", def);
  }
  expanded.value = next;
};

const toggleGroup = (area: string) => {
  const next = new Set(closed.value);
  if (next.has(area)) next.delete(area);
  else next.add(area);
  closed.value = next;
};

/** The line under a type: its progress, why it is unavailable, or why it failed. */
const detailOf = (type: string): I18nText | null => {
  const state = stateOf(type);
  if (state.status === "loading" && state.rows > 0)
    return t("terraformExport.loadingRows", { count: state.rows });
  if (state.status === "unavailable")
    return isStranded(type)
      ? t("terraformExport.stranded", { reason: t(REASON_KEYS[state.reason]) })
      : t(REASON_KEYS[state.reason]);
  if (state.status === "error") return t("terraformExport.loadFailed", { message: state.message });
  const detail = detailState(type);
  if (detail?.status === "loading" && detail.total > 0)
    return t("terraformExport.preparing", { done: detail.done, total: detail.total });
  if (detail?.status === "error")
    return t("terraformExport.loadFailed", { message: detail.message });
  if (detail?.status === "ready" && detail.skipped > 0)
    return t("terraformExport.skipped", { count: detail.skipped }, detail.skipped);
  return null;
};

const toneOf = (type: string) => {
  const state = stateOf(type);
  if (state.status === "error" || detailState(type)?.status === "error" || isStranded(type))
    return "text-status-error-text";
  if (state.status === "unavailable") return "text-text-muted";
  return "text-text-secondary";
};
</script>
