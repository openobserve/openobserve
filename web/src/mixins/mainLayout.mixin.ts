import { onActivated, onMounted, ref, Ref } from "vue";
import { useStore } from "vuex";
import organizationService from "@/services/organizations";
import { useLocalOrganization } from "@/utils/zincutils";
import { withDisambiguatedOrgLabels } from "@/utils/organizationLabel";

const MainLayoutOpenSourceMixin = {
  setup() {
    const store: any = useStore();
    const orgOptions: any = ref([{ label: Number, value: String }]);
    const selectedOrg: Ref<string> = ref("");

    /**
     * Add function menu in left navigation
     * @param linksList
     * @returns linksList.value
     */
    const leftNavigationLinks = (linksList: any, t: any) => {
      if (linksList.value.some((link: any) => link.name === "pipeline")) {
        return linksList.value;
      }
      const dashboardIndex = linksList.value.findIndex((link: any) => link.name === "dashboards");
      const insertAt = dashboardIndex === -1 ? linksList.value.length : dashboardIndex;
      linksList.value.splice(insertAt, 0, {
        title: t("menu.pipeline"),
        icon: "graph-2",
        link: "/pipeline",
        name: "pipeline",
      });

      return linksList.value;
    };

    /**
     * Get default organization
     */
    let inFlightOrgList: Promise<void> | null = null;

    const getDefaultOrganization = async () => {
      if (inFlightOrgList) return inFlightOrgList;
      inFlightOrgList = organizationService
        .os_list(0, 100000, "id", false, "", "default")
        .then((res: any) => {
          store.dispatch("setOrganizations", res.data.data);
          const localOrg: any = useLocalOrganization();
          const labeledOrgs = withDisambiguatedOrgLabels(res.data.data);
          orgOptions.value = labeledOrgs.map(
            (data: {
              id: any;
              name: any;
              type: any;
              identifier: any;
              UserObj: any;
              label: string;
            }) => {
              // `label` is the real name here; the disambiguated string is applied only to the dropdown copy returned below.
              const optiondata: any = {
                label: data.name,
                id: data.id,
                identifier: data.identifier,
                user_email: store.state.userInfo.email,
              };

              if (
                (Object.keys(selectedOrg.value).length == 0 &&
                  (data.type == "default" || data.id == "1") &&
                  store.state.userInfo.email == data.UserObj.email) ||
                res.data.data.length == 1
              ) {
                selectedOrg.value =
                  localOrg.value && Object.keys(localOrg.value).length > 0
                    ? localOrg.value
                    : optiondata;
                useLocalOrganization(selectedOrg.value);
                store.dispatch("setSelectedOrganization", selectedOrg.value);
              }
              return { ...optiondata, label: data.label };
            },
          );
        })
        .finally(() => {
          inFlightOrgList = null;
        });
      return inFlightOrgList;
    };

    onActivated(() => {
      getDefaultOrganization();
    });

    onMounted(() => {
      getDefaultOrganization();
    });

    return {
      leftNavigationLinks,
      getDefaultOrganization,
    };
  },
};

export default MainLayoutOpenSourceMixin;
