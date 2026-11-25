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
  <!-- dvh, not vh: mobile browser chrome overlaps a 100vh box. -->
  <main
    class="bg-card-glass-bg grid h-[100vh] w-[100vw] max-md:h-dvh max-md:w-full max-md:overflow-y-auto"
    :class="showBrandPanel ? 'lg:grid-cols-2' : ''"
  >
    <LoginBrandPanel v-if="showBrandPanel" class="max-lg:hidden" />
    <div class="flex min-h-0 items-center justify-center overflow-y-auto p-6 max-md:items-start">
      <div class="w-full max-w-100 max-md:pt-16">
        <div
          class="flex justify-center text-center"
          v-if="
            (config.isEnterprise == 'true' &&
              store.state.zoConfig.hasOwnProperty('custom_logo_text') &&
              store.state.zoConfig.custom_logo_text != '') ||
            (config.isEnterprise == 'true' &&
              store.state.zoConfig.hasOwnProperty('custom_logo_img') &&
              store.state.zoConfig.custom_logo_img != null)
          "
        >
          <span
            v-if="
              store.state.zoConfig.hasOwnProperty('custom_logo_text') &&
              store.state.zoConfig?.custom_logo_text != ''
            "
            class="me-2 w-full cursor-pointer p-0 text-xl font-semibold"
            >{{ store.state.zoConfig.custom_logo_text }}</span
          >
          <span class="flex w-full justify-center">
            <img
              :alt="t('common.customLogoAlt')"
              v-if="
                store.state.zoConfig.hasOwnProperty('custom_logo_img') &&
                store.state.zoConfig?.custom_logo_img != null
              "
              :src="`data:image; base64, ` + store.state.zoConfig?.custom_logo_img"
              style="max-width: 9.375rem; max-height: 1.9375rem"
            />
          </span>
          <a
            v-if="store.state.zoConfig.custom_hide_self_logo == false"
            href="https://openobserve.ai/"
            target="_blank"
            rel="noopener noreferrer"
          >
            <img
              class="appLogo h-auto"
              :style="
                store.state.zoConfig.custom_logo_text != ''
                  ? 'width: 9.375rem;'
                  : 'width: 15.625rem;'
              "
              :src="
                isDark
                  ? getImageURL('images/common/openobserve_latest_dark_2.svg')
                  : getImageURL('images/common/openobserve_latest_light_2.svg')
              "
              :alt="t('login.openObserveLogoAlt')"
            />
          </a>
        </div>
        <div class="mb-4 flex justify-center" :class="{ 'lg:hidden': showBrandPanel }" v-else>
          <a href="https://openobserve.ai/" target="_blank" rel="noopener noreferrer">
            <img
              class="appLogo h-auto"
              :style="
                store.state.zoConfig.custom_logo_text != ''
                  ? 'width: 9.375rem;'
                  : 'width: 15.625rem;'
              "
              :alt="t('login.openObserveLogoAlt')"
              :src="
                isDark
                  ? getImageURL('images/common/openobserve_latest_dark_2.svg')
                  : getImageURL('images/common/openobserve_latest_light_2.svg')
              "
            />
          </a>
        </div>

        <div v-if="autoRedirectDexLogin">
          <p>
            {{ t("login.redirectingToSsoMessage") }}
            <a href="#" @click="loginWithSSo()" class="cursor-pointer underline">{{
              t("login.clickHere")
            }}</a
            >.
          </p>
        </div>

        <SsoCodeCheck
          v-else-if="ssoCodePage"
          :mode="ssoCodePage.mode"
          :hint="ssoCodePage.hint"
          :sign-up="ssoCodePage.signUp"
          @continue="continueAfterCode"
          @back="backToLogin"
        />

        <div v-else>
          <h1 style="font-size: var(--text-xl)" class="w-full pb-3 text-center">
            {{ t("login.login") }}
          </h1>

          <OBanner
            v-if="ssoSignInFailed"
            variant="error"
            icon="error"
            dense
            class="mb-3"
            :content="ssoSignInFailedText"
            data-test="login-sso-error-banner"
          />

          <div v-if="showSSO" class="flex justify-center">
            <OButton
              data-test="sso-login-btn"
              variant="primary"
              size="sm-action"
              style="width: 25rem"
              @click="loginWithSSo()"
            >
              <div class="relative flex w-full items-center justify-center text-center">
                <img
                  class="absolute"
                  style="width: 1.875rem; left: 1rem"
                  :src="getImageURL('images/common/sso.svg')"
                  alt=""
                />
                <span class="text-center"> {{ t("login.loginWithSso") }}</span>
              </div>
            </OButton>
          </div>

          <div v-if="showSSO && showInternalLogin" class="py-3 text-center">
            <OButton
              variant="ghost-primary"
              type="button"
              data-test="login-as-internal-user"
              :aria-expanded="loginAsInternalUser"
              aria-controls="login-internal-form"
              @click="toggleInternalLogin"
            >
              {{ t("login.loginAsInternalUser") }}
            </OButton>
          </div>

          <div
            v-if="!showSSO || (showSSO && loginAsInternalUser && showInternalLogin)"
            id="login-internal-form"
            class="login-inputs"
          >
            <!-- Only retry_after is shown, never the attempt counters or the thresholds behind them. -->
            <OBanner
              v-if="lockoutSecondsLeft > 0"
              variant="error"
              icon="error"
              dense
              class="mb-3"
              :content="
                t('login.lockedOut', { duration: raw(durationFormatter(lockoutSecondsLeft)) })
              "
              data-test="login-lockout-banner"
            />
            <OForm
              :schema="loginSchema"
              :default-values="loginDefaults"
              @submit="onSignIn"
              class="flex flex-col gap-3"
            >
              <OFormInput
                name="name"
                data-cy="login-user-id"
                data-test="login-user-id"
                :label="t('login.userEmail')"
                :placeholder="t('login.email')"
                type="email"
                autocomplete="username"
                required
              />

              <OFormInput
                name="password"
                data-cy="login-password"
                data-test="login-password"
                :label="t('login.password')"
                :placeholder="t('login.password')"
                type="password"
                autocomplete="current-password"
                required
              />

              <p
                v-if="loginError"
                role="alert"
                class="text-input-error-text text-sm"
                data-test="login-error-message"
              >
                {{ loginError }}
              </p>

              <OButton
                data-cy="login-sign-in"
                data-test="login-sign-in"
                variant="primary"
                size="sm-action"
                block
                type="submit"
                :loading="submitting"
                :disabled="lockoutSecondsLeft > 0"
              >
                {{ t("login.login") }}
              </OButton>
            </OForm>
          </div>
        </div>
      </div>
    </div>
  </main>
</template>

<script lang="ts">
import { defineComponent, ref, nextTick, onBeforeMount, onBeforeUnmount, computed } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";

import { raw, useI18nTyped } from "@/types/i18n";
import { durationFormatter } from "@/utils/formatters";
import { usePasswordExpiryWarning } from "@/composables/usePasswordExpiryWarning";
import authService from "@/services/auth";
import organizationsService from "@/services/organizations";
import {
  getBasicAuth,
  b64EncodeStandard,
  useLocalUserInfo,
  useLocalCurrentUser,
  useLocalOrganization,
  getImageURL,
} from "@/utils/zincutils";
import { redirectUser } from "@/utils/common";
import { withDisambiguatedOrgLabels } from "@/utils/organizationLabel";
import { useTheme } from "@/composables/useTheme";
import config from "@/aws-exports";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import { openobserveRum } from "@openobserve/browser-rum";
import { useReo } from "@/services/reodotdev_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { makeLoginSchema, loginDefaults, type LoginForm } from "./Login.schema";
import SsoCodeCheck from "./SsoCodeCheck.vue";
import LoginBrandPanel from "./LoginBrandPanel.vue";
import { rememberAddedSignIn } from "@/utils/ssoLink";

export default defineComponent({
  name: "PageLogin",
  components: { OButton, OBanner, OForm, OFormInput, SsoCodeCheck, LoginBrandPanel },

  setup() {
    const store = useStore();
    const router = useRouter();
    const { isDark } = useTheme();
    const { t } = useI18nTyped();
    const expiryWarning = usePasswordExpiryWarning();

    // A countdown reaching zero is not "unlocked"; it only lets the server answer again.
    const lockoutSecondsLeft = ref(0);
    let lockoutTimer: ReturnType<typeof setInterval> | null = null;
    const startLockoutCountdown = (secs: number) => {
      lockoutSecondsLeft.value = Math.ceil(secs);
      if (lockoutTimer) clearInterval(lockoutTimer);
      lockoutTimer = setInterval(() => {
        lockoutSecondsLeft.value -= 1;
        if (lockoutSecondsLeft.value <= 0 && lockoutTimer) {
          clearInterval(lockoutTimer);
          lockoutTimer = null;
        }
      }, 1000);
    };
    onBeforeUnmount(() => {
      if (lockoutTimer) clearInterval(lockoutTimer);
    });
    const name = ref("");
    const password = ref("");
    const confirmpassword = ref("");
    const email = ref("");
    const selectedOrg = ref({});
    const autoRedirectDexLogin = ref(false);
    let orgOptions = ref([{ label: Number, value: String }]);
    useReo();

    const submitting = ref(false);

    const loginAsInternalUser = ref(false);
    const loginError = ref("");
    // Any failed SSO sign-in lands here; retrying SSO at once would only loop back.
    const ssoError = computed(() => router.currentRoute.value.query.sso_error);
    const queryText = (key: string) => {
      const value = router.currentRoute.value.query[key];
      return typeof value === "string" ? value : "";
    };
    // A refused SSO sign-in gets the code page, or while email is off the ask-your-admin page.
    const ssoCodePage = computed(() => {
      const mode =
        ssoError.value === "check_email" ? "code" : ssoError.value === "ask_admin" ? "admin" : null;
      if (!mode) return null;
      return { mode, hint: queryText("hint"), signUp: queryText("purpose") === "sign_up" } as const;
    });
    const ssoSignInFailed = computed(() => ssoError.value !== undefined && !ssoCodePage.value);
    // The one refusal named here: it states the domain rule and never whether an account exists.
    const ssoSignInFailedText = computed(() =>
      t(
        ssoError.value === "email_domain_not_accepted"
          ? "login.ssoEmailDomainNotAccepted"
          : "login.ssoSignInFailed",
      ),
    );

    const toggleInternalLogin = async () => {
      loginAsInternalUser.value = !loginAsInternalUser.value;
      if (!loginAsInternalUser.value) return;
      await nextTick();
      document.querySelector<HTMLInputElement>('[data-test="login-user-id-field"]')?.focus();
    };

    // Zod schema for the internal-user login form (email + required password).
    // Built via the i18n factory and RETURNED from setup() so `:schema` resolves
    // in the Options-API template (a module-scope import is out of the template's
    // scope, which would silently disable validation).
    const loginSchema = makeLoginSchema(t);

    onBeforeMount(() => {
      if (config.isCloud == "true" && router.currentRoute.value.path != "/cb" && !ssoError.value) {
        autoRedirectDexLogin.value = true;
        loginWithSSo();
      }

      if (router.currentRoute.value.query.login_as_internal_user === "true") {
        loginAsInternalUser.value = true;
      }
    });

    const showSSO = computed(() => {
      return store.state.zoConfig.sso_enabled && config.isEnterprise === "true";
    });

    const showInternalLogin = computed(() => {
      return store.state.zoConfig.native_login_enabled;
    });

    // Dex opens on its Create account tab when the request carries screen_hint=signup.
    const withSignupHint = (url: string): string => {
      if (router.currentRoute.value.query.mode !== "signup") return url;
      try {
        const target = new URL(url, window.location.origin);
        if (target.searchParams.has("screen_hint")) return url;
        // Appending to the raw search keeps the existing params byte-for-byte; re-serialising would re-encode them.
        target.search = target.search
          ? `${target.search}&screen_hint=signup`
          : "?screen_hint=signup";
        return target.toString();
      } catch {
        return url;
      }
    };

    // Dex skips its option list for a sign-in that names its connector.
    const withConnector = (url: string, connector?: string): string => {
      if (!connector) return url;
      try {
        const target = new URL(url, window.location.origin);
        target.searchParams.set("connector_id", connector);
        return target.toString();
      } catch {
        return url;
      }
    };

    const loginWithSSo = async (connector?: string) => {
      // index.html already asked for dex_login; a second request would overwrite the login-state cookie it set.
      const fastPath = (window as any).__o2SsoFastPath;
      delete (window as any).__o2SsoFastPath;
      if (!connector && (await fastPath)) return;
      try {
        const res = await authService.get_dex_login();
        if (res) window.location.href = withConnector(withSignupHint(res), connector);
      } catch (error: any) {
        // The browser aborts this request when the user leaves the page before it returns.
        if (error?.code === "ECONNABORTED") return;
        // Offline or blocked before any response; nothing for us to fix.
        if (error?.code === "ERR_NETWORK") return;
        console.error("Error during redirection:", error);
      }
    };

    const continueAfterCode = () => {
      if (ssoCodePage.value && !ssoCodePage.value.signUp) rememberAddedSignIn();
      void loginWithSSo(queryText("connector") || undefined);
    };

    const backToLogin = () => {
      void router.replace({ path: router.currentRoute.value.path, query: {} });
    };

    // Called by OForm's @submit with the schema-validated values. Still accepts
    // no argument (falls back to the name/password refs) so it can be invoked
    // directly — the empty-field guard below stays as defense in depth even
    // though the schema now blocks empty/invalid submits before we get here.
    const onSignIn = (values?: LoginForm) => {
      const nameValue = values?.name ?? name.value;
      const passwordValue = values?.password ?? password.value;
      if (nameValue == "" || passwordValue == "") {
        toast({
          variant: "warning",
          message: t("toastMessages.login.pleaseInputValidUsernameOrPassword"),
        });
      } else {
        submitting.value = true;
        loginError.value = "";
        try {
          //authorize user using username and password
          authService
            .sign_in_user({
              name: nameValue,
              password: passwordValue,
            })
            .then(async (res: any) => {
              //if user is authorized, get user info
              if (res.data.status == true) {
                // Absent when there is nothing to warn about; clearing covers a previous user of this tab.
                expiryWarning.dismiss();
                expiryWarning.remember(res.data.password_rotation_warning);
                //get user info from backend and extract auth token and set it into localstorage
                getBasicAuth(name.value, password.value);
                const userInfo = {
                  given_name: nameValue,
                  auth_time: Math.floor(Date.now() / 1000),
                  name: nameValue,
                  exp: Math.floor((new Date().getTime() + 1000 * 60 * 60 * 24 * 30) / 1000),
                  family_name: "",
                  email: nameValue,
                  role: res.data.role,
                };
                const encodedUserInfo: any = b64EncodeStandard(JSON.stringify(userInfo));
                //set user info into localstorage & store
                useLocalUserInfo(encodedUserInfo);
                store.dispatch("setUserInfo", userInfo);

                useLocalCurrentUser(JSON.stringify(userInfo));
                store.dispatch("setCurrentUser", userInfo);

                if (store.state.zoConfig?.rum?.enabled) {
                  // Set user information first
                  openobserveRum.setUser({
                    id: userInfo.email,
                    name: userInfo.given_name + " " + userInfo.family_name,
                    email: userInfo.email,
                  });
                  // Now start session replay recording after user is identified
                  openobserveRum.startSessionReplayRecording({ force: true });
                }

                //check for redirect URI and redirect user to that page
                const redirectURI = window.sessionStorage.getItem("redirectURI");
                window.sessionStorage.removeItem("redirectURI");

                //check organization information stored in localstorage along with email
                //if email is different, remove organization information from localstorage
                const localOrg: any = useLocalOrganization();
                let tempDefaultOrg = {};
                let localOrgFlag = false;
                if (
                  Object.keys(localOrg.value).length > 0 &&
                  localOrg.value != null &&
                  localOrg.value.user_email !== userInfo.email
                ) {
                  localOrg.value = null;
                  useLocalOrganization("");
                }

                //if organization information is not available in localstorage, get all organizations from backend
                //and set first organization as selected organization
                if (localOrg.value) {
                  selectedOrg.value = localOrg.value;
                  useLocalOrganization(selectedOrg.value);
                  store.dispatch("setSelectedOrganization", selectedOrg.value);
                } else {
                  await organizationsService
                    .os_list(0, 100000, "id", false, "", "default")
                    .then((res: any) => {
                      const labeledOrgs = withDisambiguatedOrgLabels(res.data.data);
                      orgOptions.value = labeledOrgs.map(
                        (data: {
                          id: any;
                          name: any;
                          type: any;
                          identifier: any;
                          UserObj: any;
                          ingest_threshold: any;
                          search_threshold: any;
                          CustomerBillingObj: any;
                          status: any;
                          label: string;
                        }) => {
                          // `label` is the real name here; the disambiguated string is applied only to the dropdown copy returned below.
                          let optiondata: any = {
                            label: data.name,
                            id: data.id,
                            identifier: data.identifier,
                            user_email: store.state.userInfo.email,
                            ingest_threshold: data.ingest_threshold,
                            search_threshold: data.search_threshold,
                            subscription_type: Object.prototype.hasOwnProperty.call(
                              data,
                              "CustomerBillingObj",
                            )
                              ? data.CustomerBillingObj.subscription_type
                              : "",
                            status: data.status,
                            note: Object.prototype.hasOwnProperty.call(data, "CustomerBillingObj")
                              ? data.CustomerBillingObj.note
                              : "",
                          };

                          if (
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

                      if (localOrgFlag == false) {
                        selectedOrg.value = tempDefaultOrg;
                        useLocalOrganization(tempDefaultOrg);
                        store.dispatch("setSelectedOrganization", tempDefaultOrg);
                      }
                    });
                }
                redirectUser(redirectURI);
              } else {
                //if user is not authorized, show error message and reset form.
                submitting.value = false;
                toast({
                  variant: "error",
                  message: res.data.message,
                });
              }
            })
            .catch((error: any) => {
              submitting.value = false;
              const retryAfter = error?.response?.data?.lockout_retry_after_secs;
              if (retryAfter > 0) {
                startLockoutCountdown(retryAfter);
                return;
              }
              loginError.value = t("toastMessages.login.invalidUsernameOrPassword");
            });
        } catch (e) {
          submitting.value = false;
          toast({
            variant: "warning",
            message: t("toastMessages.login.pleaseFillAllTheFieldsAnd"),
          });
        }
      }
    };

    // A white-labelled install shows its own logo, so the OpenObserve pitch stays off its login.
    const showBrandPanel = computed(() => {
      const zo = store.state.zoConfig ?? {};
      const customBranding =
        config.isEnterprise == "true" && (!!zo.custom_logo_text || zo.custom_logo_img != null);
      return !customBranding;
    });

    return {
      t,
      raw,
      showBrandPanel,
      durationFormatter,
      lockoutSecondsLeft,
      name,
      password,
      confirmpassword,
      email,
      submitting,
      onSignIn,
      loginSchema,
      loginDefaults,
      tab: ref("signin"),
      innerTab: ref("signup"),
      store,
      getImageURL,
      loginAsInternalUser,
      loginError,
      ssoSignInFailed,
      ssoSignInFailedText,
      ssoCodePage,
      continueAfterCode,
      backToLogin,
      toggleInternalLogin,
      showSSO,
      showInternalLogin,
      loginWithSSo,
      withSignupHint,
      config,
      autoRedirectDexLogin,
      isDark,
    };
  },
  methods: {
    selected(item: any) {
      toast({
        message: this.t("toastMessages.login.selectedSuggestion", { suggestion: item.label }),
      });
    },
  },
});
</script>
