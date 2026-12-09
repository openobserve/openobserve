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

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import type { SignInListing, SignInPerson } from "@/services/signInMethods";
import SignInMethods from "./SignInMethods.vue";

const { mockToast, mockReplace, mockRoute } = vi.hoisted(() => ({
  mockToast: vi.fn(),
  mockReplace: vi.fn(),
  mockRoute: { query: {} as Record<string, string> },
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: mockToast }));
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme", label: "Acme" } } }),
}));
vi.mock("vue-router", async () => {
  const actual = await vi.importActual<any>("vue-router");
  return {
    ...actual,
    useRoute: () => mockRoute,
    useRouter: () => ({ replace: mockReplace }),
  };
});
vi.mock("@/services/signInMethods", () => ({
  default: {
    list: vi.fn(),
    refused: vi.fn().mockResolvedValue({ data: { rows: [], dropped_attempts: 0 } }),
    retire: vi.fn().mockResolvedValue({ data: { people: 1 } }),
    restore: vi.fn().mockResolvedValue({}),
    allowAgain: vi.fn().mockResolvedValue({}),
    allow: vi.fn().mockResolvedValue({}),
  },
}));
vi.mock("@/services/users", () => ({ default: { delete: vi.fn().mockResolvedValue({}) } }));
vi.mock("@/services/organizations", () => ({
  default: {
    get_organization_settings: vi.fn(),
    post_organization_settings: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

import organizations from "@/services/organizations";
import signInMethods from "@/services/signInMethods";
import users from "@/services/users";
const api = signInMethods as unknown as Record<string, ReturnType<typeof vi.fn>>;
const orgApi = organizations as unknown as Record<string, ReturnType<typeof vi.fn>>;

const person = (name: string, member = true, methods = ["okta"]): SignInPerson => ({
  email: `${name.toLowerCase()}@acme.io`,
  name,
  member,
  locked: false,
  methods: methods.map((id) => ({ id, name: id, state: "active", since: 1 })),
  password: false,
  other_orgs: 0,
});

const listing = (
  people: SignInPerson[],
  state: "verified" | "failed" = "verified",
): SignInListing => ({
  domains: [
    {
      domain: "acme.io",
      state,
      verified_via: "dns",
      domain_method: { id: "okta", name: "Okta" },
      counts: {
        people: people.length,
        by_method: people.length
          ? [{ id: "okta", name: "Okta", people: people.length, only: 0 }]
          : [],
        no_method: 0,
        refused: 0,
      },
    },
  ],
  people,
  total: people.length,
  next_cursor: null,
  methods: [{ id: "okta", name: "Okta" }],
  email_link: true,
  email_link_issue: null,
  email_link_failed_at: null,
});

const t = i18n.global.t as (key: string, params?: Record<string, unknown>) => string;
const refusedRow = (key: string, over: Record<string, unknown>) => ({
  key,
  email: `${key}@acme.io`,
  name: key,
  member: true,
  tried: { id: "okta", name: "Okta" },
  usual: [],
  reason: "other_method",
  fix: "allow",
  first_at: 1,
  last_at: 1,
  attempts: 1,
  link_sent_at: null,
  password: false,
  ...over,
});

const settle = async () => {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 10));
    await flushPromises();
  }
};

const mountTab = async (data: SignInListing, canSetMethod = false) => {
  api.list.mockResolvedValue({ data });
  const wrapper = mount(SignInMethods, {
    props: { orgId: "acme", canSetMethod },
    global: { plugins: [i18n, withQueryClient()], stubs: { OTooltip: true } },
    attachTo: document.body,
  });
  await settle();
  return wrapper;
};

const has = (wrapper: any, test: string) => wrapper.find(`[data-test="${test}"]`).exists();

describe("SignInMethods", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    [
      "no verified domain",
      { ...listing([]), domains: [] },
      "settings-sign-in-methods-no-domain",
      false,
    ],
    ["verified domain, nobody yet", listing([]), "settings-sign-in-methods-nobody", true],
    ["one person", listing([person("Jo")]), "settings-sign-in-methods-chip-jo@acme.io-okta", true],
    [
      "many people",
      listing(Array.from({ length: 12 }, (_, i) => person(`P${i}`))),
      "settings-sign-in-methods-chip-p11@acme.io-okta",
      true,
    ],
    [
      "domain failed re-verification",
      listing([person("Jo")], "failed"),
      "settings-sign-in-methods-domain-lost",
      false,
    ],
  ])("%s", async (_name, data, shown, table) => {
    const wrapper = await mountTab(data);
    expect(has(wrapper, shown)).toBe(true);
    expect(has(wrapper, "settings-sign-in-methods-people")).toBe(table);
    wrapper.unmount();
  });

  it("says a search matched nobody, not that nobody signs in yet, and clears it", async () => {
    mockRoute.query = { q: "zz" };
    const wrapper = await mountTab(listing([]));
    mockRoute.query = {};
    const empty = wrapper.find('[data-test="settings-sign-in-methods-nobody"]');
    const noun = t("emptyState.filtered.fallbackNoun");
    expect(empty.text()).toContain(t("emptyState.filtered.title", { noun }));
    expect(empty.text()).not.toContain(
      t("settings.signInMethods.nobodyTitle", { domain: "acme.io" }),
    );
    await wrapper.findComponent({ name: "OEmptyState" }).vm.$emit("action", "clear-filters");
    await settle();
    expect(wrapper.text()).toContain(
      t("settings.signInMethods.nobodyTitle", { domain: "acme.io" }),
    );
    wrapper.unmount();
  });

  it("asks the parent to open Linked domains when no domain is verified", async () => {
    const wrapper = await mountTab({ ...listing([]), domains: [] });
    await wrapper.findComponent({ name: "OEmptyState" }).vm.$emit("action", "go-to-linked");
    expect(wrapper.emitted("go-to-linked")).toHaveLength(1);
    wrapper.unmount();
  });

  it("renders hostile claim text as text", async () => {
    const hostile = person(`<script>alert(1)</script>${"x".repeat(300)}`);
    const wrapper = await mountTab(listing([hostile]));
    expect(wrapper.find("script").exists()).toBe(false);
    expect(wrapper.text()).toContain("<script>alert(1)</script>");
    wrapper.unmount();
  });

  it("scrolls into view once its list loads when a deep link names an email", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    mockRoute.query = { view: "refused", q: "sam@acme.io" };
    const wrapper = await mountTab(listing([person("Sam")]));
    mockRoute.query = {};
    expect(scroll).toHaveBeenCalledTimes(1);
    wrapper.unmount();
    delete (Element.prototype as any).scrollIntoView;
  });

  it("marks people outside the org, and who can't sign in at all", async () => {
    const locked = (name: string, password: boolean) => ({
      ...person(name),
      locked: true,
      password,
    });
    const wrapper = await mountTab(
      listing([person("Sam", false), person("Jo"), locked("Kim", false), locked("Lena", true)]),
    );
    expect(has(wrapper, "settings-sign-in-methods-not-member-sam@acme.io")).toBe(true);
    expect(has(wrapper, "settings-sign-in-methods-not-member-jo@acme.io")).toBe(false);
    expect(has(wrapper, "settings-sign-in-methods-locked-kim@acme.io")).toBe(true);
    expect(has(wrapper, "settings-sign-in-methods-locked-lena@acme.io"), "password works").toBe(
      false,
    );
    wrapper.unmount();
  });

  it("retires every method of a member and removes them from the org when ticked", async () => {
    const sam = person("Sam", true, ["okta", "google"]);
    const wrapper = await mountTab(listing([sam]));
    (wrapper.vm as any).$.setupState.askRetireAll([sam]);
    await settle();
    const remove = document.querySelector('[data-test="settings-sign-in-methods-dialog-remove"]');
    expect(remove, "the removal option is offered").not.toBeNull();
    await (wrapper.vm as any).$.setupState.confirmDialog();
    await settle();
    expect(api.retire).toHaveBeenCalledWith("acme", { domain: "acme.io", emails: [sam.email] });
    expect(users.delete).toHaveBeenCalledWith("acme", sam.email);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    wrapper.unmount();
  });

  it("offers no removal for someone who already left the org", async () => {
    const kim = person("Kim", false);
    const wrapper = await mountTab(listing([kim]));
    (wrapper.vm as any).$.setupState.askRetireAll([kim]);
    await settle();
    expect(
      document.querySelector('[data-test="settings-sign-in-methods-dialog-remove"]'),
    ).toBeNull();
    await (wrapper.vm as any).$.setupState.confirmDialog();
    await settle();
    expect(users.delete).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([
    ["a Native user keeps their password", [true], "passwordKeepsWorking", "retiredAllSso"],
    ["an SSO-only user can't sign in at all", [false], null, "retiredAll"],
    [
      "a bulk revoke names only its Native users",
      [true, false],
      "passwordsKeepWorking",
      "retiredAllBulkSso",
    ],
  ] as const)("says what Revoke all leaves: %s", async (_, passwords, kept, done) => {
    const people = passwords.map((password, i) => ({ ...person(`P${i}`, false), password }));
    const wrapper = await mountTab(listing(people));
    const state = (wrapper.vm as any).$.setupState;
    state.askRetireAll(people);
    await settle();
    const tc = (key: string, count: number) =>
      (i18n.global.t as any)(
        `settings.signInMethods.${key}`,
        { name: "P0", names: "P0", count },
        count,
      );
    const natives = passwords.filter(Boolean).length;
    expect(state.dialog.body.slice(1)).toEqual(kept ? [tc(kept, natives)] : []);
    await state.confirmDialog();
    await settle();
    expect(mockToast.mock.lastCall?.[0].message).toBe(tc(done, people.length));
    wrapper.unmount();
  });

  it.each([
    ["a mapped domain without a method comes first", true, false, "unbound"],
    ["a bound domain leaves the slot to email", true, true, "email"],
    ["an unmapped domain gets no join notice", false, false, "email"],
  ])("one notice beside Domain: %s", async (_name, mapped, bound, shown) => {
    orgApi.get_organization_settings.mockResolvedValue({
      data: {
        data: { domain_org_mappings: mapped ? [{ domain: "acme.io", org_id: "acme" }] : [] },
      },
    });
    const data = listing([person("Jo")]);
    data.domains[0].domain_method = bound ? { id: "okta", name: "Okta" } : null;
    data.email_link_issue = "off";
    const wrapper = await mountTab(data, true);
    for (const kind of ["unbound", "email"]) {
      expect(has(wrapper, `settings-sign-in-methods-${kind}-notice`), kind).toBe(kind === shown);
    }
    if (shown === "unbound") {
      await wrapper.find('[data-test="settings-sign-in-methods-unbound-choose"]').trigger("click");
      expect((wrapper.vm as any).$.setupState.pending).toEqual({ kind: "setMethod" });
    }
    wrapper.unmount();
  });

  it.each([0, 1, 8])("a revoke counts the %i other orgs it also ends", async (others) => {
    const jo = { ...person("Jo"), other_orgs: others };
    const wrapper = await mountTab(listing([jo]));
    const state = (wrapper.vm as any).$.setupState;
    const tc = (key: string, params: Record<string, unknown>) =>
      (i18n.global.t as any)(`settings.signInMethods.${key}`, { ...params, count: others }, others);
    state.askRetireOne(jo, jo.methods[0]);
    await settle();
    const one = { name: "Jo", method: "okta" };
    expect(state.dialog.body).toEqual([tc(others ? "retireOneBodyOthers" : "retireOneBody", one)]);
    state.askRetireAll([jo]);
    await settle();
    const all = { name: "Jo", methods: "okta" };
    expect(state.dialog.body).toEqual([tc(others ? "retireAllBodyOthers" : "retireAllBody", all)]);
    wrapper.unmount();
  });

  it.each([0, 1, 3])(
    "a revoke for several users counts the %i of them in other orgs",
    async (n) => {
      const who = ["Ann", "Bo", "Cy"];
      const people = who.map((name, i) => ({
        ...person(name),
        other_orgs: i < n ? 2 : 0,
      }));
      const wrapper = await mountTab(listing(people));
      const state = (wrapper.vm as any).$.setupState;
      const tc = (key: string, params: Record<string, unknown>) =>
        (i18n.global.t as any)(`settings.signInMethods.${key}`, { ...params, count: n }, n);
      const names = new Intl.ListFormat("en-US", { type: "conjunction" }).format(who);
      state.askRetireAll(people);
      await settle();
      expect(state.dialog.body).toEqual([
        tc(n ? "retireAllBulkBodyOthers" : "retireAllBulkBody", { names }),
      ]);
      state.selected = people.map((p) => p.email);
      state.askRetireSelected({ id: "okta", name: "okta" });
      await settle();
      expect(state.dialog.body).toEqual([
        tc(n ? "retireSelectedBodyOthers" : "retireSelectedBody", { method: "okta", names }),
      ]);
      wrapper.unmount();
    },
  );

  it("shows what fixes each refused sign-in, with an action only where one is needed", async () => {
    api.refused.mockResolvedValue({
      data: {
        dropped_attempts: 7,
        rows: [
          {
            key: "k1",
            email: "dana@acme.io",
            name: "Dana",
            member: true,
            tried: { id: "github", name: "GitHub" },
            usual: [],
            reason: "domain_method",
            fix: "use_domain_method",
            first_at: 1,
            last_at: 1,
            attempts: 2,
          },
          {
            key: "k2",
            email: "raj@acme.io",
            name: "Raj",
            member: true,
            tried: { id: "google", name: "Google" },
            usual: [{ id: "google", name: "Google", state: "retired", since: 1 }],
            reason: "retired_method",
            fix: "restore",
            first_at: 1,
            last_at: 1,
            attempts: 1,
          },
        ],
      },
    });
    const wrapper = await mountTab(listing([person("Jo")]));
    // The summary was read before these sign-ins failed; the counters show the server's re-read
    // total, never the rows the list holds.
    const later = listing([person("Jo")]);
    later.domains[0].counts.refused = 3;
    api.list.mockResolvedValue({ data: later });
    (wrapper.vm as any).$.setupState.setView("refused");
    await settle();
    for (const counter of ["tile-refused", "view-refused"]) {
      const text = wrapper.find(`[data-test="settings-sign-in-methods-${counter}"]`).text();
      expect(text, counter).toMatch(/\D3$/);
    }
    expect(has(wrapper, "settings-sign-in-methods-fix-k1")).toBe(false);
    expect(has(wrapper, "settings-sign-in-methods-dropped"), "a flood shows as a count").toBe(true);
    expect(has(wrapper, "settings-sign-in-methods-fix-k2")).toBe(true);
    await wrapper.find('[data-test="settings-sign-in-methods-fix-k2"]').trigger("click");
    await (wrapper.vm as any).$.setupState.confirmDialog();
    await settle();
    expect(api.restore).toHaveBeenCalledWith("acme", "raj@acme.io", "google");
    wrapper.unmount();
  });

  it.each([
    ["a summary re-read", false],
    ["the first summary read of a direct link", true],
  ])("re-reads the summary when the failed list lands during %s", async (_, direct) => {
    api.refused.mockResolvedValue({ data: { dropped_attempts: 0, rows: [refusedRow("k1", {})] } });
    let release!: (value: unknown) => void;
    const held = () => new Promise((resolve) => (release = resolve));
    const later = listing([person("Jo")]);
    later.domains[0].counts.refused = 3;
    if (direct) {
      api.list.mockImplementationOnce(held);
      mockRoute.query = { domain: "acme.io", view: "refused" };
    }
    const wrapper = await mountTab(direct ? later : listing([person("Jo")]));
    mockRoute.query = {};
    if (!direct) {
      const state = (wrapper.vm as any).$.setupState;
      api.list.mockImplementationOnce(held);
      api.list.mockResolvedValue({ data: later });
      state.listing.refetch();
      await flushPromises();
      state.setView("refused");
      await settle();
    }
    // The held summary read started before the failed list was read, so it counts 0.
    release({ data: listing([person("Jo")]) });
    await settle();
    for (const counter of ["tile-refused", "view-refused"]) {
      const text = wrapper.find(`[data-test="settings-sign-in-methods-${counter}"]`).text();
      expect(text, counter).toMatch(/\D3$/);
    }
    wrapper.unmount();
  });

  it("lets someone retired with no method left sign in again", async () => {
    const lee = { ...person("Lee", true, []), locked: true };
    const cy = { ...person("Cy", true, []), locked: true };
    cy.methods = [{ id: "google", name: "Google", state: "retired", since: 1 }];
    api.refused.mockResolvedValue({
      data: {
        dropped_attempts: 0,
        rows: [
          {
            key: "k3",
            email: lee.email,
            name: "Lee",
            member: true,
            tried: { id: "okta", name: "Okta" },
            usual: [],
            reason: "all_retired",
            fix: "allow_again",
            first_at: 1,
            last_at: 1,
            attempts: 1,
          },
        ],
      },
    });
    const wrapper = await mountTab(listing([lee, cy]));
    const offered = async (who: SignInPerson) => {
      await wrapper
        .find(`[data-test="settings-sign-in-methods-row-more-${who.email}"]`)
        .trigger("click");
      await settle();
      const test = `settings-sign-in-methods-allow-again-${who.email}`;
      const found = document.querySelector(`[data-test="${test}"]`) !== null;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await settle();
      return found;
    };
    expect(await offered(lee), "nothing left to restore").toBe(true);
    expect(await offered(cy), "a retired method is restored instead").toBe(false);
    (wrapper.vm as any).$.setupState.setView("refused");
    await settle();
    await wrapper.find('[data-test="settings-sign-in-methods-fix-k3"]').trigger("click");
    await (wrapper.vm as any).$.setupState.confirmDialog();
    await settle();
    expect(api.allowAgain).toHaveBeenCalledWith("acme", lee.email);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    wrapper.unmount();
  });

  it("names the connector an allowed sign-in came from and warns before allowing it", async () => {
    const ana = person("Ana");
    api.refused.mockResolvedValue({
      data: {
        dropped_attempts: 0,
        rows: [
          {
            key: "k4",
            email: ana.email,
            name: "Ana",
            member: true,
            tried: { id: "github", name: "GitHub" },
            usual: ana.methods,
            reason: "other_method",
            fix: "allow",
            first_at: 1,
            last_at: 1,
            attempts: 1,
          },
        ],
      },
    });
    const wrapper = await mountTab({ ...listing([ana]), email_link: false });
    (wrapper.vm as any).$.setupState.setView("refused");
    await settle();
    await wrapper.find('[data-test="settings-sign-in-methods-fix-k4"]').trigger("click");
    await settle();
    const dialog = (wrapper.vm as any).$.setupState.dialog;
    expect(dialog.title).toContain("GitHub");
    expect(dialog.noteWarn).toBe(true);
    expect(dialog.note).toContain("GitHub");
    expect(dialog.note).toContain(ana.email);
    await (wrapper.vm as any).$.setupState.confirmDialog();
    await settle();
    expect(api.allow).toHaveBeenCalledWith("acme", "k4");
    wrapper.unmount();
  });

  it("lets an admin allow SSO for a Native user and lists root with nothing to press", async () => {
    api.refused.mockResolvedValue({
      data: {
        dropped_attempts: 0,
        rows: [
          refusedRow("pat", { reason: "native_user", password: true }),
          refusedRow("root", { name: null, reason: "root_user", fix: "not_allowed" }),
        ],
      },
    });
    const native = { ...person("Lena"), password: true };
    const wrapper = await mountTab({ ...listing([native]), email_link: false });
    expect(has(wrapper, `settings-sign-in-methods-native-${native.email}`), "Users view").toBe(
      true,
    );
    const state = (wrapper.vm as any).$.setupState;
    state.setView("refused");
    await settle();
    expect(has(wrapper, "settings-sign-in-methods-native-pat"), "Failed sign-ins view").toBe(true);
    expect(has(wrapper, "settings-sign-in-methods-fix-root"), "root can't be allowed").toBe(false);
    await wrapper.find('[data-test="settings-sign-in-methods-fix-pat"]').trigger("click");
    await settle();
    expect(state.dialog.body).toContain(
      t("settings.signInMethods.allowKeepsPassword", { method: "Okta" }),
    );
    expect(state.dialog.footnote).toBe(t("settings.signInMethods.allowAudited"));
    expect(state.dialog.confirm).toBe(t("settings.signInMethods.allowConfirm", { method: "Okta" }));
    await state.confirmDialog();
    await settle();
    expect(api.allow).toHaveBeenCalledWith("acme", "pat");
    state.search = "root@";
    await settle();
    expect(
      state.refusedShown.map((r: { key: string }) => r.key),
      "search narrows",
    ).toEqual(["root"]);
    wrapper.unmount();
  });

  it.each([
    ["email is off", "off", true],
    ["the last email failed", "failing", true],
    ["the mail settings did not load", "not_loaded", true],
    ["email works", null, false],
  ] as const)("shows one email notice when %s", async (_name, issue, shown) => {
    const failedAt = issue === "failing" ? (Date.now() - 7_200_000) * 1000 : null;
    const wrapper = await mountTab({
      ...listing([person("Jo")]),
      email_link: !issue,
      email_link_issue: issue,
      email_link_failed_at: failedAt,
    });
    expect(has(wrapper, "settings-sign-in-methods-email-notice")).toBe(shown);
    wrapper.unmount();
  });

  it.each([
    ["a recorded send says the code went out, Allow SSO beside it", Date.now() * 1000, true],
    ["no recorded send never says emailed", null, false],
  ])("%s", async (_name, sentAt, emailed) => {
    api.refused.mockResolvedValue({
      data: {
        dropped_attempts: 0,
        rows: [
          refusedRow("sam", {
            reason: "native_user",
            fix: "email_link",
            link_sent_at: sentAt,
            password: true,
          }),
        ],
      },
    });
    const wrapper = await mountTab(listing([person("Jo")]));
    const state = (wrapper.vm as any).$.setupState;
    state.setView("refused");
    await settle();
    const label = t("settings.signInMethods.fix.emailed", { time: "" }).trim();
    expect(wrapper.text().includes(label), "the row's label").toBe(emailed);
    await wrapper.find('[data-test="settings-sign-in-methods-fix-sam"]').trigger("click");
    await settle();
    expect(Boolean(state.dialog.info), "the emailed code is named").toBe(emailed);
    await state.confirmDialog();
    await settle();
    expect(api.allow).toHaveBeenCalledWith("acme", "sam");
    wrapper.unmount();
  });

  const bound = (connectors: { domain: string; connector_id: string }[]) => ({
    data: { data: { sso_domain_connectors: connectors } },
  });
  const other = { domain: "other.io", connector_id: "google" };

  it.each([
    ["keeps a domain another admin bound since the page loaded", "stale", true],
    ["sends nothing while the settings failed to load", "failed", false],
    ["sends nothing without settings to build on", "none", false],
  ])("setting a domain's method %s", async (_name, reads, sent) => {
    if (reads === "stale") {
      orgApi.get_organization_settings.mockResolvedValueOnce(bound([]));
      orgApi.get_organization_settings.mockResolvedValue(bound([other]));
    } else {
      const status = reads === "failed" ? 500 : 404;
      orgApi.get_organization_settings.mockRejectedValue({ response: { status } });
    }
    const wrapper = await mountTab(listing([person("Jo")]), true);
    const change = wrapper.find('[data-test="settings-sign-in-methods-change-method"]');
    expect(change.attributes("disabled") === undefined, "Change is offered").toBe(sent);
    const state = (wrapper.vm as any).$.setupState;
    state.openSetMethod();
    await state.confirmDialog();
    await settle();
    if (sent) {
      expect(orgApi.post_organization_settings).toHaveBeenCalledWith("acme", {
        sso_domain_connectors: [other, { domain: "acme.io", connector_id: "okta" }],
      });
    } else {
      expect(orgApi.post_organization_settings).not.toHaveBeenCalled();
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    }
    wrapper.unmount();
  });

  it("clears the picked people when the page changes", async () => {
    const wrapper = await mountTab(listing([person("Jo")]));
    const state = (wrapper.vm as any).$.setupState;
    state.selected = ["jo@acme.io"];
    state.page = 2;
    await settle();
    expect(state.selected).toEqual([]);
    wrapper.unmount();
  });
});
