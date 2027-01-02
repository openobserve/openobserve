import { ref, Ref } from "vue";
import { useStore } from "vuex";

import {
  getUserInfo,
  getImageURL,
  useLocalOrganization,
  invalidateLoginData,
} from "@/utils/zincutils";
import { expireSession } from "@/utils/sessionServices";
import organizationService from "@/services/organizations";
import { takeStartOrgList } from "@/layouts/startReads";
import userService from "@/services/users";
import { withDisambiguatedOrgLabels } from "@/utils/organizationLabel";
import { assistantSignOut } from "@/utils/assistant/assistantSignOut";

const MainLayoutCloudMixin = {
  setup() {
    const store = useStore();
    const orgOptions = ref([{ label: Number, value: String }]);
    const selectedOrg: Ref<string> = ref("");

    /**
     * Add function & organization menu in left navigation
     * @param linksList
     * @returns linksList.value
     */
    const leftNavigationLinks = (linksList: any, t: any) => {
      if (!linksList.value.some((link: any) => link.name === "pipeline")) {
        const dashboardIndex = linksList.value.findIndex((link: any) => link.name === "dashboards");
        const insertAt = dashboardIndex === -1 ? linksList.value.length : dashboardIndex;
        linksList.value.splice(insertAt, 0, {
          title: t("menu.pipeline"),
          icon: "graph-2",
          link: "/pipeline",
          name: "pipeline",
        });
      }

      const billingsExists = linksList.value.some((link: any) => link.name === "billings");
      if (
        !billingsExists &&
        !store.state.zoConfig?.custom_hide_menus?.split(",")?.includes("billings")
      ) {
        const settingsIndex = linksList.value.findIndex((link: any) => link.name === "settings");
        const insertAt = settingsIndex === -1 ? linksList.value.length : settingsIndex;
        linksList.value.splice(insertAt, 0, {
          title: t("menu.billings"),
          icon: "payments",
          link: "/billings",
          name: "billings",
        });
      }

      return linksList.value;
    };

    /**
     * Get default organization
     */
    const getDefaultOrganization = async (store: any) => {
      await (
        takeStartOrgList(store.state.userInfo?.email) ??
        organizationService.list(0, 100000, "id", false, "")
      )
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
        .catch((error) => {
          if (error.status === 403) signout();
        });
    };

    /**
     * Get refresh token
     */
    const getRefreshToken = () => {
      userService
        .getRefreshToken()
        .then((res) => {
          const sessionUserInfo: any = getUserInfo("#id_token=" + res.data.data.id_token);

          const userInfo = sessionUserInfo !== null ? sessionUserInfo : null;
          if (userInfo !== null) {
            store.dispatch("login", {
              loginState: true,
              userInfo: userInfo,
            });

            store.dispatch("setUserInfo", userInfo);
          }
        })
        .catch((e) => {
          console.log("Error while fetching refresh token:", e);
        });
    };

    // The server refused this user's organizations: the session ends as an expired one does, with no leave dialog offering a Save that cannot work.
    const signout = async () => {
      // A 403 forces this sign-out, so the assistant asks nothing but still cancels and purges.
      await assistantSignOut({ forced: true });
      // In every build, since expireSession leaves the backend auth cookie in place.
      invalidateLoginData();
      expireSession(store);
    };

    return {
      store,
      orgOptions,
      getImageURL,
      leftNavigationLinks,
      getRefreshToken,
      getDefaultOrganization,
    };
  },
};

export default MainLayoutCloudMixin;
