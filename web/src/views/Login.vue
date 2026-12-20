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
  <Login v-if="user.email == '' && !showInvitations && !isDexCallback" />
  <div
    v-else-if="isDexCallback && !showInvitations"
    data-test="dex-callback-loading"
    class="bg-card-glass-bg flex h-[100vh] w-[100vw] flex-col items-center justify-center gap-4 max-md:h-dvh max-md:w-full"
  >
    <OSpinner size="lg" />
    <div class="text-text-secondary text-base">
      {{ t("login.signingIn") }}
    </div>
  </div>
  <div v-if="showInvitations && config.isCloud == 'true'">
    <div class="relative-position flex px-3 pt-2">
      <a href="https://openobserve.ai/" target="_blank" rel="noopener noreferrer">
        <img
          class="h-10 max-h-10 w-auto max-w-50 cursor-pointer"
          loading="lazy"
          :alt="t('login.openObserveLogoAlt')"
          :src="
            isDark
              ? getImageURL('images/common/openobserve_latest_dark_2.svg')
              : getImageURL('images/common/openobserve_latest_light_2.svg')
          "
        />
      </a>
    </div>
    <InvitationList
      v-if="showInvitations"
      :user-email="user.email"
      @invitations-processed="handleInvitationsProcessed"
    />
  </div>
</template>

<script lang="ts">
import { configQuery, isFullConfigLoaded } from "@/services/config.queries";
import { queryClient } from "@/composables/query/queryClient";
import { defineAsyncComponent, defineComponent, onBeforeMount, ref } from "vue";
import { useRouter } from "vue-router";
import Login from "@/components/login/Login.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import config from "@/aws-exports";
import { useStore } from "vuex";
import { useTheme } from "@/composables/useTheme";
import {
  getUserInfo,
  getDecodedUserInfo,
  checkCallBackValues,
  useLocalCurrentUser,
  useLocalOrganization,
  invalidateLoginData,
  getImageURL,
} from "@/utils/zincutils";
import usersService from "@/services/users";
import organizationsService from "@/services/organizations";
import { useReo } from "@/services/reodotdev_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useI18nTyped } from "@/types/i18n";
import { expireSession } from "@/utils/sessionServices";
import { isSameOriginRedirect } from "@/utils/safeUrl";
import { withDisambiguatedOrgLabels } from "@/utils/organizationLabel";
import { capturePrefill } from "@/components/login/firstSourceOptions";
import { takeAddedSignIn } from "@/utils/ssoLink";

export default defineComponent({
  name: "LoginPage",
  components: {
    Login,
    // Shown only after sign-in with pending invitations, so the table stack stays out of the entry.
    InvitationList: defineAsyncComponent(() => import("@/components/iam/users/InvitationList.vue")),
    OSpinner,
  },
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    const { isDark } = useTheme();
    let orgOptions = ref([{ label: Number, value: String }]);
    const selectedOrg = ref({});
    const router: any = useRouter();
    const showInvitations = ref(false);
    const { identify } = useReo();
    const invitedOrg = ref<{ identifier: string; name: string }>({
      identifier: "",
      name: "",
    });

    // The SSO round trip drops the signup link's query and referrer, so keep them for the onboarding pick.
    const pendingUtmContent = (): string | null => {
      try {
        const uri = window.sessionStorage.getItem("redirectURI");
        return uri ? new URL(uri, window.location.origin).searchParams.get("utm_content") : null;
      } catch {
        return null;
      }
    };
    capturePrefill(
      router?.currentRoute.value.query?.utm_content ?? pendingUtmContent(),
      document.referrer,
    );

    onBeforeMount(async () => {
      if (!router?.currentRoute.value.hash) {
        await queryClient
          .fetchQuery(configQuery())
          .then(async (data: any) => {
            // Never replace an already-loaded full config with the bootstrap
            // subset (e.g. a logged-in user navigating to /login).
            if (!isFullConfigLoaded(store.state.zoConfig)) {
              store.commit("setConfig", data);
            }
          })
          .catch((err) => {
            console.error("Error while fetching config:", err);
          });
      }
    });

    /**
     * Get all organizations for the user
     * check local storage for the default organization if user email is not same as local storage user email reset the local storage
     * there is no organization in localstorage, check for default organization of that user by using user email and set the default organization
     * if there is only one organization set that as default organization
     * redirect user to the page where user was redirected from
     */
    const getDefaultOrganization = () => {
      organizationsService
        .list(0, 100000, "id", false, "")
        .then(async (res: any) => {
          const localOrg: any = useLocalOrganization();
          let tempDefaultOrg = {};
          let localOrgFlag = false;
          if (localOrg.value != null && localOrg.value.user_email !== store.state.userInfo.email) {
            localOrg.value = null;
            useLocalOrganization("");
          }

          store.dispatch("setOrganizations", res.data.data);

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
              let optiondata: any = {
                label: data.name,
                id: data.id,
                identifier: data.identifier,
                user_email: store.state.userInfo.email,
              };

              if (
                invitedOrg.value?.identifier &&
                invitedOrg.value?.identifier === data.identifier
              ) {
                selectedOrg.value = optiondata;
                useLocalOrganization(optiondata);
                store.dispatch("setSelectedOrganization", optiondata);
              } else if (
                (Object.keys(selectedOrg.value).length == 0 &&
                  (data.type == "default" || data.id == "1") &&
                  store.state.userInfo.email == data.UserObj.email) ||
                res.data.data.length == 1
              ) {
                localOrgFlag = true;
                selectedOrg.value = localOrg.value ? localOrg.value : optiondata;
                useLocalOrganization(selectedOrg.value);
                store.dispatch("setSelectedOrganization", selectedOrg.value);
              }

              if (data.type == "default") {
                tempDefaultOrg = optiondata;
              }

              return { ...optiondata, label: data.label };
            },
          );

          if (localOrgFlag == false && !invitedOrg.value?.identifier) {
            selectedOrg.value = tempDefaultOrg;
            useLocalOrganization(tempDefaultOrg);
            store.dispatch("setSelectedOrganization", tempDefaultOrg);
          }
          //here check if the config.Iscloud is true and the redirectURI is there any new_user_login == true
          // skip the onboarding prompt for invited users, who get new_user_login == true too on their first login
          if (
            config.isCloud == "true" &&
            checkCallBackValues(router.currentRoute.value.hash, "new_user_login") == "true" &&
            checkCallBackValues(router.currentRoute.value.hash, "pending_invites") != "true"
          ) {
            // Holds the new user's email, so another sign-in on this browser never reads it as theirs.
            localStorage.setItem("isFirstTimeLogin", store.state.userInfo.email);
          }
          //this will identify the user for reo.dev
          identify({
            username: store.state.userInfo.email,
            type: "email",
          });
          // Show pending invitations screen if user has no orgs and has pending invites
          if (config.isCloud == "true" && !res.data.data?.length) {
            try {
              const invitations = await usersService.getPendingInvites();
              if (invitations.data?.data?.length) {
                showInvitations.value = true;
                return;
              }
            } catch {
              // ignore, proceed to redirect
            }
          }
          setTimeout(() => {
            redirectUser();
          }, 800);
        })
        .catch((e: any) => {
          console.log("Error while fetching organizations", e);
          if (e.response?.status === 403) {
            signout();
          }
        });
    };

    // The server refused this user's organizations, so the session ends as an expired one does: the drafts stay for the next login.
    const signout = () => {
      if (config?.isEnterprise == "true" || config?.isCloud == "true") {
        invalidateLoginData();
      }
      // A reload here could re-run the login callback, so this goes to the login page instead.
      expireSession(store, { toLogin: true });
    };

    /**
     * Helper to get cookie value by name
     */
    const getCookie = (name: string): string | null => {
      const match = document.cookie.match(new RegExp("(^| )" + name + "=([^;]+)"));
      return match ? decodeURIComponent(match[2]) : null;
    };

    /**
     * Redirect user to the page where user was redirected from
     * @param redirectURI
     */
    const redirectUser = () => {
      // Check for AWS Marketplace token (set by backend as cookie) - redirect to setup if present
      const awsMarketplaceToken = getCookie("aws_marketplace_token");
      if (awsMarketplaceToken) {
        router.push({ path: "/marketplace/aws/setup" });
        return;
      }
      // Check for Azure Marketplace token - redirect to setup if present
      const azureMarketplaceToken = window.sessionStorage.getItem("azure_marketplace_token");
      if (azureMarketplaceToken) {
        router.push({ path: "/marketplace/azure/register" });
        return;
      }

      const redirectURI = window.sessionStorage.getItem("redirectURI");
      window.sessionStorage.removeItem("redirectURI");
      // Same-origin only: `redirectURI` originates from the `?short_url=`
      // query param, so an off-origin value here is a post-auth open redirect
      // (see utils/common.ts redirectUser for the twin of this check).
      if (redirectURI != null && redirectURI != "" && isSameOriginRedirect(redirectURI)) {
        if (redirectURI.startsWith("/")) {
          router.push({ path: redirectURI });
        } else {
          window.location.href = redirectURI;
        }
      } else {
        router.push({ path: "/" });
      }
    };

    const handleInvitationsProcessed = (data: any) => {
      showInvitations.value = false;
      if (data.accepted) {
        // User accepted an invitation, set the organization and follow normal flow
        invitedOrg.value = data.organization;
        getDefaultOrganization();
      } else {
        // User rejected all invitations, proceed with normal flow
        getDefaultOrganization();
      }
    };

    return {
      store,
      t,
      isDark,
      config,
      router,
      redirectUser,
      getDefaultOrganization,
      showInvitations,
      handleInvitationsProcessed,
      getImageURL,
      signout,
    };
  },
  data() {
    return {
      // True while we're on the Dex (OIDC) redirect-back callback and still
      // resolving the token in the URL hash. Shows a spinner instead of the
      // login form so it doesn't flash before the user lands in the app.
      isDexCallback: !!this.$route.hash,
      user: {
        email: "",
        cognito_sub: "",
        first_name: "",
        last_name: "",
        sub_key: "",
      },
      userInfo: {
        email: "",
      },
    };
  },
  created() {
    /**
     * Get the user info from the url hash
     * if user info is not null and user email is not null
     * set the user info to the user object
     * check the local storage for the user info
     * if user info is not null and user info has property pgdata
     * set the user info to the vuex store
     * else call the verify and create user method as user is not registered
     */

    if (this.$route.hash) {
      queryClient
        .fetchQuery(configQuery())
        .then(async (data: any) => {
          // "setZoConfig" never existed as a mutation, so this fetch stored
          // nothing; commit through the real mutation, with the same
          // don't-clobber-the-full-config guard as everywhere else.
          if (!isFullConfigLoaded(this.store.state.zoConfig)) {
            this.store.commit("setConfig", data);
          }
          const token = getUserInfo(this.$route.hash);

          if (token !== null && token.email != null) {
            this.user.email = token.email;
            this.user.cognito_sub = token.sub;
            this.user.first_name = token.given_name ? token.given_name : "";
            this.user.last_name = token.family_name ? token.family_name : "";
          }
          const sessionUserInfo = getDecodedUserInfo();
          this.userInfo = sessionUserInfo !== null ? JSON.parse(sessionUserInfo as string) : null;

          if (
            (this.userInfo !== null &&
              Object.prototype.hasOwnProperty.call(this.userInfo, "pgdata")) ||
            config.isEnterprise === "true"
          ) {
            this.store.dispatch("login", {
              loginState: true,
              userInfo: this.userInfo,
            });
            if (takeAddedSignIn()) {
              toast({ variant: "success", message: this.t("login.ssoCode.signedInAdded") });
            }
            this.getDefaultOrganization();
            // this.redirectUser();
          } else {
            this.VerifyAndCreateUser();
          }
        })
        .catch((err) => {
          console.error("Error while fetching config:", err);
          // Fall back to the login form instead of stranding the user on
          // the spinner with no way to proceed.
          this.isDexCallback = false;
        });
    }
  },
  methods: {
    /**
     * Verify the user by using user email
     * if user id is 0 then call the add new user method
     * else set the user info to the vuex store
     * get the default organization for the user
     */
    VerifyAndCreateUser() {
      usersService
        .verifyUser(this.userInfo.email as string)
        .then((res) => {
          useLocalCurrentUser(res.data.data);
          this.store.dispatch("setCurrentUser", res.data.data);

          if (res.data.data.id == 0) {
            const dismiss = toast({
              variant: "loading",
              message: this.t("toastMessages.views.pleaseWaitWhileCreatingNewUser"),
              timeout: 0,
            });

            usersService.addNewUser(this.user).then((_res) => {
              this.store.dispatch("login", {
                loginState: true,
                userInfo: this.userInfo,
              });
              dismiss();

              this.getDefaultOrganization();
              // this.redirectUser();
            });
          } else {
            this.store.dispatch("login", {
              loginState: true,
              userInfo: this.userInfo,
            });

            this.getDefaultOrganization();
            // this.redirectUser();
          }
        })
        .catch((error) => {
          toast({
            variant: "loading",
            message: this.t("toastMessages.views.errorWhileVerifyingUser"),
            timeout: 0,
          });
          if (error.status === 403) this.signout();
        });
    },
  },
});
</script>
