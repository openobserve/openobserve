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
    :tabs="devopsTabs"
    :splitter-width="270"
    searchable
    search-data-test="devops-list-search-input"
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
  name: "DevOpsPage",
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
      resolveTab("devops", router.currentRoute.value.name as string, "jenkins"),
    );

    onBeforeMount(() => {
      if (router.currentRoute.value.name === "devops") {
        router.push({
          name: "jenkins",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        return;
      }
    });

    onUpdated(() => {
      if (router.currentRoute.value.name === "devops") {
        router.push({
          name: "jenkins",
          query: {
            org_identifier: store.state.selectedOrganization.identifier,
          },
        });
        return;
      }
    });

    const devopsTab = (name: string, image: string, label: string) => ({
      name,
      to: {
        name,
        query: {
          org_identifier: store.state.selectedOrganization.identifier,
        },
      },
      icon: "img:" + getImageURL(`images/ingestion/${image}`),
      label: raw(label),
      contentClass: "tab_content",
    });

    const devopsTabs = [
      devopsTab("jenkins", "jenkins.svg", "Jenkins"),
      devopsTab("github-actions", "github.svg", "GitHub"),
      devopsTab("gitlab", "gitlab.svg", "GitLab CI"),
      devopsTab("circleci", "circleci.svg", "CircleCI"),
      devopsTab("buildkite", "buildkite.svg", "Buildkite"),
      devopsTab("azure-devops", "azure-devops.svg", "Azure DevOps"),
      devopsTab("argocd", "argo.svg", "Argo CD"),
      devopsTab("argo-rollouts", "argo.svg", "Argo Rollouts"),
      devopsTab("argo-workflows", "argo.svg", "Argo Workflows"),
      devopsTab("fluxcd", "flux.svg", "Flux CD"),
      devopsTab("tekton", "tekton.svg", "Tekton"),
      devopsTab("ansible", "ansible.svg", "Ansible"),
      devopsTab("terraform", "terraform.svg", "Terraform"),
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
      devopsTabs,
    };
  },
});
</script>
