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
  <DataSourceSidebarLayout
    v-model="ingestTabType"
    :tabs="networkingTabs"
    :splitter-width="270"
    searchable
    search-data-test="networking-list-search-input"
  >
    <div class="h-full w-full">
      <div class="bg-card-glass-bg h-full">
        <div class="h-full overflow-auto pt-0.5">
          <router-view :currOrgIdentifier="currOrgIdentifier" :currUserEmail="currentUserEmail">
          </router-view>
        </div>
      </div>
    </div>
  </DataSourceSidebarLayout>
</template>

<script lang="ts">
import DataSourceSidebarLayout from "@/components/ingestion/DataSourceSidebarLayout.vue";
// @ts-ignore
import { defineComponent, ref, onBeforeMount, onUpdated } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import config from "@/aws-exports";
import { getImageURL, verifyOrganizationStatus } from "@/utils/zincutils";
import { resolveTab } from "@/utils/routeTabMaps";

export default defineComponent({
  name: "NetworkingPage",
  components: { DataSourceSidebarLayout },
  props: {
    currOrgIdentifier: {
      type: String,
      default: "",
    },
  },
  setup() {
    const { t } = useI18nTyped();
    const store = useStore();
    const router: any = useRouter();
    const tabs = ref("");
    const currentOrgIdentifier: any = ref(store.state.selectedOrganization.identifier);

    const ingestTabType = ref(
      resolveTab("networking", router.currentRoute.value.name as string, "netflow"),
    );

    onBeforeMount(() => {
      if (router.currentRoute.value.name === "networking") {
        router.push({
          name: "netflow",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        return;
      }
    });

    onUpdated(() => {
      if (router.currentRoute.value.name === "networking") {
        router.push({
          name: "netflow",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        return;
      }
    });

    const networkingTabs = [
      {
        name: "netflow",
        to: {
          name: "netflow",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        },
        icon: "img:" + getImageURL("images/ingestion/netflow.svg"),
        label: raw("Netflow"),
        contentClass: "tab_content",
      },
      {
        name: "snmp",
        to: {
          name: "snmp",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        },
        icon: "img:" + getImageURL("images/ingestion/snmp.svg"),
        label: raw("SNMP"),
        contentClass: "tab_content",
      },
      {
        name: "gnmi",
        to: {
          name: "gnmi",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        },
        icon: "img:" + getImageURL("images/ingestion/gnmi.svg"),
        label: raw("gNMI"),
        contentClass: "tab_content",
      },
      {
        name: "redfish",
        to: {
          name: "redfish",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        },
        icon: "img:" + getImageURL("images/ingestion/redfish.svg"),
        label: raw("Redfish"),
        contentClass: "tab_content",
      },
    ];

    return {
      t,
      store,
      router,
      config,
      currentUserEmail: store.state.userInfo.email,
      currentOrgIdentifier,
      getImageURL,
      verifyOrganizationStatus,
      tabs,
      ingestTabType,
      networkingTabs,
    };
  },
});
</script>
