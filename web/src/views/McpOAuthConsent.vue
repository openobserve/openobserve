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

<script setup lang="ts">
import { nextTick, onMounted, ref } from "vue";
import { useRoute } from "vue-router";
import { useStore } from "vuex";
import McpOAuthConsentCard from "@/components/mcpOAuth/McpOAuthConsentCard.vue";
import McpOAuthContinueCard from "@/components/mcpOAuth/McpOAuthContinueCard.vue";
import McpOAuthOrgPicker from "@/components/mcpOAuth/McpOAuthOrgPicker.vue";
import McpOAuthStateCard from "@/components/mcpOAuth/McpOAuthStateCard.vue";
import SignInLayout from "@/components/login/SignInLayout.vue";
import { refreshSession } from "@/services/http";
import mcpOAuth, { oauthBase } from "@/services/mcp_oauth";
import userService from "@/services/users";
import { useI18nTyped } from "@/types/i18n";
import type { McpAccess, McpConsentView } from "@/types/mcpOAuth";
import { endSignedInSession } from "@/utils/drafts/signOutFlow";
import { getPath } from "@/utils/queryUtils";
import { expireSession } from "@/utils/sessionServices";
import {
  failureText,
  isFramed,
  mcpOAuthFailure,
  requestBody,
  unreachableFailure,
  type McpOAuthFailure,
} from "@/utils/mcpOAuth";

type Screen =
  | { kind: "loading" }
  | { kind: "framed" }
  | { kind: "picker"; view: McpConsentView }
  | { kind: "full"; view: McpConsentView }
  | { kind: "continue"; view: McpConsentView }
  | { kind: "failed"; failure: McpOAuthFailure; org?: string };

type Busy = "allow" | "cancel" | "switch" | null;

// The consent URL that last sent the person to login; a second 401 for it is shown, not looped.
const RELOGIN_KEY = "o2_mcp_oauth_relogin";

const route = useRoute();
const store = useStore();
const { t } = useI18nTyped();

const screen = ref<Screen>({ kind: "loading" });
const busy = ref<Busy>(null);
const remote = ref(false);
const access = ref<McpAccess>("role");
// A continue request keeps the grant's access, so changing it needs a full screen the server signs.
const full = ref(false);
const form = ref<HTMLFormElement | null>(null);
const req = ref("");
const decision = ref<"allow" | "cancel">("cancel");
const action = `${oauthBase()}/oauth/consent`;

const fail = (failure: McpOAuthFailure, org?: string): void => {
  busy.value = null;
  screen.value = { kind: "failed", failure, org };
};

const backToLogin = (): void => {
  const here = window.location.href;
  if (localStorage.getItem(RELOGIN_KEY) === here) {
    localStorage.removeItem(RELOGIN_KEY);
    fail(mcpOAuthFailure("session"));
    return;
  }
  localStorage.setItem(RELOGIN_KEY, here);
  // The reload lands on the guard, which saves this URL and returns here after login.
  expireSession(store);
};

/** One `/oauth/requests` read; `null` when it failed and the failure is already on screen. */
const read = async (org?: string, refreshed = false): Promise<McpConsentView | null> => {
  try {
    const body = requestBody(route.query, org);
    if (full.value) body.mode = "full";
    const { data } = await mcpOAuth.readRequest(body);
    localStorage.removeItem(RELOGIN_KEY);
    return data;
  } catch (error: any) {
    const status: number | undefined = error?.response?.status;
    if (status === 401 && !refreshed && (await refreshSession()) === "refreshed") {
      return read(org, true);
    }
    if (status === 401) backToLogin();
    else if (!status) fail(unreachableFailure(), org);
    else {
      const body = error.response.data;
      fail(mcpOAuthFailure(body?.error, body?.reason, status, body?.minutes), org);
    }
    return null;
  }
};

const submit = async (choice: "allow" | "cancel", view: McpConsentView): Promise<void> => {
  busy.value = choice;
  req.value = view.req ?? "";
  decision.value = choice;
  await nextTick();
  form.value?.submit();
};

const show = (view: McpConsentView): void => {
  busy.value = null;
  if (view.orgs) {
    if (view.orgs.length === 0) fail(mcpOAuthFailure("not_allowed"));
    else if (view.orgs.length === 1) void load(view.orgs[0].id);
    else screen.value = { kind: "picker", view };
    return;
  }
  if (!view.req) {
    fail(mcpOAuthFailure(null));
    return;
  }
  access.value = view.access === "read" || view.role_read_only ? "read" : "role";
  screen.value = { kind: view.mode === "continue" ? "continue" : "full", view };
};

const load = async (org?: string): Promise<void> => {
  screen.value = { kind: "loading" };
  const view = await read(org);
  if (view) show(view);
};

/** Cancel from the picker still has to reach the app, which needs a request signed for an org. */
const cancelFromPicker = async (org: string): Promise<void> => {
  busy.value = "cancel";
  const view = await read(org);
  if (view?.req) await submit("cancel", view);
  else if (view) fail(mcpOAuthFailure(null));
};

const changeAccess = (org?: string): void => {
  full.value = true;
  void load(org);
};

const switchAccount = async (): Promise<void> => {
  busy.value = "switch";
  const here = window.location.href;
  await userService.logout().catch(() => undefined);
  endSignedInSession(store, { keepDrafts: true });
  window.sessionStorage.setItem("redirectURI", here);
  window.location.assign(`${getPath()}login`);
};

onMounted(() => {
  if (isFramed()) screen.value = { kind: "framed" };
  else void load();
});
</script>

<template>
  <SignInLayout :title="t('mcpOAuth.consent.pageTitle')" wide data-test="mcp-oauth-consent-page">
    <McpOAuthStateCard
      v-if="screen.kind === 'framed'"
      icon="lock"
      :title="t('mcpOAuth.consent.framed')"
      data-test="mcp-oauth-framed"
    />
    <McpOAuthStateCard
      v-else-if="screen.kind === 'loading'"
      working
      :title="t('mcpOAuth.consent.loading')"
    />
    <McpOAuthStateCard
      v-else-if="screen.kind === 'failed'"
      icon="sync-problem"
      :title="failureText(t, screen.failure)"
      :retry="screen.failure.retry"
      :switch-account="screen.failure.switchAccount"
      :switching="busy === 'switch'"
      @retry="load(screen.org)"
      @switch-account="switchAccount"
    />
    <McpOAuthOrgPicker
      v-else-if="screen.kind === 'picker'"
      :view="screen.view"
      :busy="busy === 'cancel' ? 'cancel' : null"
      @choose="load"
      @cancel="cancelFromPicker"
    />
    <McpOAuthContinueCard
      v-else-if="screen.kind === 'continue'"
      :view="screen.view"
      :busy="busy"
      @decide="(choice) => screen.kind === 'continue' && submit(choice, screen.view)"
      @switch-account="switchAccount"
      @change-access="screen.kind === 'continue' && changeAccess(screen.view.org?.id)"
    />
    <McpOAuthConsentCard
      v-else-if="screen.kind === 'full'"
      v-model:remote="remote"
      v-model:access="access"
      :view="screen.view"
      :busy="busy"
      @decide="(choice) => screen.kind === 'full' && submit(choice, screen.view)"
      @switch-account="switchAccount"
    />
    <!-- A real top-level POST: the answer is a redirect to the app, which XHR could not follow. -->
    <form ref="form" method="post" :action="action" class="hidden" data-test="mcp-oauth-form">
      <input type="hidden" name="req" :value="req" />
      <input type="hidden" name="decision" :value="decision" />
      <input v-if="decision === 'allow'" type="hidden" name="access" :value="access" />
      <input
        v-if="remote && decision === 'allow'"
        type="hidden"
        name="remote_machine"
        value="true"
      />
    </form>
  </SignInLayout>
</template>
