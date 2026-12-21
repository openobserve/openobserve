<template>
  <ODrawer
    bleed
    :open="open"
    side="right"
    size="lg"
    :title="raw(row?.name)"
    title-data-test="score-config-detail-name-badge"
    :sub-title="t('onlineEvals.scoreConfig.detail.eyebrow')"
    data-test="score-config-detail"
    @update:open="handleOpenChange"
  >
    <div class="flex h-full min-h-0 flex-col">
      <OTabs
        :model-value="activeTab"
        bordered
        class="px-page-edge flex-shrink-0"
        data-test="score-config-detail-tabs"
        @update:model-value="activeTab = $event as TabId"
      >
        <OTab
          v-for="tab in tabs"
          :key="tab.id"
          :name="tab.id"
          :data-test="`score-config-detail-tab-${tab.id}`"
        >
          <span>{{ tab.label }}</span>
          <OTag
            v-if="tab.count != null"
            type="countChip"
            :value="activeTab === tab.id ? 'primary' : 'neutral'"
            >{{ tab.count }}</OTag
          >
        </OTab>
      </OTabs>

      <div class="bg-card-bg px-page-edge flex min-h-0 flex-1 flex-col gap-4.5 overflow-auto py-3">
        <template v-if="activeTab === 'overview'">
          <section class="flex flex-col gap-2">
            <OText variant="card-title">
              {{ t("onlineEvals.scoreConfig.detail.configurationSection") }}
            </OText>
            <ODescriptionList dense label-width="narrow">
              <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.descriptionSection')">
                <template v-if="row.description">{{ row.description }}</template>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.dataTypeLabel')">
                <OTag type="evalDataType" :value="dataType" />
              </ODescriptionItem>
              <ODescriptionItem
                v-if="dataType === 'numeric'"
                :label="t('onlineEvals.scoreConfig.detail.rangeLabel')"
              >
                <span v-if="numericRange" class="font-mono tabular-nums"
                  >{{ numericRange.min }} – {{ numericRange.max }}</span
                >
              </ODescriptionItem>
              <ODescriptionItem
                v-if="dataType === 'categorical'"
                :label="t('onlineEvals.scoreConfig.detail.categoriesLabel')"
              >
                <span v-if="categories.length" class="inline-flex flex-wrap gap-1">
                  <OTag v-for="cat in categories" :key="cat" type="fieldTag" value="soft">{{
                    cat
                  }}</OTag>
                </span>
              </ODescriptionItem>
              <ODescriptionItem
                v-if="dataType === 'boolean'"
                :label="t('onlineEvals.scoreConfig.detail.valuesLabel')"
              >
                <span class="font-mono tabular-nums">{{
                  t("onlineEvals.scoreConfig.booleanValues")
                }}</span>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.thresholdSection')">
                <span v-if="healthyLabel" class="font-mono font-semibold tabular-nums"
                  >{{ thresholdSign }} {{ healthyLabel }}</span
                >
                <span v-else class="inline-flex items-center gap-1">
                  <OTag type="thresholdFlag" value="notdeclared" />
                  <span
                    tabindex="0"
                    role="img"
                    class="text-text-secondary flex items-center"
                    :aria-label="t('onlineEvals.scoreConfig.detail.noThresholdHint')"
                    data-test="score-config-detail-threshold-info"
                  >
                    <OIcon name="info-outline" size="xs" />
                    <OTooltip :content="t('onlineEvals.scoreConfig.detail.noThresholdHint')" />
                  </span>
                </span>
              </ODescriptionItem>
            </ODescriptionList>
          </section>

          <section class="flex flex-col gap-2">
            <OText variant="card-title">
              {{ t("onlineEvals.scoreConfig.detail.metadataSection") }}
            </OText>
            <ODescriptionList dense label-width="narrow">
              <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.statusLabel')">
                <OTag type="booleanState" :value="isActive ? 'enabled' : 'disabled'">
                  {{
                    isActive
                      ? t("onlineEvals.scoreConfig.detail.statusActive")
                      : t("onlineEvals.scoreConfig.detail.statusInactive")
                  }}
                </OTag>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.versionLabel')">
                {{ t("onlineEvals.versionPrefix") }}{{ row.version }}
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.createdLabel')">
                <span v-if="createdAt">{{ formatTimestamp(createdAt) }}</span>
              </ODescriptionItem>
              <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.updatedLabel')">
                <span v-if="updatedAt">{{ formatTimestamp(updatedAt) }}</span>
              </ODescriptionItem>
            </ODescriptionList>
          </section>
        </template>

        <template v-else-if="activeTab === 'versions'">
          <ODescriptionList dense label-width="narrow">
            <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.versionLabel')">
              <template #label>
                <span class="inline-flex items-center gap-1">
                  {{ t("onlineEvals.scoreConfig.detail.versionLabel") }}
                  <span
                    tabindex="0"
                    role="img"
                    class="text-text-secondary flex items-center"
                    :aria-label="t('onlineEvals.scoreConfig.detail.versionsIntro')"
                    data-test="score-config-detail-versions-info"
                  >
                    <OIcon name="info-outline" size="xs" />
                    <OTooltip :content="t('onlineEvals.scoreConfig.detail.versionsIntro')" />
                  </span>
                </span>
              </template>
              <span class="inline-flex items-center gap-2">
                <span class="font-semibold"
                  >{{ t("onlineEvals.versionPrefix") }}{{ row.version }}</span
                >
                <OTag type="activeVersionFlag" value="active" />
              </span>
            </ODescriptionItem>
            <ODescriptionItem :label="t('onlineEvals.scoreConfig.detail.lastUpdated')">
              <span v-if="updatedAt">{{ formatTimestamp(updatedAt) }}</span>
            </ODescriptionItem>
          </ODescriptionList>
        </template>

        <template v-else-if="activeTab === 'usedBy'">
          <OEmptyState
            v-if="usedByScorers.length === 0"
            size="inline"
            :title="t('onlineEvals.scoreConfig.detail.usedByEmpty')"
            data-test="score-config-detail-used-by-empty"
          />
          <ul v-else class="m-0 flex list-none flex-col gap-2 p-0">
            <li v-for="scorer in usedByScorers" :key="scorer.id">
              <OButton
                variant="ghost"
                class="group bg-card-bg! rounded-default! border-text-secondary/16! hover:border-accent/35! h-auto! w-full justify-start! gap-2! border! px-3! py-2!"
                :data-test="`score-config-detail-used-by-item-${scorer.name}`"
                @click="emit('view-scorer', scorer)"
              >
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2">
                    <span class="text-compact text-text-heading font-semibold">{{
                      scorer.name
                    }}</span>
                    <OTag type="scorerType" :value="scorerTypeOf(scorer)" />
                    <span class="text-2xs text-text-secondary [font-variant-numeric:tabular-nums]"
                      >{{ t("onlineEvals.versionPrefix") }}{{ scorer.version }}</span
                    >
                  </div>
                </div>
                <OIcon
                  name="chevron-right"
                  size="sm"
                  class="text-text-secondary group-hover:text-accent shrink-0 opacity-50 group-hover:opacity-100"
                />
              </OButton>
            </li>
          </ul>
        </template>
      </div>
    </div>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import { timestampToTimezoneDate } from "@/utils/timezone";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ODescriptionList from "@/lib/lists/DescriptionList/ODescriptionList.vue";
import ODescriptionItem from "@/lib/lists/DescriptionList/ODescriptionItem.vue";
import type { ScoreConfig, Scorer } from "@/services/online-evals.service";
import { dataTypeOf, entityId, scorerTypeOf } from "../utils/evalEntity";

const props = defineProps<{
  row: ScoreConfig;
  /** All scorers in the org — used to compute the "used by" list. */
  scorers: Scorer[];
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "view-scorer", row: Scorer): void;
}>();

const { t } = useI18nTyped();
const store = useStore();

// Drawer open state — starts open (the parent mounts this only when a score
// config row is selected). ODrawer's update:open(false) — via ×, Escape, or
// overlay click — forwards `close` to the parent, which unmounts us.
const open = ref(true);
function handleOpenChange(value: boolean) {
  open.value = value;
  if (!value) emit("close");
}
type TabId = "overview" | "versions" | "usedBy";
const activeTab = ref<TabId>("overview");

function valueOf<T = any>(row: any, camel: string, snake: string): T | undefined {
  if (row == null) return undefined;
  return row[camel] ?? row[snake];
}

const dataType = computed(() => dataTypeOf(props.row));

const isActive = computed<boolean>(() => {
  const v = valueOf<boolean>(props.row, "isActive", "is_active");
  // Default to true when the field is missing — most configs in the wild
  // are returned without the flag and represent the current row.
  return v !== false;
});

const numericRange = computed(() => {
  const r = valueOf<any>(props.row, "numericRange", "numeric_range");
  if (!r || r.min == null || r.max == null) return null;
  return { min: r.min, max: r.max };
});

const categories = computed<string[]>(() => {
  const c = props.row.categories;
  return Array.isArray(c) ? c : [];
});

const healthyLabel = computed(() => {
  const ht = valueOf<any>(props.row, "healthyThreshold", "healthy_threshold");
  if (!ht) return "";
  const type = dataType.value;
  if (type === "numeric") {
    if (ht.value === undefined || !ht.direction) return "";
    return `${ht.value}`;
  }
  if (type === "categorical") {
    const list = ht.healthy_categories || ht.healthyCategories;
    if (!Array.isArray(list) || list.length === 0) return "";
    return list.join(", ");
  }
  const val = ht.healthy_value ?? ht.healthyValue;
  if (val === undefined || val === null) return "";
  return String(val);
});

const thresholdSign = computed(() => {
  const ht = valueOf<any>(props.row, "healthyThreshold", "healthy_threshold");
  if (!ht) return "";
  if (dataType.value === "numeric") {
    return ht.direction === "gte" ? "≥" : "≤";
  }
  if (dataType.value === "categorical") return "∈";
  return "=";
});

const usedByScorers = computed<Scorer[]>(() => {
  const myId = entityId(props.row);
  return props.scorers.filter((s) => {
    const ref = valueOf<string>(s, "producesScoreConfigId", "produces_score_config_id");
    return ref === myId;
  });
});

const createdAt = computed<number | null>(() => {
  const v = valueOf<number>(props.row, "createdAt", "created_at");
  return typeof v === "number" ? v : null;
});

const updatedAt = computed<number | null>(() => {
  const v = valueOf<number>(props.row, "updatedAt", "updated_at");
  return typeof v === "number" ? v : null;
});

// Versions: history endpoint isn't wired yet — assume only the current
// version exists. The count slot in the tab strip falls back to 1.
const versionsCount = computed<number>(() => 1);

const tabs = computed(() => [
  {
    id: "overview" as TabId,
    label: t("onlineEvals.scoreConfig.detail.tabs.overview"),
    count: null as number | null,
  },
  {
    id: "versions" as TabId,
    label: t("onlineEvals.scoreConfig.detail.tabs.versions"),
    count: versionsCount.value,
  },
  {
    id: "usedBy" as TabId,
    label: t("onlineEvals.scoreConfig.detail.tabs.usedBy"),
    count: usedByScorers.value.length,
  },
]);

function formatTimestamp(microsOrMs: number): string {
  return timestampToTimezoneDate(microsOrMs, store.state.timezone || "UTC", "yyyy-MM-dd HH:mm:ss");
}
</script>
