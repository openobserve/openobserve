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
  <OBanner
    :variant="quiet ? 'default' : 'warning'"
    :text-size="quiet ? 'small' : undefined"
    dense
    inline-actions
    data-test="telemetry-advisor-banner-unused_stream"
  >
    <span class="font-medium">{{ t("telemetryAdvisor.kind.unused_stream") }}</span>
    {{ raw("·") }} {{ raw(finding.evidence) }}
    <AdvisorStreamSettingsDrawer
      v-model:open="settingsOpen"
      :stream="finding.stream_name"
      :stream-type="finding.stream_type"
      :org-id="orgId"
      tab="configuration"
    />
    <template #actions>
      <template v-if="tracked">
        <span class="text-sm" data-test="telemetry-advisor-banner-tracked">{{
          t("telemetryAdvisor.detail.dropTracked")
        }}</span>
        <OButton
          variant="outline"
          size="sm"
          data-test="telemetry-advisor-banner-applied"
          @click="router.push(advisorLocation(orgId, { tab: 'applied' }))"
        >
          {{ t("telemetryAdvisor.detail.viewApplied") }}
        </OButton>
      </template>
      <OButton
        v-else-if="main"
        variant="outline"
        size="sm"
        :icon-left="main.icon"
        :data-test="`telemetry-advisor-banner-${main.id}`"
        @click="main.run()"
      >
        {{ main.label }}
      </OButton>
      <ODropdown side="bottom" align="end">
        <template #trigger>
          <OButton
            variant="ghost"
            size="icon-sm"
            icon-left="more-vert"
            :aria-label="t('dashboard.moreActions')"
            data-test="telemetry-advisor-banner-more"
          />
        </template>
        <ODropdownItem
          v-for="action in menu"
          :key="action.id"
          :icon-left="action.icon"
          :disabled="!!action.reason"
          focusable-unavailable
          :description="action.reason"
          :data-test="`telemetry-advisor-banner-${action.id}`"
          @select="action.run()"
        >
          {{ action.label }}
        </ODropdownItem>
      </ODropdown>
    </template>
  </OBanner>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { FindingView } from "@/services/telemetry_advisor";
import { advisorRulesQuery } from "@/services/telemetry_advisor.queries";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import AdvisorStreamSettingsDrawer from "./AdvisorStreamSettingsDrawer.vue";
import { dropTargetOf, openDrop } from "./advisorRule";
import { advisorLocation } from "./advisorRoute";

interface BannerAction {
  id: "drop" | "retention" | "ignore";
  label: I18nText;
  icon: IconName;
  /** Why the action is off. */
  reason?: I18nText;
  run: () => void;
}

/** `quiet`: the page was opened for another finding, so this one stays in the background. */
const props = defineProps<{ finding: FindingView; quiet: boolean }>();
const emit = defineEmits<{ ignore: [] }>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();

const settingsOpen = ref(false);
const target = computed(() => dropTargetOf(props.finding));
const rulesQuery = useQuery(() =>
  Object.assign(advisorRulesQuery(orgId.value), { enabled: !!orgId.value && !!target.value }),
);
// Until the rules are read, a Drop that is already tracked cannot be told from a new one.
const checking = computed(() => !!target.value && rulesQuery.isPending.value);
const tracked = computed(
  () =>
    !!target.value &&
    (rulesQuery.data.value ?? []).some(
      (rule) =>
        rule.kind === "stream" &&
        rule.stream_type === props.finding.stream_type &&
        rule.stream_name === props.finding.stream_name &&
        !rule.stream_deleted,
    ),
);

const actions = computed<BannerAction[]>(() => {
  const drop = target.value;
  const list: BannerAction[] = [
    {
      id: "retention",
      label: t("telemetryAdvisor.actions.shortenRetention"),
      icon: "hourglass-empty",
      run: () => {
        settingsOpen.value = true;
      },
    },
    {
      id: "ignore",
      label: t("telemetryAdvisor.actions.ignore"),
      icon: "visibility-off",
      reason: canPost.value ? undefined : t("telemetryAdvisor.noPostRight"),
      run: () => emit("ignore"),
    },
  ];
  if (drop && !checking.value && !tracked.value) {
    list.unshift({
      id: "drop",
      label: t("telemetryAdvisor.actions.drop"),
      icon: "block",
      run: () => openDrop(drop, null, props.finding.evidence),
    });
  }
  return list;
});
const main = computed(() =>
  props.quiet || checking.value || tracked.value ? null : actions.value[0],
);
const menu = computed(() => actions.value.filter((action) => action !== main.value));
</script>
