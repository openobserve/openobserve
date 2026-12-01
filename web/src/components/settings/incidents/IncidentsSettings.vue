<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <OPageLayout
    v-if="available"
    :title="t('settings.incidents.title')"
    :subtitle="t('settings.incidents.description')"
    icon="notifications-active"
    bleed
    tabs-below
  >
    <template #actions>
      <OButton
        v-if="tab === 'changes'"
        variant="outline"
        size="sm"
        icon-left="open-in-new"
        @click="openStream"
      >
        {{ t("settings.incidents.changes.openStream") }}
      </OButton>
      <div v-if="tab === 'policy' || tab === 'chat'" :id="actionId" class="flex gap-2" />
    </template>
    <template #header-tabs>
      <OTabs
        :model-value="tab"
        :aria-label="t('settings.incidents.title')"
        @update:model-value="selectTab"
      >
        <OTab
          v-for="value in tabs"
          :id="`incident-settings-${value}-tab`"
          :key="value"
          :name="value"
          :label="t(`settings.incidents.tabs.${value}`)"
          :aria-controls="`incident-settings-${value}-panel`"
        />
      </OTabs>
    </template>
    <OContent class="min-h-0 flex-1 overflow-y-auto py-3">
      <section
        :id="`incident-settings-${tab}-panel`"
        role="tabpanel"
        :aria-labelledby="`incident-settings-${tab}-tab`"
        tabindex="0"
      >
        <p v-if="!admin && tab !== 'workflows'" class="text-text-secondary mb-3 text-sm">
          {{ t("settings.incidents.readOnly") }}
        </p>
        <ChangeEventsTab v-if="tab === 'changes'" :key="org" :org="org" :read-only="!admin" />
        <ReviewPolicyTab
          v-else-if="tab === 'policy'"
          :key="org"
          :org="org"
          :read-only="!admin"
          :action-id="actionId"
        />
        <OwnershipTab v-else-if="tab === 'ownership'" :key="org" :org="org" :read-only="!admin" />
        <FieldsTypesTab v-else-if="tab === 'fields'" :key="org" :org="org" :read-only="!admin" />
        <WorkflowsTab v-else-if="tab === 'workflows'" :key="org" :org="org" :read-only="!admin" />
        <ChatStatusTab v-else :key="org" :org="org" :read-only="!admin" :action-id="actionId" />
      </section>
    </OContent>
  </OPageLayout>
</template>

<script setup lang="ts">
import { computed, useId, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import OButton from "@/lib/core/Button/OButton.vue";
import OContent from "@/lib/core/Content/OContent.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import analytics from "@/services/product_analytics";
import { CHANGE_EVENTS_STREAM } from "@/services/incidentsSettings.queries";
import { useI18nTyped } from "@/types/i18n";
import { featureState } from "@/utils/featureGate";
import ChangeEventsTab from "./ChangeEventsTab.vue";
import ChatStatusTab from "./ChatStatusTab.vue";
import FieldsTypesTab from "./FieldsTypesTab.vue";
import OwnershipTab from "./OwnershipTab.vue";
import ReviewPolicyTab from "./ReviewPolicyTab.vue";
import WorkflowsTab from "./WorkflowsTab.vue";

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const org = useOrgId();
const actionId = useId();
const tabs = ["changes", "policy", "ownership", "fields", "workflows", "chat"] as const;
const tab = computed(() => tabs.find((value) => value === route.params.tab) ?? "changes");
const available = computed(
  () =>
    !!org.value &&
    store.state.zoConfig?.incidents_v2_enabled === true &&
    featureState(store.state.zoConfig?.features, "incidents") === "enabled",
);
const admin = computed(
  () => fullConfigLoad.loadedOrg === org.value && store.state.zoConfig?.is_org_admin === true,
);

watch(
  available,
  (enabled) => {
    if (enabled) analytics.track("incident_settings_opened");
    else if (
      store.state.zoConfig?.incidents_v2_enabled === false ||
      featureState(store.state.zoConfig?.features, "incidents") === "hidden"
    ) {
      void router.replace({ name: "general", query: route.query });
    }
  },
  { immediate: true },
);

function selectTab(value: unknown) {
  if (!tabs.some((item) => item === value)) return;
  void router.push({
    name: "incidentsSettings",
    params: { tab: String(value) },
    query: route.query,
  });
}

function openStream() {
  void router.push({
    name: "logs",
    query: { org_identifier: org.value, stream: CHANGE_EVENTS_STREAM, stream_type: "logs" },
  });
}
</script>
