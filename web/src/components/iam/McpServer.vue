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

<!--
  Canonical home for the inbound MCP server (served by every edition). Lives in IAM
  because MCP is credentialed programmatic access to the org — the recommended
  credential is a service account, which sits one card over. Renders the shared
  McpServerCard (copy/paste client configs) under the standard IAM page header.
-->
<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import config from "@/aws-exports";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import McpServerCard from "@/components/ingestion/ai/McpServerCard.vue";
import McpConnectedApps from "./McpConnectedApps.vue";
import McpPolicy from "./McpPolicy.vue";
import useIngestion from "@/composables/useIngestion";
import { selectedOrgName } from "@/utils/mcpOAuth";
import type { CardSubstitutions } from "@/components/ingestion/ai/content/renderMarkdown";

type Tab = "setup" | "connected" | "policy";

const TABS: readonly Tab[] = ["setup", "connected", "policy"];

const { t } = useI18nTyped();
const store = useStore();
const route = useRoute();
const router = useRouter();
const { endpoint } = useIngestion();

const docUrl = "https://openobserve.ai/docs/integration/ai/mcp/";

// McpServerCard mints its own service-account credential, so `token` is unused here
const subs = computed<CardSubstitutions>(() => ({
  url: store.state.zoConfig?.web_url || endpoint.value?.url || "",
  org: store.state.selectedOrganization?.identifier ?? "",
  token: "",
}));

// The MCP OAuth server, its connections and policy exist only in enterprise and cloud builds.
const oauthTabs = config.isEnterprise === "true" || config.isCloud === "true";
const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const orgName = computed<string>(() => selectedOrgName(t, store.state));
const timezone = computed<string | undefined>(() => store.state.timezone || undefined);

const tab = computed<Tab>({
  get: () => {
    const wanted = route.query.tab;
    return oauthTabs && TABS.includes(wanted as Tab) ? (wanted as Tab) : "setup";
  },
  set: (next) => {
    void router.replace({ query: { ...route.query, tab: next === "setup" ? undefined : next } });
  },
});
</script>

<template>
  <OPageLayout
    data-test="iam-mcp-server"
    :title="t('iam.mcpServerHeader')"
    icon="mcp"
    :subtitle="
      t('assistant.mcp.headerSubtitle', {
        claude: raw('Claude'),
        cursor: raw('Cursor'),
        vscode: raw('VS Code'),
      })
    "
    :tabs-below="oauthTabs"
    scroll
    pad-y
  >
    <template v-if="oauthTabs" #header-tabs>
      <OTabs
        :model-value="tab"
        align="left"
        class="flex-1"
        data-test="mcp-server-tabs"
        @update:model-value="(next) => (tab = next as Tab)"
      >
        <OTab name="setup" :label="t('mcpOAuth.admin.tabSetup')" data-test="mcp-server-tab-setup" />
        <OTab
          name="connected"
          :label="t('mcpOAuth.admin.tabConnected')"
          data-test="mcp-server-tab-connected"
        />
        <OTab
          name="policy"
          :label="t('mcpOAuth.admin.tabPolicy')"
          data-test="mcp-server-tab-policy"
        />
      </OTabs>
    </template>
    <McpConnectedApps
      v-if="tab === 'connected'"
      :org="org"
      :org-name="orgName"
      :timezone="timezone"
    />
    <McpPolicy v-else-if="tab === 'policy'" :org="org" :org-name="orgName" />
    <McpServerCard v-else :subs="subs" :doc-url="docUrl" />
  </OPageLayout>
</template>
