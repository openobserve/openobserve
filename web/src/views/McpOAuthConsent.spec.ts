// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import { refreshSession } from "@/services/http";
import mcpOAuth from "@/services/mcp_oauth";
import userService from "@/services/users";
import type { McpConsentView } from "@/types/mcpOAuth";
import { endSignedInSession } from "@/utils/drafts/signOutFlow";
import { isFramed } from "@/utils/mcpOAuth";
import { expireSession } from "@/utils/sessionServices";
import McpOAuthConsent from "./McpOAuthConsent.vue";

vi.mock("@/services/mcp_oauth", () => ({
  default: { readRequest: vi.fn() },
  oauthBase: () => "http://o2.test",
}));
vi.mock("@/services/http", () => ({ refreshSession: vi.fn(async () => "refreshed") }));
vi.mock("@/utils/sessionServices", () => ({ expireSession: vi.fn() }));
vi.mock("@/services/users", () => ({ default: { logout: vi.fn(async () => undefined) } }));
vi.mock("@/utils/drafts/signOutFlow", () => ({ endSignedInSession: vi.fn() }));
vi.mock("@/utils/mcpOAuth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/mcpOAuth")>()),
  isFramed: vi.fn(() => false),
}));

const QUERY = { client_id: "c1", redirect_uri: "http://127.0.0.1:7777/cb", state: "s1" };

const base: McpConsentView = {
  client: { name: "Code Agent", label: "unverified_local", domain: "" },
  redirect: { host: "127.0.0.1", class: "local" },
  account: { email: "ana@acme.example", name: "Ana" },
  access: "role",
  lasts: "90d_idle",
};
const screen = (over: Partial<McpConsentView>): McpConsentView => ({
  ...base,
  mode: "full",
  org: { id: "acme", name: "Acme Prod" },
  req: "signed-req",
  ...over,
});
const webApp = {
  client: {
    name: "Example Agent",
    label: "domain_verified" as const,
    domain: "agents.example.com",
  },
  redirect: { host: "agents.example.com", class: "web" as const },
};

type Refused = { response: { status: number; data?: unknown } };
const UNAUTHORIZED: Refused = { response: { status: 401 } };
const ACCOUNT_REFUSED: Refused = {
  response: { status: 403, data: { error: "account_not_allowed" } },
};

const submitted: Record<string, string>[] = [];
const testId = (id: string) => `[data-test="${id}"]`;

const mountConsent = async (...answers: (McpConsentView | Refused)[]) => {
  for (const data of answers) {
    if ("response" in data) vi.mocked(mcpOAuth.readRequest).mockRejectedValueOnce(data);
    else vi.mocked(mcpOAuth.readRequest).mockResolvedValueOnce({ data } as any);
  }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/oauth/consent", component: McpOAuthConsent }],
  });
  await router.push({ path: "/oauth/consent", query: QUERY });
  await router.isReady();
  const store = createStore({ state: { selectedOrganization: {}, userInfo: {} } });
  const wrapper = mount(McpOAuthConsent, { global: { plugins: [router, store] } });
  await flushPromises();
  return wrapper;
};

const click = async (w: VueWrapper, id: string) => {
  await w.find(testId(id)).trigger("click");
  await flushPromises();
};

const switchesAccountAndReturns = async (w: VueWrapper) => {
  const here = "http://o2.test/web/oauth/consent?client_id=c1";
  const assign = vi.fn();
  vi.stubGlobal("location", {
    ...window.location,
    href: here,
    pathname: "/web/oauth/consent",
    assign,
  });
  await click(w, "mcp-oauth-switch-account");
  expect(userService.logout).toHaveBeenCalledOnce();
  expect(endSignedInSession).toHaveBeenCalledWith(expect.anything(), { keepDrafts: true });
  expect(sessionStorage.getItem("redirectURI")).toBe(here);
  expect(assign).toHaveBeenCalledWith("/web/login");
};

beforeEach(() => {
  vi.clearAllMocks();
  submitted.length = 0;
  vi.spyOn(HTMLFormElement.prototype, "submit").mockImplementation(function (
    this: HTMLFormElement,
  ) {
    submitted.push(Object.fromEntries(new FormData(this)) as Record<string, string>);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.removeItem("redirectURI");
  localStorage.removeItem("o2_mcp_oauth_relogin");
});

describe("McpOAuthConsent", () => {
  it.each([
    {
      name: "picker: Continue posts the request again with the chosen org",
      framed: false,
      answers: [
        {
          ...base,
          orgs: [
            { id: "acme", name: "Acme Prod" },
            { id: "lab", name: "Lab" },
          ],
        },
        screen({}),
      ],
      act: async (w: VueWrapper) => {
        expect(w.find(testId("mcp-oauth-picker")).exists()).toBe(true);
        await click(w, "mcp-oauth-org-continue");
      },
      posts: [QUERY, { ...QUERY, org: "acme" }],
      shows: ["mcp-oauth-consent"],
      hides: ["mcp-oauth-picker"],
      form: null,
    },
    {
      name: "picker: a search hiding the chosen org disables Continue until a shown org is picked",
      framed: false,
      answers: [
        {
          ...base,
          orgs: Array.from({ length: 9 }, (_, i) => ({ id: `o${i + 1}`, name: `Org ${i + 1}` })),
        },
        screen({}),
      ],
      act: async (w: VueWrapper) => {
        await w.find(testId("mcp-oauth-org-search-field")).setValue("Org 9");
        expect(w.find(testId("mcp-oauth-org-continue")).attributes("disabled")).toBeDefined();
        await click(w, "mcp-oauth-org-continue");
        await click(w, "mcp-oauth-org-o9");
        await click(w, "mcp-oauth-org-continue");
      },
      posts: [QUERY, { ...QUERY, org: "o9" }],
      shows: ["mcp-oauth-consent"],
      hides: ["mcp-oauth-picker"],
      form: null,
    },
    {
      name: "full, local app: Another machine is offered and posts remote_machine",
      framed: false,
      answers: [screen({ offer_remote_machine: true })],
      act: async (w: VueWrapper) => {
        expect(w.find(testId("mcp-oauth-return-line")).text()).toContain("app on this computer");
        await w.find(`${testId("mcp-oauth-remote-machine")} [role="checkbox"]`).trigger("click");
        expect(w.find(testId("mcp-oauth-return-line")).classes()).toContain("invisible");
        await click(w, "mcp-oauth-allow");
      },
      posts: [QUERY],
      shows: ["mcp-oauth-remote-machine", "mcp-oauth-remote-warning"],
      hides: ["mcp-oauth-shared-grant"],
      form: { req: "signed-req", decision: "allow", access: "role", remote_machine: "true" },
    },
    {
      name: "full, domain-verified web app: hosted warning names the domain, shared-grant line, no Another machine",
      framed: false,
      answers: [screen(webApp)],
      act: async (w: VueWrapper) => {
        expect(w.find(testId("mcp-oauth-app-title")).text()).toBe("agents.example.com");
        const warning = w.get(testId("mcp-oauth-return-line"));
        expect(warning.text()).toContain("agents.example.com");
        expect(warning.text()).not.toContain("Example Agent");
        expect(warning.attributes("role")).toBe("alert");
        await click(w, "mcp-oauth-allow");
      },
      posts: [QUERY],
      shows: ["mcp-oauth-shared-grant"],
      hides: ["mcp-oauth-remote-machine"],
      form: { req: "signed-req", decision: "allow", access: "role" },
    },
    {
      name: "full, a live grant with the role: choosing Read only posts access=read",
      framed: false,
      answers: [screen({})],
      act: async (w: VueWrapper) => {
        expect(w.get(testId("mcp-oauth-access-role")).attributes("data-state")).toBe("checked");
        await click(w, "mcp-oauth-access-read");
        await click(w, "mcp-oauth-allow");
      },
      posts: [QUERY],
      shows: ["mcp-oauth-access-choice"],
      hides: ["mcp-oauth-access-role-read-only"],
      form: { req: "signed-req", decision: "allow", access: "read" },
    },
    {
      name: "full, a new connection: Read only is pre-selected and the role is still offered",
      framed: false,
      answers: [screen({ access: "read" })],
      act: async (w: VueWrapper) => {
        expect(w.get(testId("mcp-oauth-access-read")).attributes("data-state")).toBe("checked");
        expect(w.get(testId("mcp-oauth-access-role")).attributes("data-state")).toBe("unchecked");
        await click(w, "mcp-oauth-allow");
      },
      posts: [QUERY],
      shows: ["mcp-oauth-access-choice"],
      hides: [],
      form: { req: "signed-req", decision: "allow", access: "read" },
    },
    {
      name: "full, a role that can't write through MCP: no choice, Read only (your role)",
      framed: false,
      answers: [screen({ access: "read", role_read_only: true })],
      act: async (w: VueWrapper) => {
        expect(w.get(testId("mcp-oauth-access")).text()).toBe("Read only (your role)");
        await click(w, "mcp-oauth-allow");
      },
      posts: [QUERY],
      shows: ["mcp-oauth-access-role-read-only"],
      hides: ["mcp-oauth-access-choice"],
      form: { req: "signed-req", decision: "allow", access: "read" },
    },
    {
      name: "full, a person an admin limited: no choice, and it says who limited it",
      framed: false,
      answers: [screen({ access: "read", admin_read_only: true })],
      act: async (w: VueWrapper) => {
        expect(w.get(testId("mcp-oauth-access")).text()).toMatch(
          /^Read only\s*An admin limited your apps/,
        );
        await click(w, "mcp-oauth-allow");
      },
      posts: [QUERY],
      shows: [],
      hides: ["mcp-oauth-access-choice"],
      form: { req: "signed-req", decision: "allow", access: "read" },
    },
    {
      name: "continue, a person an admin limited: no Change, and it says who limited it",
      framed: false,
      answers: [screen({ mode: "continue", access: "read", admin_read_only: true })],
      act: async (w: VueWrapper) => {
        expect(w.get(testId("mcp-oauth-access")).text()).toMatch(
          /^Access: Read only\s*An admin limited your apps/,
        );
      },
      posts: [QUERY],
      shows: ["mcp-oauth-continue"],
      hides: ["mcp-oauth-access-change"],
      form: null,
    },
    {
      name: "continue with the hosted warning: domain and other redirect host, kept access, Cancel",
      framed: false,
      answers: [
        screen({
          ...webApp,
          redirect: { host: "callback.example.net", class: "web" },
          mode: "continue",
          warning: "hosted_redirect",
          access: "read",
        }),
      ],
      act: async (w: VueWrapper) => {
        const warning = w.get(testId("mcp-oauth-hosted-warning"));
        expect(warning.text()).toContain("agents.example.com");
        expect(warning.text()).toContain("callback.example.net");
        expect(warning.text()).not.toContain("Example Agent");
        expect(warning.attributes("role")).toBe("alert");
        expect(w.find(testId("mcp-oauth-continue-as")).text()).toBe("Continue as ana@acme.example");
        expect(w.get(testId("mcp-oauth-access")).text()).toBe("Access: Read only");
        expect(w.find(testId("mcp-oauth-access-choice")).exists()).toBe(false);
        await click(w, "mcp-oauth-cancel");
      },
      posts: [QUERY],
      shows: ["mcp-oauth-continue", "mcp-oauth-hosted-warning"],
      hides: ["mcp-oauth-allow"],
      form: { req: "signed-req", decision: "cancel" },
    },
    {
      name: "continue: Change keeps Read only selected on the full screen; widening takes a tick",
      framed: false,
      answers: [
        screen({ mode: "continue", access: "read" }),
        screen({ req: "signed-full", access: "read" }),
      ],
      act: async (w: VueWrapper) => {
        expect(w.get(testId("mcp-oauth-access")).text()).toBe("Access: Read only");
        await click(w, "mcp-oauth-access-change");
        expect(w.get(testId("mcp-oauth-access-read")).attributes("data-state")).toBe("checked");
        await click(w, "mcp-oauth-access-role");
        await click(w, "mcp-oauth-allow");
      },
      posts: [QUERY, { ...QUERY, org: "acme", mode: "full" }],
      shows: ["mcp-oauth-consent", "mcp-oauth-access-choice"],
      hides: ["mcp-oauth-continue"],
      form: { req: "signed-full", decision: "allow", access: "role" },
    },
    {
      name: "full: Switch account signs out and comes back here after login, as on continue",
      framed: false,
      answers: [screen({})],
      act: switchesAccountAndReturns,
      posts: [QUERY],
      shows: ["mcp-oauth-consent", "mcp-oauth-account"],
      hides: ["mcp-oauth-continue"],
      form: null,
    },
    {
      name: "refused account: the refusal offers Switch account, which comes back here",
      framed: false,
      answers: [ACCOUNT_REFUSED],
      act: switchesAccountAndReturns,
      posts: [QUERY],
      shows: ["mcp-oauth-failure"],
      hides: ["mcp-oauth-try-again", "mcp-oauth-consent"],
      form: null,
    },
    {
      name: "expired access with a live refresh: refreshes once and retries, no login",
      framed: false,
      answers: [UNAUTHORIZED, screen({})],
      act: async () => {
        expect(refreshSession).toHaveBeenCalledOnce();
        expect(expireSession).not.toHaveBeenCalled();
      },
      posts: [QUERY, QUERY],
      shows: ["mcp-oauth-consent"],
      hides: [],
      form: null,
    },
    {
      name: "a 401 again after the refresh goes back to login",
      framed: false,
      answers: [UNAUTHORIZED, UNAUTHORIZED],
      act: async () => {
        expect(refreshSession).toHaveBeenCalledOnce();
        expect(expireSession).toHaveBeenCalledOnce();
      },
      posts: [QUERY, QUERY],
      shows: [],
      hides: ["mcp-oauth-consent"],
      form: null,
    },
    {
      name: "framed: refuses with no request read and no Allow",
      framed: true,
      answers: [],
      act: async () => {},
      posts: [],
      shows: ["mcp-oauth-framed"],
      hides: ["mcp-oauth-allow", "mcp-oauth-continue-as"],
      form: null,
    },
  ])("consent_flow: $name", async ({ framed, answers, act, posts, shows, hides, form }) => {
    vi.mocked(isFramed).mockReturnValue(framed);
    const w = await mountConsent(...answers);
    await act(w);
    expect(vi.mocked(mcpOAuth.readRequest).mock.calls.map(([body]) => body)).toEqual(posts);
    for (const id of shows) expect(w.find(testId(id)).exists(), id).toBe(true);
    for (const id of hides) expect(w.find(testId(id)).exists(), id).toBe(false);
    expect(submitted).toEqual(form ? [form] : []);
  });
});
